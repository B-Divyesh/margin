//! svgfix.rs - colours written as var(), color-mix() or light-dark() inside inline SVG.
//!
//! Blitz hands an inline <svg> to usvg as text. usvg reads fill="var(--link)" as an invalid
//! paint and draws black: 9 of the 35 figures of the course document came out black. The
//! fix resolves each such value once, with Stylo, in a small probe document made of the
//! page's <head> (so :root custom properties and color-scheme apply) and Margin's own style
//! sheet, with the tone Claude's palette takes on this page (data-mg-tone): Claude draws with
//! var(--mg-accent) (src/prompt.rs). The result is written into the attribute before the SVG
//! is parsed, and the written value is kept in data-mg-<name> so that a change of colour
//! scheme or tone can resolve it again.
use blitz_dom::DocumentConfig;
use blitz_html::{HtmlDocument, HtmlProvider};
use blitz_traits::shell::{ColorScheme, Viewport};
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

/// Attributes that take a colour.
pub const COLOR_ATTRS: &[&str] = &["fill", "stroke", "stop-color", "flood-color", "lighting-color", "color"];

fn needs(v: &str) -> bool {
    v.contains("var(") || v.contains("color-mix(") || v.contains("light-dark(")
}

/// svg_ranges() - byte ranges of the <svg> ... </svg> elements of @html (outermost only).
fn svg_ranges(html: &str) -> Vec<(usize, usize)> {
    let mut out = vec![];
    let mut i = 0;
    while let Some(o) = html[i..].find("<svg") {
        let a = i + o;
        let after = html.as_bytes().get(a + 4).copied().unwrap_or(b'>');
        if !(after == b' ' || after == b'>' || after == b'\n' || after == b'\t' || after == b'/') {
            i = a + 4;
            continue;
        }
        // nested <svg> elements are rare; the first </svg> after the outermost open is enough
        // to scan attributes, which is all the range is used for
        let mut depth = 0usize;
        let mut j = a;
        let end = loop {
            let no = html[j + 1..].find("<svg").map(|x| j + 1 + x);
            let nc = html[j + 1..].find("</svg").map(|x| j + 1 + x);
            match (no, nc) {
                (Some(o), Some(c)) if o < c => {
                    depth += 1;
                    j = o;
                }
                (_, Some(c)) => {
                    if depth == 0 {
                        break html[c..].find('>').map(|x| c + x + 1).unwrap_or(html.len());
                    }
                    depth -= 1;
                    j = c;
                }
                _ => break html.len(),
            }
        };
        out.push((a, end));
        i = end;
    }
    out
}

/// for_each_attr() - call @f(name_start, name, value_start, value) for every attribute
/// value="..." found in @s.
fn for_each_attr(s: &str, mut f: impl FnMut(usize, &str, usize, &str)) {
    let b = s.as_bytes();
    let mut i = 0;
    while let Some(o) = s[i..].find("=\"") {
        let eq = i + o;
        let mut n0 = eq;
        while n0 > 0 && (b[n0 - 1].is_ascii_alphanumeric() || b[n0 - 1] == b'-' || b[n0 - 1] == b':') {
            n0 -= 1;
        }
        let v0 = eq + 2;
        let Some(vl) = s[v0..].find('"') else { return };
        if n0 < eq && n0 > 0 && b[n0 - 1].is_ascii_whitespace() {
            f(n0, &s[n0..eq], v0, &s[v0..v0 + vl]);
        }
        i = v0 + vl + 1;
    }
}

/// values() - the colour values in inline SVG of @html that usvg cannot read.
pub fn values(html: &str, out: &mut BTreeSet<String>) {
    for (a, e) in svg_ranges(html) {
        for_each_attr(&html[a..e], |_, name, _, v| {
            if COLOR_ATTRS.contains(&name) && needs(v) {
                out.insert(v.to_string());
            }
        });
    }
}

/// rewrite() - @html with every value of @map written in SVG colour attributes.
pub fn rewrite(html: &str, map: &HashMap<String, String>) -> String {
    if map.is_empty() {
        return html.to_string();
    }
    let mut out = String::with_capacity(html.len() + html.len() / 8);
    let mut last = 0;
    for (a, e) in svg_ranges(html) {
        let seg = &html[a..e];
        let mut edits: Vec<(usize, usize, String)> = vec![];
        for_each_attr(seg, |n0, name, v0, v| {
            if COLOR_ATTRS.contains(&name) {
                if let Some(c) = map.get(v) {
                    edits.push((n0, v0 + v.len() + 1, format!("{name}=\"{c}\" data-mg-{name}=\"{v}\"")));
                }
            }
        });
        if edits.is_empty() {
            continue;
        }
        out.push_str(&html[last..a]);
        let mut p = 0;
        for (s0, s1, rep) in edits {
            out.push_str(&seg[p..s0]);
            out.push_str(&rep);
            p = s1;
        }
        out.push_str(&seg[p..]);
        last = e;
    }
    out.push_str(&html[last..]);
    out
}

/// head_of() - the page up to its <body>, which holds its style sheets.
///
/// The test is made on bytes: a '<' followed by a multi-byte character ("<td>σ" in a page
/// with no <body>) must not be cut inside that character.
pub fn head_of(html: &str) -> &str {
    let b = html.as_bytes();
    let mut i = 0;
    while let Some(o) = html[i..].find('<') {
        let a = i + o;
        if b.get(a + 1..a + 5).is_some_and(|t| t.eq_ignore_ascii_case(b"body")) {
            return &html[..a];
        }
        i = a + 1;
    }
    html
}

const SENTINEL: &str = "rgb(1, 2, 3)";

/// probe() - resolve @vals as CSS colours in a document made of @head and Margin's style
/// sheet, in @scheme, with Claude's palette in @tone ("light" or "dark").
///
/// Return: value -> colour as Stylo computes it ("rgb(0, 75, 107)"); values Stylo cannot
/// resolve are left out.
pub fn probe(head: &str, vals: &BTreeSet<String>, scheme: ColorScheme, tone: &str, net: Arc<dyn blitz_traits::net::NetProvider>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if vals.is_empty() {
        return map;
    }
    let list: Vec<&String> = vals.iter().collect();
    let mut body = format!("<body><div id=\"mg-probe\" style=\"color:{SENTINEL}\">");
    for v in &list {
        body.push_str(&format!("<i style=\"color:{}\"></i>", v.replace('"', "")));
    }
    body.push_str("</div></body></html>");
    let html = format!("{head}{body}");
    let mut doc = HtmlDocument::from_html(
        &html,
        DocumentConfig {
            net_provider: Some(net),
            html_parser_provider: Some(Arc::new(HtmlProvider) as _),
            viewport: Some(Viewport::new(800, 600, 1.0, scheme)),
            font_ctx: Some(crate::fonts::bare_context()),
            ..Default::default()
        },
    );
    {
        use blitz_dom::{QualName, local_name, ns};
        let html_el = doc.query_selector("html").ok().flatten();
        let head_el = doc.query_selector("head").ok().flatten();
        let mut m = doc.mutate();
        if let Some(h) = html_el {
            m.set_attribute(h, QualName::new(None, ns!(), "data-mg-tone".into()), tone);
        }
        if let Some(h) = head_el {
            let st = m.create_element(QualName::new(None, ns!(html), local_name!("style")), vec![]);
            let txt = m.create_text_node(crate::engine::MG_STYLE);
            m.append_children(st, &[txt]);
            m.append_children(h, &[st]);
        }
    }
    for _ in 0..4 {
        doc.resolve_at_frame_time();
        if !doc.has_pending_critical_resources() {
            break;
        }
    }
    let Ok(Some(div)) = doc.query_selector("#mg-probe") else { return map };
    let kids: Vec<blitz_dom::NodeId> = doc.get_node(div).map(|n| n.children.iter().copied().collect()).unwrap_or_default();
    let kids: Vec<blitz_dom::NodeId> = kids.into_iter().filter(|&k| doc.get_node(k).is_some_and(|n| n.is_element())).collect();
    for (v, k) in list.iter().zip(kids) {
        let c = doc.resolved_style_value(k, "color");
        if !c.is_empty() && c != SENTINEL {
            map.insert((*v).clone(), c);
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_and_rewrites_svg_colours_only() {
        let html = r#"<p fill="var(--x)">t</p><svg viewBox="0 0 1 1"><text fill="var(--ink)" x="1">a="b"</text><line stroke="color-mix(in srgb, red 50%, blue)" stroke-width="1"/></svg><svg><g fill="red"/></svg>"#;
        let mut v = BTreeSet::new();
        values(html, &mut v);
        assert_eq!(v.into_iter().collect::<Vec<_>>(), vec!["color-mix(in srgb, red 50%, blue)".to_string(), "var(--ink)".to_string()]);
        let mut m = HashMap::new();
        m.insert("var(--ink)".to_string(), "rgb(1, 1, 1)".to_string());
        let out = rewrite(html, &m);
        assert!(out.starts_with(r#"<p fill="var(--x)">"#));
        assert!(out.contains(r#"<text fill="rgb(1, 1, 1)" data-mg-fill="var(--ink)" x="1">"#));
        assert!(out.contains(r#"stroke="color-mix(in srgb, red 50%, blue)""#));
        assert!(out.ends_with(r#"<svg><g fill="red"/></svg>"#));
    }

    #[test]
    fn claude_accent_follows_the_tone() {
        let mut v = BTreeSet::new();
        v.insert("var(--mg-accent)".to_string());
        let net = crate::net::LocalNet::new(None);
        let light = probe("<html><head></head>", &v, ColorScheme::Light, "light", net.clone());
        let dark = probe("<html><head></head>", &v, ColorScheme::Dark, "dark", net);
        // design/tokens.json color.light.accent #733ab9, color.dark.accent #c3a5f9 (tokens.rs)
        let rgb = |c: u32| format!("rgb({}, {}, {})", c >> 16, (c >> 8) & 0xff, c & 0xff);
        assert_eq!(light["var(--mg-accent)"], rgb(margin_proto::tokens::LIGHT.accent));
        assert_eq!(dark["var(--mg-accent)"], rgb(margin_proto::tokens::DARK.accent));
    }

    #[test]
    fn head_of_a_fragment_with_multibyte_text() {
        // a fragment with no <body>: every '<' is looked at, some followed by Greek
        let html = "<dl><dt>σ(u)</dt><dd><td>σ</td>λ<σ<ΩΩ</dd></dl>";
        assert_eq!(head_of(html), html);
        assert_eq!(head_of("<html><head><style>p{}</style></head><BODY><p>σ</p>"), "<html><head><style>p{}</style></head>");
        assert_eq!(head_of("<σ"), "<σ");
        assert_eq!(head_of("<bod"), "<bod");
    }
}
