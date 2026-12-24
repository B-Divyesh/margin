//! store.rs - documents and the edits Claude has made to them.
//!
//! A document is identified by a hash of its real path. Its state lives in
//! <data>/docs/<id>/:
//!
//!     meta.json     path, title, first and last opened
//!     edits.json    every edit, oldest first (see below)
//!     blocks.txt    the document as "[id] (tag) text" lines; Claude greps this file
//!     work.json     what the document is about and which project it belongs to
//!
//! Edit: {id, t, turn, tag, anchor: {block, prev, next, section}, attrs, content, question,
//!        source, removed}
//!   t        creation time, ms since the epoch; the reader filters on it
//!   anchor   block id plus neighbours, so an edit survives small changes to the document
//!   removed  true once the reader deletes it. The record stays in the file and is not shown;
//!            {removed: false} brings it back as it was (see patch_edit()).
use crate::util::{self, dirs, html_escape, now_ms, read_json, short_id, squash, write_atomic};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Debug)]
pub struct Doc {
    pub id: String,
    pub path: PathBuf,
    pub dir: PathBuf,
    pub name: String,
    /// "html", "md" or "text"
    pub kind: &'static str,
    pub title: String,
}

impl Doc {
    pub fn to_json(&self) -> Value {
        json!({ "id": self.id, "path": self.path, "dir": self.dir, "name": self.name, "type": self.kind, "title": self.title })
    }
}

fn docs() -> &'static Mutex<HashMap<String, Doc>> {
    static D: OnceLock<Mutex<HashMap<String, Doc>>> = OnceLock::new();
    D.get_or_init(Default::default)
}
/// Serialises read-modify-write of the edit files.
fn edit_lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(Default::default)
}

pub fn doc_dir(id: &str) -> PathBuf {
    dirs().data.join("docs").join(id)
}

/// find_ci() - byte offset of @needle in @hay, ignoring ASCII case. @needle must be lower case.
pub fn find_ci(hay: &str, needle: &str, from: usize) -> Option<usize> {
    let (h, n) = (hay.as_bytes(), needle.as_bytes());
    if n.is_empty() || h.len() < n.len() { return None; }
    (from..=h.len() - n.len()).find(|&i| h[i..i + n.len()].iter().zip(n).all(|(a, b)| a.to_ascii_lowercase() == *b))
}

fn title_of(kind: &str, src: &str) -> Option<String> {
    let t = if kind == "html" {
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

/// open_doc() - register a document by path.
/// @file: path to an .html, .md or text file.
///
/// Return: the document, or a message when the file is missing or not a regular file.
pub fn open_doc(file: &Path) -> Result<Doc, String> {
    let real = fs::canonicalize(file).map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { "no such file".to_string() } else { e.to_string() })?;
    let meta = fs::metadata(&real).map_err(|e| e.to_string())?;
    if !meta.is_file() { return Err("not a file".into()); }
    if meta.len() > 64 * 1024 * 1024 { return Err("file is larger than 64 MB".into()); }
    let ext = real.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let kind = match ext.as_str() { "html" | "htm" | "xhtml" => "html", "md" | "markdown" | "mdx" => "md", _ => "text" };
    let bytes = fs::read(&real).map_err(|e| e.to_string())?;
    if kind == "text" && bytes.iter().take(4096).any(|b| *b == 0) { return Err("not a text document".into()); }
    let src = String::from_utf8_lossy(&bytes[..bytes.len().min(256 * 1024)]);
    let name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let doc = Doc {
        id: short_id(&real.to_string_lossy()),
        dir: real.parent().unwrap_or(Path::new("/")).to_path_buf(),
        title: title_of(kind, &src).unwrap_or_else(|| name.clone()),
        name, kind, path: real,
    };
    let meta_file = doc_dir(&doc.id).join("meta.json");
    let first = read_json(&meta_file).and_then(|m| m["first"].as_u64()).unwrap_or_else(now_ms);
    let _ = write_atomic(&meta_file, json!({ "path": doc.path, "title": doc.title, "first": first, "last": now_ms() }).to_string().as_bytes());
    docs().lock().unwrap().insert(doc.id.clone(), doc.clone());
    Ok(doc)
}

/// get_doc() - a document by id. After a server restart the document is reopened from its meta file.
pub fn get_doc(id: &str) -> Option<Doc> {
    if !id.bytes().all(|b| b.is_ascii_hexdigit()) || id.len() != 12 { return None; }
    if let Some(d) = docs().lock().unwrap().get(id) { return Some(d.clone()); }
    let meta = read_json(&doc_dir(id).join("meta.json"))?;
    open_doc(Path::new(meta["path"].as_str()?)).ok().filter(|d| d.id == id)
}

/// recent_docs() - documents opened before, most recent first.
pub fn recent_docs(limit: usize) -> Vec<Value> {
    let mut out: Vec<(u64, Value)> = Vec::new();
    let Ok(rd) = fs::read_dir(dirs().data.join("docs")) else { return vec![] };
    for e in rd.flatten() {
        let id = e.file_name().to_string_lossy().into_owned();
        let Some(m) = read_json(&e.path().join("meta.json")) else { continue };
        let Some(path) = m["path"].as_str() else { continue };
        if !Path::new(path).is_file() { continue; }
        let edits = list_edits(&id).iter().filter(|e| e["removed"] != true).count();
        out.push((m["last"].as_u64().unwrap_or(0), json!({ "id": id, "path": path, "title": m["title"], "last": m["last"], "edits": edits })));
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out.into_iter().take(limit).map(|(_, v)| v).collect()
}

const PAGE_CSS: &str = r#"@font-face{font-family:"Margin Serif";src:url(/fonts/margin-serif.woff2) format("woff2");font-weight:400 700;font-style:normal}
@font-face{font-family:"Margin Serif";src:url(/fonts/margin-serif-italic.woff2) format("woff2");font-weight:400 700;font-style:italic}
@font-face{font-family:"Margin Sans";src:url(/fonts/margin-sans.woff2) format("woff2");font-weight:400 700}
@font-face{font-family:"Margin Mono";src:url(/fonts/margin-mono.woff2) format("woff2");font-weight:400 700}
:root{color-scheme:light dark;--bg:light-dark(#fdfdfb,#111113);--ink:light-dark(#1e1d1a,#e7e6e3);--mute:light-dark(#5c5b56,#b6b4b0);--rule:light-dark(#dfdeda,#2d2d31);--code:light-dark(#f6f6f3,#171719);--link:light-dark(#0b4fa8,#8ab8ff);--sans:"Margin Sans","IBM Plex Sans",system-ui,sans-serif;--mono:"Margin Mono","JetBrains Mono",ui-monospace,monospace}
body{margin:0;background:var(--bg);color:var(--ink);font:400 17px/28px "Margin Serif","Source Serif 4",Georgia,serif;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
main{max-width:34em;margin:0 auto;padding:48px 24px 96px}
h1,h2{font-family:var(--sans);font-weight:600;letter-spacing:-.01em}h1{font-size:32px;line-height:40px;margin:0 0 24px}h2{font-size:24px;line-height:32px;margin:48px 0 16px}
h3,h4{font-family:var(--mono);font-weight:600}h3{font-size:16px;line-height:28px;margin:32px 0 8px}h4{font-size:14px;line-height:24px;margin:24px 0 8px}
p,ul,ol,dl,blockquote,table,pre,figure{margin:0 0 16px}li{margin:4px 0}
pre{background:var(--code);border-radius:6px;padding:12px 16px;overflow-x:auto;font:400 14px/24px var(--mono)}code{font-family:var(--mono);font-size:.84em}pre code{font-size:inherit}
a{color:var(--link);text-underline-offset:.15em}table{border-collapse:collapse;font-size:15px;line-height:24px}th,td{border-bottom:1px solid var(--rule);padding:4px 16px 4px 0;text-align:left;vertical-align:top}th{font-family:var(--sans);font-size:13px;font-weight:600}
blockquote{border-left:2px solid var(--rule);margin-left:0;padding-left:16px;color:var(--mute)}img{max-width:100%}hr{border:0;border-top:1px solid var(--rule);margin:32px 0}"#;

fn page(title: &str, body: &str) -> Vec<u8> {
    format!("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>{}</title><style>{}</style></head><body><main>{}</main></body></html>", html_escape(title), PAGE_CSS, body).into_bytes()
}

/// markdown() - CommonMark with tables, strikethrough, task lists and footnotes, as HTML.
pub fn markdown(src: &str) -> String {
    use pulldown_cmark::{html, Options, Parser};
    let opts = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_FOOTNOTES;
    let mut out = String::with_capacity(src.len() * 3 / 2);
    html::push_html(&mut out, Parser::new_ext(src, opts));
    out
}

/// render_doc() - the document as an HTML page.
///
/// HTML files are served as written. Markdown and plain text are rendered into a plain page.
/// The page is served from /docfile/<id>/, so its relative links resolve to its own directory.
pub fn render_doc(doc: &Doc) -> std::io::Result<Vec<u8>> {
    let bytes = fs::read(&doc.path)?;
    if doc.kind == "html" { return Ok(bytes); }
    let src = String::from_utf8_lossy(&bytes);
    if doc.kind == "md" { return Ok(page(&doc.title, &markdown(&src))); }
    let mut body = String::new();
    for para in src.split("\n\n").map(str::trim_end).filter(|p| !p.trim().is_empty()) {
        body.push_str("<p style=\"white-space:pre-wrap\">");
        body.push_str(&html_escape(para.trim_start_matches('\n')));
        body.push_str("</p>\n");
    }
    Ok(page(&doc.title, &body))
}

/// strip_html() - text of an HTML string: tags dropped, script/style/svg/nav content dropped,
/// block ends turned into newlines, common entities decoded.
pub fn strip_html(src: &str) -> String {
    let mut out = String::with_capacity(src.len() / 2);
    let mut i = 0;
    let b = src.as_bytes();
    while i < b.len() {
        if b[i] != b'<' {
            let j = src[i..].find('<').map(|o| i + o).unwrap_or(b.len());
            out.push_str(&src[i..j]);
            i = j;
            continue;
        }
        let Some(end) = src[i..].find('>').map(|o| i + o) else { break };
        let tag = &src[i + 1..end];
        let name: String = tag.trim_start_matches('/').chars().take_while(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
        if !tag.starts_with('/') && matches!(name.as_str(), "script" | "style" | "svg" | "nav" | "head" | "template") {
            let close = format!("</{name}");
            i = match find_ci(src, &close, end) { Some(c) => src[c..].find('>').map(|o| c + o + 1).unwrap_or(b.len()), None => b.len() };
            out.push(' ');
            continue;
        }
        if matches!(name.as_str(), "p" | "div" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "li" | "tr" | "pre" | "dd" | "dt" | "br" | "table" | "section" | "blockquote") { out.push('\n'); } else if matches!(name.as_str(), "td" | "th") { out.push(' '); }
        i = end + 1;
    }
    let out = out.replace("&lt;", "<").replace("&gt;", ">").replace("&nbsp;", " ").replace("&quot;", "\"").replace("&#39;", "'").replace("&amp;", "&");
    let mut clean = String::with_capacity(out.len());
    for line in out.lines().map(squash).filter(|l| !l.is_empty()) { clean.push_str(&line); clean.push('\n'); }
    clean
}

/// doc_text() - plain text of a document, at most @max characters. Used to work out what the
/// document is about.
pub fn doc_text(doc: &Doc, max: usize) -> String {
    let Ok(bytes) = fs::read(&doc.path) else { return String::new() };
    let src = String::from_utf8_lossy(&bytes);
    let text = if doc.kind == "html" { strip_html(&src) } else { src.into_owned() };
    text.chars().take(max).collect()
}

// ------------------------------------------------------------------------------------ edits

fn edits_file(id: &str) -> PathBuf {
    doc_dir(id).join("edits.json")
}

pub fn list_edits(id: &str) -> Vec<Value> {
    match read_json(&edits_file(id)) { Some(Value::Array(a)) => a, _ => vec![] }
}

/// save_edit() - append an edit, or merge into the edit with the same id.
///
/// Return: the stored edit, or a message when the edit is malformed.
pub fn save_edit(id: &str, mut edit: Value) -> Result<Value, String> {
    let Some(o) = edit.as_object_mut() else { return Err("edit must be an object".into()) };
    if !o.get("tag").is_some_and(Value::is_string) { return Err("edit needs a tag".into()); }
    if !o.get("id").is_some_and(|v| v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 64)) { o.insert("id".into(), json!(format!("e{}", util::random_hex(6)))); }
    if !o.get("t").is_some_and(Value::is_number) { o.insert("t".into(), json!(now_ms())); }
    let _g = edit_lock().lock().unwrap();
    let mut all = list_edits(id);
    match all.iter_mut().find(|e| e["id"] == edit["id"]) {
        Some(slot) => { if let (Some(a), Some(b)) = (slot.as_object_mut(), edit.as_object()) { for (k, v) in b { a.insert(k.clone(), v.clone()); } } edit = slot.clone(); }
        None => all.push(edit.clone()),
    }
    write_atomic(&edits_file(id), serde_json::to_vec(&all).unwrap().as_slice()).map_err(|e| e.to_string())?;
    Ok(edit)
}

/// patch_edit() - change fields of one edit.
/// @id:      document id.
/// @edit_id: the edit.
/// @patch:   fields to set. {removed: true} removes the edit from view; the record is kept.
///           {removed: false} restores it: the mark is dropped, so the record reads exactly as
///           it did before the removal, with its own time and anchor.
///
/// Return: the edit after the change, or None when the document has no such edit or the file
/// cannot be written.
pub fn patch_edit(id: &str, edit_id: &str, patch: &Value) -> Option<Value> {
    let _g = edit_lock().lock().unwrap();
    let mut all = list_edits(id);
    let e = all.iter_mut().find(|e| e["id"] == edit_id)?;
    if let (Some(a), Some(b)) = (e.as_object_mut(), patch.as_object()) {
        for (k, v) in b {
            if k == "id" { continue; }
            if k == "removed" && v != &Value::Bool(true) { a.remove(k); } else { a.insert(k.clone(), v.clone()); }
        }
    }
    let out = e.clone();
    write_atomic(&edits_file(id), serde_json::to_vec(&all).unwrap().as_slice()).ok()?;
    Some(out)
}

/// save_blocks() - store the reader's block list as a greppable text file.
/// @blocks: [{id, tag, text, section}], in document order.
///
/// Return: path of blocks.txt.
pub fn save_blocks(id: &str, blocks: &[Value]) -> std::io::Result<PathBuf> {
    let file = doc_dir(id).join("blocks.txt");
    let mut out = String::new();
    let mut section = String::new();
    for b in blocks {
        let s = b["section"].as_str().unwrap_or("");
        if !s.is_empty() && s != section { section = s.to_string(); out.push_str("\n## "); out.push_str(&squash(s)); out.push('\n'); }
        let text: String = squash(b["text"].as_str().unwrap_or("")).chars().take(1200).collect();
        out.push_str(&format!("[{}] ({}) {}\n", squash(b["id"].as_str().unwrap_or("")), squash(b["tag"].as_str().unwrap_or("")), text));
    }
    write_atomic(&file, out.as_bytes())?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_and_text() {
        assert_eq!(title_of("html", "<html><head><TITLE lang=en> A &amp; B\n</Title>").as_deref(), Some("A & B"));
        assert_eq!(title_of("html", "<p>no title</p>"), None);
        assert_eq!(title_of("md", "intro\n# The Title\n## sub").as_deref(), Some("The Title"));
        assert_eq!(find_ci("abcDEF", "def", 0), Some(3));
        assert_eq!(find_ci("abc", "abcd", 0), None);
        let t = strip_html("<head><title>x</title></head><nav>skip</nav><h1>Head</h1><p>a &lt; b <b>bold</b></p><script>var x = '<p>no</p>';</script><ul><li>one</li><li>two</li></ul><table><tr><td>1</td><td>2</td></tr></table>");
        assert_eq!(t, "Head\na < b bold\none\ntwo\n1 2\n");
    }

    #[test]
    fn a_removed_edit_is_kept_and_comes_back_as_it_was() {
        let doc = "0123456789ab";
        let first = json!({ "id": "e1", "t": 1_700_000_000_000u64, "tag": "note", "anchor": { "block": "b1", "prev": "b0", "next": "b2", "section": "1. Neuron" }, "attrs": {}, "content": "<p>first</p>", "question": "why" });
        let second = json!({ "id": "e2", "t": 1_700_000_060_000u64, "tag": "gloss", "anchor": { "block": "b1" }, "attrs": { "phrase": "weighted sum" }, "content": "a sum with weights" });
        assert_eq!(save_edit(doc, first.clone()).unwrap(), first);
        save_edit(doc, second.clone()).unwrap();

        let gone = patch_edit(doc, "e1", &json!({ "removed": true })).unwrap();
        assert_eq!(gone["removed"], true);
        assert_eq!(gone["t"], first["t"], "removal does not touch the time");
        assert_eq!(list_edits(doc).len(), 2, "the removed record stays in the file");
        assert_eq!(list_edits(doc).iter().filter(|e| e["removed"] != true).count(), 1, "and is not among the edits that are shown");

        let back = patch_edit(doc, "e1", &json!({ "removed": false })).unwrap();
        assert_eq!(back, first, "restored: the record is what it was before the removal");
        assert_eq!(list_edits(doc), vec![first.clone(), second.clone()], "in its old place in the file, oldest first");

        // a patch cannot rename an edit, and an unknown edit is reported
        assert_eq!(patch_edit(doc, "e2", &json!({ "id": "other", "content": "changed" })).unwrap()["id"], "e2");
        assert_eq!(list_edits(doc)[1]["content"], "changed");
        assert!(patch_edit(doc, "nope", &json!({ "removed": false })).is_none());
        // restoring an edit that was never removed changes nothing
        assert_eq!(patch_edit(doc, "e1", &json!({ "removed": false })).unwrap(), first);
    }

    #[test]
    fn markdown_renders_tables_and_code() {
        let h = markdown("# T\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```py\nx = 1\n```\n");
        assert!(h.contains("<h1>T</h1>") && h.contains("<table>") && h.contains("<td>1</td>") && h.contains("<pre><code class=\"language-py\">x = 1\n</code></pre>"), "{h}");
    }
}
