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
    let mut stack: Vec<&Node> = element_children(doc, n).collect();
    while let Some(c) = stack.pop() {
        if pred(c) {
            return true;
        }
        stack.extend(element_children(doc, c));
    }
    false
}

fn text_content(doc: &BaseDocument, n: &Node) -> String {
    let mut s = String::new();
    write_text(doc, n, &mut s);
    s
}
/// write_text() - el.textContent, walked with a stack of its own: a page nested thousands of
/// levels deep costs no call stack.
fn write_text(doc: &BaseDocument, n: &Node, out: &mut String) {
    let mut stack = vec![n.id];
    while let Some(id) = stack.pop() {
        let Some(n) = doc.get_node(id) else { continue };
        match &n.data {
            NodeData::Text(t) => out.push_str(&t.content),
            NodeData::Element(_) | NodeData::AnonymousBlock(_) => stack.extend(n.children.iter().rev().copied()),
            _ => {}
        }
    }
}

/// MAX_DEPTH - deeper than this, the walks below read an element's text without looking at
/// its style. Chrome's parser stops nesting at 512 levels; a page deeper than this cap is
/// hostile or broken, and must not exhaust the stack.
const MAX_DEPTH: usize = 4000;

const MATHML: &str = "http://www.w3.org/1998/Math/MathML";

fn is_mathml(n: &Node) -> bool {
    n.element_data().is_some_and(|e| &*e.name.ns == MATHML)
}

/// math_italic() - the Mathematical Italic form of @c, as Chrome draws a one-letter <mi>
/// (text-transform: math-auto; MathML Core, italic mappings). None when @c has none.
pub fn math_italic(c: char) -> Option<char> {
    let u = c as u32;
    let m = match c {
        'h' => 0x210E,
        'a'..='z' => 0x1D44E + (u - 'a' as u32),
        'A'..='Z' => 0x1D434 + (u - 'A' as u32),
        '\u{131}' => 0x1D6A4,
        '\u{237}' => 0x1D6A5,
        '\u{391}'..='\u{3A1}' => 0x1D6E2 + (u - 0x391),
        '\u{3F4}' => 0x1D6F3,
        '\u{3A3}'..='\u{3A9}' => 0x1D6F4 + (u - 0x3A3),
        '\u{2207}' => 0x1D6FB,
        '\u{3B1}'..='\u{3C9}' => 0x1D6FC + (u - 0x3B1),
        '\u{2202}' => 0x1D715,
        '\u{3F5}' => 0x1D716,
        '\u{3D1}' => 0x1D717,
        '\u{3F0}' => 0x1D718,
        '\u{3D5}' => 0x1D719,
        '\u{3F1}' => 0x1D71A,
        '\u{3D6}' => 0x1D71B,
        _ => return None,
    };
    char::from_u32(m)
}

/// lang_of() - the language an element's text is in: its own lang or its nearest ancestor's;
/// on <html>, the page's original attribute (prepare() clears it there, see engine.rs).
fn lang_of<'a>(doc: &'a BaseDocument, n: &'a Node, root_lang: &'a str) -> &'a str {
    let mut cur = Some(n);
    while let Some(c) = cur {
        if let Some(e) = c.element_data() {
            if let Some(v) = e.attrs().iter().find(|a| AsRef::<str>::as_ref(&a.name.local) == "lang").map(|a| a.value.as_str()) {
                return v;
            }
            if &*e.name.local == "html" {
                return root_lang;
            }
        }
        cur = c.parent.and_then(|p| doc.get_node(p));
    }
    root_lang
}

/// turkic() - Turkish and Azerbaijani case dotted and dotless i apart (Chrome follows the
/// element's lang: "istanbul" in lang=tr is "İSTANBUL" in upper case).
fn turkic(lang: &str) -> bool {
    let l = lang.trim().to_ascii_lowercase();
    l == "tr" || l == "az" || l.starts_with("tr-") || l.starts_with("az-")
}

fn upper(s: &str, tr: bool) -> String {
    if !tr {
        return s.to_uppercase();
    }
    s.chars().map(|c| if c == 'i' { "\u{130}".to_string() } else { c.to_uppercase().collect() }).collect()
}

fn lower(s: &str, tr: bool) -> String {
    if !tr {
        return s.to_lowercase();
    }
    s.chars().map(|c| match c { 'I' => "\u{131}".to_string(), '\u{130}' => "i".to_string(), _ => c.to_lowercase().collect() }).collect()
}

/// SVG children whose text Chromium's innerText includes. Measured with the parity fixture:
/// see test/native-blocks (README section 5).
const SVG_TEXT: &[&str] = &["svg", "g", "text", "tspan", "textPath", "a", "switch"];

/// inner_text() - el.innerText for an element of the styled tree @doc.
///
/// The rendered-text collection steps of the HTML standard, with the required line breaks
/// written as plain newlines: the caller collapses all white space (norm()), so only where
/// white space falls matters, not how much.
pub fn inner_text(doc: &BaseDocument, n: &Node, root_lang: &str) -> String {
    if !rendered(doc, n) {
        return text_content(doc, n);
    }
    let mut out = String::new();
    collect(doc, n, &mut out, false, root_lang, 0);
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

fn collect(doc: &BaseDocument, n: &Node, out: &mut String, in_svg: bool, root_lang: &str, depth: usize) {
    if depth > MAX_DEPTH {
        write_text(doc, n, out);
        return;
    }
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
                "uppercase" => out.push_str(&upper(&t.content, turkic(lang_of(doc, p, root_lang)))),
                "lowercase" => out.push_str(&lower(&t.content, turkic(lang_of(doc, p, root_lang)))),
                "capitalize" => out.push_str(&capitalize(&t.content, turkic(lang_of(doc, p, root_lang)))),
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
            if is_mathml(n) {
                return collect_math(doc, n, out, root_lang, depth);
            }
            // The fallback content of these is not drawn when the web reader reads the page
            // (an <object> has not failed to load yet): innerText leaves it out (measured,
            // Chrome: "Canvas caption", not "Canvas fallback text Canvas caption").
            if !svg && matches!(tag, "canvas" | "video" | "audio" | "iframe" | "object") {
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
                    collect(doc, c, out, svg, root_lang, depth + 1);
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
                    collect(doc, c, out, in_svg, root_lang, depth + 1);
                }
            }
        }
        _ => {}
    }
}

/// collect_math() - innerText of a MathML element, as Chrome gives it (measured, edge3.html):
/// the children of <math> are laid out as blocks, so every element inside it stands on a line
/// of its own ("𝑥\n=\n2"); a one-letter <mi> is drawn in Mathematical Italic; <annotation>
/// is not drawn. <math display="block"> is a block itself.
fn collect_math(doc: &BaseDocument, n: &Node, out: &mut String, root_lang: &str, depth: usize) {
    let Some(e) = n.element_data() else { return };
    let tag = e.name.local.as_ref();
    if matches!(tag, "annotation" | "annotation-xml") {
        return;
    }
    let attr = |k: &str| e.attrs().iter().find(|a| AsRef::<str>::as_ref(&a.name.local) == k).map(|a| a.value.trim().to_ascii_lowercase());
    let line = tag != "math" || attr("display").as_deref() == Some("block");
    if line {
        out.push('\n');
    }
    let text = text_content(doc, n);
    let one = {
        let t = text.trim_matches(|c: char| is_js_space(c));
        let mut cs = t.chars();
        match (cs.next(), cs.next()) {
            (Some(c), None) => Some(c),
            _ => None,
        }
    };
    let italic = (tag == "mi" && attr("mathvariant").is_none_or(|v| v == "italic")).then_some(one).flatten().and_then(math_italic);
    match italic {
        Some(c) if doc.resolved_style_value(n.id, "visibility") == "visible" => out.push(c),
        Some(_) => {}
        None => {
            for &c in n.children.iter() {
                if let Some(c) = doc.get_node(c) {
                    if c.is_element() && !is_mathml(c) {
                        // HTML inside <mtext> and the like reads as HTML
                        collect(doc, c, out, false, root_lang, depth + 1);
                    } else if c.is_element() {
                        if display(doc, c).as_deref() != Some("none") {
                            collect_math(doc, c, out, root_lang, depth + 1);
                        }
                    } else {
                        collect(doc, c, out, false, root_lang, depth + 1);
                    }
                }
            }
        }
    }
    if line {
        out.push('\n');
    }
}

/// capitalize() - text-transform: capitalize as Chrome applies it (measured: edge.html):
/// "don't stop-me a.b x_y o’neill" reads "Don't Stop-Me A.B X_y O’neill". An apostrophe
/// between two letters and an underscore do not start a word; other punctuation does.
fn capitalize(s: &str, tr: bool) -> String {
    let cs: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut start = true;
    for (i, &c) in cs.iter().enumerate() {
        if c.is_alphanumeric() {
            if start {
                if tr && c == 'i' {
                    out.push('\u{130}');
                } else {
                    out.extend(c.to_uppercase());
                }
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
    /// The page's lang on <html>, which engine.rs prepare() clears there.
    pub root_lang: String,
}

/// root_of() - main, else article, else body: the element tagBlocks() walks.
pub fn root_of(doc: &BaseDocument) -> Option<NodeId> {
    let mut found: [Option<NodeId>; 3] = [None; 3];
    walk(doc, doc.root_node().id, |n| {
        if let Some(e) = n.element_data() {
            if let Some(i) = ["main", "article", "body"].iter().position(|t| *t == &*e.name.local) {
                found[i] = found[i].or(Some(n.id));
            }
        }
        found[0].is_none()
    });
    found.into_iter().flatten().next()
}

/// walk() - call @f on @from and every node under it, in document order, until it returns
/// false. Its stack is its own: a deep page costs no call stack. (Blitz's query_selector()
/// finds a next sibling by searching the parent's children, so a selector over an element
/// with 68,000 children took seconds; this walk takes milliseconds.)
pub fn walk(doc: &BaseDocument, from: NodeId, mut f: impl FnMut(&blitz_dom::Node) -> bool) {
    let mut stack = vec![from];
    while let Some(id) = stack.pop() {
        let Some(n) = doc.get_node(id) else { continue };
        if !f(n) {
            return;
        }
        stack.extend(n.children.iter().rev().copied());
    }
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
                self.visit(doc, n, 0);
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

    fn visit(&mut self, doc: &BaseDocument, el: &Node, depth: usize) {
        if is_skip(el) || depth > MAX_DEPTH {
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
            let t = if local(el) == Some("svg") || local(el) == Some("math") { text_content(doc, el) } else { inner_text(doc, el, &self.root_lang) };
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
                        self.visit(doc, c, depth + 1);
                    }
                }
            }
            return;
        }
        for c in element_children(doc, el).map(|c| c.id).collect::<Vec<_>>() {
            if let Some(c) = doc.get_node(c) {
                self.visit(doc, c, depth + 1);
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
        assert_eq!(capitalize("don't stop-me now", false), "Don't Stop-Me Now");
        assert_eq!(capitalize("a.b x_y l'homme o\u{2019}neill", false), "A.B X_y L'homme O\u{2019}neill");
        assert_eq!(capitalize("3d-print e-mail été", false), "3d-Print E-Mail Été");
        assert_eq!(capitalize("istanbul", true), "\u{130}stanbul");
    }

    #[test]
    fn turkish_case_and_math_italics() {
        assert_eq!(upper("istanbul ılık", true), "İSTANBUL ILIK");
        assert_eq!(upper("istanbul", false), "ISTANBUL");
        assert_eq!(lower("İSTANBUL ILIK", true), "istanbul ılık");
        assert_eq!(math_italic('x'), Some('𝑥'));
        assert_eq!(math_italic('h'), Some('\u{210E}'));
        assert_eq!(math_italic('θ'), Some('𝜃'));
        assert_eq!(math_italic('A'), Some('𝐴'));
        assert_eq!(math_italic('+'), None);
    }

    #[test]
    fn norm_matches_javascript() {
        assert_eq!(norm("\u{a0}a\u{85}b\u{feff}c\u{2028} d\u{200b}e "), "a\u{85}b c d\u{200b}e");
        assert_eq!(norm("  x \n\t y  "), "x y");
        assert_eq!(norm(""), "");
    }
}
