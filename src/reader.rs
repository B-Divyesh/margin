//! reader.rs - what Margin knows about the reader, sent with every question as one line.
//!
//!     <reader audience="..." knows="..." opened-expands="..." asked="..."/>
//!
//! Only stated or observed facts go in; nothing is inferred (Wittwer, Nückles & Renkl 2004:
//! explanations improved with valid information about the listener, and got worse with wrong
//! information than with none):
//!
//!   audience        the reader the document says it is written for, found in its first text
//!                   ("This document assumes ...", "Prerequisites: ...")
//!   knows           what the reader wrote in Settings ("What you already know"), then what the
//!                   reader said about themselves in a question and Claude recorded with the
//!                   reader_profile tool
//!   opened-expands  the Expand blocks the reader opened in this document, newest first
//!   asked           the reader's last questions in this document, newest first
//!
//! Stored per user in <data>/reader.json: {stated, said: [{t, text}], docs: {id: {expands:
//! [{t, title, section}], asked: [{t, q, section}]}}}. The reader sees the line in Settings
//! and can clear it there.
use crate::util::{clip, dirs, now_ms, read_json, write_atomic};
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};

const KEEP: usize = 5;
const SAID: usize = 8;

fn state() -> &'static Mutex<Value> {
    static S: OnceLock<Mutex<Value>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(read_json(&file()).filter(Value::is_object).unwrap_or_else(|| json!({}))))
}
fn file() -> std::path::PathBuf { dirs().data.join("reader.json") }
fn save(v: &Value) { let _ = write_atomic(&file(), v.to_string().as_bytes()); }

/// push() - add @item to the list at @v, newest first, at most @keep, without repeating @key.
fn push(v: &mut Value, item: Value, key: &str, keep: usize) {
    if !v.is_array() { *v = json!([]); }
    let a = v.as_array_mut().unwrap();
    a.retain(|x| x[key] != item[key]);
    a.insert(0, item);
    a.truncate(keep);
}

/// asked() - the reader asked @q in document @doc at @section.
pub fn asked(doc: &str, q: &str, section: &str) {
    let q = clip(q.trim(), 80);
    if q.is_empty() { return; }
    let mut s = state().lock().unwrap();
    push(&mut s["docs"][doc]["asked"], json!({ "t": now_ms(), "q": q, "section": clip(section, 40) }), "q", KEEP);
    save(&s);
}

/// expanded() - the reader opened the Expand block @title at @section.
pub fn expanded(doc: &str, title: &str, section: &str) {
    let title = clip(title.trim().trim_start_matches("Expand:").trim(), 60);
    if title.is_empty() { return; }
    let mut s = state().lock().unwrap();
    push(&mut s["docs"][doc]["expands"], json!({ "t": now_ms(), "title": title, "section": clip(section, 40) }), "title", KEEP);
    save(&s);
}

/// said() - record what the reader said about what they know (the reader_profile tool).
pub fn said(text: &str) -> String {
    let text = clip(text.trim(), 120);
    if text.is_empty() { return "nothing recorded".into(); }
    let mut s = state().lock().unwrap();
    push(&mut s["said"], json!({ "t": now_ms(), "text": text }), "text", SAID);
    save(&s);
    format!("recorded: {text}")
}

/// set_stated() - what the reader wrote in Settings; "" clears it.
pub fn set_stated(text: &str) {
    let mut s = state().lock().unwrap();
    s["stated"] = json!(clip(text.trim(), 300));
    save(&s);
}

/// clear() - forget everything but the reader's own statement in Settings.
pub fn clear() {
    let mut s = state().lock().unwrap();
    let stated = s["stated"].clone();
    *s = json!({ "stated": stated });
    save(&s);
}

/// audience() - the sentence in which the document names its reader, from its first 6000 characters.
pub fn audience(text: &str) -> Option<String> {
    let head: String = text.chars().take(6000).collect();
    let low = head.to_ascii_lowercase();                                  // every cue is ASCII; this keeps byte offsets (to_lowercase() does not: K, İ)
    const CUES: &[&str] = &["this document assumes", "this course assumes", "this guide assumes", "this tutorial assumes", "assumes you know", "assumes the reader", "assumes familiarity", "you should know", "you should be familiar", "you need to know", "prerequisites:", "prerequisite:", "audience:", "is written for", "is for readers who", "intended for", "aimed at", "who this is for", "you will need"];
    let at = CUES.iter().filter_map(|c| low.find(c)).min()?;
    // the sentence around the cue, on character boundaries
    let start = head[..at].rfind(['.', '\n', '!', '?']).map(|i| i + 1).unwrap_or(0);
    let end = head[at..].find(['.', '\n']).map(|i| at + i).unwrap_or(head.len());
    let s = head[start..end].trim();
    (!s.is_empty()).then(|| clip(s, 160))
}

fn attr(s: &str) -> String { s.replace('"', "'") }

/// line() - the <reader/> line for document @doc, or "" when nothing is known.
/// @audience: what audience() found in the document, if anything.
pub fn line(doc: &str, audience: Option<&str>) -> String {
    let s = state().lock().unwrap().clone();
    let mut parts: Vec<String> = Vec::new();
    if let Some(a) = audience.filter(|a| !a.is_empty()) { parts.push(format!("audience=\"{}\"", attr(a))); }
    let mut knows: Vec<String> = Vec::new();
    if let Some(st) = s["stated"].as_str().filter(|x| !x.is_empty()) { knows.push(st.to_string()); }
    for x in s["said"].as_array().into_iter().flatten().take(4) { if let Some(t) = x["text"].as_str() { knows.push(t.to_string()); } }
    if !knows.is_empty() { parts.push(format!("knows=\"{}\"", attr(&clip(&knows.join("; "), 400)))); }
    let d = &s["docs"][doc];
    let list = |key: &str, field: &str| d[key].as_array().into_iter().flatten().filter_map(|x| x[field].as_str().map(|t| match x["section"].as_str().filter(|s| !s.is_empty()) { Some(sec) => format!("{t} ({sec})"), None => t.to_string() })).collect::<Vec<_>>().join("; ");
    let ex = list("expands", "title");
    if !ex.is_empty() { parts.push(format!("opened-expands=\"{}\"", attr(&ex))); }
    let q = list("asked", "q");
    if !q.is_empty() { parts.push(format!("asked=\"{}\"", attr(&q))); }
    if parts.is_empty() { return String::new(); }
    format!("<reader {}/>", parts.join(" "))
}

/// profile() - the record as the reader_profile tool and Settings show it, for document @doc.
pub fn profile(doc: &str, audience: Option<&str>) -> Value {
    let s = state().lock().unwrap().clone();
    json!({ "stated": s["stated"], "said": s["said"], "audience": audience, "expands": s["docs"][doc]["expands"], "asked": s["docs"][doc]["asked"], "line": line(doc, audience) })
}

/// with_reader() - put the reader line into a question, after the lines that describe the
/// document and the workspace (before <position> or <focus>).
pub fn with_reader(turn: String, line: &str) -> String {
    if line.is_empty() { return turn; }
    let mut out: Vec<&str> = Vec::new();
    let mut done = false;
    for l in turn.lines() {
        if !done && !(l.starts_with("<document ") || l.starts_with("<workspace-state ")) { out.push(line); done = true; }
        out.push(l);
    }
    if !done { out.push(line); }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_audience_sentence() {
        assert_eq!(audience("# Attention\n\nThis course assumes school maths and some Python. It builds a transformer.").as_deref(), Some("This course assumes school maths and some Python"));
        assert_eq!(audience("Intro\nPrerequisites: linear algebra, NumPy\nMore").as_deref(), Some("Prerequisites: linear algebra, NumPy"));
        assert_eq!(audience("A text that says nothing about who reads it."), None);
        // characters whose lowercase has another length in UTF-8 (Kelvin sign, dotted capital I, ẞ) before the cue
        let odd = format!("{}{} this document assumes basic physics. Then more.", "\u{212A}".repeat(10), "é".repeat(10));
        assert_eq!(audience(&odd).as_deref(), Some(format!("{}{} this document assumes basic physics", "\u{212A}".repeat(10), "é".repeat(10)).as_str()));
        assert_eq!(audience("İİİİ Ångström ẞ. Prerequisites: optics.").as_deref(), Some("Prerequisites: optics"));
        assert_eq!(audience("İİİİ THIS COURSE ASSUMES calculus").as_deref(), Some("İİİİ THIS COURSE ASSUMES calculus"));
    }

    #[test]
    fn the_line_holds_only_what_was_stated_or_seen() {
        let doc = "docA";
        assert_eq!(line(doc, None), "", "nothing known: no line");
        set_stated("school maths, Python; new to ML");
        asked(doc, "what is Σ here?", "2.1 Sums");
        asked(doc, "why \"columns\"?", "2.2");
        asked(doc, "what is Σ here?", "2.1 Sums");
        expanded(doc, "Expand: why √Dh", "4.3");
        let l = line(doc, Some("This course assumes school maths"));
        assert_eq!(l, "<reader audience=\"This course assumes school maths\" knows=\"school maths, Python; new to ML\" opened-expands=\"why √Dh (4.3)\" asked=\"what is Σ here? (2.1 Sums); why 'columns'? (2.2)\"/>");
        assert!(line("other", None).starts_with("<reader knows="), "the statement goes with every document; the questions stay with theirs");
        assert_eq!(said("  knows matrix products "), "recorded: knows matrix products");
        assert!(line(doc, None).contains("knows=\"school maths, Python; new to ML; knows matrix products\""));
        clear();
        assert_eq!(line(doc, None), "<reader knows=\"school maths, Python; new to ML\"/>", "clear keeps the reader's own statement");
        set_stated("");
        assert_eq!(line(doc, None), "");
        let t = with_reader("<document title=\"T\"/>\n<workspace-state root=\"/w\"/>\n<focus>\nx\n</focus>\n<question>q</question>".into(), "<reader knows=\"k\"/>");
        assert_eq!(t, "<document title=\"T\"/>\n<workspace-state root=\"/w\"/>\n<reader knows=\"k\"/>\n<focus>\nx\n</focus>\n<question>q</question>");
        assert_eq!(with_reader("a\nb".into(), ""), "a\nb");
    }
}
