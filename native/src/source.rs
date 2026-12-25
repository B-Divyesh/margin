//! source.rs - a file as an HTML page, and the page cut into parts for chunked insertion.
//!
//! HTML files are used as written. Markdown and plain text become the same page the web
//! reader serves (src/store.rs: page(), markdown(), render_doc()), byte for byte, so that the
//! block ids computed over them are the ids the web reader stored edits under.
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Html,
    Markdown,
    Text,
    Pdf,
}

/// Source - a document read from disk.
pub struct Source {
    pub path: PathBuf,
    pub kind: Kind,
    pub title: String,
    /// The page as HTML (empty for PDF).
    pub html: String,
    /// file:// URL of the document, the base for its relative links.
    pub base_url: String,
}

/// kind_of() - the document kind by file extension, as src/store.rs open_doc() decides it.
pub fn kind_of(path: &Path) -> Kind {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" | "xhtml" => Kind::Html,
        "md" | "markdown" | "mdx" => Kind::Markdown,
        "pdf" => Kind::Pdf,
        _ => Kind::Text,
    }
}

/// load() - read @path and make its page.
///
/// Return: the source, or a message when the file is missing, too large or not text.
pub fn load(path: &Path) -> Result<Source, String> {
    let real = std::fs::canonicalize(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let meta = std::fs::metadata(&real).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("not a file".into());
    }
    if meta.len() > 64 * 1024 * 1024 {
        return Err("file is larger than 64 MB".into());
    }
    let kind = kind_of(&real);
    let base_url = format!("file://{}", real.display());
    let name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if kind == Kind::Pdf {
        return Ok(Source { path: real, kind, title: name, html: String::new(), base_url });
    }
    let bytes = std::fs::read(&real).map_err(|e| e.to_string())?;
    if kind == Kind::Text && bytes.iter().take(4096).any(|b| *b == 0) {
        return Err("not a text document".into());
    }
    let src = String::from_utf8_lossy(&bytes).into_owned();
    let head = &src[..floor_char(&src, 256 * 1024)];
    let title = title_of(kind, head).unwrap_or_else(|| name.clone());
    let html = match kind {
        Kind::Html => src,
        Kind::Markdown => page(&title, &markdown(&src)),
        _ => {
            let mut body = String::new();
            for para in src.split("\n\n").map(str::trim_end).filter(|p| !p.trim().is_empty()) {
                body.push_str("<p style=\"white-space:pre-wrap\">");
                body.push_str(&html_escape(para.trim_start_matches('\n')));
                body.push_str("</p>\n");
            }
            page(&title, &body)
        }
    };
    Ok(Source { path: real, kind, title, html, base_url })
}

fn floor_char(s: &str, mut i: usize) -> usize {
    if i >= s.len() {
        return s.len();
    }
    while !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// html_escape() - as src/util.rs html_escape().
pub fn html_escape(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            '"' => o.push_str("&quot;"),
            '\'' => o.push_str("&#39;"),
            _ => o.push(c),
        }
    }
    o
}

fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn find_ci(hay: &str, needle: &str, from: usize) -> Option<usize> {
    let (h, n) = (hay.as_bytes(), needle.as_bytes());
    if n.is_empty() || h.len() < n.len() || from > h.len() - n.len() {
        return None;
    }
    (from..=h.len() - n.len()).find(|&i| h[i..i + n.len()].iter().zip(n).all(|(a, b)| a.to_ascii_lowercase() == *b))
}

fn title_of(kind: Kind, src: &str) -> Option<String> {
    let t = if kind == Kind::Html {
        let a = find_ci(src, "<title", 0)?;
        let b = a + src[a..].find('>')? + 1;
        let c = find_ci(src, "</title", b)?;
        src[b..c].to_string()
    } else {
        src.lines().find_map(|l| l.strip_prefix("# ").map(str::to_string))?
    };
    let t = squash(&t.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'"));
    (!t.is_empty()).then_some(t)
}

// Copied from src/store.rs: the page Markdown and text are shown in. Keep the two equal.
const PAGE_CSS: &str = r#":root{color-scheme:light dark;--bg:light-dark(#fff,#121212);--ink:light-dark(#1b1b1b,#e2e2e2);--mute:light-dark(#5a5a5a,#a3a3a3);--rule:light-dark(#d4d4d4,#3a3a3a);--code:light-dark(#f3f3ef,#1d1d1d);--link:light-dark(#004b6b,#7cc4e4)}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.6 Georgia,"Source Serif 4",serif}
main{max-width:74ch;margin:0 auto;padding:32px 24px 96px}
h1,h2{font-family:"Helvetica Neue",Arial,sans-serif;line-height:1.15}h1{border-bottom:3px double var(--ink);padding-bottom:12px}
h2{border-bottom:1px solid var(--ink);padding-bottom:6px;margin-top:48px}h3,h4,pre,code{font-family:ui-monospace,Menlo,Consolas,monospace}
pre{background:var(--code);border-left:3px solid var(--rule);padding:12px 16px;overflow-x:auto;font-size:13.5px}code{font-size:.9em}
a{color:var(--link)}table{border-collapse:collapse}th,td{border:1px solid var(--rule);padding:5px 10px;text-align:left}
blockquote{border-left:3px solid var(--rule);margin-left:0;padding-left:16px;color:var(--mute)}img{max-width:100%}"#;

fn page(title: &str, body: &str) -> String {
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>{}</title><style>{}</style></head><body><main>{}</main></body></html>",
        html_escape(title),
        PAGE_CSS,
        body
    )
}

/// markdown() - CommonMark with tables, strikethrough, task lists and footnotes, as HTML.
pub fn markdown(src: &str) -> String {
    use pulldown_cmark::{Options, Parser, html};
    let opts = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_FOOTNOTES;
    let mut out = String::with_capacity(src.len() * 3 / 2);
    html::push_html(&mut out, Parser::new_ext(src, opts));
    out
}

// ------------------------------------------------------------------------------ chunks

/// Chunks - a page cut between the children of its content element.
///
/// @first is a whole page: everything before the first cut, then the end of the content
/// element and everything after it. @rest are runs of children of the content element, in
/// order; appending them to it, one after the other, gives the page as written.
pub struct Chunks {
    pub first: String,
    /// Each part is cut again into pieces of about PIECE bytes, whole children each: Blitz
    /// parses a fragment in time that grows with the square of its children (a 512 KB part of
    /// 17,000 paragraphs took 2.4 s, 24 KB pieces of it 4 ms each).
    pub rest: Vec<Vec<String>>,
}

const VOID: &[&str] = &["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr", "param", "keygen"];
const RAW: &[&str] = &["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript"];

/// Tag - one tag found by scan().
struct Tag {
    start: usize,
    end: usize,
    name: String,
    close: bool,
    self_closing: bool,
}

/// next_tag() - the next tag at or after @i, skipping comments, doctypes and raw text.
fn next_tag(s: &str, mut i: usize) -> Option<Tag> {
    let b = s.as_bytes();
    loop {
        let lt = i + s[i..].find('<')?;
        let rest = &s[lt..];
        if rest.starts_with("<!--") {
            i = lt + 4 + rest[4..].find("-->")? + 3;
            continue;
        }
        if rest.starts_with("<!") || rest.starts_with("<?") {
            i = lt + rest.find('>')? + 1;
            continue;
        }
        let close = rest.as_bytes().get(1) == Some(&b'/');
        let n0 = lt + 1 + close as usize;
        let mut n1 = n0;
        while n1 < b.len() && (b[n1].is_ascii_alphanumeric() || b[n1] == b'-' || b[n1] == b':') {
            n1 += 1;
        }
        if n1 == n0 {
            i = lt + 1;
            continue;
        }
        // end of tag, quotes respected
        let mut j = n1;
        let mut q = 0u8;
        while j < b.len() {
            let c = b[j];
            if q != 0 {
                if c == q {
                    q = 0;
                }
            } else if c == b'"' || c == b'\'' {
                q = c;
            } else if c == b'>' {
                break;
            }
            j += 1;
        }
        if j >= b.len() {
            return None;
        }
        let name = s[n0..n1].to_ascii_lowercase();
        let self_closing = j > 0 && b[j - 1] == b'/';
        return Some(Tag { start: lt, end: j + 1, name, close, self_closing });
    }
}

/// split() - cut @html between children of its content element, into parts of at least
/// @first_bytes (the first), @part_bytes (the second), and twice the part before for each
/// later one, up to max_part(): 24, 24, 48, 96 KB ... (engine.rs NEXT_PART says why).
///
/// The cut is made on the source text, so the page must nest cleanly inside the content
/// element: every element opened there is closed, in order, and nothing relies on the parser
/// closing it. A page that does not is not cut.
///
/// Return: the parts, or None when the page is not cut.
/// max_part() - the largest part after doubling (engine.rs MAX_PART; MARGIN_NATIVE_MAX_PART
/// in KB to measure another).
pub fn max_part() -> usize {
    std::env::var("MARGIN_NATIVE_MAX_PART").ok().and_then(|v| v.parse::<usize>().ok()).map(|k| k * 1024).unwrap_or(crate::engine::MAX_PART)
}

/// PIECE - the size of one fragment parsed at a time (Chunks::rest).
pub const PIECE: usize = 24 * 1024;

pub fn split(html: &str, first_bytes: usize, part_bytes: usize) -> Option<Chunks> {
    let mut found = None;
    for name in ["main", "article", "body"] {
        let mut i = 0;
        while let Some(t) = next_tag(html, i) {
            if !t.close && t.name == name {
                found = Some((name, t));
                break;
            }
            if RAW.contains(&t.name.as_str()) && !t.close {
                i = html[t.end..].find(&format!("</{}", t.name)).map(|o| t.end + o)?;
                continue;
            }
            i = t.end;
        }
        if found.is_some() {
            break;
        }
    }
    let (container, open) = found?;
    // Children of the container: (start offset) of each direct child element.
    let mut stack: Vec<String> = vec![];
    let mut children = vec![];
    let mut i = open.end;
    let close_at;
    loop {
        let t = next_tag(html, i)?;
        if t.close {
            if VOID.contains(&t.name.as_str()) {
                i = t.end;
                continue;
            }
            match stack.pop() {
                Some(top) if top == t.name => {}
                None if t.name == container => {
                    close_at = t.start;
                    break;
                }
                _ => return None, // mis-nested or implied end tags: do not cut
            }
            i = t.end;
            continue;
        }
        if stack.is_empty() {
            children.push(t.start);
        }
        // "/>" closes an element only in SVG and MathML; on an HTML element the parser ignores it.
        let foreign = t.name == "svg" || t.name == "math" || stack.iter().any(|n| n == "svg" || n == "math");
        if VOID.contains(&t.name.as_str()) || (t.self_closing && foreign) {
            i = t.end;
            continue;
        }
        stack.push(t.name.clone());
        if RAW.contains(&t.name.as_str()) {
            // skip the raw text; its end tag is read as an ordinary close
            i = html[t.end..].find(&format!("</{}", t.name)).map(|o| t.end + o)?;
            continue;
        }
        i = t.end;
    }
    if children.len() < 2 {
        return None;
    }
    let mut cuts = vec![];
    let mut last = open.end;
    let mut want = first_bytes;
    for &c in &children {
        if c - last >= want {
            cuts.push(c);
            last = c;
            // the parts after the first double in size (engine.rs NEXT_PART)
            want = if cuts.len() == 1 { part_bytes } else { (want * 2).min(max_part()) };
        }
    }
    if cuts.is_empty() {
        return None;
    }
    let first = format!("{}{}", &html[..cuts[0]], &html[close_at..]);
    let mut rest = vec![];
    for (k, &c) in cuts.iter().enumerate() {
        let e = cuts.get(k + 1).copied().unwrap_or(close_at);
        let mut pieces = vec![];
        let mut from = c;
        for &x in children.iter().filter(|&&x| x > c && x < e) {
            if x - from >= PIECE {
                pieces.push(html[from..x].to_string());
                from = x;
            }
        }
        pieces.push(html[from..e].to_string());
        rest.push(pieces);
    }
    Some(Chunks { first, rest })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_rebuilds_the_page() {
        let body: String = (0..40).map(|i| format!("<h2>S{i}</h2>\n<p>para {i} <b>x</b><br>y</p><svg><line x1=\"0\" /></svg>\n")).collect();
        let html = format!("<!doctype html><html><head><style>p{{}}</style><script>var a='<main>';</script></head><body><nav><a>x</a></nav><main>{body}</main><footer>f</footer></body></html>");
        let c = split(&html, 200, 300).expect("cut");
        assert!(c.rest.len() > 3);
        let joined = c.first.replace("</main>", &format!("{}</main>", c.rest.concat().concat()));
        assert_eq!(joined, html);
    }

    #[test]
    fn parts_double_and_are_parsed_in_pieces() {
        let body: String = (0..20000).map(|i| format!("<p>paragraph {i} of the page</p>\n")).collect();
        let html = format!("<html><body><main>{body}</main></body></html>");
        let c = split(&html, FIRST_TEST, FIRST_TEST).expect("cut");
        let sizes: Vec<usize> = c.rest.iter().map(|p| p.iter().map(String::len).sum()).collect();
        // 24, 48, 96 ... KB, up to MAX_PART
        assert!(sizes[2] > sizes[1] * 3 / 2 && sizes[1] > sizes[0] * 3 / 2, "{sizes:?}");
        assert!(sizes.iter().all(|&s| s < crate::engine::MAX_PART + 1024), "{sizes:?}");
        // each piece holds whole paragraphs, about PIECE bytes
        for p in c.rest.iter().flatten() {
            assert!(p.starts_with("<p>") && p.ends_with("</p>\n") && p.len() < PIECE + 64, "{}", p.len());
        }
        let joined = c.first.replace("</main>", &format!("{}</main>", c.rest.concat().concat()));
        assert_eq!(joined, html);
    }

    const FIRST_TEST: usize = 24 * 1024;

    #[test]
    fn implied_end_tags_are_not_cut() {
        let html = "<html><body><main><p>one<p>two<h2>x</h2><p>three</main></body></html>";
        assert!(split(html, 1, 1).is_none());
    }

    #[test]
    fn markdown_page_matches_the_web_reader() {
        let p = page("T", &markdown("# T\n\nhello *world*\n"));
        assert!(p.starts_with("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"));
        assert!(p.contains("<main><h1>T</h1>\n<p>hello <em>world</em></p>\n</main>"));
    }
}
