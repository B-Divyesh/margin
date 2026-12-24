//! edits.rs - Claude's stored edits, shown read-only in the document.
//!
//! The file is the web reader's edits.json (src/store.rs): an array of
//! {id, t, tag, anchor: {block, prev, next, section}, attrs, content, question, removed}.
//! Each edit that is not removed becomes DOM in the Blitz document, built as web/doc.js
//! begin()/#finish() builds it, with the same classes, so Margin's style sheet (mg_style.css)
//! draws it the same way:
//!
//!     note, ask   <aside class="mg mg-note">   label, sanitised HTML
//!     rewrite     a copy of the block          label, sanitised HTML; the block is hidden
//!     gloss       the phrase in a span.mg-gloss, the meaning in span.mg-def after it
//!     draw        <figure class="mg mg-draw">  sanitised SVG, colours resolved
//!     run         <div class="mg mg-run">      the command as text
//!     scene       <div class="mg mg-scene">    a placeholder: scenes need the web reader
//!
//! An edit is placed as soon as its own block is in the document; one whose block is gone is
//! placed by its neighbours or its section once the whole page is in (web/doc.js #resolve()).
use crate::blocks::{Tagger, norm};
use crate::sanitize::{Profile, clean};
use crate::source::html_escape;
use crate::svgfix;
use blitz_dom::{BaseDocument, NodeData, NodeId, QualName, local_name, ns};
use serde_json::Value;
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
}

#[derive(Default)]
pub struct Edits {
    pending: Vec<Edit>,
    /// edit id -> its element (gloss: the span around the phrase).
    pub placed: HashMap<String, NodeId>,
    /// blocks hidden by a rewrite.
    replaced: HashSet<NodeId>,
    tail: HashMap<NodeId, NodeId>,
    tail_rewrite: HashMap<NodeId, NodeId>,
    pub shown: bool,
    pub total: usize,
}

fn s(v: &Value) -> Option<String> {
    v.as_str().filter(|x| !x.is_empty()).map(str::to_string)
}

impl Edits {
    /// load() - the edits of @path that are not removed, oldest first.
    pub fn load(path: &Path) -> Result<Edits, String> {
        let raw = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        Self::parse(&raw)
    }

    pub fn parse(raw: &str) -> Result<Edits, String> {
        let v: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
        let mut out = vec![];
        for e in v.as_array().ok_or("edits.json is not an array")? {
            if e["removed"] == true {
                continue;
            }
            let Some(tag) = s(&e["tag"]) else { continue };
            out.push(Edit {
                id: s(&e["id"]).unwrap_or_default(),
                t: e["t"].as_f64().unwrap_or(0.0),
                tag,
                block: s(&e["anchor"]["block"]),
                prev: s(&e["anchor"]["prev"]),
                next: s(&e["anchor"]["next"]),
                section: s(&e["anchor"]["section"]),
                phrase: s(&e["attrs"]["phrase"]).unwrap_or_default(),
                content: e["content"].as_str().unwrap_or("").to_string(),
            });
        }
        out.sort_by(|a, b| a.t.partial_cmp(&b.t).unwrap_or(std::cmp::Ordering::Equal));
        let total = out.len();
        Ok(Edits { pending: out, shown: true, total, ..Default::default() })
    }

    /// svg_values() - colour values in drawings that need resolving (svgfix.rs).
    pub fn svg_values(&self, out: &mut std::collections::BTreeSet<String>) {
        for e in self.pending.iter().filter(|e| e.tag == "draw") {
            svgfix::values(&e.content, out);
        }
    }

    /// apply() - place the pending edits whose block is among the blocks of @tagger; with
    /// @last, place the rest by their neighbours. Return: whether the document changed.
    pub fn apply(&mut self, doc: &mut BaseDocument, tagger: &Tagger, _new: std::ops::Range<usize>, last: bool, colors: &HashMap<String, String>) -> bool {
        if self.pending.is_empty() {
            return false;
        }
        let by_id: HashMap<&str, usize> = tagger.blocks.iter().enumerate().map(|(i, b)| (b.id.as_str(), i)).collect();
        let mut changed = false;
        let pending = std::mem::take(&mut self.pending);
        for e in pending {
            let exact = e.block.as_deref().and_then(|b| by_id.get(b)).copied();
            let place = match exact {
                Some(i) => Some((i, false)),
                None if last => e
                    .prev
                    .as_deref()
                    .and_then(|b| by_id.get(b))
                    .map(|&i| (i, false))
                    .or_else(|| e.next.as_deref().and_then(|b| by_id.get(b)).map(|&i| (i, true)))
                    .or_else(|| {
                        let sec = e.section.as_deref().unwrap_or("");
                        tagger.blocks.iter().rposition(|b| b.section == sec).or(tagger.blocks.len().checked_sub(1)).map(|i| (i, false))
                    }),
                None => {
                    self.pending.push(e);
                    continue;
                }
            };
            let Some((bi, before)) = place else { continue };
            let block = &tagger.blocks[bi];
            if self.place(doc, &e, block.node, &block.tag, exact.is_some(), before, colors) {
                changed = true;
            }
        }
        changed
    }

    #[allow(clippy::too_many_arguments)]
    fn place(&mut self, doc: &mut BaseDocument, e: &Edit, node: NodeId, block_tag: &str, exact: bool, before: bool, colors: &HashMap<String, String>) -> bool {
        let content = e.content.trim();
        let by = byline(&e.tag, e.t);
        let attrs = format!("data-edit=\"{}\" data-t=\"{}\" tabindex=\"-1\"", html_escape(&e.id), e.t as u64);
        let el_name = doc.get_node(node).and_then(|n| n.element_data()).map(|d| d.name.local.to_string()).unwrap_or_default();
        let table = el_name == "table";
        let textual = matches!(el_name.as_str(), "p" | "li" | "dd" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "blockquote" | "summary");
        let tag = if e.tag == "rewrite" && !(exact && (table || textual)) { "note" } else { e.tag.as_str() };
        let has_tags = |c: &str| {
            let b = c.as_bytes();
            (0..b.len().saturating_sub(1)).any(|i| b[i] == b'<' && b[i + 1].is_ascii_alphabetic())
        };
        let html = match tag {
            "note" | "ask" => {
                let body = clean(&if has_tags(content) { content.to_string() } else { format!("<p>{}</p>", html_escape(content)) }, Profile::Note);
                if norm(&strip_tags(&body)).is_empty() {
                    return false;
                }
                let cls = if tag == "ask" { "mg mg-note mg-ask" } else { "mg mg-note" };
                format!("<aside class=\"{cls}\" role=\"note\" {attrs}><span class=\"mg-by\">{by}</span><div class=\"mg-body\">{body}</div></aside>")
            }
            "rewrite" if table => {
                let body = clean(&if has_tags(content) { content.to_string() } else { format!("<p>{}</p>", html_escape(content)) }, Profile::Note);
                let class = doc.get_node(node).and_then(|n| n.attr(local_name!("class"))).unwrap_or("").to_string();
                let body = body.replacen("<table>", &format!("<table class=\"{}\">", html_escape(&class)), 1);
                format!("<div class=\"mg mg-rewrite\" {attrs}><span class=\"mg-by\">{by}</span><div class=\"mg-body\">{body}</div></div>")
            }
            "rewrite" => {
                let inner = strip_outer_p(content);
                let body = clean(inner, Profile::Note);
                if norm(&strip_tags(&body)).is_empty() {
                    return false;
                }
                let class = doc.get_node(node).and_then(|n| n.attr(local_name!("class"))).unwrap_or("").to_string();
                let class = class.split_whitespace().filter(|c| !c.starts_with("mg-")).collect::<Vec<_>>().join(" ");
                format!("<{el_name} class=\"{} mg mg-rewrite\" {attrs}><span class=\"mg-by\">{by}</span><span class=\"mg-body\">{body}</span></{el_name}>", html_escape(&class))
            }
            "draw" => {
                let at = content.find("<svg").unwrap_or(0);
                let svg = clean(&content[at..], Profile::Svg);
                if !svg.starts_with("<svg") {
                    return false;
                }
                let svg = fix_svg_size(&svgfix::rewrite(&svg, colors));
                format!("<figure class=\"mg mg-draw\" role=\"note\" {attrs}><span class=\"mg-by\">{by}</span><div class=\"mg-body\">{svg}</div></figure>")
            }
            "run" => {
                if content.is_empty() {
                    return false;
                }
                format!("<div class=\"mg mg-run\" role=\"note\" {attrs}><span class=\"mg-by\">{by}</span><code class=\"mg-body\">{}</code></div>", html_escape(content))
            }
            "scene" => format!("<div class=\"mg mg-scene\" role=\"note\" {attrs}><span class=\"mg-by\">{by}</span><div class=\"mg-body\"><p>An animated explainer. Scenes play in Margin's web view.</p></div></div>"),
            "gloss" => return self.gloss(doc, e, node),
            _ => return false,
        };
        let _ = block_tag;
        // build the nodes in a detached element, then move them into place
        let mut m = doc.mutate();
        let tmp = m.create_element(QualName::new(None, ns!(html), local_name!("div")), vec![]);
        m.set_inner_html(tmp, &html);
        let kids: Vec<NodeId> = m.child_ids(tmp).iter().copied().collect();
        let Some(&el) = kids.first() else { return false };
        if before {
            m.insert_nodes_before(node, &[el]);
        } else if tag == "rewrite" {
            let anchor = self.tail_rewrite.get(&node).copied().unwrap_or(node);
            m.insert_nodes_after(anchor, &[el]);
            if self.tail.get(&node).is_none_or(|&t| t == anchor) {
                self.tail.insert(node, el);
            }
            self.tail_rewrite.insert(node, el);
            self.replaced.insert(node);
        } else if matches!(el_name.as_str(), "li" | "dd") {
            m.append_children(node, &[el]);
        } else {
            let anchor = self.tail.get(&node).copied().unwrap_or(node);
            m.insert_nodes_after(anchor, &[el]);
            self.tail.insert(node, el);
        }
        m.remove_and_drop_node(tmp);
        drop(m);
        if tag == "rewrite" {
            add_class(doc, node, "mg-replaced");
        }
        self.placed.insert(e.id.clone(), el);
        true
    }

    fn gloss(&mut self, doc: &mut BaseDocument, e: &Edit, block: NodeId) -> bool {
        let phrase = norm(&e.phrase);
        let meaning = norm(&strip_tags(&e.content));
        if phrase.is_empty() || meaning.is_empty() {
            return false;
        }
        let mut texts = vec![];
        collect_texts(doc, block, &mut texts);
        let mut hit = None;
        'outer: for exact in [true, false] {
            for &t in &texts {
                let Some(NodeData::Text(td)) = doc.get_node(t).map(|n| &n.data) else { continue };
                let (hay, needle) = if exact { (td.content.to_string(), phrase.clone()) } else { (td.content.to_lowercase(), phrase.to_lowercase()) };
                if hay.len() != td.content.len() {
                    continue;
                }
                if let Some(i) = hay.find(&needle) {
                    hit = Some((t, i, needle.len(), td.content.to_string()));
                    break 'outer;
                }
            }
        }
        let Some((t, i, len, content)) = hit else { return false };
        let mut m = doc.mutate();
        m.set_node_text(t, &content[..i]);
        let span = m.create_element(
            QualName::new(None, ns!(html), local_name!("span")),
            vec![
                attr("class", "mg mg-gloss"),
                attr("data-edit", &e.id),
                attr("data-t", &format!("{}", e.t as u64)),
                attr("data-def", &meaning),
            ],
        );
        let w = m.create_text_node(&content[i..i + len]);
        m.append_children(span, &[w]);
        let def = m.create_element(QualName::new(None, ns!(html), local_name!("span")), vec![attr("class", "mg mg-def"), attr("data-for", &e.id)]);
        let dt = m.create_text_node(&format!(" ({meaning})"));
        m.append_children(def, &[dt]);
        let rest = m.create_text_node(&content[i + len..]);
        m.insert_nodes_after(t, &[span, def, rest]);
        drop(m);
        self.placed.insert(e.id.clone(), span);
        true
    }

    /// set_shown() - show or hide every placed edit (key h). Return: whether anything changed.
    pub fn set_shown(&mut self, doc: &mut BaseDocument, shown: bool) -> bool {
        if self.shown == shown || self.placed.is_empty() {
            self.shown = shown;
            return false;
        }
        self.shown = shown;
        for &el in self.placed.values() {
            if shown { remove_class(doc, el, "mg-off") } else { add_class(doc, el, "mg-off") }
        }
        for &b in &self.replaced {
            if shown { add_class(doc, b, "mg-replaced") } else { remove_class(doc, b, "mg-replaced") }
        }
        true
    }

    pub fn push(&mut self, e: Edit) {
        self.total += 1;
        self.pending.push(e);
    }

    pub fn placed_count(&self) -> usize {
        self.placed.len()
    }
}

fn attr(name: &str, value: &str) -> blitz_dom::Attribute {
    blitz_dom::Attribute { name: QualName::new(None, ns!(), name.into()), value: value.to_string() }
}

fn collect_texts(doc: &BaseDocument, id: NodeId, out: &mut Vec<NodeId>) {
    let Some(n) = doc.get_node(id) else { return };
    match &n.data {
        NodeData::Text(_) => out.push(id),
        NodeData::Element(e) => {
            let cls = |c: &str| e.classes.iter().any(|x| AsRef::<str>::as_ref(x) == c);
            if cls("mg-gloss") || cls("mg-def") || cls("mg-by") || matches!(e.name.local.as_ref(), "button" | "script" | "style") {
                return;
            }
            for &c in n.children.iter() {
                collect_texts(doc, c, out);
            }
        }
        _ => {}
    }
}

fn add_class(doc: &mut BaseDocument, id: NodeId, c: &str) {
    let cur = doc.get_node(id).and_then(|n| n.attr(local_name!("class"))).unwrap_or("").to_string();
    if cur.split_whitespace().any(|x| x == c) {
        return;
    }
    let v = if cur.trim().is_empty() { c.to_string() } else { format!("{} {c}", cur.trim()) };
    doc.mutate().set_attribute(id, QualName::new(None, ns!(), local_name!("class")), &v);
}

fn remove_class(doc: &mut BaseDocument, id: NodeId, c: &str) {
    let cur = doc.get_node(id).and_then(|n| n.attr(local_name!("class"))).unwrap_or("").to_string();
    if !cur.split_whitespace().any(|x| x == c) {
        return;
    }
    let v = cur.split_whitespace().filter(|x| *x != c).collect::<Vec<_>>().join(" ");
    doc.mutate().set_attribute(id, QualName::new(None, ns!(), local_name!("class")), &v);
}

fn strip_tags(s: &str) -> String {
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
fn strip_outer_p(c: &str) -> &str {
    let l = c.len();
    if l >= 7 && c[..3].eq_ignore_ascii_case("<p>") && c[l - 4..].eq_ignore_ascii_case("</p>") { &c[3..l - 4] } else { c }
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

fn now_ms() -> f64 {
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
        assert_eq!(e.total, 2);
        assert_eq!(e.pending[0].id, "a");
    }

    #[test]
    fn svg_size_becomes_viewbox() {
        assert_eq!(fix_svg_size(r#"<svg xmlns="x" width="200" height="100"><g></g></svg>"#), r#"<svg xmlns="x" viewBox="0 0 200 100" role="img"><g></g></svg>"#);
    }

    #[test]
    fn outer_paragraph_is_unwrapped() {
        assert_eq!(strip_outer_p("<p>a <b>b</b></p>"), "a <b>b</b>");
        assert_eq!(strip_outer_p("<p>a</p><p>b</p>"), "a</p><p>b");
    }
}
