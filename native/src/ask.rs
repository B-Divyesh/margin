//! ask.rs - the ask bar's state: questions, turns, and Claude's events as edits.
//!
//! The window is a page of the Margin server (client.rs). A question goes out as
//! POST /api/doc/:id/ask with the marked passage, its neighbours and the edits near it; the
//! answer streams back on the document's event stream as {kind: "claude", turn, type}:
//!
//!     turn_start, status, steered        the ask bar's status line
//!     start {id, tag, attrs}             an op begins: an edit is begun in the document
//!     delta {id, text}                   more of its content
//!     end {id, tag, attrs, content}      it is complete: the edit is finished and stored
//!     turn_end {ok, error, stray}        the answer is over (error "stopped" after Stop)
//!
//! as web/app.js onClaude() and endTurn() handle them. The edits are made and stored by the
//! page, not by the server: a finished edit is POSTed to /api/doc/:id/edits. Ops that act on
//! the Workspace (open, propose, hint, step) have no place in this window; goto moves the view
//! and none says why nothing was added.
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::Instant;

/// Tags that are not edits (web/app.js WORK_TAGS).
pub const WORK_TAGS: &[&str] = &["open", "propose", "hint", "goto", "step", "none"];

/// What a question without words asks with Shift+Enter (web/app.js sendAsk()).
pub const DEEPER: &str = "Go deeper: start at the step the earlier note skipped, then a worked example with small numbers.";

/// Op - one op of an answer.
#[derive(Debug, Default)]
pub struct Op {
    /// the edit made for it, if it has a place in the document
    pub edit: Option<String>,
    pub content: String,
    /// its end arrived
    pub ended: bool,
}

/// Turn - one question and its answer.
#[derive(Debug)]
pub struct Turn {
    pub question: String,
    /// the block the question is about
    pub focus: String,
    pub ops: HashMap<String, Op>,
    /// edits finished and stored
    pub made: Vec<String>,
    /// turn_end, once it arrived
    pub result: Option<Value>,
    pub stopping: bool,
    pub none: Option<String>,
    pub acted: usize,
    pub dropped: usize,
    pub t0: Instant,
    /// the view went to its first edit
    pub revealed: bool,
}

impl Turn {
    pub fn new(question: &str, focus: &str) -> Turn {
        Turn { question: question.into(), focus: focus.into(), ops: HashMap::new(), made: vec![], result: None, stopping: false, none: None, acted: 0, dropped: 0, t0: Instant::now(), revealed: false }
    }
    pub fn running(&self) -> bool {
        self.result.is_none()
    }
}

/// status_text() - the ask bar's line for a status event (web/app.js STATUS_TEXT).
pub fn status_text(ev: &Value) -> String {
    let tool = ev["tool"].as_str().unwrap_or("");
    let known = match tool {
        "mcp__margin__search_doc" => Some("searching the document"),
        "mcp__margin__read_block" => Some("reading a passage"),
        "mcp__margin__outline" => Some("reading the outline"),
        "mcp__margin__code_links" => Some("finding the code"),
        "mcp__margin__reader_profile" => Some("noting what you know"),
        "Task" => Some("asking a helper agent"),
        "Skill" => Some("loading a skill"),
        _ => None,
    };
    match ev["text"].as_str().unwrap_or("") {
        "looking" => format!("{} …", known.map(String::from).unwrap_or_else(|| format!("looking at {}", ev["detail"].as_str().map(|d| d.rsplit('/').next().unwrap_or(d)).unwrap_or("the document")))),
        "writing" => "writing …".into(),
        "thinking" => "thinking …".into(),
        "connectors" => "looking in your connected services …".into(),
        "retrying" => match ev["attempt"].as_u64() {
            Some(n) => format!("retrying ({n}) …"),
            None => "retrying …".into(),
        },
        "limit" => "Claude usage limit reached".into(),
        _ => "asking …".into(),
    }
}

/// end_line() - what the ask bar says when a turn is over (web/app.js endTurn()).
pub fn end_line(t: &Turn, r: &Value) -> Option<String> {
    if r["ok"] != true {
        let err = r["error"].as_str().unwrap_or("no answer");
        return Some(if err == "stopped" { "stopped".into() } else if err.starts_with("Claude ") { err.into() } else { format!("Claude: {err}") });
    }
    let made = t.ops.values().any(|o| o.edit.is_some());
    if t.dropped > 0 && !made && t.acted == 0 {
        return Some(format!("Left out: {} outside the workspace.", if t.dropped == 1 { "a file".to_string() } else { format!("{} files", t.dropped) }));
    }
    if let Some(n) = &t.none {
        if !made && t.acted == 0 {
            return Some(if n.is_empty() { "Nothing to add.".into() } else { format!("Nothing to add: {n}") });
        }
    }
    if !made && t.acted == 0 && t.ops.is_empty() && r["stray"].as_str().is_none_or(str::is_empty) {
        return Some("No edit was made. Try asking more specifically.".into());
    }
    None
}

/// edit_record() - the record of an edit that starts to stream (web/app.js onClaude()).
pub fn edit_record(id: &str, turn: &str, tag: &str, attrs: &Value, question: &str) -> Value {
    json!({ "id": id, "t": crate::edits::now_ms() as u64, "turn": turn, "tag": tag, "attrs": attrs, "question": question, "source": "typed" })
}

/// shown_words() - a block's text as the ask bar shows it. A dd block's text is its term, ": "
/// and its own words, as the web reader reads it (the block's id comes from that text). A term
/// that ends in ':' then reads "Date:: 24 December", so the second colon is left out here only.
pub fn shown_words(tag: &str, text: &str) -> String {
    match text.find(":: ") {
        Some(i) if tag == "dd" => format!("{}{}", &text[..i + 1], &text[i + 2..]),
        _ => text.to_string(),
    }
}

// ------------------------------------------------------------------------------ word diff

/// diff() - which words of @a and @b the two share, in order (a longest common subsequence
/// of their words). Return: (for each word of @a: kept, for each word of @b: kept), with the
/// byte range of each word.
pub fn diff(a: &str, b: &str) -> (Vec<(std::ops::Range<usize>, bool)>, Vec<(std::ops::Range<usize>, bool)>) {
    let words = |s: &str| -> Vec<std::ops::Range<usize>> {
        let mut out = vec![];
        let mut start = None;
        for (i, c) in s.char_indices() {
            match (c.is_whitespace(), start) {
                (true, Some(st)) => {
                    out.push(st..i);
                    start = None;
                }
                (false, None) => start = Some(i),
                _ => {}
            }
        }
        if let Some(st) = start {
            out.push(st..s.len());
        }
        out
    };
    let (wa, wb) = (words(a), words(b));
    let (n, m) = (wa.len().min(2000), wb.len().min(2000));
    // lcs[i][j]: the longest common run of wa[i..] and wb[j..]
    let mut lcs = vec![0u16; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            lcs[at(i, j)] = if a[wa[i].clone()] == b[wb[j].clone()] { lcs[at(i + 1, j + 1)] + 1 } else { lcs[at(i + 1, j)].max(lcs[at(i, j + 1)]) };
        }
    }
    let (mut ka, mut kb) = (vec![false; wa.len()], vec![false; wb.len()]);
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if a[wa[i].clone()] == b[wb[j].clone()] {
            ka[i] = true;
            kb[j] = true;
            i += 1;
            j += 1;
        } else if lcs[at(i + 1, j)] >= lcs[at(i, j + 1)] {
            i += 1;
        } else {
            j += 1;
        }
    }
    (wa.into_iter().zip(ka).collect(), wb.into_iter().zip(kb).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_taken_out_and_put_in() {
        let (a, b) = diff("the quick brown fox", "the slow brown dog");
        let out: Vec<bool> = a.iter().map(|x| x.1).collect();
        let inn: Vec<bool> = b.iter().map(|x| x.1).collect();
        assert_eq!(out, vec![true, false, true, false]);
        assert_eq!(inn, vec![true, false, true, false]);
        assert_eq!(&"the slow brown dog"[b[1].0.clone()], "slow");
    }

    #[test]
    fn a_term_with_its_own_colon_is_shown_with_one() {
        assert_eq!(shown_words("dd", "Date:: 24 December 2026"), "Date: 24 December 2026");
        assert_eq!(shown_words("dd", "Date: 24 December 2026"), "Date: 24 December 2026");
        assert_eq!(shown_words("p", "a C++ name std:: vector"), "a C++ name std:: vector", "only a dd's term is joined with ': '");
    }

    #[test]
    fn end_lines_follow_the_web_reader() {
        let t = Turn::new("q", "b1");
        assert_eq!(end_line(&t, &json!({"ok": false, "error": "stopped"})).as_deref(), Some("stopped"));
        assert_eq!(end_line(&t, &json!({"ok": false, "error": "mock failure"})).as_deref(), Some("Claude: mock failure"));
        assert_eq!(end_line(&t, &json!({"ok": true, "stray": ""})).as_deref(), Some("No edit was made. Try asking more specifically."));
        let mut t2 = Turn::new("q", "b1");
        t2.none = Some("the context already answers it".into());
        assert_eq!(end_line(&t2, &json!({"ok": true})).as_deref(), Some("Nothing to add: the context already answers it"));
    }
}
