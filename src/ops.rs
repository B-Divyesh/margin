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
//!     <open tab="code" file="a.py" line="3"/>  open the workspace pane, a tab, a file (void)
//!     <propose file="a.py" at="end">code</propose>   code offered in the editor, raw text
//!     <hint file="a.py" line="3" level="1">text</hint>   one line under the code
//!     <goto block="b12" phrase="x"/>           show a passage (void)
//!     <step block="b12" file="a.py" start="3" end="9">caption</step>   one step of a walk
//!     <none why="..."/>                        nothing to add (void)
//!     <expand after="b12" title="why √d">HTML</expand>   a collapsed "Expand:" block
//!
//! A void tag never holds content. It ends at its opening tag, written "<open .../>" or
//! "<open ...>"; a closing tag that follows at once ("</open>") is swallowed.
//!
//! Text outside any tag is collected and returned by end() as stray text, so a reply that
//! ignores the protocol is still shown (as a note).
//!
//! The parser is a state machine over bytes. It holds back only what could still become a tag:
//! an unfinished opening tag outside an op, a possible prefix of the closing tag inside one.
use serde_json::{json, Map, Value};

pub const TAGS: [&str; 16] = ["note", "rewrite", "gloss", "draw", "scene", "point", "codelink", "run", "ask", "open", "propose", "hint", "goto", "step", "none", "expand"];
/// Tags that never hold content: closed at once, whether or not they are written self-closing.
pub const VOID: [&str; 3] = ["open", "goto", "none"];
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
    /// A void tag written without "/" has just ended: its closing tag may still follow.
    after_void: bool,
}

impl Default for OpParser {
    fn default() -> Self { Self::new() }
}

impl OpParser {
    pub fn new() -> Self {
        OpParser { buf: String::new(), cur: None, n: 0, stray: String::new(), after_void: false }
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
            if self.after_void {
                // "</open>", "</goto>" or "</none>" directly after its void tag: swallow it. Hold back while it may still arrive.
                let t = self.buf.trim_start();
                let lead = self.buf.len() - t.len();
                let (mut wait, mut swallow) = (false, 0);
                for v in VOID {
                    let close = format!("</{v}>");
                    if t.starts_with(&close) { swallow = lead + close.len(); break; }
                    if !t.is_empty() && close.starts_with(t) { wait = true; }
                }
                if swallow == 0 && (t.is_empty() || wait) { return; }            // only white space, or part of a closer, so far
                self.buf.drain(..swallow);
                self.after_void = false;
            }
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
            if selfclose || VOID.contains(&tag) {
                emit(Event::End { id, tag, attrs, content: String::new(), truncated: false });
                self.after_void = !selfclose;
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

// ------------------------------------------------------------------------------------ word caps

/// The most words of an Expand block, and of the Expand blocks of one answer.
pub const EXPAND_WORDS: usize = 150;
pub const EXPANDS_PER_ANSWER: usize = 1;

/// words() - the words of @html: text outside tags, split at white space. A tag inside a word
/// (w<sub>1</sub>) does not split it.
pub fn words(html: &str) -> usize {
    let mut n = 0;
    let (mut tag, mut word) = (false, false);
    for c in html.chars() {
        match c {
            '<' => tag = true,
            '>' if tag => tag = false,
            _ if tag => {}
            c if c.is_whitespace() => { if word { n += 1; word = false; } }
            _ => word = true,
        }
    }
    n + word as usize
}

/// cap_words() - @html cut after its @max-th word, with " …" added; None if it is not longer.
pub fn cap_words(html: &str, max: usize) -> Option<String> {
    let mut n = 0;
    let (mut tag, mut word) = (false, false);
    for (i, c) in html.char_indices() {
        match c {
            '<' => tag = true,
            '>' if tag => tag = false,
            _ if tag => {}
            c if c.is_whitespace() => { if word { n += 1; word = false; if n == max { return rest_has_words(&html[i..]).then(|| format!("{} …", &html[..i])); } } }
            _ => word = true,
        }
    }
    None
}
fn rest_has_words(s: &str) -> bool { words(s) > 0 }

/// Shape - checks the shape of one answer while it streams: at most EXPANDS_PER_ANSWER Expand
/// blocks of at most EXPAND_WORDS words each (a longer one is cut and marked truncated; a
/// further one is dropped), and counts the words of each note and Expand for turn_end.
#[derive(Default)]
pub struct Shape {
    expands: usize,
    dropped: Vec<String>,
    /// (id, words so far) of the op that streams.
    live: Option<(String, usize)>,
    /// (tag, words) of each finished note and expand.
    pub sizes: Vec<(String, usize)>,
}

impl Shape {
    /// check() - pass one event (Event::to_json()); None for an event that is left out.
    pub fn check(&mut self, mut ev: Value) -> Option<Value> {
        let id = ev["id"].as_str().unwrap_or("").to_string();
        if self.dropped.contains(&id) { return None; }
        let expand = ev["tag"] == "expand";
        match ev["type"].as_str().unwrap_or("") {
            "start" if expand => {
                self.expands += 1;
                if self.expands > EXPANDS_PER_ANSWER { eprintln!("margin: dropped an Expand block: one per answer"); self.dropped.push(id); return None; }
                self.live = Some((id, 0));
            }
            "delta" => {
                if let Some((lid, n)) = self.live.as_mut().filter(|(l, _)| *l == id) {
                    if *n > EXPAND_WORDS { return None; }                       // the rest arrives cut, with "end"
                    *n += words(ev["text"].as_str().unwrap_or("")) + 1;
                    let _ = lid;
                }
            }
            "end" => {
                let content = ev["content"].as_str().unwrap_or("").to_string();
                if expand {
                    self.live = None;
                    if let Some(cut) = cap_words(&content, EXPAND_WORDS) { ev["content"] = json!(cut); ev["truncated"] = json!(true); }
                }
                if matches!(ev["tag"].as_str(), Some("note" | "expand")) { self.sizes.push((ev["tag"].as_str().unwrap_or("").to_string(), words(ev["content"].as_str().unwrap_or(&content)))); }
            }
            _ => {}
        }
        Some(ev)
    }

    /// sizes_json() - {note: [words, ...], expand: [words, ...]} for turn_end.
    pub fn sizes_json(&self) -> Value {
        let of = |t: &str| self.sizes.iter().filter(|(x, _)| x == t).map(|(_, n)| *n).collect::<Vec<_>>();
        json!({ "note": of("note"), "expand": of("expand") })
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

    /// A direct reply that uses every new tag next to old ones.
    const DIRECT: &str = r#"<open tab="code" file="01_mlp_backprop.py" line="40" end="52"/>
<propose file="01_mlp_backprop.py" at="end" label="starter for backward()">def backward(x, y, cache):
    # if a < b and b > c: the parser must not treat this as a tag
    s = "</propos" + "e-like text, </note> inside code, <hint> too"
    dz2 = cache["a2"] - y          # &lt; stays as typed
    return dz2
</propose>
<step block="b3k9f2" phrase="chain rule" file="01_mlp_backprop.py" start="40" end="44" title="Backward pass in 3 steps">The loss gradient enters here.</step>
<step block="b7aa10" file="01_mlp_backprop.py" start="45" end="52">Each layer multiplies by its local derivative.</step>
<step block="b91c3d">The update subtracts lr times the gradient.</step>
<note after="b3k9f2"><p>dz2 = a2 &minus; y for softmax with cross-entropy.</p></note>
<run>python 01_mlp_backprop.py</run>"#;
    /// A coach reply: at most a hint and a goto.
    const COACH: &str = r#"<hint file="01_mlp_backprop.py" line="47" level="1" block="b7aa10">Check the shape of a1 here: (4, 3) times (4, 2) cannot multiply.</hint>
<goto block="b7aa10" phrase="a1.T"/>"#;

    /// Split @text at random places @n times (seeded), every third time into pieces of 1 to 3 characters.
    fn chunkings(text: &str, n: usize, mut f: impl FnMut(&[&str])) {
        let bounds: Vec<usize> = text.char_indices().map(|(i, _)| i).chain([text.len()]).collect();
        let mut seed: u32 = 42;
        let mut rnd = move || { seed = seed.wrapping_mul(1664525).wrapping_add(1013904223); seed as f64 / 4294967296.0 };
        for k in 0..n {
            let mut chunks = Vec::new();
            let mut i = 0;
            while i < bounds.len() - 1 {
                let m = 1 + (rnd() * if k % 3 == 0 { 3.0 } else { 40.0 }) as usize;
                let j = (i + m).min(bounds.len() - 1);
                chunks.push(&text[bounds[i]..bounds[j]]);
                i = j;
            }
            f(&chunks);
        }
    }
    fn by_char(text: &str) -> (Vec<Op>, String) {
        let chars: Vec<String> = text.chars().map(String::from).collect();
        let (ops, stray, _) = collect(&chars.iter().map(String::as_str).collect::<Vec<_>>());
        (ops, stray)
    }

    #[test]
    fn the_six_new_tags_from_a_whole_reply() {
        let (ops, stray, _) = collect(&[DIRECT]);
        assert_eq!(ops.iter().map(|o| o.0).collect::<Vec<_>>(), ["open", "propose", "step", "step", "step", "note", "run"]);
        assert_eq!(stray, "");
        assert_eq!(ops[0].1, vec![("tab".into(), "code".into()), ("file".into(), "01_mlp_backprop.py".into()), ("line".into(), "40".into()), ("end".into(), "52".into())]);
        assert_eq!((ops[0].2.as_str(), ops[0].3), ("", false), "a void tag has no content and is not truncated");
        assert_eq!(attr(&ops[1], "label"), "starter for backward()");
        // code is kept as typed: "<" in a comparison, a closing tag of another op, an opening tag, an entity
        assert!(ops[1].2.starts_with("def backward(x, y, cache):\n    # if a < b and b > c:"));
        assert!(ops[1].2.contains("\"</propos\" + \"e-like text, </note> inside code, <hint> too\""));
        assert!(ops[1].2.contains("# &lt; stays as typed") && ops[1].2.ends_with("    return dz2\n"));
        assert_eq!((attr(&ops[2], "title"), ops[2].2.as_str()), ("Backward pass in 3 steps", "The loss gradient enters here."));
        assert_eq!(ops[4].1, vec![("block".to_string(), "b91c3d".to_string())]);
        let (ops, stray, _) = collect(&[COACH]);
        assert_eq!(stray, "");
        assert_eq!(ops.iter().map(|o| o.0).collect::<Vec<_>>(), ["hint", "goto"]);
        assert_eq!((attr(&ops[0], "line"), attr(&ops[0], "level"), attr(&ops[0], "block")), ("47", "1", "b7aa10"));
        assert_eq!(ops[0].2, "Check the shape of a1 here: (4, 3) times (4, 2) cannot multiply.");
        assert_eq!(ops[1].1, vec![("block".to_string(), "b7aa10".to_string()), ("phrase".to_string(), "a1.T".to_string())]);
    }

    #[test]
    fn new_tags_survive_any_chunking() {
        // a void tag written without "/" is in the third text: the tag list alone would let it swallow the hint
        let bare = "<open file=\"01_mlp_backprop.py\" line=\"40\">\n<hint file=\"01_mlp_backprop.py\" line=\"47\">Check the shape.</hint>";
        for text in [DIRECT, COACH, bare, "<none>\n</none>\n<goto block=\"b1\"></goto> <note after=\"b1\">x</note>"] {
            let (want, want_stray, _) = collect(&[text]);
            let mut n = 0;
            chunkings(text, 2000, |c| { let (ops, stray, _) = collect(c); assert_eq!((&ops, &stray), (&want, &want_stray), "split {n} of {text:?}"); n += 1; });
            assert_eq!(n, 2000);
            assert_eq!(by_char(text), (want, want_stray), "one character at a time: {text:?}");
        }
    }

    #[test]
    fn void_tags() {
        let (ops, stray, _) = collect(&["<open file=\"01_mlp_backprop.py\" line=\"40\">\n<hint file=\"01_mlp_backprop.py\" line=\"47\">Check the shape.</hint>"]);
        assert_eq!(stray, "");
        assert_eq!(ops.iter().map(|o| (o.0, o.2.as_str(), o.3)).collect::<Vec<_>>(), [("open", "", false), ("hint", "Check the shape.", false)], "written without \"/\", the tag still ends at once");
        for s in ["<none/>", "<none>", "<none></none>", "<none why=\"the reader is typing steadily\"/>", "<none>\n</none>\n", "<none />", "<goto block=\"b1\"></goto>", "<open tab=\"term\"> </open>"] {
            let (ops, stray, _) = collect(&[s]);
            assert_eq!((ops.len(), stray.as_str()), (1, ""), "{s}");
            assert_eq!(by_char(s), (ops, stray), "{s}");
        }
        let (ops, _, _) = collect(&["<none why=\"the reader is typing steadily\"/>"]);
        assert_eq!(attr(&ops[0], "why"), "the reader is typing steadily");
        // a closing tag is swallowed only directly after its void tag
        let (ops, stray, _) = collect(&["<goto block=\"b1\"> </got", " it"]);
        assert_eq!((ops.len(), stray.as_str()), (1, "</got it"));
        let (ops, stray, _) = collect(&["<none/> text </none>"]);
        assert_eq!((ops.len(), stray.as_str()), (1, "text </none>"));
        // content after a void tag belongs to nothing: it is stray, and the next op is intact
        let (ops, stray, _) = collect(&["<goto block=\"b1\">see here</goto><note after=\"b1\">x</note>"]);
        assert_eq!((ops.iter().map(|o| o.0).collect::<Vec<_>>(), stray.as_str()), (vec!["goto", "note"], "see here</goto>"));
        // unquoted attribute values
        let (ops, _, _) = collect(&["<open file=src/a.py line=3/>"]);
        assert_eq!(ops[0].1, vec![("file".to_string(), "src/a.py".to_string()), ("line".to_string(), "3".to_string())]);
    }

    #[test]
    fn no_tag_name_starts_another() {
        // scan_open() gives up at the first name that matches as a prefix, so "<notes>" can never become a tag after "<note>"
        for a in TAGS { for b in TAGS { assert!(a == b || !b.starts_with(a), "{a} is a prefix of {b}"); } }
        assert_eq!(TAGS.len(), 16);
        for v in VOID { assert!(TAGS.contains(&v)); }
        let (ops, _, _) = collect(&["<opened> <stepper>x</stepper> <hints> <nonesuch/> <gotos>"]);
        assert_eq!(ops.len(), 0);
    }

    #[test]
    fn limits_of_a_proposal() {
        // code that holds the literal closing tag ends the proposal there
        let (ops, stray, _) = collect(&["<propose file=\"a.py\" at=\"end\">print(\"</propose>\")\nmore = 1\n</propose>"]);
        assert_eq!((ops.len(), ops[0].2.as_str(), stray.as_str()), (1, "print(\"", "\")\nmore = 1\n</propose>"));
        // an opening tag over 600 bytes is not a tag
        let long = format!("<step block=\"b1\" phrase=\"{}\">caption</step>", "x".repeat(600));
        let (ops, stray, _) = collect(&[&long]);
        assert_eq!((ops.len(), stray.len()), (0, long.len()));
        // a proposal cut off by Stop arrives marked truncated
        let (ops, _, _) = collect(&["<propose file=\"a.py\" at=\"end\">def f():\n    return"]);
        assert_eq!(ops, vec![("propose", vec![("file".to_string(), "a.py".to_string()), ("at".to_string(), "end".to_string())], "def f():\n    return".to_string(), true)]);
    }

    #[test]
    fn expand_blocks_are_capped() {
        let reply = format!("<note after=\"b1\"><p>The scale keeps the scores near 1.</p></note><expand after=\"b1\" title=\"why √Dh\"><p>{}</p></expand><expand after=\"b1\" title=\"second\">x</expand>", "word ".repeat(200));
        let (ops, stray, _) = collect(&[&reply]);
        assert_eq!((ops.iter().map(|o| o.0).collect::<Vec<_>>(), stray.as_str()), (vec!["note", "expand", "expand"], ""));
        assert_eq!(attr(&ops[1], "title"), "why √Dh");
        let mut shape = Shape::default();
        let mut out = Vec::new();
        let mut p = OpParser::new();
        for chunk in reply.as_bytes().chunks(7) { p.feed(std::str::from_utf8(chunk).unwrap_or(""), &mut |e| { if let Some(v) = shape.check(e.to_json()) { out.push(v); } }); }
        p.end(&mut |e| { if let Some(v) = shape.check(e.to_json()) { out.push(v); } });
        let ends: Vec<&Value> = out.iter().filter(|e| e["type"] == "end").collect();
        assert_eq!(ends.len(), 2, "the second Expand is left out");
        assert_eq!(words(ends[1]["content"].as_str().unwrap()), 151, "150 words and the mark");
        assert!(ends[1]["content"].as_str().unwrap().ends_with("word …") && ends[1]["truncated"] == true);
        assert_eq!(shape.sizes_json(), json!({ "note": [7], "expand": [151] }));
        assert!(out.iter().filter(|e| e["type"] == "delta" && e["id"] == ends[1]["id"]).count() < 60, "deltas stop once the cap is passed");
        assert_eq!(words("<p>a <b>b</b>c</p>\n d"), 3);
        assert_eq!(cap_words("<p>one two three</p>", 2).as_deref(), Some("<p>one two …"));
        assert_eq!(cap_words("<p>one two</p>", 2), None);
    }

    #[test]
    fn json_shape() {
        let e = Event::End { id: "op1".into(), tag: "note", attrs: vec![("after".into(), "b1".into())], content: "x".into(), truncated: false };
        assert_eq!(e.to_json().to_string(), r#"{"attrs":{"after":"b1"},"content":"x","id":"op1","tag":"note","type":"end"}"#);
    }
}
