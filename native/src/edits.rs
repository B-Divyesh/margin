//! edits.rs - Claude's edits in the document: the stored ones, and live ones while they stream.
//!
//! The records are the web reader's edits.json (src/store.rs): an array of
//! {id, t, tag, anchor: {block, prev, next, section}, attrs, content, question, removed, pick,
//! undone}. Each edit becomes DOM in the Blitz document, built as web/doc.js begin() and
//! #finish() build it, with the same classes, so Margin's style sheet (mg_style.css) draws it
//! the same way:
//!
//!     note, ask   <aside class="mg mg-note">          label, sanitised HTML
//!     expand      <details class="mg mg-note mg-expand">  "Expand: title", sanitised HTML
//!     rewrite     a copy of the block                 label, sanitised HTML; one version shows
//!     gloss       the phrase in span.mg-gloss, the meaning in span.mg-def after it
//!     draw        <figure class="mg mg-draw">         sanitised SVG, colours resolved
//!     run         <div class="mg mg-run">             the command as text
//!     scene       <div class="mg mg-scene">           a placeholder: scenes need the web reader
//!
//! An edit has two steps, as in the web reader: begin() puts its element in place (empty, or
//! "drawing …"), finish() fills it. A stored edit takes both at once; a live one is begun when
//! its first byte arrives, updated as it streams (update()) and finished when it ends
//! (commit()). Where an edit goes:
//!
//!     rewrite     after its block, after earlier rewrites of it
//!     li, dd      inside the item; while a rewrite of the item shows, inside the rewrite
//!                 (#rehome() in the web reader)
//!     other       after its block, after the rewrites of it and the edits written before it
//!     gloss       around the phrase in the version of the block that shows, else the block
//!
//! A stored edit whose block is gone is placed by its neighbours or its section once the whole
//! page is in (web/doc.js #resolve()).
use crate::blocks::{Tagger, is_js_space, norm};
use crate::sanitize::{Profile, clean};
use crate::source::html_escape;
use crate::svgfix;
use blitz_dom::{BaseDocument, NodeData, NodeId, QualName, local_name, ns};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Clone, Debug)]
pub struct Edit {
    pub id: String,
    pub t: f64,
    pub tag: String,
    pub block: Option<String>,
    pub prev: Option<String>,
    pub next: Option<String>,
    pub section: Option<String>,
    pub phrase: String,
    pub content: String,
    /// when the reader chose this version of the passage (ms), 0 if never
    pub pick: f64,
    /// when the reader went back to the author's text (ms), 0 if never
    pub undone: f64,
    pub question: String,
    /// the record as Margin stores it: written back with to_json()
    pub raw: Value,
}

fn s(v: &Value) -> Option<String> {
    v.as_str().filter(|x| !x.is_empty()).map(str::to_string)
}

impl Edit {
    /// from_json() - an edit from its stored record; None without a tag.
    pub fn from_json(e: &Value) -> Option<Edit> {
        Some(Edit {
            id: s(&e["id"]).unwrap_or_default(),
            t: e["t"].as_f64().unwrap_or(0.0),
            tag: s(&e["tag"])?,
            block: s(&e["anchor"]["block"]),
            prev: s(&e["anchor"]["prev"]),
            next: s(&e["anchor"]["next"]),
            section: s(&e["anchor"]["section"]),
            phrase: s(&e["attrs"]["phrase"]).unwrap_or_default(),
            content: e["content"].as_str().unwrap_or("").to_string(),
            pick: e["pick"].as_f64().unwrap_or(0.0),
            undone: e["undone"].as_f64().unwrap_or(0.0),
            question: e["question"].as_str().unwrap_or("").to_string(),
            raw: e.clone(),
        })
    }

    /// to_json() - the record to store: as read or made, with this edit's content and choices.
    pub fn to_json(&self) -> Value {
        let mut v = if self.raw.is_object() { self.raw.clone() } else { json!({}) };
        v["id"] = json!(self.id);
        v["t"] = json!(self.t as u64);
        v["tag"] = json!(self.tag);
        v["content"] = json!(self.content);
        if self.pick > 0.0 {
            v["pick"] = json!(self.pick as u64);
        }
        if self.undone > 0.0 {
            v["undone"] = json!(self.undone as u64);
        }
        if let Some(o) = v.as_object_mut() {
            o.remove("live");
            o.remove("removed");
        }
        v
    }
}

/// Rec - an edit placed in the document.
struct Rec {
    edit: Edit,
    /// the kind as shown: a rewrite that cannot replace its block is shown as a note
    tag: String,
    /// its element; for a gloss the span around the phrase (set when finished)
    el: Option<NodeId>,
    /// the element its content goes into
    body: Option<NodeId>,
    /// a gloss's meaning, after the phrase
    def: Option<NodeId>,
    /// the block element it belongs to, and the block's id
    block: NodeId,
    block_id: String,
    /// still streaming
    writing: bool,
    /// shown even while the reader hides the edits: written or brought back while the reader
    /// watched, until the reader hides or shows the edits again (web: peek)
    peek: bool,
}

/// Version - one state of a passage, for the comparison (key v).
#[derive(Clone, Debug)]
pub struct Version {
    /// the edit, "" for the author's text
    pub id: String,
    pub t: f64,
    pub question: String,
    /// it is the one the document shows
    pub now: bool,
    pub text: String,
}

pub struct Edits {
    /// stored edits whose block has not arrived yet; the bool: brought back by the reader
    pending: Vec<(Edit, bool)>,
    recs: Vec<Rec>,
    pub shown: bool,
    /// edits that could not be placed (a gloss whose phrase is not in its passage, an empty note)
    failed: usize,
}

impl Default for Edits {
    fn default() -> Self {
        Edits { pending: vec![], recs: vec![], shown: true, failed: 0 }
    }
}

const TEXTUAL: &[&str] = &["p", "li", "dd", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "summary"];
const BLOCK_EDIT: &[&str] = &["mg-note", "mg-expand", "mg-rewrite", "mg-draw", "mg-scene", "mg-run"];

/// has_tags() - /<\w+[\s>]/.test(content), as web/doc.js #finish() decides whether content is
/// HTML: "for i<n, compute" is text; "<p>" and "<b x" are HTML.
pub fn has_tags(c: &str) -> bool {
    let b = c.as_bytes();
    for i in 0..b.len() {
        if b[i] != b'<' {
            continue;
        }
        let mut j = i + 1;
        while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'_') {
            j += 1;
        }
        if j == i + 1 || j >= b.len() {
            continue;
        }
        // j follows ASCII bytes: a character boundary
        if b[j] == b'>' || c[j..].chars().next().is_some_and(is_js_space) {
            return true;
        }
    }
    false
}

/// drop_partial_tag() - cut an unfinished tag or entity off the end of streaming HTML
/// (web/doc.js dropPartialTag()).
pub fn drop_partial_tag(s: &str) -> &str {
    let mut s = s;
    if let Some(i) = s.rfind('<') {
        if !s[i..].contains('>') {
            s = &s[..i];
        }
    }
    if let Some(i) = s.rfind('&') {
        if s[i + 1..].bytes().all(|b| b == b'#' || b == b'_' || b.is_ascii_alphanumeric()) {
            s = &s[..i];
        }
    }
    s
}

fn as_html(content: &str) -> String {
    if has_tags(content) { content.to_string() } else { format!("<p>{}</p>", html_escape(content)) }
}

impl Edits {
    /// load() - the edits of @path that are not removed, oldest first.
    pub fn load(path: &Path) -> Result<Edits, String> {
        let raw = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        Self::parse(&raw)
    }

    pub fn parse(raw: &str) -> Result<Edits, String> {
        let v: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
        Ok(Self::from_values(v.as_array().ok_or("edits.json is not an array")?))
    }

    /// from_values() - the records that are not removed, oldest first.
    pub fn from_values(list: &[Value]) -> Edits {
        let mut out: Vec<Edit> = list.iter().filter(|e| e["removed"] != true).filter_map(Edit::from_json).collect();
        out.sort_by(|a, b| a.t.partial_cmp(&b.t).unwrap_or(std::cmp::Ordering::Equal));
        Edits { pending: out.into_iter().map(|e| (e, false)).collect(), ..Default::default() }
    }

    /// total() - every edit known: placed, waiting for its block, or not placeable.
    pub fn total(&self) -> usize {
        self.recs.len() + self.pending.len() + self.failed
    }

    /// placed_count() - the edits that stand in the document, finished.
    pub fn placed_count(&self) -> usize {
        self.recs.iter().filter(|r| !r.writing && r.el.is_some()).count()
    }

    /// placed() - (edit id, element) of every finished edit in the document.
    pub fn placed(&self) -> Vec<(String, NodeId)> {
        self.recs.iter().filter(|r| !r.writing).filter_map(|r| Some((r.edit.id.clone(), r.el?))).collect()
    }

    pub fn has(&self, id: &str) -> bool {
        self.recs.iter().any(|r| r.edit.id == id) || self.pending.iter().any(|(e, _)| e.id == id)
    }

    /// svg_values() - colour values in drawings that need resolving (svgfix.rs).
    pub fn svg_values(&self, out: &mut std::collections::BTreeSet<String>) {
        for (e, _) in self.pending.iter().filter(|(e, _)| e.tag == "draw") {
            svgfix::values(&e.content, out);
        }
    }

    /// apply() - place the waiting edits whose block is among the blocks of @tagger; with
    /// @last, place the rest by their neighbours. Return: the blocks that changed, empty when
    /// nothing did.
    pub fn apply(&mut self, doc: &mut BaseDocument, tagger: &Tagger, last: bool, colors: &HashMap<String, String>) -> Vec<NodeId> {
        if self.pending.is_empty() {
            return vec![];
        }
        let by_id: HashMap<&str, usize> = tagger.blocks.iter().enumerate().map(|(i, b)| (b.id.as_str(), i)).collect();
        let mut changed = vec![];
        for (e, restored) in std::mem::take(&mut self.pending) {
            match resolve(&e, tagger, &by_id, last) {
                None if !last => self.pending.push((e, restored)),
                None => self.failed += 1,
                Some((bi, before, exact)) => {
                    let node = tagger.blocks[bi].node;
                    match self.begin(doc, tagger, bi, before, exact, e, false, restored) {
                        Some(i) if self.finish(doc, i, colors) => {
                            self.recs[i].writing = false;
                            changed.push(node);
                        }
                        Some(i) => {
                            self.drop_rec(doc, i);
                            self.failed += 1;
                        }
                        None => self.failed += 1,
                    }
                }
            }
        }
        if !changed.is_empty() {
            self.refresh(doc);
        }
        changed
    }

    /// add() - an edit to show: a stored one that was not here (a sync with Margin), or one the
    /// reader brought back (@restored: it shows even while the edits are hidden, a gloss open).
    pub fn add(&mut self, e: Edit, restored: bool) {
        self.pending.push((e, restored));
    }

    /// begin_live() - start an edit that streams. @focus: the block to use when the edit's own
    /// block is not in the document. Return: the block it went to, or None (no place for it).
    pub fn begin_live(&mut self, doc: &mut BaseDocument, tagger: &Tagger, e: Edit) -> Option<NodeId> {
        let by_id: HashMap<&str, usize> = tagger.blocks.iter().enumerate().map(|(i, b)| (b.id.as_str(), i)).collect();
        let (bi, before, exact) = resolve(&e, tagger, &by_id, true)?;
        let node = tagger.blocks[bi].node;
        self.begin(doc, tagger, bi, before, exact, e, true, false)?;
        Some(node)
    }

    /// update() - the content of a live edit so far. Return: its block, if anything changed.
    pub fn update(&mut self, doc: &mut BaseDocument, id: &str, content: &str) -> Option<NodeId> {
        let r = self.recs.iter_mut().find(|r| r.edit.id == id && r.writing)?;
        r.edit.content = content.to_string();
        let body = r.body?;
        match r.tag.as_str() {
            "note" | "ask" | "expand" => doc.mutate().set_inner_html(body, &clean(drop_partial_tag(content), Profile::Note)),
            "rewrite" => doc.mutate().set_inner_html(body, &clean(strip_outer_p(drop_partial_tag(content)), Profile::Note)),
            "run" => doc.mutate().set_inner_html(body, &html_escape(content)),
            _ => return None,
        }
        Some(r.block)
    }

    /// commit() - a live edit is complete. Return: the record to store, or None when it came
    /// to nothing (an empty note, a gloss whose phrase is not there): it is taken out.
    pub fn commit(&mut self, doc: &mut BaseDocument, id: &str, content: &str, colors: &HashMap<String, String>) -> Option<(Edit, NodeId)> {
        let i = self.recs.iter().position(|r| r.edit.id == id && r.writing)?;
        self.recs[i].edit.content = content.to_string();
        let block = self.recs[i].block;
        if !self.finish(doc, i, colors) {
            self.drop_rec(doc, i);
            return None;
        }
        self.recs[i].writing = false;
        self.refresh(doc);
        let r = &self.recs[i];
        let mut e = r.edit.clone();
        e.tag = r.tag.clone();
        Some((e, block))
    }

    /// cancel() - take out a live edit that will not be finished. Return: its block.
    pub fn cancel(&mut self, doc: &mut BaseDocument, id: &str) -> Option<NodeId> {
        let i = self.recs.iter().position(|r| r.edit.id == id && r.writing)?;
        let block = self.recs[i].block;
        self.drop_rec(doc, i);
        self.refresh(doc);
        Some(block)
    }

    /// is_writing() - the edit is still streaming.
    pub fn is_writing(&self, id: &str) -> bool {
        self.recs.iter().any(|r| r.edit.id == id && r.writing)
    }

    /// remove() - take a finished edit out of the document (key x). Return: its record, to
    /// store as removed and to bring back, and its block.
    pub fn remove(&mut self, doc: &mut BaseDocument, id: &str) -> Option<(Edit, NodeId)> {
        let i = self.recs.iter().position(|r| r.edit.id == id && !r.writing)?;
        let block = self.recs[i].block;
        let mut e = self.recs[i].edit.clone();
        e.tag = self.recs[i].tag.clone();
        self.drop_rec(doc, i);
        self.refresh(doc);
        Some((e, block))
    }

    /// drop_rec() - remove record @i and its element. A gloss gives its words back to the text;
    /// glosses written into a rewrite that goes lose their place with it.
    fn drop_rec(&mut self, doc: &mut BaseDocument, i: usize) {
        let r = self.recs.remove(i);
        match (r.el, r.def) {
            (Some(span), Some(def)) => {
                let parent = doc.get_node(span).and_then(|n| n.parent);
                let kids: Vec<NodeId> = doc.get_node(span).map(|n| n.children.iter().copied().collect()).unwrap_or_default();
                let mut m = doc.mutate();
                m.insert_nodes_before(span, &kids);
                m.remove_and_drop_node(span);
                m.remove_and_drop_node(def);
                drop(m);
                if let Some(p) = parent {
                    merge_texts(doc, p);
                }
            }
            (Some(el), _) => {
                for o in self.recs.iter_mut() {
                    if o.el.is_some_and(|g| is_inside(doc, g, el)) {
                        o.el = None;
                        o.def = None;
                    }
                }
                doc.mutate().remove_and_drop_node(el);
            }
            _ => {}
        }
    }

    /// begin() - make the element of edit @e, on block @bi of @tagger, and put it in place.
    /// Return: the index of its record.
    #[allow(clippy::too_many_arguments)]
    fn begin(&mut self, doc: &mut BaseDocument, tagger: &Tagger, bi: usize, before: bool, exact: bool, e: Edit, live: bool, restored: bool) -> Option<usize> {
        let block = &tagger.blocks[bi];
        let node = block.node;
        let el_name = doc.get_node(node).and_then(|n| n.element_data()).map(|d| d.name.local.to_string()).unwrap_or_default();
        let table = el_name == "table";
        let textual = TEXTUAL.contains(&el_name.as_str());
        let tag = if e.tag == "rewrite" && !(exact && (table || textual)) { "note".to_string() } else { e.tag.clone() };
        let by = byline(&tag, e.t);
        let attrs = format!("data-edit=\"{}\" data-t=\"{}\" tabindex=\"-1\"", html_escape(&e.id), e.t as u64);
        let live_cls = if live { " mg-live" } else { "" };
        let html = match tag.as_str() {
            "note" | "ask" => {
                let ask = if tag == "ask" { " mg-ask" } else { "" };
                format!("<aside class=\"mg mg-note{ask}{live_cls}\" role=\"note\" {attrs}><span class=\"mg-by\">{by}</span><div class=\"mg-body\"></div></aside>")
            }
            "expand" => {
                let title = norm(e.raw["attrs"]["title"].as_str().unwrap_or(""));
                let title = if title.is_empty() { "more".to_string() } else { title };
                let open = if e.raw["opened"] == true { " open" } else { "" };
                format!("<details class=\"mg mg-note mg-expand{live_cls}\" role=\"note\"{open} {attrs}><summary>Expand: {}</summary><span class=\"mg-by\">{by}</span><div class=\"mg-body\"></div></details>", html_escape(&title))
            }
            "rewrite" if table => format!("<div class=\"mg mg-rewrite\" {attrs}><span class=\"mg-by\">{by}</span><div class=\"mg-body\"></div></div>"),
            "rewrite" => {
                let class = doc.get_node(node).and_then(|n| n.attr(local_name!("class"))).unwrap_or("").to_string();
                let class = class.split_whitespace().filter(|c| !c.starts_with("mg-") && *c != "mg").chain(["mg", "mg-rewrite"]).collect::<Vec<_>>().join(" ");
                format!("<{el_name} class=\"{}\" {attrs}><span class=\"mg-by\">{by}</span><span class=\"mg-body\"></span></{el_name}>", html_escape(&class))
            }
            "draw" => format!("<figure class=\"mg mg-draw\" role=\"note\" {attrs}><span class=\"mg-by\">{by}</span><div class=\"mg-body\">drawing …</div></figure>"),
            "scene" => format!("<div class=\"mg mg-scene\" role=\"note\" {attrs}><span class=\"mg-by\">{by}</span><div class=\"mg-body\">preparing explainer …</div></div>"),
            "run" => format!("<div class=\"mg mg-run\" role=\"note\" {attrs}><span class=\"mg-by\">{by}</span><code class=\"mg-body\"></code></div>"),
            "gloss" => String::new(),
            _ => return None,
        };
        let mut rec = Rec { edit: e, tag: tag.clone(), el: None, body: None, def: None, block: node, block_id: block.id.clone(), writing: true, peek: live || restored };
        if !html.is_empty() {
            // build the nodes in a detached element, then move them into place
            let mut m = doc.mutate();
            let tmp = m.create_element(QualName::new(None, ns!(html), local_name!("div")), vec![]);
            m.set_inner_html(tmp, &html);
            let kids: Vec<NodeId> = m.child_ids(tmp).iter().copied().collect();
            let Some(&el) = kids.first() else {
                m.remove_and_drop_node(tmp);
                return None;
            };
            m.remove_node(el);
            m.remove_and_drop_node(tmp);
            drop(m);
            rec.body = find_class(doc, el, "mg-body");
            rec.el = Some(el);
            if tag == "rewrite" {
                // after the block, after the rewrites of it written before this one
                let mut r = node;
                while let Some(n) = next_element(doc, r).filter(|&n| has_class(doc, n, "mg-rewrite") && data_t(doc, n) <= rec.edit.t) {
                    r = n;
                }
                doc.mutate().insert_nodes_after(r, &[el]);
            } else {
                let home = self.visible_el(doc, node);
                insert_after(doc, el, node, home, before, rec.edit.t);
            }
        }
        self.recs.push(rec);
        Some(self.recs.len() - 1)
    }

    /// finish() - fill record @i's element with its content (web/doc.js #finish()). Return:
    /// false when there is nothing to show.
    fn finish(&mut self, doc: &mut BaseDocument, i: usize, colors: &HashMap<String, String>) -> bool {
        let content = self.recs[i].edit.content.trim().to_string();
        let (el, body) = (self.recs[i].el, self.recs[i].body);
        let tag = self.recs[i].tag.clone();
        match tag.as_str() {
            "note" | "ask" | "expand" => {
                let (Some(el), Some(body)) = (el, body) else { return false };
                let html = clean(&as_html(&content), Profile::Note);
                doc.mutate().set_inner_html(body, &html);
                remove_class(doc, el, "mg-live");
                !norm(&strip_tags(&html)).is_empty()
            }
            "rewrite" if doc.get_node(self.recs[i].block).and_then(|n| n.element_data()).is_some_and(|d| &*d.name.local == "table") => {
                let (Some(el), Some(body)) = (el, body) else { return false };
                let html = clean(&as_html(&content), Profile::Note);
                if html.contains("<table") {
                    let class = doc.get_node(self.recs[i].block).and_then(|n| n.attr(local_name!("class"))).unwrap_or("").to_string();
                    let class = class.split_whitespace().filter(|c| !c.starts_with("mg-") && *c != "mg").collect::<Vec<_>>().join(" ");
                    let html = html.replacen("<table>", &format!("<table class=\"{}\">", html_escape(&class)), 1);
                    doc.mutate().set_inner_html(body, &html);
                } else {
                    // words about the table: the table stays, and the words are a note
                    doc.mutate().set_inner_html(body, &html);
                    doc.mutate().set_attribute(el, QualName::new(None, ns!(), local_name!("class")), "mg mg-note");
                    self.recs[i].tag = "note".into();
                    self.recs[i].edit.tag = "note".into();
                }
                !norm(&strip_tags(&html)).is_empty()
            }
            "rewrite" => {
                let Some(body) = body else { return false };
                let html = clean(strip_outer_p(&content), Profile::Note);
                doc.mutate().set_inner_html(body, &html);
                !norm(&strip_tags(&html)).is_empty()
            }
            "draw" => {
                let Some(body) = body else { return false };
                let at = content.find("<svg").unwrap_or(0);
                let svg = clean(&content[at..], Profile::Svg);
                if !svg.starts_with("<svg") {
                    return false;
                }
                let svg = fix_svg_size(&svgfix::rewrite(&svg, colors));
                doc.mutate().set_inner_html(body, &svg);
                true
            }
            "run" => {
                let Some(body) = body else { return false };
                doc.mutate().set_inner_html(body, &html_escape(&content));
                !content.is_empty()
            }
            "scene" => {
                let Some(body) = body else { return false };
                doc.mutate().set_inner_html(body, "<p>An animated explainer. Scenes play in Margin's web view.</p>");
                true
            }
            "gloss" => self.gloss(doc, i),
            _ => false,
        }
    }

    /// gloss() - wrap the phrase in the version of the block that shows, else in the block
    /// (web: #wrapPhrase(#visibleEl(blk)) || #wrapPhrase(blk.el)).
    fn gloss(&mut self, doc: &mut BaseDocument, i: usize) -> bool {
        let e = &self.recs[i].edit;
        let phrase = norm(&e.phrase);
        let meaning = norm(&strip_tags(&e.content));
        if phrase.is_empty() || meaning.is_empty() {
            return false;
        }
        let block = self.recs[i].block;
        let shown = self.visible_el(doc, block);
        let hit = [shown, block].into_iter().filter_map(|root| find_phrase(doc, root, &phrase)).next();
        let Some((t, a, len, content)) = hit else { return false };
        let (id, tm, open) = (e.id.clone(), e.t, self.recs[i].peek);
        let mut m = doc.mutate();
        m.set_node_text(t, &content[..a]);
        let mut attrs = vec![attr("class", "mg mg-gloss"), attr("data-edit", &id), attr("data-t", &format!("{}", tm as u64)), attr("data-def", &meaning)];
        // a new gloss shows its meaning; a stored one waits closed
        if open {
            attrs.push(attr("data-open", ""));
        }
        let span = m.create_element(QualName::new(None, ns!(html), local_name!("span")), attrs);
        let w = m.create_text_node(&content[a..a + len]);
        m.append_children(span, &[w]);
        let def = m.create_element(QualName::new(None, ns!(html), local_name!("span")), vec![attr("class", "mg mg-def"), attr("data-for", &id)]);
        let dt = m.create_text_node(&format!(" ({meaning})"));
        m.append_children(def, &[dt]);
        let rest = m.create_text_node(&content[a + len..]);
        m.insert_nodes_after(t, &[span, def, rest]);
        drop(m);
        self.recs[i].el = Some(span);
        self.recs[i].def = Some(def);
        true
    }

    /// winners() - block -> index of the rewrite that shows (web/doc.js refreshFilter()): of
    /// the finished rewrites not hidden, the one with the highest max(t, pick), the later one
    /// on a tie; none when the reader went back to the author's text after it (undone).
    fn winners(&self) -> HashMap<NodeId, usize> {
        let mut win: HashMap<NodeId, usize> = HashMap::new();
        let mut author: HashMap<NodeId, f64> = HashMap::new();
        let rank = |r: &Rec| r.edit.t.max(r.edit.pick);
        for (i, r) in self.recs.iter().enumerate() {
            if r.tag == "rewrite" && r.el.is_some() && !r.writing && !self.hidden(r) {
                match win.get(&r.block) {
                    Some(&w) if rank(&self.recs[w]) > rank(r) => {}
                    _ => {
                        win.insert(r.block, i);
                    }
                }
            }
            if r.edit.undone > 0.0 {
                let a = author.entry(r.block).or_insert(0.0);
                *a = a.max(r.edit.undone);
            }
        }
        for (b, at) in author {
            if win.get(&b).is_some_and(|&w| at > rank(&self.recs[w])) {
                win.remove(&b);
            }
        }
        win
    }

    fn hidden(&self, r: &Rec) -> bool {
        !self.shown && !r.peek
    }

    /// visible_el() - the element that stands for block @block now: its rewrite that shows, else
    /// the block itself.
    pub fn visible_el(&self, _doc: &BaseDocument, block: NodeId) -> NodeId {
        self.winners().get(&block).and_then(|&i| self.recs[i].el).unwrap_or(block)
    }

    /// shown_versions() - block -> the element of its rewrite that shows.
    pub fn shown_versions(&self) -> HashMap<NodeId, NodeId> {
        self.winners().into_iter().filter_map(|(b, i)| Some((b, self.recs[i].el?))).collect()
    }

    /// refresh() - bring every element in line with the state: hidden or not, the version of
    /// each passage that shows, notes of list items inside the item's rewrite.
    pub fn refresh(&mut self, doc: &mut BaseDocument) {
        let win = self.winners();
        for (i, r) in self.recs.iter().enumerate() {
            let Some(el) = r.el else { continue };
            let off = self.hidden(r) || (r.tag == "rewrite" && !r.writing && win.get(&r.block) != Some(&i));
            if off { add_class(doc, el, "mg-off") } else { remove_class(doc, el, "mg-off") }
        }
        let blocks: HashSet<NodeId> = self.recs.iter().filter(|r| r.tag == "rewrite").map(|r| r.block).collect();
        for b in blocks {
            if win.contains_key(&b) { add_class(doc, b, "mg-replaced") } else { remove_class(doc, b, "mg-replaced") }
        }
        // #rehome(): the block edits of a list item stand inside the version that shows
        for r in &self.recs {
            let Some(el) = r.el else { continue };
            if r.tag == "rewrite" || r.def.is_some() || !is_block_edit(doc, el) {
                continue;
            }
            let item = doc.get_node(r.block).and_then(|n| n.element_data()).is_some_and(|d| matches!(&*d.name.local, "li" | "dd"));
            if !item {
                continue;
            }
            let home = win.get(&r.block).and_then(|&i| self.recs[i].el).unwrap_or(r.block);
            let Some(from) = doc.get_node(el).and_then(|n| n.parent) else { continue };
            if from != home && (from == r.block || has_class(doc, from, "mg-rewrite")) {
                let later = doc.get_node(home).map(|n| n.children.iter().copied().find(|&c| c != el && is_block_edit(doc, c) && data_t(doc, c) > r.edit.t)).unwrap_or(None);
                let mut m = doc.mutate();
                match later {
                    Some(n) => m.insert_nodes_before(n, &[el]),
                    None => m.append_children(home, &[el]),
                }
            }
        }
    }

    /// set_shown() - show or hide every edit (key h). Return: whether anything changed. Edits
    /// brought into view while hidden are hidden too from now on.
    pub fn set_shown(&mut self, doc: &mut BaseDocument, shown: bool) -> bool {
        let was = self.shown;
        self.shown = shown;
        for r in self.recs.iter_mut() {
            r.peek = false;
        }
        if was == shown || self.recs.is_empty() {
            return false;
        }
        self.refresh(doc);
        true
    }

    /// edit_at() - the edit under the mark (web/doc.js editAtFocus()): @clicked when it shows,
    /// else the newest edit that shows on block @block_id, or one still being written there.
    pub fn edit_at(&self, block_id: &str, clicked: Option<&str>) -> Option<String> {
        let win = self.winners();
        let shown = |i: usize, r: &Rec| r.el.is_some() && !self.hidden(r) && (r.tag != "rewrite" || r.writing || win.get(&r.block) == Some(&i));
        if let Some(c) = clicked {
            if let Some(i) = self.recs.iter().position(|r| r.edit.id == c) {
                if shown(i, &self.recs[i]) {
                    return Some(c.to_string());
                }
            }
        }
        let mut best: Option<&Rec> = None;
        for (i, r) in self.recs.iter().enumerate() {
            if r.block_id == block_id && (r.writing || shown(i, r)) && best.is_none_or(|b| r.edit.t >= b.edit.t) {
                best = Some(r);
            }
        }
        best.map(|r| r.edit.id.clone())
    }

    /// edit_block() - the block an edit belongs to.
    pub fn edit_block(&self, id: &str) -> Option<String> {
        self.recs.iter().find(|r| r.edit.id == id).map(|r| r.block_id.clone())
    }

    /// near() - the edits Claude is told about with a question: those anchored on @ids, of a
    /// passage's versions only the one that shows, oldest first.
    pub fn near(&self, ids: &HashSet<&str>) -> Vec<Value> {
        let win = self.winners();
        let mut out: Vec<&Rec> = self.recs.iter().enumerate().filter(|(i, r)| !r.writing && !(r.tag == "rewrite" && win.get(&r.block) != Some(i))).map(|(_, r)| r).filter(|r| r.edit.block.as_deref().is_some_and(|b| ids.contains(b))).collect();
        out.sort_by(|a, b| a.edit.t.partial_cmp(&b.edit.t).unwrap_or(std::cmp::Ordering::Equal));
        out.iter().map(|r| r.edit.to_json()).collect()
    }

    /// versions() - the states of the passage @block_id, oldest first: the author's text, then
    /// each finished rewrite, also one that is hidden (web/doc.js versions()).
    pub fn versions(&self, doc: &BaseDocument, tagger: &Tagger, block_id: &str) -> Vec<Version> {
        let Some(b) = tagger.blocks.iter().find(|b| b.id == block_id) else { return vec![] };
        let win = self.winners();
        let shown = win.get(&b.node).copied();
        let mut recs: Vec<(usize, &Rec)> = self.recs.iter().enumerate().filter(|(_, r)| r.block == b.node && r.tag == "rewrite" && r.el.is_some() && !r.writing).collect();
        recs.sort_by(|a, b| a.1.edit.t.partial_cmp(&b.1.edit.t).unwrap_or(std::cmp::Ordering::Equal));
        let mut out = vec![Version { id: String::new(), t: 0.0, question: String::new(), now: shown.is_none(), text: b.text.clone() }];
        for (i, r) in recs {
            let text = r.body.and_then(|n| doc.get_node(n)).map(|n| norm(&n.text_content())).unwrap_or_default();
            out.push(Version { id: r.edit.id.clone(), t: r.edit.t, question: r.edit.question.clone(), now: shown == Some(i), text });
        }
        out
    }

    /// choose() - make one version of passage @block_id the one that shows: @version, an edit
    /// id, or "" for the author's text. The newest choice or rewrite wins, so a rewrite asked
    /// for later shows by itself (web/doc.js choose()). Return: [(edit id, fields to store)].
    pub fn choose(&mut self, doc: &mut BaseDocument, block_id: &str, version: &str) -> Vec<(String, Value)> {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
        let idx: Vec<usize> = self.recs.iter().enumerate().filter(|(_, r)| r.block_id == block_id && r.tag == "rewrite").map(|(i, _)| i).collect();
        let at = idx.iter().map(|&i| self.recs[i].edit.t.max(self.recs[i].edit.pick).max(self.recs[i].edit.undone) + 1.0).fold(now, f64::max).floor();
        let mut out = vec![];
        for &i in &idx {
            let r = &mut self.recs[i];
            if version.is_empty() {
                r.edit.undone = at;
                out.push((r.edit.id.clone(), json!({ "undone": at as u64 })));
            } else if r.edit.id == version {
                r.edit.pick = at;
                r.peek = true;
                out.push((r.edit.id.clone(), json!({ "pick": at as u64 })));
            }
        }
        if !out.is_empty() {
            self.refresh(doc);
        }
        out
    }

    /// ids() - the ids of every edit known here.
    pub fn ids(&self) -> HashSet<String> {
        self.recs.iter().map(|r| r.edit.id.clone()).chain(self.pending.iter().map(|(e, _)| e.id.clone())).collect()
    }

    /// keep_only() - take out the finished edits whose ids are not in @keep (removed elsewhere).
    /// Return: their blocks.
    pub fn keep_only(&mut self, doc: &mut BaseDocument, keep: &HashSet<String>) -> Vec<NodeId> {
        self.pending.retain(|(e, _)| keep.contains(&e.id));
        let mut out = vec![];
        while let Some(i) = self.recs.iter().position(|r| !r.writing && !keep.contains(&r.edit.id)) {
            out.push(self.recs[i].block);
            self.drop_rec(doc, i);
        }
        if !out.is_empty() {
            self.refresh(doc);
        }
        out
    }

    /// version_blocks() - the blocks that have rewrites, in order of placement.
    pub fn version_blocks(&self) -> Vec<NodeId> {
        let mut out: Vec<NodeId> = vec![];
        for r in self.recs.iter().filter(|r| r.tag == "rewrite") {
            if !out.contains(&r.block) {
                out.push(r.block);
            }
        }
        out
    }
}

/// resolve() - where edit @e goes: (block index, before it, its own block). Without @last only
/// its own block is looked for (the page is still arriving).
fn resolve(e: &Edit, tagger: &Tagger, by_id: &HashMap<&str, usize>, last: bool) -> Option<(usize, bool, bool)> {
    if let Some(&i) = e.block.as_deref().and_then(|b| by_id.get(b)) {
        return Some((i, false, true));
    }
    if !last {
        return None;
    }
    e.prev
        .as_deref()
        .and_then(|b| by_id.get(b))
        .map(|&i| (i, false, false))
        .or_else(|| e.next.as_deref().and_then(|b| by_id.get(b)).map(|&i| (i, true, false)))
        .or_else(|| {
            let sec = e.section.as_deref().unwrap_or("");
            tagger.blocks.iter().rposition(|b| b.section == sec).or(tagger.blocks.len().checked_sub(1)).map(|i| (i, false, false))
        })
}

/// insert_after() - put block edit @el, written at @t, after @block (web/doc.js #insertAfter()).
/// In a list item or definition it goes inside @home (the item, or its rewrite that shows),
/// so that the list keeps its shape; an edit brought back takes its old place among the others.
fn insert_after(doc: &mut BaseDocument, el: NodeId, block: NodeId, home: NodeId, before: bool, t: f64) {
    if before {
        doc.mutate().insert_nodes_before(block, &[el]);
        return;
    }
    let item = doc.get_node(block).and_then(|n| n.element_data()).is_some_and(|d| matches!(&*d.name.local, "li" | "dd"));
    if item {
        let later = doc.get_node(home).and_then(|n| n.children.iter().copied().find(|&c| is_block_edit(doc, c) && data_t(doc, c) > t));
        let mut m = doc.mutate();
        match later {
            Some(n) => m.insert_nodes_before(n, &[el]),
            None => m.append_children(home, &[el]),
        }
        return;
    }
    let mut r = block;
    while let Some(n) = next_element(doc, r).filter(|&n| has_class(doc, n, "mg-rewrite")) {
        r = n;
    }
    while let Some(n) = next_element(doc, r).filter(|&n| has_class(doc, n, "mg") && data_t(doc, n) <= t) {
        r = n;
    }
    doc.mutate().insert_nodes_after(r, &[el]);
}

fn attr(name: &str, value: &str) -> blitz_dom::Attribute {
    blitz_dom::Attribute { name: QualName::new(None, ns!(), name.into()), value: value.to_string() }
}

fn has_class(doc: &BaseDocument, id: NodeId, c: &str) -> bool {
    doc.get_node(id).and_then(|n| n.element_data()).is_some_and(|e| e.classes.iter().any(|x| AsRef::<str>::as_ref(x) == c))
}

fn is_block_edit(doc: &BaseDocument, id: NodeId) -> bool {
    BLOCK_EDIT.iter().any(|c| has_class(doc, id, c))
}

fn data_t(doc: &BaseDocument, id: NodeId) -> f64 {
    doc.get_node(id).and_then(|n| n.attr("data-t".into())).and_then(|v| v.parse().ok()).unwrap_or(0.0)
}

fn next_element(doc: &BaseDocument, id: NodeId) -> Option<NodeId> {
    let p = doc.get_node(doc.get_node(id)?.parent?)?;
    let i = p.children.iter().position(|&c| c == id)?;
    p.children[i + 1..].iter().copied().find(|&c| doc.get_node(c).is_some_and(|n| n.is_element()))
}

fn find_class(doc: &BaseDocument, root: NodeId, c: &str) -> Option<NodeId> {
    let mut stack = vec![root];
    while let Some(id) = stack.pop() {
        if id != root && has_class(doc, id, c) {
            return Some(id);
        }
        if let Some(n) = doc.get_node(id) {
            stack.extend(n.children.iter().rev().copied());
        }
    }
    None
}

fn is_inside(doc: &BaseDocument, mut n: NodeId, anc: NodeId) -> bool {
    loop {
        if n == anc {
            return true;
        }
        match doc.get_node(n).and_then(|x| x.parent) {
            Some(p) => n = p,
            None => return false,
        }
    }
}

/// merge_texts() - join neighbouring text nodes under @parent (Node.normalize()), so that a
/// phrase split by a gloss that went is found whole again.
fn merge_texts(doc: &mut BaseDocument, parent: NodeId) {
    let kids: Vec<NodeId> = doc.get_node(parent).map(|n| n.children.iter().copied().collect()).unwrap_or_default();
    let mut run: Vec<NodeId> = vec![];
    let mut runs: Vec<Vec<NodeId>> = vec![];
    for k in kids {
        if doc.get_node(k).is_some_and(|n| n.is_text_node()) {
            run.push(k);
        } else if !run.is_empty() {
            runs.push(std::mem::take(&mut run));
        }
    }
    if !run.is_empty() {
        runs.push(run);
    }
    for r in runs.into_iter().filter(|r| r.len() > 1) {
        let text: String = r.iter().filter_map(|&k| match doc.get_node(k).map(|n| &n.data) {
            Some(NodeData::Text(t)) => Some(t.content.to_string()),
            _ => None,
        }).collect();
        let mut m = doc.mutate();
        m.set_node_text(r[0], &text);
        for &k in &r[1..] {
            m.remove_and_drop_node(k);
        }
    }
}

/// find_phrase() - the first text node under @root that holds @phrase, exactly, else without
/// regard to case. Return: (node, byte start, byte length, the node's text).
fn find_phrase(doc: &BaseDocument, root: NodeId, phrase: &str) -> Option<(NodeId, usize, usize, String)> {
    let mut texts = vec![];
    let mut stack = vec![root];
    while let Some(id) = stack.pop() {
        let Some(n) = doc.get_node(id) else { continue };
        match &n.data {
            NodeData::Text(_) => texts.push(id),
            NodeData::Element(e) => {
                let cls = |c: &str| e.classes.iter().any(|x| AsRef::<str>::as_ref(x) == c);
                if cls("mg-gloss") || cls("mg-def") || cls("mg-by") || matches!(e.name.local.as_ref(), "button" | "script" | "style") {
                    continue;
                }
                stack.extend(n.children.iter().rev().copied());
            }
            _ => {}
        }
    }
    for exact in [true, false] {
        for &t in &texts {
            let Some(NodeData::Text(td)) = doc.get_node(t).map(|n| &n.data) else { continue };
            let found = if exact { td.content.find(phrase).map(|i| (i, i + phrase.len())) } else { crate::fold::find_first(&td.content, phrase) };
            if let Some((a, b)) = found {
                return Some((t, a, b - a, td.content.to_string()));
            }
        }
    }
    None
}

pub fn add_class(doc: &mut BaseDocument, id: NodeId, c: &str) {
    let cur = doc.get_node(id).and_then(|n| n.attr(local_name!("class"))).unwrap_or("").to_string();
    if cur.split_whitespace().any(|x| x == c) {
        return;
    }
    let v = if cur.trim().is_empty() { c.to_string() } else { format!("{} {c}", cur.trim()) };
    doc.mutate().set_attribute(id, QualName::new(None, ns!(), local_name!("class")), &v);
}

pub fn remove_class(doc: &mut BaseDocument, id: NodeId, c: &str) {
    let cur = doc.get_node(id).and_then(|n| n.attr(local_name!("class"))).unwrap_or("").to_string();
    if !cur.split_whitespace().any(|x| x == c) {
        return;
    }
    let v = cur.split_whitespace().filter(|x| *x != c).collect::<Vec<_>>().join(" ");
    doc.mutate().set_attribute(id, QualName::new(None, ns!(), local_name!("class")), &v);
}

pub fn strip_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut inside = false;
    for c in s.chars() {
        match c {
            '<' => inside = true,
            '>' if inside => inside = false,
            _ if !inside => out.push(c),
            _ => {}
        }
    }
    out
}

/// content.replace(/^<p>([\s\S]*)<\/p>$/i, '$1')
///
/// Compared as bytes: both ends are ASCII when they match, so the cut is then on character
/// boundaries; content that starts or ends with a multi-byte character is left as it is.
fn strip_outer_p(c: &str) -> &str {
    let b = c.as_bytes();
    let l = b.len();
    if l >= 7 && b[..3].eq_ignore_ascii_case(b"<p>") && b[l - 4..].eq_ignore_ascii_case(b"</p>") { &c[3..l - 4] } else { c }
}

/// fix_svg_size() - viewBox from width and height when missing; width and height dropped,
/// so the drawing scales with the column (web/doc.js #finish(), draw).
fn fix_svg_size(svg: &str) -> String {
    let end = svg.find('>').unwrap_or(svg.len());
    let open = &svg[..end];
    let get = |name: &str| -> Option<String> {
        let k = format!(" {name}=\"");
        let a = open.find(&k)? + k.len();
        let b = a + open[a..].find('"')?;
        Some(open[a..b].to_string())
    };
    let mut tag = open.to_string();
    if get("viewBox").is_none() {
        if let Some(w) = get("width").and_then(|w| w.trim_end_matches("px").parse::<f32>().ok()) {
            let h = get("height").and_then(|h| h.trim_end_matches("px").parse::<f32>().ok()).unwrap_or(300.0);
            tag.push_str(&format!(" viewBox=\"0 0 {w} {h}\""));
        }
    }
    for name in ["width", "height"] {
        if let Some(v) = get(name) {
            tag = tag.replacen(&format!(" {name}=\"{v}\""), "", 1);
        }
    }
    tag.push_str(" role=\"img\"");
    format!("{tag}{}", &svg[end..])
}

/// byline() - "Claude · 10:47" (today), "Claude · 19 Dec" (this year), "Claude · 19 Dec 2025";
/// "Claude rewrote" and "Claude asks" for those kinds (web/lib/mark.js byline()).
pub fn byline(tag: &str, t: f64) -> String {
    let who = match tag {
        "rewrite" => "Claude rewrote",
        "ask" => "Claude asks",
        _ => "Claude",
    };
    format!("{who} · {}", stamp(t, now_ms()))
}

pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

fn local(t_ms: f64) -> libc::tm {
    let secs = (t_ms / 1000.0) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&secs, &mut tm) };
    tm
}

pub fn stamp(t: f64, now: f64) -> String {
    const MON: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let (d, n) = (local(t), local(now));
    if d.tm_year == n.tm_year && d.tm_yday == n.tm_yday {
        format!("{:02}:{:02}", d.tm_hour, d.tm_min)
    } else if d.tm_year == n.tm_year {
        format!("{} {}", d.tm_mday, MON[d.tm_mon as usize % 12])
    } else {
        format!("{} {} {}", d.tm_mday, MON[d.tm_mon as usize % 12], d.tm_year + 1900)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removed_edits_are_left_out_and_order_is_by_time() {
        let e = Edits::parse(r#"[{"id":"b","t":2,"tag":"note","anchor":{"block":"bx"},"content":"later"},{"id":"a","t":1,"tag":"note","anchor":{"block":"bx"},"content":"first"},{"id":"c","t":0,"tag":"note","removed":true,"content":"gone"}]"#).unwrap();
        assert_eq!(e.total(), 2);
        assert_eq!(e.pending[0].0.id, "a");
    }

    #[test]
    fn svg_size_becomes_viewbox() {
        assert_eq!(fix_svg_size(r#"<svg xmlns="x" width="200" height="100"><g></g></svg>"#), r#"<svg xmlns="x" viewBox="0 0 200 100" role="img"><g></g></svg>"#);
    }

    #[test]
    fn content_is_html_as_the_web_reader_decides() {
        // /<\w+[\s>]/
        assert!(!has_tags("for i<n, compute the sum of all terms, then stop"));
        // as in JavaScript: "<y " opens a tag, so this is markup (and DOMPurify keeps "x")
        assert!(has_tags("x<y holds"));
        assert!(!has_tags("a < b and 3<4"));
        assert!(has_tags("<p>a</p>"));
        assert!(has_tags("see <b class=x>this</b>"));
        assert!(has_tags("x<y\u{a0}z"));
        assert!(has_tags("<br>"));
        assert!(!has_tags("<"));
        assert!(!has_tags("<a"));
    }

    #[test]
    fn partial_tags_are_cut_while_streaming() {
        assert_eq!(drop_partial_tag("<p>one <b>tw"), "<p>one <b>tw");
        assert_eq!(drop_partial_tag("<p>one </"), "<p>one ");
        assert_eq!(drop_partial_tag("<p>a &am"), "<p>a ");
        assert_eq!(drop_partial_tag("<p>a &amp; b"), "<p>a &amp; b");
    }

    #[test]
    fn records_round_trip() {
        let v = json!({"id":"e1","t":5,"turn":"t1","tag":"note","anchor":{"block":"b1"},"attrs":{},"content":"x","question":"q","source":"typed","live":true});
        let mut e = Edit::from_json(&v).unwrap();
        e.content = "y".into();
        e.pick = 9.0;
        let out = e.to_json();
        assert_eq!(out["content"], "y");
        assert_eq!(out["pick"], 9);
        assert_eq!(out["turn"], "t1");
        assert!(out.get("live").is_none());
    }

    #[test]
    fn outer_paragraph_is_unwrapped() {
        assert_eq!(strip_outer_p("<p>a <b>b</b></p>"), "a <b>b</b>");
        assert_eq!(strip_outer_p("<p>a</p><p>b</p>"), "a</p><p>b");
        // multi-byte characters at either end (each would have cut a character in two)
        for c in ["ΩΩ is how a rewrite may start", "Σᵢ wᵢ xᵢ", "Привет, мир", "…and so on…", "ends with σ…", "σσσσσσσ", "<P>Ωmega</P>"] {
            let want = if c.starts_with("<P>") { "Ωmega" } else { c };
            assert_eq!(strip_outer_p(c), want);
        }
        assert_eq!(strip_outer_p("<p>Ωσ</p>"), "Ωσ");
    }
}
