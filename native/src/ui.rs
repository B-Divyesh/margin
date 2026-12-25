//! ui.rs - the window: painted strips of the page, the passage mark, outline, find, selection,
//! and the ask bar.
//!
//! Keys (as in Margin's web reader where they exist):
//!
//!     j / k              mark the next / previous passage
//!     /                  ask about the marked passage: Enter asks, Shift+Enter asks for a
//!                        deeper answer, Up an earlier question, Esc leaves the bar
//!     Esc                close a comparison; stop the answer being written; drop the mark
//!     x                  remove the edit at the marked passage;  u  bring it back
//!     v                  the versions of the marked passage, before and after
//!     Space, PageDown    one window down;  Shift+Space, b, PageUp  one window up
//!     Up / Down          a line;  Home / End  top and end
//!     g                  the outline; j / k / Enter or a click to go to a heading
//!     Ctrl+F             find; Enter next, Shift+Enter previous, Escape close
//!     Ctrl+C             copy the selected text (select with the mouse)
//!     h                  hide Claude's edits, or show them again
//!     Ctrl+Q, Ctrl+W     quit (also while a bar or panel is open)
//!
//! The page itself is never drawn here: strips arrive from the document thread (worker.rs)
//! as images and are placed with paint_image(). Everything else is gpui: the mark is a quad,
//! the outline, the find bar, the ask bar and the versions are elements.
use crate::ask::{self, Op, Turn};
use crate::client::{self, Net, Req};
use crate::edits::Version;
use crate::engine::{BlockBox, Heading, Opts, SCHEME_WAIT};
use crate::source::Kind;
use crate::tiles::{TILE_CSS, Tile};
use crate::worker::{self, Cmd, EditCmd, Ev};
use futures::StreamExt;
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender};
use gpui::{
    App, Bounds, ClipboardItem, Context, Corners, FocusHandle, HighlightStyle, Hsla, KeyDownEvent, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Render, ScrollDelta, ScrollEvent, SharedString, StrikethroughStyle, StyledText, UnderlineStyle, Window,
    WindowAppearance, WindowBounds, WindowOptions, canvas, div, fill, point, prelude::*, px, rgb, rgba, size,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Instant;

pub struct Theme {
    pub bg: Hsla,
    pub ink: Hsla,
    pub mute: Hsla,
    pub mark: Hsla,
    pub panel: Hsla,
    pub rule: Hsla,
    pub accent: Hsla,
}

pub fn theme(dark: bool) -> Theme {
    // the page's own ground and the marker colours of web/lib/mark.js PALETTE
    if dark {
        Theme { bg: rgb(0x121212).into(), ink: rgb(0xe2e2e2).into(), mute: rgb(0xa3a3a3).into(), mark: rgb(0x9aa7b5).into(), panel: rgb(0x1b1b1b).into(), rule: rgb(0x3a3a3a).into(), accent: rgb(0xc9a0f7).into() }
    } else {
        Theme { bg: rgb(0xffffff).into(), ink: rgb(0x1b1b1b).into(), mute: rgb(0x5a5a5a).into(), mark: rgb(0x5f6b7a).into(), panel: rgb(0xf6f6f4).into(), rule: rgb(0xd4d4d4).into(), accent: rgb(0x6d28a8).into() }
    }
}

#[derive(Default)]
pub struct Find {
    pub query: String,
    pub count: usize,
    pub index: usize,
}

/// Versions - the comparison of a passage's versions (key v).
pub struct Versions {
    pub block: String,
    pub list: Vec<Version>,
    /// the version selected (Left / Right); Enter makes it the one that shows
    pub sel: usize,
}

/// Trace - frame times, written to $MARGIN_NATIVE_TRACE at exit (for the gate harness).
#[derive(Default)]
pub struct Trace {
    pub t0: Option<Instant>,
    pub first_paint: Option<f64>,
    pub frames: Vec<(f64, f64)>,
    pub marks: Vec<(String, f64)>,
}

/// Pre - a document thread started before the window opened.
pub struct Pre {
    pub handle: worker::Handle,
    pub rx: UnboundedReceiver<Ev>,
    pub tx: UnboundedSender<Ev>,
    pub opts: Opts,
}

/// prespawn() - start laying out @path for a window of @opts' size before gpui is up.
pub fn prespawn(path: PathBuf, opts: Opts) -> Pre {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    Pre { handle: worker::spawn(path, opts.clone(), tx.clone()), rx, tx, opts }
}

pub struct Reader {
    focus: FocusHandle,
    handle: Option<worker::Handle>,
    path: PathBuf,
    pub title: String,
    pub kind: Kind,
    pub tiles: HashMap<u32, Tile>,
    pub height: f32,
    page_w: f32,
    pub scroll: f32,
    view: (f32, f32, f32),
    pub dark: bool,
    pub boxes: Vec<BlockBox>,
    pub outline: Vec<Heading>,
    pub mark: Option<usize>,
    /// the marked passage's id: the mark stays on it when the layout changes
    mark_id: Option<String>,
    pub outline_open: bool,
    outline_sel: usize,
    pub edits_shown: bool,
    pub edits: (usize, usize),
    pub find: Option<Find>,
    drag: Option<(f32, f32)>,
    dragged: bool,
    anim_to: Option<f32>,
    pub loaded: bool,
    status: Option<(String, Instant)>,
    pub trace: Trace,
    last_frame: Option<Instant>,
    pub error: Option<String>,
    /// where the current match of find is, document CSS px
    pub found_y: Option<f32>,
    /// draw no strips (the shot harness times the GPU cost of the strips with it)
    pub hide_tiles: bool,
    status_timer: Option<Instant>,
    /// layout generation: raised when the window asks for another width or colour scheme;
    /// strips of another generation are not drawn (worker.rs Ev::Tile)
    pub generation: u32,
    /// write the window's size when it changes, for the next start (sys.rs); the real
    /// window only
    pub remember_size: bool,
    size_saved: bool,
    /// time spent unpacking strips in render(), ms, one entry per frame that unpacked any
    pub unpack_ms: Vec<f64>,
    /// strips being unpacked on the background executor (key, generation)
    unpacking: std::collections::HashSet<(u32, u32)>,
    /// unpack strips just outside the window ahead of time (MARGIN_NATIVE_PREFETCH=0: never)
    prefetch: bool,

    // ---------------------------------------------------------------- asking (ask.rs)
    /// the ask bar, while it is open: what is typed in it
    pub ask: Option<String>,
    /// questions asked before (Up in the ask bar)
    asked: Vec<String>,
    asked_at: usize,
    /// the edit the reader clicked last: x takes that one
    clicked_edit: Option<String>,
    /// the server thread (client.rs), when the window talks to Margin
    client: Option<client::Client>,
    /// the document's id in Margin, once it is open there
    pub doc_id: Option<String>,
    /// why Margin cannot be reached, while it cannot
    pub offline: Option<String>,
    /// the passages, for Margin, once the page is whole
    blocks: Option<Vec<Value>>,
    pub turns: HashMap<String, Turn>,
    /// the ask bar's status line
    pub turn_line: Option<String>,
    /// edits removed with x, newest last (u brings back the last)
    removed: Vec<Value>,
    pub versions: Option<Versions>,
    /// what happened with Claude's edits, one line each (the ask harness reads it)
    pub journal: Vec<String>,
    /// the sender into the window's event queue, for the server thread
    tx: Option<UnboundedSender<Ev>>,
}

impl Reader {
    /// new() - open @path in a window; @pump: receive the document thread's events on the
    /// window's executor (false when a harness delivers them with on_event()).
    ///
    /// @pre: a document thread started before the window (prespawn()), so that the page is
    /// laid out while gpui brings up the GPU; it is told the real window size here.
    pub fn new(path: PathBuf, opts: Opts, pre: Option<Pre>, window: &mut Window, cx: &mut Context<Self>, pump: bool) -> (Self, Option<UnboundedReceiver<Ev>>) {
        let t0 = *crate::START.get_or_init(Instant::now);
        let vs = window.viewport_size();
        let scale = window.scale_factor();
        let fixed = opts.fixed_scheme;
        // gpui learns the scheme from the desktop portal after the window opens (it says
        // light until then); the answer the document thread waited for is the better one
        let asked = if fixed { None } else { pre.as_ref().and_then(|p| p.opts.scheme.as_ref()).and_then(|s| s.wait(SCHEME_WAIT)) };
        let dark = if fixed { opts.dark } else { asked.unwrap_or_else(|| matches!(window.appearance(), WindowAppearance::Dark | WindowAppearance::VibrantDark)) };
        let mut generation = 0;
        let (handle, rx, tx) = match pre {
            Some(p) => {
                let (w, h): (f32, f32) = (vs.width.into(), vs.height.into());
                let pre_dark = if fixed { p.opts.dark } else { p.opts.scheme.as_ref().and_then(|s| s.wait(SCHEME_WAIT)).unwrap_or(p.opts.dark) };
                // another width or scheme than the page was laid out for: a new generation,
                // whose strips alone are drawn
                if (w, scale) != (p.opts.width_css, p.opts.scale) || dark != pre_dark {
                    generation = 1;
                }
                if (w, h, scale) != (p.opts.width_css, p.opts.height_css, p.opts.scale) {
                    let _ = p.handle.tx.send(Cmd::Resize { w, h, scale, generation });
                }
                if dark != pre_dark {
                    let _ = p.handle.tx.send(Cmd::Dark(dark, generation));
                }
                (p.handle, p.rx, p.tx)
            }
            None => {
                let opts = Opts { width_css: vs.width.into(), height_css: vs.height.into(), scale, dark, ..opts.clone() };
                let (tx, rx) = futures::channel::mpsc::unbounded();
                (worker::spawn(path.clone(), opts, tx.clone()), rx, tx)
            }
        };
        let opts = Opts { width_css: vs.width.into(), height_css: vs.height.into(), scale, dark, ..opts };
        let rx = if pump {
            cx.spawn_in(window, async move |this, cx| {
                let mut rx = rx;
                while let Some(ev) = rx.next().await {
                    if this.update(cx, |r, cx| r.on_event(ev, cx)).is_err() {
                        break;
                    }
                }
            })
            .detach();
            None
        } else {
            Some(rx)
        };
        cx.observe_window_appearance(window, move |r: &mut Reader, window, cx| {
            if fixed {
                return;
            }
            let d = matches!(window.appearance(), WindowAppearance::Dark | WindowAppearance::VibrantDark);
            if d != r.dark {
                r.dark = d;
                r.new_gen();
                r.send(Cmd::Dark(d, r.generation));
                cx.notify();
            }
        })
        .detach();
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        // the window is a page of the Margin server: open the document there (PDF: no)
        let client = (opts.margin && crate::source::kind_of(&path) != Kind::Pdf).then(|| client::start(path.clone(), opts.start_margin, tx.clone()));
        let r = Reader {
            focus,
            handle: Some(handle),
            path,
            title: String::new(),
            kind: Kind::Html,
            tiles: HashMap::new(),
            height: 0.0,
            page_w: opts.width_css,
            scroll: 0.0,
            view: (opts.width_css, opts.height_css, scale),
            dark,
            boxes: vec![],
            outline: vec![],
            mark: None,
            mark_id: None,
            outline_open: false,
            outline_sel: 0,
            edits_shown: true,
            edits: (0, 0),
            find: None,
            drag: None,
            dragged: false,
            anim_to: None,
            loaded: false,
            status: None,
            trace: Trace { t0: Some(t0), ..Default::default() },
            last_frame: None,
            error: None,
            found_y: None,
            hide_tiles: false,
            status_timer: None,
            generation,
            remember_size: false,
            size_saved: false,
            unpack_ms: vec![],
            unpacking: Default::default(),
            prefetch: std::env::var("MARGIN_NATIVE_PREFETCH").map(|v| v != "0").unwrap_or(true),
            ask: None,
            asked: vec![],
            asked_at: 0,
            clicked_edit: None,
            client,
            doc_id: None,
            offline: None,
            blocks: None,
            turns: HashMap::new(),
            turn_line: None,
            removed: vec![],
            versions: None,
            journal: vec![],
            tx: Some(tx),
        };
        (r, rx)
    }

    /// new_gen() - the page is laid out again for another width or scheme: drop every strip.
    fn new_gen(&mut self) {
        self.generation += 1;
        self.tiles.clear();
    }

    fn send(&self, c: Cmd) {
        if let Some(h) = &self.handle {
            let _ = h.tx.send(c);
        }
    }

    fn net(&self, r: Req) {
        if let Some(c) = &self.client {
            c.send(r);
        }
    }

    fn note(&mut self, line: String) {
        self.journal.push(line);
    }

    pub fn on_event(&mut self, ev: Ev, cx: &mut Context<Self>) {
        match ev {
            Ev::Ready { title, kind } => {
                self.title = title;
                self.kind = kind;
            }
            Ev::Layout { generation, height, width, boxes, outline, loaded, edits_total, edits_placed } => {
                // a layout of an older width or scheme: its boxes do not match the strips
                if generation != self.generation {
                    return;
                }
                self.height = height;
                self.page_w = width;
                self.boxes = boxes;
                self.outline = outline;
                self.loaded = loaded;
                self.edits = (edits_placed, edits_total);
                if let Some(id) = &self.mark_id {
                    self.mark = self.boxes.iter().position(|b| &b.id == id);
                }
                self.clamp();
            }
            Ev::Tile(t) => {
                if t.generation == self.generation {
                    self.tiles.insert(t.key, t);
                }
            }
            Ev::Evict(keys) => {
                for k in keys {
                    self.tiles.remove(&k);
                }
            }
            Ev::Copied(text) => {
                if !text.is_empty() {
                    let n = text.chars().count();
                    cx.write_to_clipboard(ClipboardItem::new_string(text));
                    self.say(format!("copied {n} characters"));
                }
            }
            Ev::Found { count, index, y } => {
                if let Some(f) = &mut self.find {
                    f.count = count;
                    f.index = index;
                }
                self.found_y = y;
                if let Some(y) = y {
                    let vh = self.view.1;
                    if y < self.scroll + 40.0 || y > self.scroll + vh - 80.0 {
                        self.scroll_to(y - vh / 3.0);
                    }
                }
            }
            Ev::Block { block, edit } => {
                if let Some(id) = block {
                    self.set_mark(self.boxes.iter().position(|b| b.id == id));
                }
                self.clicked_edit = edit;
            }
            Ev::Mark(name, v) => {
                if name != "tile" && name != "part" {
                    self.trace.marks.push((name, v));
                }
            }
            Ev::Notice(n) => self.say(n),
            Ev::Error(e) => self.error = Some(e),
            Ev::Blocks(list) => {
                if self.doc_id.is_some() {
                    self.net(Req::Blocks(list.clone()));
                }
                self.blocks = Some(list);
            }
            Ev::Ask(body) => {
                let turn = body["turn"].as_str().unwrap_or("").to_string();
                if self.doc_id.is_none() {
                    let why = self.offline.clone().unwrap_or_else(|| "Margin's server is not reachable yet".into());
                    self.end_turn(&turn, &json!({ "ok": false, "error": why }));
                } else {
                    self.net(Req::Ask { turn, body });
                }
            }
            Ev::Committed(rec) => {
                let id = rec["id"].as_str().unwrap_or("").to_string();
                let turn = rec["turn"].as_str().unwrap_or("").to_string();
                self.note(format!("committed {id} {} {}", rec["tag"].as_str().unwrap_or(""), rec["anchor"]["block"].as_str().unwrap_or("")));
                if let Some(t) = self.turns.get_mut(&turn) {
                    t.made.push(id);
                }
                self.net(Req::Save(rec));
            }
            Ev::Dropped(id) => self.note(format!("dropped {id}")),
            Ev::Removed(rec) => {
                let id = rec["id"].as_str().unwrap_or("").to_string();
                self.note(format!("removed {id}"));
                self.net(Req::Patch { id, fields: json!({ "removed": true }) });
                self.removed.push(rec);
                self.say("Edit removed. u brings it back.".into());
            }
            Ev::Restored { id, placed } => {
                self.note(format!("restored {id} {placed}"));
                self.say(if placed { "Edit restored.".into() } else { "The edit is restored, but its place is not on this page.".into() });
            }
            Ev::Versions { block, list } => {
                let n = list.len();
                if n < 2 {
                    self.versions = None;
                    self.say("This passage has one version. Ask for a rewrite, then compare.".into());
                } else {
                    let keep = self.versions.as_ref().filter(|v| v.block == block).map(|v| v.sel.min(n - 1));
                    let sel = keep.unwrap_or_else(|| list.iter().position(|v| v.now).unwrap_or(n - 1));
                    self.note(format!("versions {block} {n}"));
                    self.versions = Some(Versions { block, list, sel });
                }
            }
            Ev::Patched(patches) => {
                for (id, fields) in patches {
                    self.note(format!("patched {id} {fields}"));
                    self.net(Req::Patch { id, fields });
                }
                if let Some(v) = &self.versions {
                    self.send(Cmd::Edit(EditCmd::Versions(v.block.clone())));
                }
            }
            Ev::Net(n) => self.on_net(n),
        }
        cx.notify();
    }

    // ---------------------------------------------------------------- Margin

    fn on_net(&mut self, n: Net) {
        match n {
            Net::Opened { doc, port, edits } => {
                self.note(format!("opened {doc} on port {port}, {} edits stored", edits.len()));
                if self.offline.take().is_some() {
                    self.say("Margin is back.".into());
                }
                self.doc_id = Some(doc);
                if let Some(b) = &self.blocks {
                    self.net(Req::Blocks(b.clone()));
                }
                self.send(Cmd::Edit(EditCmd::Sync(edits)));
            }
            Net::Offline(why) => {
                self.note(format!("offline: {why}"));
                self.doc_id = None;
                self.offline = Some(why.clone());
                // answers being written are lost with the stream
                let running: Vec<String> = self.turns.iter().filter(|(_, t)| t.running()).map(|(k, _)| k.clone()).collect();
                for t in running {
                    self.end_turn(&t, &json!({ "ok": false, "error": "Margin's server went away" }));
                }
                self.say(format!("Asking is off: {why}"));
            }
            Net::Event(v) => {
                if v["kind"] == "claude" {
                    self.on_claude(&v);
                } else if v["kind"] == "agent" && v["type"] == "confirm" {
                    // a confirm line needs the web reader to answer it
                    self.turn_line = Some("Claude asks to do something that needs your yes: answer it in Margin's web reader.".into());
                }
            }
            Net::Asked { turn, answer } => {
                if let Some(e) = answer["error"].as_str() {
                    self.end_turn(&turn, &json!({ "ok": false, "error": e }));
                } else if answer["steered"] == true {
                    // asked while an answer was being written: the question went into it
                    let into = answer["turn"].as_str().unwrap_or("").to_string();
                    if into != turn {
                        if let Some(mine) = self.turns.remove(&turn) {
                            if let Some(t) = self.turns.get_mut(&into) {
                                t.question = format!("{} · {}", t.question, mine.question);
                            }
                        }
                    }
                    self.note(format!("steered {turn} into {into}"));
                    self.turn_line = Some("added to the answer being written …".into());
                }
            }
            Net::Failed(what, why) => {
                self.note(format!("failed {what}: {why}"));
                self.say(format!("Margin: {why}"));
            }
        }
    }

    /// on_claude() - one event of an answer (web/app.js onClaude()).
    fn on_claude(&mut self, ev: &Value) {
        let turn_id = ev["turn"].as_str().unwrap_or("").to_string();
        let ty = ev["type"].as_str().unwrap_or("");
        if ty == "turn_end" {
            return self.end_turn(&turn_id, ev);
        }
        if !self.turns.contains_key(&turn_id) {
            return;
        }
        let op_id = ev["id"].as_str().unwrap_or("").to_string();
        let tag = ev["tag"].as_str().unwrap_or("").to_string();
        match ty {
            "turn_start" => self.turn_line = Some("asking …".into()),
            "status" => self.turn_line = Some(ask::status_text(ev)),
            "steered" => self.turn_line = Some("added to the answer being written …".into()),
            "dropped" => {
                if let Some(t) = self.turns.get_mut(&turn_id) {
                    t.dropped += 1;
                }
            }
            "start" => {
                let t = self.turns.get_mut(&turn_id).unwrap();
                if ask::WORK_TAGS.contains(&tag.as_str()) || tag == "point" || tag == "codelink" {
                    t.ops.insert(op_id, Op::default());
                    return;
                }
                let edit = format!("e{}", client::random_hex(10));
                let rec = ask::edit_record(&edit, &turn_id, &tag, &ev["attrs"], &t.question);
                let want = ev["attrs"]["after"].as_str().or(ev["attrs"]["block"].as_str()).map(String::from);
                let focus = t.focus.clone();
                t.ops.insert(op_id, Op { edit: Some(edit.clone()), ..Default::default() });
                self.journal.push(format!("start {edit} {tag}"));
                self.send(Cmd::Edit(EditCmd::Begin { rec, want, focus: focus.clone() }));
                // the answer shows where it is written: the view goes to it once
                let t = self.turns.get_mut(&turn_id).unwrap();
                if !t.revealed {
                    t.revealed = true;
                    self.reveal(&focus);
                }
            }
            "delta" => {
                let Some(op) = self.turns.get_mut(&turn_id).and_then(|t| t.ops.get_mut(&op_id)) else { return };
                op.content.push_str(ev["text"].as_str().unwrap_or(""));
                if let Some(e) = op.edit.clone() {
                    let content = op.content.clone();
                    self.journal.push(format!("delta {e} {}", content.len()));
                    self.send(Cmd::Edit(EditCmd::Update { id: e, content }));
                }
            }
            "end" => {
                let content = ev["content"].as_str().unwrap_or("").to_string();
                let attrs = ev["attrs"].clone();
                let Some(t) = self.turns.get_mut(&turn_id) else { return };
                let Some(op) = t.ops.get_mut(&op_id) else { return };
                op.ended = true;
                match (tag.as_str(), op.edit.clone()) {
                    ("none", _) => t.none = Some(attrs["why"].as_str().unwrap_or("").to_string()),
                    ("goto", _) => {
                        t.acted += 1;
                        let b = attrs["block"].as_str().unwrap_or("").to_string();
                        self.reveal(&b);
                        if let Some(i) = self.boxes.iter().position(|x| x.id == b) {
                            self.set_mark(Some(i));
                        }
                    }
                    ("point", _) => {
                        t.acted += 1;
                        let b = attrs["block"].as_str().unwrap_or("").to_string();
                        if let Some(i) = self.boxes.iter().position(|x| x.id == b) {
                            self.set_mark(Some(i));
                        }
                        let caption = crate::edits::strip_tags(&content);
                        if !caption.trim().is_empty() {
                            self.turn_line = Some(caption.trim().to_string());
                        }
                    }
                    (w, _) if ask::WORK_TAGS.contains(&w) || w == "codelink" => {
                        // the Workspace is the web reader's
                        t.acted += 1;
                        self.turn_line = Some("Part of this answer is for the Workspace, in Margin's web reader.".into());
                    }
                    (_, Some(e)) => {
                        self.journal.push(format!("end {e} {}", content.len()));
                        self.send(Cmd::Edit(EditCmd::Commit { id: e, content }));
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    /// end_turn() - the answer is over (web/app.js endTurn()).
    fn end_turn(&mut self, id: &str, r: &Value) {
        let Some(t) = self.turns.get_mut(id) else { return };
        if t.result.is_some() {
            return;
        }
        // ops whose end never came: their edits go
        let cancel: Vec<String> = t.ops.values().filter(|o| !o.ended).filter_map(|o| o.edit.clone()).collect();
        // Claude ignored the format: its text becomes a note
        let stray = r["stray"].as_str().unwrap_or("").to_string();
        let fallback = r["ok"] == true && t.ops.is_empty() && !stray.is_empty() && t.none.is_none() && t.dropped == 0;
        let line = ask::end_line(t, r);
        t.result = Some(r.clone());
        let (focus, question) = (t.focus.clone(), t.question.clone());
        let ms = t.t0.elapsed().as_millis();
        for e in cancel {
            self.send(Cmd::Edit(EditCmd::Cancel(e)));
        }
        if fallback {
            let edit = format!("e{}", client::random_hex(10));
            let rec = ask::edit_record(&edit, id, "note", &json!({}), &question);
            self.send(Cmd::Edit(EditCmd::Begin { rec, want: None, focus }));
            self.send(Cmd::Edit(EditCmd::Commit { id: edit, content: stray }));
        }
        self.note(format!("turn_end {id} ok={} error={} {ms} ms", r["ok"], r["error"]));
        self.turn_line = line;
        if r["ok"] == true && self.turn_line.is_none() {
            self.turn_line = Some(format!("answered in {:.1} s", ms as f64 / 1000.0));
        }
    }

    /// running() - an answer is being written (its Stop shows).
    pub fn running(&self) -> bool {
        self.turns.values().any(|t| t.running())
    }

    /// ask_send() - Enter (@deep: Shift+Enter) in the ask bar.
    fn ask_send(&mut self, deep: bool) {
        let typed = self.ask.take().unwrap_or_default().trim().to_string();
        if !typed.is_empty() && self.asked.last() != Some(&typed) {
            self.asked.push(typed.clone());
            if self.asked.len() > 50 {
                self.asked.remove(0);
            }
        }
        self.asked_at = self.asked.len();
        let question = if typed.is_empty() && deep { ask::DEEPER.to_string() } else { typed };
        self.ask_question(&question, deep);
    }

    /// ask_question() - ask about the marked passage, or the one on the reading line.
    pub fn ask_question(&mut self, question: &str, deep: bool) {
        if question.trim().is_empty() {
            return;
        }
        let Some((block, source)) = self.focus_block() else {
            self.turn_line = Some("Nothing to ask about yet.".into());
            return;
        };
        let turn = format!("t{}", client::random_hex(10));
        let running = self.running();
        self.turns.insert(turn.clone(), Turn::new(question, &block));
        self.note(format!("ask {turn} {block} deep={deep}: {question}"));
        self.turn_line = Some(if running { "adding to the answer …".into() } else { "asking …".into() });
        self.send(Cmd::Ask { turn, question: question.to_string(), deep, block, source });
    }

    /// stop() - Esc or Stop: the answers being written stop.
    pub fn stop(&mut self) {
        let mut any = false;
        for t in self.turns.values_mut().filter(|t| t.running()) {
            t.stopping = true;
            any = true;
        }
        if any {
            self.note("stop".into());
            self.turn_line = Some("stopping …".into());
            self.net(Req::Stop);
        }
    }

    /// focus_block() - what a question is about (web/doc.js pickFocus()): the marked passage,
    /// else the one on the reading line, 38 % down the window.
    fn focus_block(&self) -> Option<(String, String)> {
        if let Some(b) = self.mark.and_then(|i| self.boxes.get(i)) {
            return Some((b.id.clone(), "click".into()));
        }
        let y = self.scroll + self.view.1 * 0.38;
        let b = self.boxes.iter().find(|b| b.y + b.h > y).or(self.boxes.last())?;
        Some((b.id.clone(), "reading line".into()))
    }

    fn set_mark(&mut self, i: Option<usize>) {
        self.mark = i;
        self.mark_id = i.and_then(|i| self.boxes.get(i)).map(|b| b.id.clone());
    }

    /// reveal() - bring block @id into view if it is not.
    fn reveal(&mut self, id: &str) {
        let vh = self.view.1;
        if let Some(b) = self.boxes.iter().find(|b| b.id == id) {
            if b.y < self.scroll + 24.0 || b.y + b.h.min(vh * 0.5) > self.scroll + vh - 120.0 {
                let to = b.y - vh * 0.25;
                self.scroll_to(to);
            }
        }
    }

    /// remove_marked() - x: the edit under the mark goes (web/app.js removeMarked()).
    fn remove_marked(&mut self) {
        match self.mark.and_then(|i| self.boxes.get(i)).map(|b| b.id.clone()) {
            Some(block) => {
                let edit = self.clicked_edit.take();
                self.send(Cmd::Edit(EditCmd::RemoveAt { block, edit }))
            }
            None => self.say("No passage is marked: j or a click marks one.".into()),
        }
    }

    /// undo_remove() - u: the edit removed last comes back, with its own time and place.
    fn undo_remove(&mut self) {
        let Some(rec) = self.removed.pop() else {
            self.say("No removed edit to bring back.".into());
            return;
        };
        let id = rec["id"].as_str().unwrap_or("").to_string();
        self.net(Req::Patch { id, fields: json!({ "removed": false }) });
        self.send(Cmd::Edit(EditCmd::Restore(rec)));
    }

    /// compare() - v: the versions of the marked passage, or close them.
    fn compare(&mut self) {
        if self.versions.take().is_some() {
            return;
        }
        match self.focus_block() {
            Some((block, _)) => self.send(Cmd::Edit(EditCmd::Versions(block))),
            None => self.say("Nothing is marked.".into()),
        }
    }

    // ---------------------------------------------------------------- the rest

    /// failed() - the document could not be shown.
    pub fn failed(&self) -> bool {
        self.error.is_some()
    }

    /// figure_tops() - the top of every figure block, for the shot harness.
    pub fn figure_tops(&self) -> Vec<f32> {
        self.boxes.iter().filter(|b| b.tag == "figure").map(|b| b.y).collect()
    }

    fn say(&mut self, s: String) {
        self.status = Some((s, Instant::now()));
    }

    fn max_scroll(&self) -> f32 {
        (self.height - self.view.1).max(0.0)
    }

    fn clamp(&mut self) {
        let m = self.max_scroll();
        if self.scroll > m {
            self.scroll = m;
        }
    }

    pub fn set_scroll(&mut self, y: f32) {
        let y = y.clamp(0.0, self.max_scroll());
        if y != self.scroll {
            self.scroll = y;
            self.send(Cmd::Scroll(y as f64));
        }
    }

    /// scroll_to() - glide to @y over a few frames.
    fn scroll_to(&mut self, y: f32) {
        self.anim_to = Some(y.clamp(0.0, self.max_scroll()));
    }

    fn mark_step(&mut self, d: i32) {
        if self.boxes.is_empty() {
            return;
        }
        let vh = self.view.1;
        let next = match self.mark {
            // the first passage on screen
            None => self.boxes.iter().position(|b| b.y + b.h > self.scroll + 8.0).unwrap_or(0),
            Some(i) if !(self.boxes[i].y + self.boxes[i].h > self.scroll && self.boxes[i].y < self.scroll + vh) => self.boxes.iter().position(|b| b.y + b.h > self.scroll + 8.0).unwrap_or(0),
            Some(i) => (i as i64 + d as i64).clamp(0, self.boxes.len() as i64 - 1) as usize,
        };
        self.set_mark(Some(next));
        self.clicked_edit = None;
        let b = &self.boxes[next];
        if b.y < self.scroll + 24.0 || b.y + b.h.min(vh * 0.6) > self.scroll + vh - 24.0 {
            self.scroll_to(b.y - vh * 0.25);
        }
    }

    fn key(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let k = ev.keystroke.key.as_str();
        let m = &ev.keystroke.modifiers;
        let vh = self.view.1;
        // quitting works from everywhere
        if m.control && matches!(k, "q" | "w") {
            cx.quit();
            return;
        }
        let typed = || ev.keystroke.key_char.clone().filter(|c| !c.chars().any(char::is_control));
        // the ask bar takes typing
        if let Some(text) = &mut self.ask {
            match k {
                "escape" => self.ask = None,
                "enter" => self.ask_send(m.shift),
                "backspace" => {
                    text.pop();
                }
                "up" | "down" => {
                    let d: i64 = if k == "up" { -1 } else { 1 };
                    // only an empty bar, or one showing an earlier question, walks the history
                    if text.is_empty() || self.asked.get(self.asked_at) == Some(text) {
                        let at = (self.asked_at as i64 + d).clamp(0, self.asked.len() as i64) as usize;
                        self.asked_at = at;
                        *text = self.asked.get(at).cloned().unwrap_or_default();
                    }
                }
                "u" if m.control => text.clear(),
                "v" if m.control => {
                    if let Some(c) = cx.read_from_clipboard().and_then(|c| c.text()) {
                        text.push_str(&c.replace(['\n', '\r'], " "));
                    }
                }
                _ if m.control || m.alt || m.platform => {}
                _ => {
                    if let Some(ch) = typed() {
                        text.push_str(&ch);
                    }
                }
            }
            cx.notify();
            return;
        }
        // the find bar takes typing
        if let Some(f) = &mut self.find {
            match k {
                "escape" => {
                    self.find = None;
                    self.send(Cmd::ClearSelection);
                }
                "enter" => {
                    let q = f.query.clone();
                    self.send(Cmd::Find(q, if m.shift { -1 } else { 1 }));
                }
                "backspace" => {
                    f.query.pop();
                    let q = f.query.clone();
                    if q.is_empty() {
                        self.send(Cmd::ClearSelection);
                    } else {
                        self.send(Cmd::Find(q, 0));
                    }
                }
                _ if m.control || m.alt || m.platform => {}
                _ => {
                    if let Some(ch) = typed() {
                        f.query.push_str(&ch);
                        let q = f.query.clone();
                        self.send(Cmd::Find(q, 0));
                    }
                }
            }
            cx.notify();
            return;
        }
        if self.outline_open {
            match k {
                "escape" | "g" => self.outline_open = false,
                "j" | "down" => self.outline_sel = (self.outline_sel + 1).min(self.outline.len().saturating_sub(1)),
                "k" | "up" => self.outline_sel = self.outline_sel.saturating_sub(1),
                "enter" => {
                    if let Some(h) = self.outline.get(self.outline_sel) {
                        let y = h.y - 16.0;
                        self.scroll_to(y);
                    }
                    self.outline_open = false;
                }
                _ => {}
            }
            cx.notify();
            return;
        }
        if let Some(v) = &mut self.versions {
            let n = v.list.len();
            match k {
                "escape" | "v" => self.versions = None,
                "left" | "k" | "up" => v.sel = v.sel.saturating_sub(1),
                "right" | "j" | "down" => v.sel = (v.sel + 1).min(n - 1),
                "enter" => {
                    let (block, version) = (v.block.clone(), v.list[v.sel].id.clone());
                    self.send(Cmd::Edit(EditCmd::Choose { block, version }));
                }
                _ => {}
            }
            cx.notify();
            return;
        }
        match (k, m.control, m.shift) {
            ("f", true, _) => self.find = Some(Find::default()),
            ("c", true, _) => self.send(Cmd::Copy),
            ("/", false, _) => {
                self.ask = Some(String::new());
                self.asked_at = self.asked.len();
            }
            ("j", false, _) => self.mark_step(1),
            ("k", false, _) => self.mark_step(-1),
            ("x", false, false) => self.remove_marked(),
            ("u", false, false) => self.undo_remove(),
            ("v", false, false) => self.compare(),
            ("space", false, false) | ("pagedown", _, _) => self.scroll_to(self.anim_to.unwrap_or(self.scroll) + vh * 0.9),
            ("space", false, true) | ("b", false, _) | ("pageup", _, _) => self.scroll_to(self.anim_to.unwrap_or(self.scroll) - vh * 0.9),
            ("down", false, _) => self.set_scroll(self.scroll + 48.0),
            ("up", false, _) => self.set_scroll(self.scroll - 48.0),
            ("home", _, _) => self.scroll_to(0.0),
            ("end", _, _) => self.scroll_to(self.max_scroll()),
            ("g", false, _) => {
                self.outline_open = !self.outline_open;
                // the heading of the part on screen
                self.outline_sel = self.outline.iter().rposition(|h| h.y <= self.scroll + 40.0).unwrap_or(0);
            }
            ("h", false, _) => {
                self.edits_shown = !self.edits_shown;
                self.send(Cmd::ShowEdits(self.edits_shown));
                let (p, t) = self.edits;
                self.say(if self.edits_shown { format!("Claude's edits shown ({p} of {t})") } else { "Claude's edits hidden (h shows them)".into() });
            }
            ("escape", _, _) => {
                // the answer being written stops first; then the mark goes
                if self.running() {
                    self.stop();
                } else {
                    self.set_mark(None);
                    self.clicked_edit = None;
                    self.send(Cmd::ClearSelection);
                }
            }
            _ => return,
        }
        let _ = window;
        cx.notify();
    }

    fn wheel(&mut self, ev: &ScrollEvent, _w: &mut Window, cx: &mut Context<Self>) {
        let dy: f32 = match ev.delta {
            ScrollDelta::Pixels(p) => -f32::from(p.y),
            ScrollDelta::Lines(l) => -l.y * 48.0,
        };
        self.anim_to = None;
        self.set_scroll(self.scroll + dy);
        cx.notify();
    }

    fn doc_point(&self, p: gpui::Point<Pixels>) -> (f32, f32) {
        (f32::from(p.x), f32::from(p.y) + self.scroll)
    }

    fn down(&mut self, ev: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus, cx);
        if self.outline_open {
            return;
        }
        self.drag = Some(self.doc_point(ev.position));
        self.dragged = false;
    }

    fn moved(&mut self, ev: &MouseMoveEvent, _w: &mut Window, cx: &mut Context<Self>) {
        if let (Some(a), Some(MouseButton::Left)) = (self.drag, ev.pressed_button) {
            let b = self.doc_point(ev.position);
            if (b.0 - a.0).abs() + (b.1 - a.1).abs() > 3.0 {
                self.dragged = true;
                self.send(Cmd::Select(a, b));
                cx.notify();
            }
        }
    }

    fn up(&mut self, ev: &MouseUpEvent, _w: &mut Window, cx: &mut Context<Self>) {
        if let Some(a) = self.drag.take() {
            if self.dragged {
                self.send(Cmd::Select(a, self.doc_point(ev.position)));
            } else {
                self.send(Cmd::ClearSelection);
                self.send(Cmd::Click(a.0, a.1));
            }
            cx.notify();
        }
    }

    fn outline_panel(&self, t: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
        let sel = self.outline_sel;
        let rows = self.outline.iter().enumerate().map(|(i, h)| {
            let y = h.y;
            div()
                .id(("h", i))
                .px(px(14.0 + 14.0 * (h.level.saturating_sub(1)) as f32))
                .py(px(3.0))
                .text_size(px(if h.level <= 2 { 15.0 } else { 14.0 }))
                .text_color(if h.level <= 2 { t.ink } else { t.mute })
                .when(i == sel, |d| d.bg(t.rule))
                .child(SharedString::from(h.text.clone()))
                .on_click(cx.listener(move |r, _e, _w, cx| {
                    r.outline_open = false;
                    r.scroll_to(y - 16.0);
                    cx.notify();
                }))
        });
        div()
            .id("outline")
            .absolute()
            .left_0()
            .top_0()
            .h_full()
            .w(px(380.0))
            .bg(t.panel)
            .border_r_1()
            .border_color(t.rule)
            .overflow_y_scroll()
            .py(px(12.0))
            .font_family("IBM Plex Sans")
            .child(div().px(px(14.0)).pb(px(8.0)).text_size(px(13.0)).text_color(t.mute).child(SharedString::from(format!("Outline · {}", self.title))))
            .children(rows)
    }

    fn find_bar(&self, f: &Find, t: &Theme) -> impl IntoElement {
        let n = if f.query.is_empty() { String::new() } else if f.count == 0 { "no match".into() } else { format!("{} of {}", f.index + 1, f.count) };
        div()
            .absolute()
            .top(px(12.0))
            .right(px(16.0))
            .flex()
            .gap(px(10.0))
            .px(px(12.0))
            .py(px(6.0))
            .bg(t.panel)
            .border_1()
            .border_color(t.rule)
            .rounded(px(6.0))
            .font_family("IBM Plex Sans")
            .text_size(px(15.0))
            .text_color(t.ink)
            .child(SharedString::from(format!("Find: {}▏", f.query)))
            .child(div().text_color(t.mute).child(SharedString::from(n)))
    }

    /// ask_bar() - the line at the foot of the window: what the question is about, what is
    /// typed, the answer's status and its Stop. Shown while open, or while an answer runs.
    fn ask_bar(&self, t: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let about = match self.focus_block() {
            Some((id, src)) => {
                let b = self.boxes.iter().find(|b| b.id == id);
                let words: String = b.map(|b| crate::ask::shown_words(&b.tag, &b.words).chars().take(70).collect()).unwrap_or_default();
                format!("{} · {}{}", if src == "click" { "Marked" } else { "On the reading line" }, words, if b.is_some_and(|b| b.words.chars().count() > 70) { " …" } else { "" })
            }
            None => "Nothing to ask about yet".into(),
        };
        let line = match &self.ask {
            Some(text) if text.is_empty() => "Ask about this passage · Enter asks · Shift+Enter deeper · Esc closes▏".to_string(),
            Some(text) => format!("{text}▏"),
            None => String::new(),
        };
        let placeholder = self.ask.as_ref().is_some_and(String::is_empty);
        let status = match (&self.offline, &self.turn_line) {
            (Some(why), _) => Some(format!("Asking is off: {why}")),
            (None, Some(l)) => Some(l.clone()),
            _ => None,
        };
        let running = self.running();
        div()
            .id("askbar")
            .absolute()
            .left_0()
            .bottom_0()
            .w_full()
            .px(px(18.0))
            .py(px(8.0))
            .bg(t.panel)
            .border_t_1()
            .border_color(t.rule)
            .font_family("IBM Plex Sans")
            .text_color(t.ink)
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(div().text_size(px(12.0)).text_color(t.mute).child(SharedString::from(about)))
            .when(self.ask.is_some(), |d| d.child(div().py(px(4.0)).text_size(px(16.0)).when(placeholder, |d| d.text_color(t.mute)).child(SharedString::from(line))))
            .child(
                div()
                    .flex()
                    .gap(px(12.0))
                    .items_center()
                    .text_size(px(13.0))
                    .when_some(status, |d, s| d.child(div().text_color(t.mute).child(SharedString::from(s))))
                    .when(running, |d| {
                        d.child(
                            div()
                                .id("ask-stop")
                                .px(px(10.0))
                                .py(px(2.0))
                                .border_1()
                                .border_color(t.accent)
                                .rounded(px(4.0))
                                .text_color(t.accent)
                                .child("Stop (Esc)")
                                .on_click(cx.listener(|r, _e, _w, cx| {
                                    r.stop();
                                    cx.notify();
                                })),
                        )
                    }),
            )
    }

    /// versions_panel() - the versions of a passage: the list, and the version selected beside
    /// the one before it, words taken out struck through and words put in underlined
    /// (web/versions.js).
    fn versions_panel(&self, v: &Versions, t: &Theme) -> impl IntoElement + use<> {
        let label = |x: &Version| -> String {
            if x.id.is_empty() {
                "Author's text".into()
            } else {
                let q = if x.question.is_empty() { String::new() } else { format!(" · “{}”", x.question.chars().take(60).collect::<String>()) };
                format!("Claude · {}{q}", crate::edits::stamp(x.t, crate::edits::now_ms()))
            }
        };
        let rows = v.list.iter().enumerate().map(|(i, x)| {
            div()
                .px(px(10.0))
                .py(px(2.0))
                .text_size(px(14.0))
                .when(i == v.sel, |d| d.bg(t.rule))
                .child(SharedString::from(format!("{} {}{}", if x.now { "●" } else { "○" }, label(x), if x.now { "  (shows now)" } else { "" })))
        });
        let b = v.sel;
        let a = if b > 0 { b - 1 } else { (b + 1).min(v.list.len() - 1) };
        let (before, after) = (&v.list[a], &v.list[b]);
        let (da, db) = crate::ask::diff(&before.text, &after.text);
        let red: Hsla = rgba(0xd0342c40).into();
        let green: Hsla = rgba(0x2a8a4a40).into();
        let out_hl: Vec<(std::ops::Range<usize>, HighlightStyle)> = da.into_iter().filter(|w| !w.1).map(|w| (w.0, HighlightStyle { background_color: Some(red), strikethrough: Some(StrikethroughStyle { thickness: px(1.0), color: Some(t.ink) }), ..Default::default() })).collect();
        let in_hl: Vec<(std::ops::Range<usize>, HighlightStyle)> = db.into_iter().filter(|w| !w.1).map(|w| (w.0, HighlightStyle { background_color: Some(green), underline: Some(UnderlineStyle { thickness: px(2.0), color: Some(rgb(0x2a8a4a).into()), wavy: false }), ..Default::default() })).collect();
        let side = |title: String, text: &str, hl: Vec<(std::ops::Range<usize>, HighlightStyle)>| {
            div()
                .flex_1()
                .min_w_0()
                .p(px(10.0))
                .child(div().text_size(px(11.0)).text_color(t.accent).child(SharedString::from(title)))
                .child(div().pt(px(4.0)).text_size(px(15.0)).font_family("Source Serif 4").child(StyledText::new(SharedString::from(text.to_string())).with_highlights(hl)))
        };
        div()
            .id("versions")
            .absolute()
            .top(px(40.0))
            .left(px(60.0))
            .right(px(60.0))
            .max_h(px(self.view.1 - 140.0))
            .overflow_y_scroll()
            .bg(t.panel)
            .border_1()
            .border_color(t.accent)
            .rounded(px(6.0))
            .font_family("IBM Plex Sans")
            .text_color(t.ink)
            .child(div().px(px(10.0)).py(px(6.0)).text_size(px(13.0)).text_color(t.mute).border_b_1().border_color(t.rule).child(SharedString::from(format!("Versions of this passage · {} · ←/→ select · Enter shows it · Esc closes", v.list.len()))))
            .children(rows)
            .child(
                div()
                    .flex()
                    .border_t_1()
                    .border_color(t.rule)
                    .child(side(format!("{} {}", if a < b { "BEFORE" } else { "AFTER" }, label(before)), &before.text, out_hl))
                    .child(side(format!("{} {}", if a < b { "AFTER" } else { "BEFORE" }, label(after)), &after.text, in_hl)),
            )
    }
}

impl Render for Reader {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let frame_start = Instant::now();
        // follow the window's size and scale
        let vs = window.viewport_size();
        let v = (f32::from(vs.width), f32::from(vs.height), window.scale_factor());
        if v != self.view || self.remember_size && !self.size_saved {
            if v != self.view && (v.0, v.2) != (self.view.0, self.view.2) {
                self.new_gen();
            }
            // the next start lays the page out at this size from the first frame (sys.rs); a
            // tiling compositor resizes rarely, so the file is written on each change
            if self.remember_size {
                crate::sys::save_size(v.0, v.1, v.2);
                self.size_saved = true;
            }
            self.view = v;
            self.send(Cmd::Resize { w: v.0, h: v.1, scale: v.2, generation: self.generation });
            self.clamp();
        }
        if let Some(to) = self.anim_to {
            let d = to - self.scroll;
            if d.abs() < 1.0 {
                self.set_scroll(to);
                self.anim_to = None;
            } else {
                self.set_scroll(self.scroll + d * 0.35);
                window.request_animation_frame();
            }
        }
        if self.status.as_ref().is_some_and(|(_, t)| t.elapsed().as_secs_f32() > 2.5) {
            self.status = None;
        }
        // a status line goes away by itself: one timer per message, no frames while idle
        if let Some((_, at)) = &self.status {
            if self.status_timer != Some(*at) {
                self.status_timer = Some(*at);
                let wait = std::time::Duration::from_millis(2600).saturating_sub(at.elapsed());
                cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(wait).await;
                    let _ = this.update(cx, |_, cx| cx.notify());
                })
                .detach();
            }
        }
        let t = theme(self.dark);
        let scroll = self.scroll;
        let vh = self.view.1;
        // strips that meet the window, in paint order: unpacked while in view, packed again
        // (image dropped, and gpui frees its texture) once out of view
        //
        // A strip about to enter the window (a third of a strip above, one strip below) is
        // unpacked on the background executor, so that render() itself rarely unpacks; one
        // that is in view and not ready is unpacked here, so nothing is ever left blank.
        let mut draw: Vec<Tile> = vec![];
        let t_unpack = Instant::now();
        let mut unpacked = false;
        let (ahead0, ahead1) = (scroll - TILE_CSS / 3.0, scroll + vh + TILE_CSS);
        let mut soon = vec![];
        for tl in self.tiles.values_mut() {
            if tl.y < scroll + vh && tl.y + tl.h > scroll {
                unpacked |= tl.image.is_none();
                tl.unpacked();
                draw.push(tl.clone());
            } else if self.prefetch && tl.y < ahead1 && tl.y + tl.h > ahead0 {
                if tl.image.is_none() && tl.packed.is_some() {
                    soon.push(tl.clone());
                }
            } else if tl.image.is_some() && tl.packed.is_some() {
                tl.image = None;
            }
        }
        if unpacked {
            self.unpack_ms.push(t_unpack.elapsed().as_secs_f64() * 1000.0);
        }
        for tl in soon {
            let key = (tl.key, tl.generation);
            if !self.unpacking.insert(key) {
                continue;
            }
            let Some(packed) = tl.packed.clone() else { continue };
            let mine = packed.clone();
            let (w, h) = tl.px;
            let job = cx.background_spawn(async move { crate::tiles::image_from_packed(&packed, w, h) });
            cx.spawn(async move |this, cx| {
                let img = job.await;
                let _ = this.update(cx, |r, _cx| {
                    r.unpacking.remove(&key);
                    if let Some(t) = r.tiles.get_mut(&key.0) {
                        // still the same strip, and still wanted: keep the image
                        let same = t.generation == key.1 && t.packed.as_ref().is_some_and(|p| std::sync::Arc::ptr_eq(p, &mine));
                        if same && t.image.is_none() {
                            t.image = Some(img);
                        }
                    }
                });
            })
            .detach();
        }
        draw.sort_by(|a, b| a.y.partial_cmp(&b.y).unwrap());
        if self.hide_tiles {
            draw.clear();
        }
        let mark = self.mark.and_then(|i| self.boxes.get(i)).map(|b| (b.x, b.y, b.h));
        let mark_color = t.mark;
        let painted_any = !draw.is_empty();
        if painted_any && self.trace.first_paint.is_none() {
            self.trace.first_paint = self.trace.t0.map(|t0| t0.elapsed().as_secs_f64() * 1000.0);
        }
        let now = Instant::now();
        if let Some(last) = self.last_frame.replace(now) {
            self.trace.frames.push((now.duration_since(last).as_secs_f64() * 1000.0, frame_start.elapsed().as_secs_f64() * 1000.0));
        }
        let page = canvas(
            move |_b, _w, _cx| (),
            move |bounds, _, window, _cx| {
                for tl in &draw {
                    if tl.fill >> 24 != 0 {
                        let [r, g, b, a] = tl.fill.to_le_bytes();
                        let c = gpui::Rgba { r: r as f32 / 255.0, g: g as f32 / 255.0, b: b as f32 / 255.0, a: a as f32 / 255.0 };
                        let band = Bounds::new(point(bounds.origin.x, bounds.origin.y + px(tl.y - scroll)), size(bounds.size.width, px(tl.h)));
                        window.paint_quad(fill(band, c));
                    }
                    if let Some(img) = &tl.image {
                        let r = Bounds::new(point(bounds.origin.x + px(tl.x), bounds.origin.y + px(tl.y - scroll)), size(px(tl.w), px(tl.h)));
                        let _ = window.paint_image(r, r, Corners::default(), img.clone(), 0, false);
                    }
                }
                if let Some((x, y, h)) = mark {
                    // the marker of the passage in focus: a 2 px bar in the left gutter (web: #mg-focus)
                    let r = Bounds::new(point(bounds.origin.x + px((x - 14.0).max(2.0)), bounds.origin.y + px(y - scroll)), size(px(3.0), px(h)));
                    window.paint_quad(fill(r, mark_color));
                }
            },
        )
        .size_full();
        let status = self.status.as_ref().map(|s| s.0.clone()).or_else(|| (!self.loaded && self.height > 0.0 && self.error.is_none()).then(|| "laying out the rest of the page…".to_string()));
        // a document that cannot be shown says so in the middle of the window
        let error = self.error.clone().map(|e| {
            div().absolute().top_0().left_0().size_full().flex().items_center().justify_center().child(
                div()
                    .max_w(px(640.0))
                    .px(px(20.0))
                    .py(px(14.0))
                    .bg(t.panel)
                    .border_1()
                    .border_color(t.rule)
                    .rounded(px(6.0))
                    .font_family("IBM Plex Sans")
                    .text_size(px(16.0))
                    .text_color(t.ink)
                    .child(SharedString::from(e)),
            )
        });
        // PDF pages are white sheets on a grey desk
        let desk: Hsla = match (self.kind, self.dark) {
            (Kind::Pdf, false) => rgb(0xdedede).into(),
            (Kind::Pdf, true) => rgb(0x2a2a2a).into(),
            _ => t.bg,
        };
        let bar = self.ask.is_some() || self.running() || (self.turn_line.is_some() && self.turns.values().any(|t| t.result.is_some() && t.t0.elapsed().as_secs() < 8));
        let ask_bar = bar.then(|| self.ask_bar(&t, cx));
        let versions = self.versions.as_ref().map(|v| self.versions_panel(v, &t));
        div()
            .size_full()
            .bg(desk)
            .track_focus(&self.focus)
            .key_context("Reader")
            .on_key_down(cx.listener(Self::key))
            .on_scroll(cx.listener(Self::wheel))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::down))
            .on_mouse_move(cx.listener(Self::moved))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::up))
            .child(page)
            .when(self.outline_open, |d| d.child(self.outline_panel(&t, cx)))
            .when_some(self.find.as_ref(), |d, f| d.child(self.find_bar(f, &t)))
            .when_some(versions, |d, v| d.child(v))
            .when_some(ask_bar, |d, b| d.child(b))
            .when_some(error, |d, e| d.child(e))
            .when_some(status, |d, s| {
                d.child(
                    div()
                        .absolute()
                        .bottom(px(if bar { 96.0 } else { 10.0 }))
                        .right(px(14.0))
                        .px(px(10.0))
                        .py(px(4.0))
                        .rounded(px(4.0))
                        .bg(rgba(0x00000099))
                        .text_color(rgb(0xffffff))
                        .font_family("IBM Plex Sans")
                        .text_size(px(13.0))
                        .child(SharedString::from(s)),
                )
            })
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        if let Ok(p) = std::env::var("MARGIN_NATIVE_TRACE") {
            let _ = std::fs::write(p, trace_json(self).to_string());
        }
        // the server thread first: its event stream ends with the window
        self.client = None;
        self.tx = None;
    }
}

pub fn trace_json(r: &Reader) -> serde_json::Value {
    serde_json::json!({
        "first_paint_ms": r.trace.first_paint,
        "frames": r.trace.frames,
        "marks": r.trace.marks,
        "path": r.path,
    })
}

/// run() - open a window on the file named on the command line.
pub fn run(args: crate::Args) -> Result<(), String> {
    let path = PathBuf::from(args.pos.first().ok_or("missing FILE")?);
    if !path.exists() {
        return Err(format!("{}: no such file", path.display()));
    }
    // The document thread starts before the window, at the size the window had last time
    // (the compositor picks it; the window asks for 1280x1000 CSS px when there is none) and
    // in the desktop's colour scheme, asked on a thread now (sys.rs). A wrong guess costs a
    // second layout, never a frame of the old one (Ev::Tile generations).
    let (w, h, scale) = crate::sys::last_size().unwrap_or((1280.0, 1000.0, args.opts.scale));
    let scheme = (!args.opts.fixed_scheme).then(crate::sys::SchemeProbe::start);
    // the window asks Claude through Margin unless --no-server; an --edits file is a fixed
    // set of edits to look at, read alone
    let margin = args.opts.edits.is_none() && !args.flags.iter().any(|f| f == "--no-server");
    let opts = Opts { width_css: w, height_css: h, scale, scheme, auto_edits: args.opts.edits.is_none() && args.auto_edits != Some(false), margin, start_margin: margin, ..args.opts.clone() };
    let pre = std::cell::RefCell::new(Some(prespawn(path.clone(), opts.clone())));
    let failed = std::rc::Rc::new(std::cell::Cell::new(false));
    let failed2 = failed.clone();
    gpui_platform::application().run(move |cx: &mut App| {
        let _ = cx.text_system().add_fonts(crate::fonts::ui_fonts());
        let bounds = Bounds::centered(None, size(px(1280.0), px(1000.0)), cx);
        let title = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let opened = cx.open_window(
            WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), app_id: Some("margin-native".into()), titlebar: Some(gpui::TitlebarOptions { title: Some(format!("{title} · Margin").into()), ..Default::default() }), ..Default::default() },
            {
                let (path, opts, pre) = (path.clone(), opts.clone(), pre.borrow_mut().take());
                move |window, cx| {
                    cx.new(|cx| {
                        let mut r = Reader::new(path, opts, pre, window, cx, true).0;
                        r.remember_size = true;
                        r
                    })
                }
            },
        );
        // A window that cannot open (no GPU presentation: Vulkan on an X server without DRI3,
        // a broken driver) must not leave a process without a window: say why and quit with
        // a failure, so that scripts and launchers see it.
        let failed = failed2.clone();
        cx.spawn(async move |cx| {
            if let Err(e) = opened.await {
                eprintln!("margin-native: cannot open a window: {e:#}");
                eprintln!("margin-native: MARGIN_NATIVE_GL=1 lets wgpu try OpenGL as well");
                failed.set(true);
                cx.update(|cx| cx.quit());
            }
        })
        .detach();
        cx.activate(true);
    });
    if failed.get() {
        std::process::exit(1);
    }
    Ok(())
}
