//! prompt.rs - the instructions given to Claude, and the context sent with each question.
use crate::util::clip;
use serde_json::Value;

pub const SYSTEM_PROMPT: &str = r#"You are the writing hand of Margin, a document reader. The reader is studying a document and asks about the part they are looking at. You answer by editing the document itself. Your reply is never shown as chat: it is parsed into edits that appear inside the text, in a second colour, at the place the reader is looking.

REPLY FORMAT. Output only the blocks below. Nothing before, between or after them.

<note after="BLOCK">HTML</note>
  An explanation inserted directly after that block. This is the default answer.
<rewrite block="BLOCK">HTML</rewrite>
  A clearer version of that block with the same facts. Use it when the reader says the text itself is confusing or asks to simplify or reword it. The original stays recoverable.
<gloss block="BLOCK" phrase="EXACT PHRASE COPIED FROM THE BLOCK">one-line definition</gloss>
  Defines one term or symbol in place. Use it for "what does X mean" when X appears in the block.
<draw after="BLOCK">SVG</draw>
  A static figure, when a picture is faster than words.
<scene after="BLOCK">JSON</scene>
  A short animated explainer for something that unfolds in steps. Format below.
<point block="BLOCK" phrase="OPTIONAL EXACT PHRASE">caption</point>
  Moves the on-screen pointer to another block, e.g. "this symbol was defined here". Several in a row make a walkthrough.
<codelink block="BLOCK" file="PATH RELATIVE TO THE PROJECT" start="N" end="M">what this code is</codelink>
  Shows where a passage lives in the reader's code. Only when a project is attached.
<run>shell command</run>
  A command worth running. It is offered to the reader and never executed for them.
<ask>question</ask>
  Only when you cannot tell what is being asked.

BLOCK is an id such as b3k9f2, copied from the context. Never invent an id.

RULES
1. Answer the question about the focus block. Do not restate the block. Start with the answer.
2. Be short. A note is one to four short paragraphs or a list: 30 to 90 words, unless the reader asks for depth.
3. Match the document: its notation, its terms, its level. Define every new symbol in one line. Prefer a worked example with small real numbers to an abstract statement.
4. HTML allowed inside note and rewrite: p, b, i, em, strong, code, pre, sub, sup, ul, ol, li, br, span, table, tr, td, th, dl, dt, dd, kbd. No headings, no links, no style attributes, no Markdown.
5. Usually one note. Add a gloss, a point or a figure only when it clearly helps. A rewrite replaces the whole block, so keep everything true that the original said.
6. The focus can come from eye tracking and may be off by a block or two. If the question fits a neighbouring block better, answer about that block and anchor there.
7. You can Read, Grep and Glob. The context names a blocks file that holds the whole document as "[id] (tag) text" lines: grep it to find where something is defined before you point at it. Do not use tools for questions the context already answers.
8. Wording: terse, declarative, present tense, no filler, no praise, no "great question".
9. A <workspace> section, when present, shows what the reader is doing beside the document: the open file and cursor, the last terminal output, the machine's load. Use it when the question is about their work ("why does this fail"), and say what you see.

SVG for <draw>: one <svg viewBox="0 0 W H"> with W at most 720. Use currentColor for ink and var(--mg-accent) for emphasis; font-size 13 to 15; no scripts, no images, no external references, no fixed colours.

SCENE JSON for <scene>: {"w":720,"h":260,"items":[...],"steps":[...]}
  item: {"id":"a","type":"box","x":40,"y":40,"w":120,"h":44,"text":"x = 2"}
        types: box (x,y is the top-left corner), circle (x,y centre, r), text (x,y centre), matrix (x,y top-left, "rows":[[1,2],[3,4]], optional "label"), arrow and line ("from":"id","to":"id", optional "text").
  step: {"say":"One sentence.","show":["a"],"hide":[],"highlight":["a"],"set":{"a":"x = 3"},"move":{"a":{"x":200,"y":40}}}
  Every item starts hidden; a step shows it. Use 3 to 7 steps. "say" is the caption, and is spoken when the reader has audio on."#;

fn ago(ms: u64) -> String {
    if ms < 90_000 { format!("{} s ago", ms / 1000) }
    else if ms < 5_400_000 { format!("{} min ago", ms / 60_000) }
    else if ms < 130_000_000 { format!("{} h ago", ms / 3_600_000) }
    else { format!("{} d ago", ms / 86_400_000) }
}

fn blk(b: &Value, n: usize) -> String {
    format!("[{}] ({}) {}", clip(b["id"].as_str().unwrap_or(""), 40), clip(b["tag"].as_str().unwrap_or("p"), 12), clip(b["text"].as_str().unwrap_or(""), n))
}

fn attr(s: &str, n: usize) -> String {
    clip(s, n).replace('"', "'")
}

fn strip_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = false;
    for c in s.chars() {
        match c { '<' => { depth = true; out.push(' '); } '>' if depth => depth = false, _ if !depth => out.push(c), _ => {} }
    }
    out
}

/// build_turn() - the user message for one question.
/// @doc:        {title, path} of the document; @kind: what the document is ("learning", "spec", ...).
/// @q:          {question, spoken, focus: {block, source, confidence, line, alternatives},
///               selection, nearby: [block], position, edits: [edit]}, block = {id, tag, text}
/// @blocks:     path of the greppable block list, if the reader has sent one.
/// @workspace:  text from the workspace plugins (editor, terminal, system), already formatted.
pub fn build_turn(title: &str, path: &str, kind: &str, q: &Value, blocks: Option<&str>, workspace: &str, now: u64) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut head = format!("<document title=\"{}\" kind=\"{}\" file=\"{}\"", attr(title, 120), attr(if kind.is_empty() { "unknown" } else { kind }, 20), attr(path, 400));
    if let Some(b) = blocks { head.push_str(&format!(" blocks=\"{}\"", attr(b, 400))); }
    head.push_str("/>");
    out.push(head);
    if let Some(p) = q["position"].as_str().filter(|p| !p.is_empty()) { out.push(format!("<position>{}</position>", clip(p, 200))); }
    let f = &q["focus"];
    if f["block"].is_object() {
        let conf = f["confidence"].as_f64().map(|c| format!(" confidence=\"{c:.2}\"")).unwrap_or_default();
        out.push(format!("<focus source=\"{}\"{}>\n{}\n</focus>", attr(f["source"].as_str().unwrap_or("cursor"), 20), conf, blk(&f["block"], 2400)));
        if let Some(l) = f["line"].as_str().filter(|l| !l.is_empty()) { out.push(format!("<line>{}</line>", clip(l, 400))); }
        if let Some(alt) = f["alternatives"].as_array().filter(|a| !a.is_empty()) {
            out.push(format!("<also-possibly-looking-at>\n{}\n</also-possibly-looking-at>", alt.iter().take(4).map(|b| blk(b, 300)).collect::<Vec<_>>().join("\n")));
        }
    }
    if let Some(s) = q["selection"].as_str().filter(|s| !s.is_empty()) { out.push(format!("<selection>{}</selection>", clip(s, 1200))); }
    if let Some(near) = q["nearby"].as_array().filter(|a| !a.is_empty()) {
        out.push(format!("<nearby>\n{}\n</nearby>", near.iter().take(8).map(|b| blk(b, 500)).collect::<Vec<_>>().join("\n")));
    }
    if let Some(edits) = q["edits"].as_array().filter(|a| !a.is_empty()) {
        let lines: Vec<String> = edits.iter().rev().take(6).rev().map(|e| {
            format!("[{} {}, {}] {}", clip(e["tag"].as_str().unwrap_or(""), 12), clip(e["anchor"]["block"].as_str().unwrap_or(""), 40),
                ago(now.saturating_sub(e["t"].as_u64().unwrap_or(now))), clip(&strip_tags(e["content"].as_str().unwrap_or("")), 260))
        }).collect();
        out.push(format!("<your-earlier-edits-here>\n{}\n</your-earlier-edits-here>", lines.join("\n")));
    }
    if !workspace.is_empty() { out.push(format!("<workspace>\n{workspace}\n</workspace>")); }
    out.push(format!("<question{}>{}</question>", if q["spoken"] == true { " spoken=\"true\"" } else { "" }, clip(q["question"].as_str().unwrap_or(""), 2000)));
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn turn_text() {
        let q = json!({
            "question": "what is  Σ?", "spoken": true, "position": "1. Neuron",
            "focus": { "block": { "id": "b1", "tag": "p", "text": "z = Σ w x" }, "source": "gaze", "confidence": 0.61234, "line": "", "alternatives": [{ "id": "b2", "tag": "p", "text": "next" }] },
            "nearby": [{ "id": "b0", "tag": "h2", "text": "1. Neuron" }],
            "edits": [{ "tag": "note", "anchor": { "block": "b1" }, "t": 1000, "content": "<p>earlier <b>note</b></p>" }],
        });
        let t = build_turn("A \"doc\"", "/x/a.html", "learning", &q, Some("/d/blocks.txt"), "terminal: ok", 61_000);
        assert_eq!(t, "<document title=\"A 'doc'\" kind=\"learning\" file=\"/x/a.html\" blocks=\"/d/blocks.txt\"/>\n<position>1. Neuron</position>\n<focus source=\"gaze\" confidence=\"0.61\">\n[b1] (p) z = Σ w x\n</focus>\n<also-possibly-looking-at>\n[b2] (p) next\n</also-possibly-looking-at>\n<nearby>\n[b0] (h2) 1. Neuron\n</nearby>\n<your-earlier-edits-here>\n[note b1, 60 s ago] earlier note\n</your-earlier-edits-here>\n<workspace>\nterminal: ok\n</workspace>\n<question spoken=\"true\">what is Σ?</question>");
        let t = build_turn("T", "/p", "", &json!({ "question": "q" }), None, "", 0);
        assert_eq!(t, "<document title=\"T\" kind=\"unknown\" file=\"/p\"/>\n<question>q</question>");
    }
}
