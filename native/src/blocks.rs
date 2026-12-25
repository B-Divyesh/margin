//! blocks.rs - the passages of a document and their ids, as the web reader computes them.
//!
//! Port of DocView.tagBlocks() in web/doc.js. A block is a leaf of prose (p, li, dd, h1-h6,
//! blockquote, summary) or an atomic unit (pre, table, figure, svg, math, .code, .eq). Its id is
//!
//!     'b' + base36(FNV-1a-32 over the UTF-16 code units of tag + '|' + norm(text)[..240])
//!
//! with "-2", "-3", ... appended to repeats. Prose is read with textContent; atomic units with
//! innerText, which depends on the computed style (display, visibility, text-transform), so the
//! walk runs on a styled Blitz tree. Edits in edits.json are anchored by these ids: an id that
//! differs by one character orphans every note on that passage.
use blitz_dom::{BaseDocument, Node, NodeData, NodeId};
use std::collections::HashMap;

/// Block - one passage.
#[derive(Clone, Debug)]
pub struct Block {
    pub id: String,
    pub node: NodeId,
    /// "p", "li", ..., or "code", "formula", "table", "figure" for atomic units.
    pub tag: String,
    pub text: String,
    /// "h2 › h3" of the section the block is in.
    pub section: String,
}

/// is_js_space() - the characters JavaScript's \s matches.
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// norm() - s.replace(/\s+/g, ' ').trim(), as in web/doc.js.
pub fn norm(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    for c in s.chars() {
        if is_js_space(c) {
            space = true;
        } else {
            if space && !out.is_empty() {
                out.push(' ');
            }
            space = false;
            out.push(c);
        }
    }
    out
}

/// hash() - FNV-1a-32 over the UTF-16 code units of @s, in base 36, as web/doc.js hash().
#[cfg(test)]
pub fn hash(s: &str) -> String {
    hash_units(s.encode_utf16())
}

fn hash_units(units: impl Iterator<Item = u16>) -> String {
    let mut h: u32 = 2166136261;
    for u in units {
        h ^= u as u32;
        h = h.wrapping_mul(16777619);
    }
    base36(h)
}

fn base36(mut v: u32) -> String {
    if v == 0 {
        return "0".into();
    }
    let mut d = vec![];
    while v > 0 {
        d.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(v % 36) as usize]);
        v /= 36;
    }
    d.reverse();
    String::from_utf8(d).unwrap()
}

/// block_id() - 'b' + hash(tag + '|' + text.slice(0, 240)), without the repeat suffix.
pub fn block_id(tag: &str, text: &str) -> String {
    let units = tag.encode_utf16().chain("|".encode_utf16()).chain(text.encode_utf16().take(240));
    format!("b{}", hash_units(units))
}

// ------------------------------------------------------------------------------ DOM helpers

fn local(n: &Node) -> Option<&str> {
    n.element_data().map(|e| e.name.local.as_ref())
}

fn has_class(n: &Node, c: &str) -> bool {
    n.element_data().is_some_and(|e| e.classes.iter().any(|x| AsRef::<str>::as_ref(x) == c))
}

fn has_attr(n: &Node, a: &str) -> bool {
    n.element_data().is_some_and(|e| e.attrs().iter().any(|x| AsRef::<str>::as_ref(&x.name.local) == a))
}

const TEXTUAL: &[&str] = &["p", "li", "dd", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "summary"];

fn is_skip(n: &Node) -> bool {
    matches!(local(n), Some("nav" | "script" | "style" | "noscript" | "template")) || has_class(n, "mg") || has_attr(n, "hidden")
}
fn is_atomic(n: &Node) -> bool {
    matches!(local(n), Some("pre" | "table" | "figure" | "svg" | "math")) || has_class(n, "code") || has_class(n, "eq")
}
fn is_textual(n: &Node) -> bool {
    local(n).is_some_and(|t| TEXTUAL.contains(&t))
}

fn element_children<'a>(doc: &'a BaseDocument, n: &'a Node) -> impl Iterator<Item = &'a Node> + 'a {
    n.children.iter().filter_map(move |&c| doc.get_node(c)).filter(|c| c.is_element())
}

/// Does any descendant of @n match @pred? (el.querySelector)
fn any_descendant(doc: &BaseDocument, n: &Node, pred: &dyn Fn(&Node) -> bool) -> bool {
    element_children(doc, n).any(|c| pred(c) || any_descendant(doc, c, pred))
}

fn text_content(doc: &BaseDocument, n: &Node) -> String {
    let mut s = String::new();
    write_text(doc, n, &mut s);
    s
}
fn write_text(doc: &BaseDocument, n: &Node, out: &mut String) {
    match &n.data {
        NodeData::Text(t) => out.push_str(&t.content),
        NodeData::Element(_) | NodeData::AnonymousBlock(_) => {
            for &c in n.children.iter() {
                if let Some(c) = doc.get_node(c) {
                    write_text(doc, c, out);
                }
            }
        }
        _ => {}
    }
}

/// SVG children whose text Chromium's innerText includes. Measured with the parity fixture:
/// see test/native-blocks (README section 5).
const SVG_TEXT: &[&str] = &["svg", "g", "text", "tspan", "textPath", "a", "switch"];

/// inner_text() - el.innerText for an element of the styled tree @doc.
///
/// The rendered-text collection steps of the HTML standard, with the required line breaks
/// written as plain newlines: the caller collapses all white space (norm()), so only where
/// white space falls matters, not how much.
pub fn inner_text(doc: &BaseDocument, n: &Node) -> String {
    if !rendered(doc, n) {
        return text_content(doc, n);
    }
    let mut out = String::new();
    collect(doc, n, &mut out, false);
    out
}

/// rendered() - false when @n or an ancestor is display:none (a closed <details> hides its
/// content that way here; Chrome gives "" for it and the web reader then reads textContent).
fn rendered(doc: &BaseDocument, n: &Node) -> bool {
    let mut cur = Some(n);
    while let Some(c) = cur {
        if c.is_element() && display(doc, c).as_deref() == Some("none") {
            return false;
        }
        cur = c.parent.and_then(|p| doc.get_node(p));
    }
    true
}

fn display(doc: &BaseDocument, n: &Node) -> Option<String> {
    n.primary_styles()?;
    Some(doc.resolved_style_value(n.id, "display"))
}

fn collect(doc: &BaseDocument, n: &Node, out: &mut String, in_svg: bool) {
    match &n.data {
        NodeData::Text(t) => {
            let Some(p) = n.parent.and_then(|p| doc.get_node(p)) else { return };
            if p.primary_styles().is_none() || doc.resolved_style_value(p.id, "visibility") != "visible" {
                return;
            }
            // in SVG only the content of <text> is drawn
            if in_svg && !p.element_data().is_some_and(|e| matches!(&*e.name.local, "text" | "tspan" | "textPath" | "a")) {
                return;
            }
            match doc.resolved_style_value(p.id, "text-transform").as_str() {
                "uppercase" => out.push_str(&t.content.to_uppercase()),
                "lowercase" => out.push_str(&t.content.to_lowercase()),
                "capitalize" => out.push_str(&capitalize(&t.content)),
                _ => out.push_str(&t.content),
            }
        }
        NodeData::Element(e) => {
            let tag = e.name.local.as_ref();
            let svg = in_svg || tag == "svg";
            if svg && !SVG_TEXT.contains(&tag) {
                return;
            }
            let Some(d) = display(doc, n) else { return };
            if d == "none" {
                return;
            }
            if tag == "br" {
                out.push('\n');
                return;
            }
            // Chrome draws a textarea's text and a noscript's content (scripting is on there)
            // through no CSS box of theirs: innerText leaves them out
            if !svg && matches!(tag, "textarea" | "noscript" | "template" | "input") {
                return;
            }
            // a select reads as its options, one per line (Chrome, measured: edge.html)
            if !svg && tag == "select" {
                fn options(doc: &BaseDocument, n: &Node, out: &mut String) {
                    for &c in n.children.iter() {
                        let Some(c) = doc.get_node(c) else { continue };
                        match local(c) {
                            Some("option") => {
                                out.push('\n');
                                out.push_str(&text_content(doc, c));
                                out.push('\n');
                            }
                            Some("optgroup") => options(doc, c, out),
                            _ => {}
                        }
                    }
                }
                options(doc, n, out);
                return;
            }
            // Chrome lays out an SVG <text> as a block: innerText puts it on its own line
            let block = (svg && tag == "text")
                || !svg && (tag == "p"
                    || matches!(d.split_whitespace().next().unwrap_or(""), "block" | "flex" | "grid" | "table" | "list-item" | "flow-root" | "table-caption" | "-webkit-box")
                    || d.starts_with("block ")
                    || d.contains("list-item"));
            if block {
                out.push('\n');
            }
            for &c in n.children.iter() {
                if let Some(c) = doc.get_node(c) {
                    collect(doc, c, out, svg);
                }
            }
            match d.as_str() {
                "table-cell" => out.push('\t'),
                "table-row" => out.push('\n'),
                _ => {}
            }
            if block {
                out.push('\n');
            }
        }
        NodeData::AnonymousBlock(_) => {
            for &c in n.children.iter() {
                if let Some(c) = doc.get_node(c) {
                    collect(doc, c, out, in_svg);
                }
            }
        }
        _ => {}
    }
}

/// capitalize() - text-transform: capitalize as Chrome applies it (measured: edge.html):
/// "don't stop-me a.b x_y o’neill" reads "Don't Stop-Me A.B X_y O’neill". An apostrophe
/// between two letters and an underscore do not start a word; other punctuation does.
fn capitalize(s: &str) -> String {
    let cs: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut start = true;
    for (i, &c) in cs.iter().enumerate() {
        if c.is_alphanumeric() {
            if start {
                out.extend(c.to_uppercase());
                start = false;
            } else {
                out.push(c);
            }
            continue;
        }
        let joins = c == '_' || (matches!(c, '\'' | '\u{2019}') && i > 0 && cs[i - 1].is_alphabetic() && cs.get(i + 1).is_some_and(|n| n.is_alphabetic()));
        if !joins {
            start = true;
        }
        out.push(c);
    }
    out
}

// ------------------------------------------------------------------------------ the walk

/// Tagger - tagBlocks(), run over a document that grows at its end.
///
/// Each call of tag() reads the children of the content element it has not read yet, so a
/// page inserted in parts gets the ids and repeat numbers the whole page would get.
#[derive(Default)]
pub struct Tagger {
    seen: HashMap<String, u32>,
    h2: String,
    h3: String,
    /// The last child of the root read so far.
    last: Option<NodeId>,
    pub blocks: Vec<Block>,
}

/// root_of() - main, else article, else body: the element tagBlocks() walks.
pub fn root_of(doc: &BaseDocument) -> Option<NodeId> {
    for sel in ["main", "article", "body"] {
        if let Ok(Some(id)) = doc.query_selector(sel) {
            return Some(id);
        }
    }
    None
}

impl Tagger {
    /// tag() - read the children of @root that arrived since the last call.
    /// Return: the blocks found by this call, as indices into self.blocks.
    pub fn tag(&mut self, doc: &BaseDocument, root: NodeId) -> std::ops::Range<usize> {
        let first = self.blocks.len();
        let Some(r) = doc.get_node(root) else { return first..first };
        let kids: Vec<NodeId> = element_children(doc, r).map(|c| c.id).collect();
        // New parts are appended at the end. Claude's edits may stand after the last child read
        // (class mg); the walk skips them.
        let from = self.last.and_then(|l| kids.iter().position(|&k| k == l)).map(|i| i + 1).unwrap_or(0);
        for &k in &kids[from..] {
            if let Some(n) = doc.get_node(k) {
                self.visit(doc, n);
            }
        }
        if let Some(&l) = kids.last() {
            self.last = Some(l);
        }
        first..self.blocks.len()
    }

    fn add(&mut self, doc: &BaseDocument, n: &Node, tag: &str, raw: String) {
        let _ = doc;
        let text = norm(&raw);
        if text.is_empty() {
            return;
        }
        let mut id = block_id(tag, &text);
        let k = self.seen.entry(id.clone()).or_insert(0);
        *k += 1;
        if *k > 1 {
            id = format!("{id}-{k}");
        }
        let section = [self.h2.as_str(), self.h3.as_str()].iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join(" › ");
        self.blocks.push(Block { id, node: n.id, tag: tag.to_string(), text, section });
    }

    fn visit(&mut self, doc: &BaseDocument, el: &Node) {
        if is_skip(el) {
            return;
        }
        if is_atomic(el) {
            let tag = if local(el) == Some("pre") || has_class(el, "code") {
                "code"
            } else if local(el) == Some("math") || has_class(el, "eq") {
                "formula"
            } else if local(el) == Some("table") {
                "table"
            } else {
                "figure"
            };
            // el.innerText || el.textContent: an SVG element has no innerText.
            let t = if local(el) == Some("svg") || local(el) == Some("math") { text_content(doc, el) } else { inner_text(doc, el) };
            let t = if t.is_empty() { text_content(doc, el) } else { t };
            self.add(doc, el, tag, t);
            return;
        }
        if local(el) == Some("dt") {
            return;
        }
        if is_textual(el) {
            let nested = any_descendant(doc, el, &|c| is_textual(c) || is_atomic(c));
            let own = || -> String {
                let mut s = String::new();
                for &c in el.children.iter() {
                    let Some(c) = doc.get_node(c) else { continue };
                    let keep = c.is_text_node() || (c.is_element() && !(matches!(local(c), Some("ul" | "ol" | "dl")) || is_textual(c) || is_atomic(c)));
                    if keep {
                        write_text(doc, c, &mut s);
                    }
                }
                s
            };
            // own().length counts UTF-16 code units, as JavaScript does: "😀😀" is 4
            if !nested || norm(&own()).encode_utf16().count() >= 3 {
                let tag = local(el).unwrap_or("").to_string();
                if tag == "h2" {
                    self.h2 = norm(&text_content(doc, el));
                    self.h3.clear();
                }
                if tag == "h3" {
                    self.h3 = norm(&text_content(doc, el));
                }
                let dt = if tag == "dd" {
                    prev_element(doc, el).filter(|p| local(p) == Some("dt")).map(|p| norm(&text_content(doc, p)) + ": ").unwrap_or_default()
                } else {
                    String::new()
                };
                let body = if nested { own() } else { text_content(doc, el) };
                self.add(doc, el, &tag, dt + &body);
            }
            if nested {
                for c in element_children(doc, el).map(|c| c.id).collect::<Vec<_>>() {
                    if let Some(c) = doc.get_node(c) {
                        self.visit(doc, c);
                    }
                }
            }
            return;
        }
        for c in element_children(doc, el).map(|c| c.id).collect::<Vec<_>>() {
            if let Some(c) = doc.get_node(c) {
                self.visit(doc, c);
            }
        }
    }
}

fn prev_element<'a>(doc: &'a BaseDocument, el: &Node) -> Option<&'a Node> {
    let p = doc.get_node(el.parent?)?;
    let i = p.children.iter().position(|&c| c == el.id)?;
    p.children[..i].iter().rev().filter_map(|&c| doc.get_node(c)).find(|c| c.is_element())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Values printed by the JavaScript functions of web/doc.js (node, 2026-12-24).
    #[test]
    fn hash_matches_javascript() {
        assert_eq!(hash("p|hello"), "11hfixz");
        assert_eq!(hash("h2|1. Neurons — the basics"), "zawsf4");
        assert_eq!(hash("code|x = 1 😀 Σᵢ"), "1gvqzra");
        assert_eq!(hash(""), "ztntfp");
        assert_eq!(block_id("figure", &"a".repeat(300)), "btczskf");
        // 240 UTF-16 units of a text of astral characters ends on half a pair, as in JavaScript.
        assert_eq!(block_id("p", &"😀".repeat(130)), "b20q8qx");
    }

    #[test]
    fn capitalize_matches_chrome() {
        assert_eq!(capitalize("don't stop-me now"), "Don't Stop-Me Now");
        assert_eq!(capitalize("a.b x_y l'homme o\u{2019}neill"), "A.B X_y L'homme O\u{2019}neill");
        assert_eq!(capitalize("3d-print e-mail été"), "3d-Print E-Mail Été");
    }

    #[test]
    fn norm_matches_javascript() {
        assert_eq!(norm("\u{a0}a\u{85}b\u{feff}c\u{2028} d\u{200b}e "), "a\u{85}b c d\u{200b}e");
        assert_eq!(norm("  x \n\t y  "), "x y");
        assert_eq!(norm(""), "");
    }
}
