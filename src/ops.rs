//! ops.rs - streaming parser for the reply protocol.
//!
//! Claude replies with tagged blocks ("ops"). The parser consumes the reply as it streams, in
//! chunks of any size, and emits events so the reader can render each op while it is written.
//!
//!     <note after="b12">HTML</note>            explanation inserted after a block
//!     <rewrite block="b12">HTML</rewrite>      clearer replacement for a block
//!     <gloss block="b12" phrase="x">..</gloss> definition attached to a phrase
//!     <draw after="b12">SVG</draw>             static drawing
//!     <scene after="b12">JSON</scene>          animated explainer
//!     <point block="b12">caption</point>       move the on-screen pointer
//!     <codelink block="b12" file="a.py" start="3" end="9">why</codelink>
//!     <run>shell command</run>                 suggestion, never executed automatically
//!     <ask>question for the reader</ask>
//!
//! Text outside any tag is collected and returned by end() as stray text, so a reply that
//! ignores the protocol is still shown (as a note).
//!
//! The parser is a state machine over bytes. It holds back only what could still become a tag:
//! an unfinished opening tag outside an op, a possible prefix of the closing tag inside one.
use serde_json::{json, Map, Value};

pub const TAGS: [&str; 9] = ["note", "rewrite", "gloss", "draw", "scene", "point", "codelink", "run", "ask"];
/// An opening tag longer than this is not a tag; the text is released as it is.
const MAX_OPEN_TAG: usize = 600;

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Start { id: String, tag: &'static str, attrs: Vec<(String, String)> },
    Delta { id: String, text: String },
    End { id: String, tag: &'static str, attrs: Vec<(String, String)>, content: String, truncated: bool },
}

fn attrs_json(attrs: &[(String, String)]) -> Value {
    let mut m = Map::new();
    for (k, v) in attrs { m.insert(k.clone(), Value::String(v.clone())); }
    Value::Object(m)
}

impl Event {
    /// to_json() - the event as the reader receives it.
    pub fn to_json(&self) -> Value {
        match self {
            Event::Start { id, tag, attrs } => json!({ "type": "start", "id": id, "tag": tag, "attrs": attrs_json(attrs) }),
            Event::Delta { id, text } => json!({ "type": "delta", "id": id, "text": text }),
            Event::End { id, tag, attrs, content, truncated } => {
                let mut v = json!({ "type": "end", "id": id, "tag": tag, "attrs": attrs_json(attrs), "content": content });
                if *truncated { v["truncated"] = Value::Bool(true); }
                v
            }
        }
    }
}

fn decode_entities(s: &str) -> String {
    if !s.contains('&') { return s.to_string(); }
    s.replace("&quot;", "\"").replace("&apos;", "'").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
}

/// parse_attrs() - parse `a="x" b='y' c=z` into pairs, names lower-cased, XML entities decoded.
pub fn parse_attrs(s: &str) -> Vec<(String, String)> {
    let b = s.as_bytes();
    let mut out: Vec<(String, String)> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if !(b[i].is_ascii_alphabetic() || b[i] == b'_') { i += 1; continue; }
        let start = i;
        while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'-') { i += 1; }
        let name = s[start..i].to_ascii_lowercase();
        let mut j = i;
        while j < b.len() && b[j].is_ascii_whitespace() { j += 1; }
        if j >= b.len() || b[j] != b'=' { continue; }                          // a bare word, not an attribute
        j += 1;
        while j < b.len() && b[j].is_ascii_whitespace() { j += 1; }
        if j >= b.len() { break; }
        let value = if b[j] == b'"' || b[j] == b'\'' {
            let q = b[j];
            let vs = j + 1;
            let mut k = vs;
            while k < b.len() && b[k] != q { k += 1; }
            i = (k + 1).min(b.len());
            &s[vs..k]
        } else {
            let vs = j;
            let mut k = vs;
            while k < b.len() && !b[k].is_ascii_whitespace() && !matches!(b[k], b'"' | b'\'' | b'>') { k += 1; }
            i = k;
            &s[vs..k]
        };
        let value = decode_entities(value);
        match out.iter_mut().find(|(k, _)| *k == name) {
            Some(slot) => slot.1 = value,
            None => out.push((name, value)),
        }
    }
    out
}

enum Scan {
    /// A complete opening tag: (bytes consumed, tag, attribute text, self-closing).
    Open(usize, &'static str, String, bool),
    /// The buffer ends inside what may still become an opening tag.
    Incomplete,
    No,
}

/// scan_open() - examine @s, which starts with '<'.
fn scan_open(s: &str) -> Scan {
    let b = s.as_bytes();
    let rest = &b[1..];
    for tag in TAGS {
        let t = tag.as_bytes();
        let n = rest.len().min(t.len());
        if rest[..n] != t[..n] { continue; }
        if rest.len() <= t.len() { return Scan::Incomplete; }                  // "<no", "<note": the name or its end has not arrived
        let mut i = 1 + t.len();
        match b[i] {
            b'>' => return Scan::Open(i + 1, tag, String::new(), false),
            b'/' => return if i + 1 >= b.len() { Scan::Incomplete } else if b[i + 1] == b'>' { Scan::Open(i + 2, tag, String::new(), true) } else { Scan::No },
            c if c.is_ascii_whitespace() => {}
            _ => return Scan::No,                                              // e.g. "<notes"
        }
        let attrs_from = i;
        let mut quote = 0u8;
        while i < b.len() {
            let c = b[i];
            if quote != 0 { if c == quote { quote = 0; } }
            else if c == b'"' || c == b'\'' { quote = c; }
            else if c == b'>' {
                let mut attrs = &s[attrs_from..i];
                let selfclose = attrs.ends_with('/');
                if selfclose { attrs = &attrs[..attrs.len() - 1]; }
                return Scan::Open(i + 1, tag, attrs.to_string(), selfclose);
            } else if c == b'<' { return Scan::No; }
            i += 1;
            if i > MAX_OPEN_TAG { return Scan::No; }
        }
        return Scan::Incomplete;
    }
    Scan::No
}

struct Cur {
    id: String,
    tag: &'static str,
    attrs: Vec<(String, String)>,
    content: String,
    close: String,
}

pub struct OpParser {
    buf: String,
    cur: Option<Cur>,
    n: u32,
    stray: String,
}

impl Default for OpParser {
    fn default() -> Self { Self::new() }
}

impl OpParser {
    pub fn new() -> Self {
        OpParser { buf: String::new(), cur: None, n: 0, stray: String::new() }
    }

    /// feed() - consume one chunk of reply text, calling @emit for each event it completes.
    pub fn feed(&mut self, chunk: &str, emit: &mut dyn FnMut(Event)) {
        self.buf.push_str(chunk);
        loop {
            if let Some(cur) = self.cur.as_mut() {
                if let Some(i) = self.buf.find(cur.close.as_str()) {
                    if i > 0 {
                        cur.content.push_str(&self.buf[..i]);
                        emit(Event::Delta { id: cur.id.clone(), text: self.buf[..i].to_string() });
                    }
                    self.buf.drain(..i + cur.close.len());
                    let c = self.cur.take().unwrap();
                    emit(Event::End { id: c.id, tag: c.tag, attrs: c.attrs, content: c.content, truncated: false });
                    continue;
                }
                // Hold back a tail that may be the start of the closing tag.
                let (bb, cb) = (self.buf.as_bytes(), cur.close.as_bytes());
                let mut hold = 0;
                for k in (1..=(cb.len() - 1).min(bb.len())).rev() {
                    if bb[bb.len() - k..] == cb[..k] { hold = k; break; }
                }
                let upto = self.buf.len() - hold;
                if upto > 0 {
                    cur.content.push_str(&self.buf[..upto]);
                    emit(Event::Delta { id: cur.id.clone(), text: self.buf[..upto].to_string() });
                    self.buf.drain(..upto);
                }
                return;
            }
            // Outside an op: look for the next opening tag.
            let mut from = 0;
            let mut found = None;
            let mut keep_from = self.buf.len();
            while let Some(off) = self.buf[from..].find('<') {
                let at = from + off;
                match scan_open(&self.buf[at..]) {
                    Scan::Open(len, tag, attrs, selfclose) => { found = Some((at, len, tag, attrs, selfclose)); break; }
                    Scan::Incomplete => { keep_from = at; break; }
                    Scan::No => from = at + 1,
                }
            }
            let Some((at, len, tag, attrs, selfclose)) = found else {
                self.stray.push_str(&self.buf[..keep_from]);
                self.buf.drain(..keep_from);
                return;
            };
            self.stray.push_str(&self.buf[..at]);
            self.buf.drain(..at + len);
            self.n += 1;
            let id = format!("op{}", self.n);
            let attrs = parse_attrs(&attrs);
            emit(Event::Start { id: id.clone(), tag, attrs: attrs.clone() });
            if selfclose {
                emit(Event::End { id, tag, attrs, content: String::new(), truncated: false });
            } else {
                self.cur = Some(Cur { id, tag, attrs, content: String::new(), close: format!("</{tag}>") });
            }
        }
    }

    /// end() - finish the reply. An op left open is closed with what has arrived.
    ///
    /// Return: the text that was outside every tag, trimmed.
    pub fn end(&mut self, emit: &mut dyn FnMut(Event)) -> String {
        if let Some(mut c) = self.cur.take() {
            if !self.buf.is_empty() {
                c.content.push_str(&self.buf);
                emit(Event::Delta { id: c.id.clone(), text: std::mem::take(&mut self.buf) });
            }
            emit(Event::End { id: c.id, tag: c.tag, attrs: c.attrs, content: c.content, truncated: true });
        } else {
            self.stray.push_str(&self.buf);
            self.buf.clear();
        }
        self.stray.trim().to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPLY: &str = r#"<note after="b12"><p><b>Σ<sub>i</sub></b>: add the term for every <i>i</i>.</p><p>z = w<sub>1</sub>x<sub>1</sub> + b</p></note>
<rewrite block="b9">A neuron multiplies each input by a weight, adds them up, adds a bias.</rewrite>
<gloss block="b9" phrase="bias">a constant added at the end</gloss>
<point block="b14"/>
<draw after="b12"><svg viewBox="0 0 10 10"><path d="M0 0 L10 10"/></svg></draw>
<scene after="b12">{"items":[{"id":"a","type":"box","text":"x < y"}],"steps":[{"say":"a > b"}]}</scene>
<run>python 01_mlp_backprop.py</run>
<codelink block="b9" file="01_mlp_backprop.py" start="40" end="52">forward()</codelink>
<ask>Which part: the sum or the bias?</ask>"#;

    type Op = (&'static str, Vec<(String, String)>, String, bool);

    /// Feed chunks; check that the deltas of every op reassemble to its content.
    fn collect(chunks: &[&str]) -> (Vec<Op>, String, Vec<Event>) {
        let mut ev = Vec::new();
        let mut p = OpParser::new();
        for c in chunks { p.feed(c, &mut |e| ev.push(e)); }
        let stray = p.end(&mut |e| ev.push(e));
        let mut ops = Vec::new();
        for e in &ev {
            if let Event::End { id, tag, attrs, content, truncated } = e {
                let joined: String = ev.iter().filter_map(|x| match x { Event::Delta { id: i, text } if i == id => Some(text.as_str()), _ => None }).collect();
                assert_eq!(&joined, content, "deltas of {tag} reassemble");
                ops.push((*tag, attrs.clone(), content.clone(), *truncated));
            }
        }
        (ops, stray, ev)
    }
    fn attr<'a>(op: &'a Op, k: &str) -> &'a str { op.1.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str()).unwrap_or("") }

    #[test]
    fn every_op_type_from_a_whole_reply() {
        let (ops, stray, _) = collect(&[REPLY]);
        assert_eq!(ops.iter().map(|o| o.0).collect::<Vec<_>>(), ["note", "rewrite", "gloss", "point", "draw", "scene", "run", "codelink", "ask"]);
        assert_eq!(stray, "");
        assert_eq!(attr(&ops[0], "after"), "b12");
        assert!(ops[0].2.starts_with("<p><b>Σ<sub>i</sub></b>"));
        assert_eq!(attr(&ops[2], "phrase"), "bias");
        assert_eq!(ops[3].2, "");
        let scene: Value = serde_json::from_str(&ops[5].2).unwrap();
        assert_eq!(scene["items"][0]["text"], "x < y");
        assert_eq!(ops[7].1, vec![("block".into(), "b9".into()), ("file".into(), "01_mlp_backprop.py".into()), ("start".into(), "40".into()), ("end".into(), "52".into())]);
    }

    #[test]
    fn any_chunking_gives_the_same_ops() {
        let want = collect(&[REPLY]).0;
        let bounds: Vec<usize> = REPLY.char_indices().map(|(i, _)| i).chain([REPLY.len()]).collect();
        let mut seed: u32 = 42;
        let mut rnd = move || { seed = seed.wrapping_mul(1664525).wrapping_add(1013904223); seed as f64 / 4294967296.0 };
        for k in 0..2000 {
            let mut chunks = Vec::new();
            let mut i = 0;
            while i < bounds.len() - 1 {
                let n = 1 + (rnd() * if k % 3 == 0 { 3.0 } else { 40.0 }) as usize;
                let j = (i + n).min(bounds.len() - 1);
                chunks.push(&REPLY[bounds[i]..bounds[j]]);
                i = j;
            }
            assert_eq!(collect(&chunks).0, want, "split {k}");
        }
    }

    #[test]
    fn one_character_at_a_time_never_emits_part_of_a_closing_tag() {
        let text = r#"<note after="b1">a < b and </not really</note>"#;
        let chars: Vec<String> = text.chars().map(String::from).collect();
        let (ops, _, ev) = collect(&chars.iter().map(String::as_str).collect::<Vec<_>>());
        assert_eq!(ops[0].2, "a < b and </not really");
        for e in &ev { if let Event::Delta { text, .. } = e { assert!(!text.contains("</note"), "{text}"); } }
    }

    #[test]
    fn text_outside_tags_is_stray() {
        let (ops, stray, _) = collect(&["Sure! Here it is.\n<note after=\"b1\">x</note>\nHope that helps <3"]);
        assert_eq!(ops.len(), 1);
        assert_eq!(stray, "Sure! Here it is.\n\nHope that helps <3");
        let (ops, stray, _) = collect(&["The sigma means \"sum\". For example 1 < 2."]);
        assert_eq!(ops.len(), 0);
        assert_eq!(stray, "The sigma means \"sum\". For example 1 < 2.");
    }

    #[test]
    fn an_op_cut_off_is_closed_and_marked_truncated() {
        let (ops, _, _) = collect(&["<note after=\"b3\">half an expl"]);
        assert_eq!(ops, vec![("note", vec![("after".to_string(), "b3".to_string())], "half an expl".to_string(), true)]);
    }

    #[test]
    fn html_inside_content_is_not_an_op() {
        let (ops, _, _) = collect(&["<note after=\"b1\"><p>use <code>&lt;note&gt;</code> and <span>x</span></p></note>"]);
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].2, "<p>use <code>&lt;note&gt;</code> and <span>x</span></p>");
    }

    #[test]
    fn lookalike_tags_and_quoted_brackets() {
        // "<notes>" and "<running>" are not ops; '>' inside a quoted attribute does not end the tag
        let (ops, stray, _) = collect(&["<notes>no</notes> <running> <gloss block=\"b1\" phrase=\"a > b\">greater</gloss>"]);
        assert_eq!(ops.len(), 1);
        assert_eq!(attr(&ops[0], "phrase"), "a > b");
        assert_eq!(stray, "<notes>no</notes> <running>");
        // an unfinished tag that never completes is released as text at the end
        let (ops, stray, _) = collect(&["before <note after=\"b1"]);
        assert_eq!(ops.len(), 0);
        assert_eq!(stray, "before <note after=\"b1");
        // a runaway quote cannot swallow the reply
        let long = format!("<note after=\"{}", "x".repeat(2 * MAX_OPEN_TAG));
        let (ops, stray, _) = collect(&[&long, "<note after=\"b2\">ok</note>"]);
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].2, "ok");
        assert!(stray.starts_with("<note after=\"xxx"));
    }

    #[test]
    fn attrs() {
        assert_eq!(parse_attrs(r#" block="b1" phrase='the "sum"' n=3 q="a &amp; b &lt; c""#),
            vec![("block".into(), "b1".into()), ("phrase".into(), "the \"sum\"".into()), ("n".into(), "3".into()), ("q".into(), "a & b < c".into())]);
        assert_eq!(parse_attrs("AFTER = \"b2\" stray after='b3'"), vec![("after".into(), "b3".into())]);
        assert!(parse_attrs("").is_empty());
    }

    #[test]
    fn json_shape() {
        let e = Event::End { id: "op1".into(), tag: "note", attrs: vec![("after".into(), "b1".into())], content: "x".into(), truncated: false };
        assert_eq!(e.to_json().to_string(), r#"{"attrs":{"after":"b1"},"content":"x","id":"op1","tag":"note","type":"end"}"#);
    }
}
