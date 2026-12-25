//! sanitize.rs - Claude's HTML and SVG, reduced to an allow-list before it enters a document.
//!
//! The web reader cleans with DOMPurify (web/doc.js cleanHtml(), cleanSvg()). Here the
//! fragment is parsed by html5ever into an inert scratch document that loads nothing
//! (no NetProvider), and serialised again from scratch: an allowed element is written with
//! its allowed attributes; any other element is dropped and its content kept (DOMPurify's
//! KEEP_CONTENT), except the elements of DOMPurify's DEFAULT_FORBID_CONTENTS, which go with
//! everything inside them. Comments are dropped. The result contains nothing the allow-list
//! does not name, whatever the input was.
use blitz_dom::{BaseDocument, DocumentConfig, Node, NodeData};
use blitz_html::HtmlDocument;

/// Tags of a note or a rewrite (web/doc.js NOTE_TAGS).
pub const NOTE_TAGS: &[&str] = &["p", "b", "i", "em", "strong", "code", "pre", "sub", "sup", "ul", "ol", "li", "br", "span", "table", "thead", "tbody", "tr", "td", "th", "dl", "dt", "dd", "kbd"];
const NOTE_ATTRS: &[&str] = &["colspan", "rowspan"];
/// Removed together with everything inside them: DOMPurify 3.x DEFAULT_FORBID_CONTENTS,
/// compared without regard to case. Every other element that is not allowed is removed and
/// its content kept, as DOMPurify does: "<a href=..>the paper</a>" leaves "the paper".
const FORBID_CONTENT: &[&str] = &[
    "annotation-xml", "audio", "colgroup", "desc", "foreignobject", "head", "iframe", "math", "mi", "mn", "mo", "ms", "mtext", "noembed", "noframes", "noscript", "plaintext", "script", "selectedcontent", "style", "svg", "template", "title", "video", "xmp",
];

fn forbids_content(tag: &str) -> bool {
    FORBID_CONTENT.iter().any(|f| f.eq_ignore_ascii_case(tag))
}
const SVG_TAGS: &[&str] = &[
    "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "textPath", "defs", "marker", "linearGradient", "radialGradient", "stop", "clipPath", "mask", "pattern", "symbol", "title", "desc",
];
const SVG_ATTRS: &[&str] = &[
    "id", "class", "viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "d", "points", "transform", "fill", "stroke", "stroke-width", "stroke-dasharray", "stroke-dashoffset", "stroke-linecap", "stroke-linejoin",
    "stroke-miterlimit", "stroke-opacity", "fill-opacity", "fill-rule", "clip-rule", "opacity", "font-family", "font-size", "font-weight", "font-style", "text-anchor", "dominant-baseline", "alignment-baseline", "baseline-shift", "dx", "dy", "rotate", "offset", "stop-color", "stop-opacity",
    "gradientUnits", "gradientTransform", "spreadMethod", "markerWidth", "markerHeight", "refX", "refY", "orient", "markerUnits", "preserveAspectRatio", "clip-path", "mask", "marker-start", "marker-mid", "marker-end", "letter-spacing", "textLength", "lengthAdjust", "patternUnits",
    "patternContentUnits", "patternTransform", "clipPathUnits", "maskUnits", "maskContentUnits", "role", "aria-label", "vector-effect", "paint-order", "visibility", "display", "color",
];

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Profile {
    Note,
    Svg,
}

fn escape_text(s: &str, out: &mut String) {
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\u{a0}' => out.push_str("&nbsp;"),
            _ => out.push(c),
        }
    }
}
fn escape_attr(s: &str, out: &mut String) {
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '"' => out.push_str("&quot;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(c),
        }
    }
}

fn attr_ok(profile: Profile, name: &str, value: &str) -> bool {
    let v = value.to_ascii_lowercase();
    if v.contains("javascript:") || v.contains("url(") && !v.trim_start().starts_with("url(#") {
        return false;
    }
    match profile {
        Profile::Note => NOTE_ATTRS.contains(&name) && value.trim().chars().all(|c| c.is_ascii_digit()) && !value.trim().is_empty(),
        Profile::Svg => SVG_ATTRS.contains(&name),
    }
}

const VOID: &[&str] = &["br", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "stop"];

fn write(doc: &BaseDocument, n: &Node, profile: Profile, in_svg: bool, out: &mut String) {
    match &n.data {
        NodeData::Text(t) => escape_text(&t.content, out),
        NodeData::Element(e) => {
            let tag = e.name.local.as_ref();
            let svg_ns = &*e.name.ns == "http://www.w3.org/2000/svg";
            let allowed = match profile {
                Profile::Note => !svg_ns && NOTE_TAGS.contains(&tag),
                Profile::Svg => (svg_ns || tag == "svg") && SVG_TAGS.contains(&tag),
            };
            if !allowed {
                if forbids_content(tag) {
                    return;
                }
                for &c in n.children.iter() {
                    if let Some(c) = doc.get_node(c) {
                        write(doc, c, profile, in_svg, out);
                    }
                }
                return;
            }
            out.push('<');
            out.push_str(tag);
            if tag == "svg" && profile == Profile::Svg && !in_svg {
                out.push_str(" xmlns=\"http://www.w3.org/2000/svg\"");
            }
            for a in e.attrs().iter() {
                let name: &str = &a.name.local;
                if a.name.prefix.is_some() || name.starts_with("on") || name == "xmlns" {
                    continue;
                }
                if attr_ok(profile, name, &a.value) {
                    out.push(' ');
                    out.push_str(name);
                    out.push_str("=\"");
                    escape_attr(&a.value, out);
                    out.push('"');
                }
            }
            if tag == "br" {
                out.push('>');
                return;
            }
            out.push('>');
            for &c in n.children.iter() {
                if let Some(c) = doc.get_node(c) {
                    write(doc, c, profile, in_svg || tag == "svg", out);
                }
            }
            if !(VOID.contains(&tag) && n.children.is_empty() && profile == Profile::Note) {
                out.push_str("</");
                out.push_str(tag);
                out.push('>');
            }
        }
        _ => {}
    }
}

/// clean() - @html reduced to the allow-list of @profile.
pub fn clean(html: &str, profile: Profile) -> String {
    let page = format!("<!doctype html><html><head></head><body>{html}</body></html>");
    let doc = HtmlDocument::from_html(&page, DocumentConfig { font_ctx: Some(crate::fonts::bare_context()), ..Default::default() });
    let mut out = String::new();
    let Ok(Some(body)) = doc.query_selector("body") else { return out };
    let Some(b) = doc.get_node(body) else { return out };
    for &c in b.children.iter() {
        if let Some(c) = doc.get_node(c) {
            write(&doc, c, profile, false, &mut out);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notes_keep_only_the_allow_list() {
        let dirty = r#"<p onclick="x()">a <b style="color:red">b</b><script>alert(1)</script><img src="http://x/y.png"><a href="http://evil">link</a> <u>under</u></p><table><tr><td colspan="2" rowspan="x">c</td></tr></table><svg><circle r="1"/></svg><style>p{}</style>"#;
        let c = clean(dirty, Profile::Note);
        assert_eq!(c, r#"<p>a <b>b</b>link under</p><table><tbody><tr><td colspan="2">c</td></tr></tbody></table>"#);
    }

    #[test]
    fn removed_tags_keep_their_text_as_in_dompurify() {
        // DOMPurify keeps the content of a removed element unless it is in DEFAULT_FORBID_CONTENTS
        assert_eq!(clean(r#"<p>See <a href="https://example.com">the paper</a> for details.</p>"#, Profile::Note), "<p>See the paper for details.</p>");
        assert_eq!(clean("<p>Press <button>Run</button> or pick <select><option>one</option></select>.</p>", Profile::Note), "<p>Press Run or pick one.</p>");
        assert_eq!(clean("<form><label>Name</label> <textarea>text</textarea></form>", Profile::Note), "Name text");
        // the content of these goes with them
        assert_eq!(clean("<p>a<math><mi>x</mi></math><video>v</video><iframe>i</iframe><noscript>n</noscript><title>t</title>b</p>", Profile::Note), "<p>ab</p>");
    }

    #[test]
    fn svg_drops_links_styles_and_scripts() {
        let dirty = r#"<svg viewBox="0 0 10 10" onload="x()"><style>*{}</style><a href="http://x"><text fill="var(--ink)" x="1">t</text></a><image href="http://x/y.png"/><rect width="5" height="5" fill="url(http://x)" stroke="url(#g)"/><foreignObject><p>x</p></foreignObject><script>1</script></svg>"#;
        let c = clean(dirty, Profile::Svg);
        // the link goes, the text inside it stays (web: cleanSvg, FORBID_TAGS a, KEEP_CONTENT)
        assert_eq!(c, r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><text fill="var(--ink)" x="1">t</text><rect width="5" height="5" stroke="url(#g)"></rect></svg>"#);
    }

    #[test]
    fn text_is_escaped() {
        assert_eq!(clean("a &lt;b&gt; &amp; c", Profile::Note), "a &lt;b&gt; &amp; c");
    }
}
