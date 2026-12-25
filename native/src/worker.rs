//! worker.rs - the thread that owns the document.
//!
//! The window never waits for Blitz. It sends commands (Cmd) and draws whatever strips it
//! has; this thread lays out, paints strips in order of need, and sends events (Ev) back:
//!
//!     1. strips that meet the window and are not current
//!     2. the next part of the page, while the page is still being inserted
//!     3. strips 0.6 window below and a quarter window above (prefetch)
//!     4. nothing: wait for a command
//!
//! A change to the page marks the strips of the rows it touched as stale; the window keeps
//! drawing a stale strip until its new one arrives, so nothing flashes.
//!
//! Claude's edits arrive as Cmd::Edit while they stream (ui.rs turns Margin's event stream
//! into them). The content of a streaming edit is applied once the queue of commands is
//! empty, so a burst of pieces costs one layout, not one each.
use crate::engine::{BlockBox, Engine, Heading, Match, Opts, ms};
use crate::pdf::PdfDoc;
use crate::source::{Kind, kind_of};
use crate::tiles::{inked, TILE_CSS, Tile, tiles_in, to_packed};
use futures::channel::mpsc::UnboundedSender;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

pub enum Cmd {
    /// The reader's scroll position, CSS px from the top.
    Scroll(f64),
    /// A new window size; @generation is the window's layout generation (see Ev::Tile).
    Resize { w: f32, h: f32, scale: f32, generation: u32 },
    /// The colour scheme, and the window's layout generation.
    Dark(bool, u32),
    ShowEdits(bool),
    /// Select text between two points in document CSS px.
    Select((f32, f32), (f32, f32)),
    ClearSelection,
    Copy,
    /// Find text; the i32 is +1 for the next match, -1 for the previous, 0 for the first.
    Find(String, i32),
    /// A click (no drag) at a point in document CSS px: a gloss opens or closes, and the
    /// block under the point is reported (Ev::Block).
    Click(f32, f32),
    /// Claude's edits (see EditCmd).
    Edit(EditCmd),
    /// Compose the request of a question about block @block: Ev::Ask.
    Ask { turn: String, question: String, deep: bool, block: String, source: String },
    Quit,
}

/// EditCmd - what the window learnt about Claude's edits.
pub enum EditCmd {
    /// An edit starts to stream: @rec is {id, t, turn, tag, attrs, question, source}; it goes
    /// at block @want, or at @focus, the passage the question was about.
    Begin { rec: Value, want: Option<String>, focus: String },
    /// Its content so far.
    Update { id: String, content: String },
    /// It is complete: Ev::Committed, or Ev::Dropped when it comes to nothing.
    Commit { id: String, content: String },
    /// It will not be finished (its turn ended without it).
    Cancel(String),
    /// x: remove the edit under the mark on @block (@edit: the one clicked): Ev::Removed.
    RemoveAt { block: String, edit: Option<String> },
    /// u: an edit brought back: Ev::Restored.
    Restore(Value),
    /// Margin's list of the document's edits (when it was opened through Margin).
    Sync(Vec<Value>),
    /// v: the versions of a passage: Ev::Versions.
    Versions(String),
    /// Make one version of a passage the one that shows ("" the author's): Ev::Patched.
    Choose { block: String, version: String },
}

pub enum Ev {
    Ready { title: String, kind: Kind },
    Layout { generation: u32, height: f32, width: f32, boxes: Vec<BlockBox>, outline: Vec<Heading>, loaded: bool, edits_total: usize, edits_placed: usize },
    /// A painted strip. Its generation is the layout generation it was painted for: the window
    /// raises the generation when it asks for another width or colour scheme, and draws only
    /// strips of its current generation, so no strip of the old layout is shown.
    Tile(Tile),
    Evict(Vec<u32>),
    Copied(String),
    Found { count: usize, index: usize, y: Option<f32> },
    /// The block under a click, and the edit clicked, if any.
    Block { block: Option<String>, edit: Option<String> },
    /// A streaming edit is complete: its record, to store with Margin.
    Committed(Value),
    /// A streaming edit came to nothing and was taken out.
    Dropped(String),
    /// x took this edit out: store it as removed.
    Removed(Value),
    /// u: whether the edit brought back found its place.
    Restored { id: String, placed: bool },
    Versions { block: String, list: Vec<crate::edits::Version> },
    /// Fields to store with edits: [(edit id, {pick} or {undone})].
    Patched(Vec<(String, Value)>),
    /// The request of a question (Cmd::Ask), for POST /api/doc/:id/ask.
    Ask(Value),
    /// The passages of the whole page, for POST /api/doc/:id/blocks.
    Blocks(Vec<Value>),
    /// What the Margin server said (client.rs).
    Net(crate::client::Net),
    /// name, milliseconds since the worker started
    Mark(String, f64),
    /// Something the reader should know; the document is still shown.
    Notice(String),
    /// The document cannot be shown.
    Error(String),
}

/// Backend - an engine for one kind of document.
enum Backend {
    Html(Box<Engine>),
    Pdf(Box<PdfDoc>),
}

pub struct Handle {
    pub tx: Sender<Cmd>,
    pub thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for Handle {
    fn drop(&mut self) {
        let _ = self.tx.send(Cmd::Quit);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// DOC_STACK - the stack of every thread that walks a document (main.rs uses it too).
pub const DOC_STACK: usize = 256 << 20;

/// spawn() - open @path on a new thread; events go to @out.
///
/// A panic in the document thread (Blitz is a beta; a page may hit a bug in it) ends the
/// thread with Ev::Error, so the window says what happened instead of staying blank.
pub fn spawn(path: PathBuf, opts: Opts, out: UnboundedSender<Ev>) -> Handle {
    let (tx, rx) = channel();
    // Layout and style recurse with the depth of the page: 600 nested elements overflowed the
    // 2 MB default stack. 256 MB is address space only; pages touched are the pages used.
    let thread = std::thread::Builder::new()
        .name("margin-doc".into())
        .stack_size(DOC_STACK)
        .spawn(move || {
            let report = out.clone();
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || run(path, opts, rx, out)));
            if let Err(p) = r {
                let why = p.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| p.downcast_ref::<String>().cloned()).unwrap_or_else(|| "unknown cause".into());
                let _ = report.unbounded_send(Ev::Error(format!("margin-native could not show this document: the layout engine stopped ({why})")));
            }
        })
        .expect("spawn document thread");
    Handle { tx, thread: Some(thread) }
}

struct State {
    out: UnboundedSender<Ev>,
    t0: Instant,
    scroll: f64,
    /// strips painted since the page last changed under them
    fresh: HashSet<u32>,
    /// strips the window holds
    held: HashSet<u32>,
    matches: Vec<Match>,
    query: String,
    current: usize,
    /// the document's version the matches were found in
    matched_at: u64,
    /// raised at every change of the document (a part, an edit shown, a resize)
    version: u64,
    buf: Vec<u8>,
    first_paint: bool,
    /// layout generation of the window (Cmd::Resize, Cmd::Dark); strips carry it
    generation: u32,
    /// memory was given back since the last work
    trimmed: bool,
    /// the content of streaming edits not applied yet: edit id -> content
    dirty: HashMap<String, String>,
    /// the passages were sent (Ev::Blocks)
    blocks_sent: bool,
}

impl State {
    fn send(&self, e: Ev) {
        let _ = self.out.unbounded_send(e);
    }
    fn mark(&self, name: &str) {
        self.send(Ev::Mark(name.into(), ms(self.t0)));
    }
    fn stale(&mut self, y0: f32, y1: f32) {
        let r = tiles_in(y0, y1, f32::MAX);
        self.fresh.retain(|k| !r.contains(k));
    }
}

fn run(path: PathBuf, opts: Opts, rx: Receiver<Cmd>, out: UnboundedSender<Ev>) {
    // the tests make the thread fail on purpose, to see the window report it
    if std::env::var_os("MARGIN_NATIVE_TEST_PANIC").is_some() {
        panic!("MARGIN_NATIVE_TEST_PANIC is set");
    }
    let t0 = Instant::now();
    let mut st = State { out, t0, scroll: 0.0, fresh: HashSet::new(), held: HashSet::new(), matches: vec![], query: String::new(), current: 0, matched_at: 0, version: 0, buf: vec![], first_paint: false, generation: 0, trimmed: false, dirty: HashMap::new(), blocks_sent: false };
    let mut be = match kind_of(&path) {
        Kind::Pdf => match PdfDoc::open(&path, &opts) {
            Ok(p) => Backend::Pdf(Box::new(p)),
            Err(e) => return st.send(Ev::Error(e)),
        },
        _ => match Engine::open(&path, opts) {
            Ok(e) => Backend::Html(Box::new(e)),
            Err(e) => return st.send(Ev::Error(e)),
        },
    };
    st.mark("opened");
    match &be {
        Backend::Html(e) => {
            st.send(Ev::Ready { title: e.src.title.clone(), kind: e.src.kind });
            for (k, v) in &e.timings {
                st.send(Ev::Mark(format!("open/{k}"), *v));
            }
            if let Some(err) = &e.edits_error {
                st.send(Ev::Notice(err.clone()));
            } else if e.edits_from.is_some() && e.opts.edits.is_none() && e.edits.total() > 0 {
                st.send(Ev::Notice(format!("{} of Claude's edits, from Margin (h hides them)", e.edits.total())));
            }
        }
        Backend::Pdf(p) => st.send(Ev::Ready { title: p.title.clone(), kind: Kind::Pdf }),
    }
    send_layout(&be, &st);
    if loaded(&be) {
        // a page that is not cut into parts is whole from the start
        st.mark("loaded");
        send_blocks(&be, &mut st);
    }
    loop {
        // commands first; wait only when there is nothing to do
        let idle = !has_work(&be, &st);
        let cmd = if idle {
            // nothing to paint: give the 8 MB strip buffer and the rasteriser's buffers back
            // while waiting, and return the free pages of every malloc arena to the system
            st.buf = Vec::new();
            if !st.trimmed {
                if let Backend::Html(e) = &mut be {
                    e.release();
                }
                trim();
                st.trimmed = true;
            }
            match rx.recv() {
                Ok(c) => Some(c),
                Err(_) => return,
            }
        } else {
            match rx.recv_timeout(Duration::ZERO) {
                Ok(c) => Some(c),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        };
        if let Some(c) = cmd {
            if !handle(c, &mut be, &mut st) {
                return;
            }
            continue;
        }
        st.trimmed = false;
        if !st.dirty.is_empty() {
            apply_dirty(&mut be, &mut st);
            continue;
        }
        work(&mut be, &mut st);
    }
}

/// apply_dirty() - lay out the content streaming edits have received since the last time.
fn apply_dirty(be: &mut Backend, st: &mut State) {
    let Backend::Html(e) = be else {
        st.dirty.clear();
        return;
    };
    let mut y = f32::MAX;
    for (id, content) in std::mem::take(&mut st.dirty) {
        if let Some(t) = e.edit_update(&id, &content) {
            y = y.min(t);
        }
    }
    if y < f32::MAX {
        changed(be, st, Some(y));
    }
}

/// changed() - the page changed below @y: strips there are stale, the window gets the layout.
fn changed(be: &Backend, st: &mut State, y: Option<f32>) {
    if let Some(y) = y {
        st.version += 1;
        st.stale(y, f32::MAX);
        send_layout(be, st);
    }
}

fn send_blocks(be: &Backend, st: &mut State) {
    if let (Backend::Html(e), false) = (be, st.blocks_sent) {
        st.blocks_sent = true;
        st.send(Ev::Blocks(e.block_list()));
    }
}

/// trim() - give the free pages inside glibc's malloc arenas back to the system. Layout and
/// rasterising run on many threads; what they free stays mapped in the arenas until trimmed
/// (MARGIN_NATIVE_NO_TRIM=1 keeps it, to measure the difference).
fn trim() {
    #[cfg(target_env = "gnu")]
    if std::env::var_os("MARGIN_NATIVE_NO_TRIM").is_none() {
        unsafe {
            libc::malloc_trim(0);
        }
    }
}

fn viewport_h(be: &Backend) -> f32 {
    match be {
        Backend::Html(e) => e.opts.height_css,
        Backend::Pdf(p) => p.view_h,
    }
}

fn loaded(be: &Backend) -> bool {
    match be {
        Backend::Html(e) => e.loaded(),
        Backend::Pdf(_) => true,
    }
}

/// Keys of the strips (or pages) that meet [y0, y1).
fn keys_in(be: &Backend, y0: f32, y1: f32) -> Vec<u32> {
    match be {
        Backend::Html(e) => tiles_in(y0, y1, e.height()).collect(),
        Backend::Pdf(p) => p.pages_in(y0, y1),
    }
}

fn wanted(be: &Backend, st: &State) -> (Vec<u32>, Vec<u32>) {
    let vh = viewport_h(be);
    let y = st.scroll as f32;
    let vis = keys_in(be, y, y + vh);
    let mut pre = keys_in(be, y + vh, y + 1.6 * vh);
    pre.extend(keys_in(be, y - 0.25 * vh, y).into_iter().rev());
    (vis, pre)
}

fn has_work(be: &Backend, st: &State) -> bool {
    let (vis, pre) = wanted(be, st);
    vis.iter().chain(pre.iter()).any(|k| !st.fresh.contains(k)) || !loaded(be) || !st.dirty.is_empty()
}

fn work(be: &mut Backend, st: &mut State) {
    let (vis, pre) = wanted(be, st);
    if let Some(&k) = vis.iter().find(|k| !st.fresh.contains(k)) {
        paint(be, st, k);
        if !st.first_paint && vis.iter().all(|k| st.fresh.contains(k)) {
            st.first_paint = true;
            st.mark("first-screen-painted");
        }
        return;
    }
    if let Backend::Html(e) = be {
        if !e.loaded() {
            let t = Instant::now();
            if let Some(above) = e.step() {
                st.version += 1;
                st.stale(above, f32::MAX);
                st.send(Ev::Mark("part".into(), ms(t)));
                if e.loaded() {
                    st.mark("loaded");
                }
                send_layout(be, st);
                if loaded(be) {
                    send_blocks(be, st);
                }
            }
            return;
        }
    }
    if let Some(&k) = pre.iter().find(|k| !st.fresh.contains(k)) {
        paint(be, st, k);
    }
}

fn paint(be: &mut Backend, st: &mut State, key: u32) {
    let t = Instant::now();
    let tile = match be {
        Backend::Html(e) => {
            let scale = e.opts.scale;
            let y = key as f32 * TILE_CSS;
            let h_css = TILE_CSS.min((e.height() - y).max(1.0));
            // every strip is rendered at the full strip height (one renderer, one set of
            // threads); the last strip of the page is cut to the page
            let full = (TILE_CSS * scale).ceil() as u32;
            let h_phys = ((h_css * scale).ceil() as u32).min(full);
            let w_phys = (e.opts.width_css * scale) as u32;
            e.render(y as f64, full, &mut st.buf);
            let bg = u32::from_le_bytes([st.buf[0], st.buf[1], st.buf[2], st.buf[3]]);
            let rows = &st.buf[..(w_phys * h_phys * 4) as usize];
            let (packed, x, w, px) = match inked(rows, w_phys, h_phys, bg) {
                Some((x0, x1)) => (Some(to_packed(rows, w_phys, h_phys, x0, x1)), x0 as f32 / scale, (x1 - x0) as f32 / scale, (x1 - x0, h_phys)),
                None => (None, 0.0, 0.0, (0, 0)),
            };
            Tile { key, generation: st.generation, x, y, w, h: h_phys as f32 / scale, fill: bg, px, packed, image: None }
        }
        Backend::Pdf(p) => match p.render(key) {
            Some(t) => Tile { generation: st.generation, ..t },
            None => {
                st.fresh.insert(key);
                return;
            }
        },
    };
    st.fresh.insert(key);
    st.held.insert(key);
    st.send(Ev::Mark("tile".into(), ms(t)));
    st.send(Ev::Tile(tile));
}

fn html_layout(e: &Engine, st: &State) {
    st.send(Ev::Layout {
        generation: st.generation,
        height: e.height(),
        width: e.opts.width_css,
        boxes: e.boxes(),
        outline: e.outline(),
        loaded: e.loaded(),
        edits_total: e.edits.total(),
        edits_placed: e.edits.placed_count(),
    })
}

fn send_layout(be: &Backend, st: &State) {
    match be {
        Backend::Html(e) => html_layout(e, st),
        Backend::Pdf(p) => st.send(Ev::Layout { generation: st.generation, height: p.height(), width: p.view_w, boxes: vec![], outline: vec![], loaded: true, edits_total: 0, edits_placed: 0 }),
    }
}

/// evict() - drop strips far from the window: a full strip at 4K is 7.9 MB.
fn evict(be: &Backend, st: &mut State) {
    let vh = viewport_h(be);
    let y = st.scroll as f32;
    let keep: HashSet<u32> = keys_in(be, y - 0.4 * vh, y + 1.9 * vh).into_iter().collect();
    let gone: Vec<u32> = st.held.iter().filter(|k| !keep.contains(k)).copied().collect();
    if !gone.is_empty() {
        for k in &gone {
            st.held.remove(k);
            st.fresh.remove(k);
        }
        st.send(Ev::Evict(gone));
    }
}

fn handle(c: Cmd, be: &mut Backend, st: &mut State) -> bool {
    match c {
        Cmd::Quit => return false,
        Cmd::Scroll(y) => {
            st.scroll = y.max(0.0);
            if let Backend::Html(e) = be {
                e.ui_scroll = st.scroll;
            }
            evict(be, st);
        }
        Cmd::Resize { w, h, scale, generation } => {
            if generation != st.generation {
                st.generation = generation;
                // the window draws no strip of the old generation: paint them all again
                st.fresh.clear();
                st.first_paint = false;
            }
            match be {
                Backend::Html(e) => {
                    if (e.opts.width_css, e.opts.height_css, e.opts.scale) != (w, h, scale) {
                        let width_changed = e.opts.width_css != w || e.opts.scale != scale;
                        e.set_size(w, h, scale);
                        st.version += 1;
                        if width_changed {
                            st.fresh.clear();
                        }
                    }
                }
                Backend::Pdf(p) => {
                    if p.set_size(w, h, scale) {
                        st.fresh.clear();
                    }
                }
            }
            send_layout(be, st);
        }
        Cmd::Dark(d, generation) => {
            if generation != st.generation {
                st.generation = generation;
                st.fresh.clear();
                st.first_paint = false;
            }
            if let Backend::Html(e) = be {
                if e.opts.dark != d {
                    e.set_dark(d);
                    st.version += 1;
                    st.fresh.clear();
                }
            }
            send_layout(be, st);
        }
        Cmd::ShowEdits(s) => {
            if let Backend::Html(e) = be {
                e.set_edits_shown(s);
                st.version += 1;
                st.fresh.clear();
                send_layout(be, st);
            }
        }
        Cmd::Select(a, b) => {
            if let Backend::Html(e) = be {
                if e.select(a, b) {
                    st.stale(a.1.min(b.1) - TILE_CSS, a.1.max(b.1) + TILE_CSS);
                    // the old selection may have been anywhere on screen
                    let y = st.scroll as f32;
                    st.stale(y, y + e.opts.height_css);
                }
            }
        }
        Cmd::ClearSelection => {
            if let Backend::Html(e) = be {
                e.clear_selection();
                let y = st.scroll as f32;
                st.stale(y - e.opts.height_css, y + 2.0 * e.opts.height_css);
            }
        }
        Cmd::Copy => {
            if let Backend::Html(e) = be {
                st.send(Ev::Copied(e.selected_text()));
            }
        }
        Cmd::Find(q, dir) => {
            if let Backend::Html(e) = be {
                let again = q == st.query && st.matched_at == st.version;
                if !again {
                    // a new query, or the page changed since: find again, and keep to the
                    // match that was current if it is still there
                    let was = st.matches.get(st.current).copied();
                    st.matches = e.find(&q);
                    st.matched_at = st.version;
                    let same_query = q == st.query;
                    st.query = q.clone();
                    let kept = was.filter(|_| same_query).and_then(|w| st.matches.iter().position(|m| m.root == w.root && m.start == w.start));
                    st.current = match kept {
                        Some(i) => (i as i64 + dir as i64).rem_euclid(st.matches.len().max(1) as i64) as usize,
                        None => {
                            // the first match at or after the top of the window
                            let y = st.scroll as f32;
                            st.matches.iter().position(|m| e.match_y(m).is_some_and(|my| my >= y)).unwrap_or(0)
                        }
                    };
                } else if !st.matches.is_empty() {
                    let n = st.matches.len() as i64;
                    st.current = ((st.current as i64 + dir as i64).rem_euclid(n)) as usize;
                }
                let y = match st.matches.get(st.current).copied() {
                    Some(m) => e.show_match(&m),
                    None => {
                        e.clear_selection();
                        None
                    }
                };
                let s = st.scroll as f32;
                st.stale(s - e.opts.height_css, s + 2.0 * e.opts.height_css);
                if let Some(y) = y {
                    st.stale(y - TILE_CSS, y + 2.0 * TILE_CSS);
                }
                st.send(Ev::Found { count: st.matches.len(), index: st.current, y });
            }
        }
        Cmd::Click(x, y) => {
            if let Backend::Html(e) = be {
                if e.toggle_gloss_at(x, y) {
                    // the meaning opens in the text: what follows moves
                    st.version += 1;
                    st.stale(y - TILE_CSS, f32::MAX);
                    send_layout(be, st);
                }
            }
            if let Backend::Html(e) = be {
                let (block, edit) = e.block_at(x, y);
                st.send(Ev::Block { block, edit });
            }
        }
        Cmd::Ask { turn, question, deep, block, source } => {
            if let Backend::Html(e) = be {
                let selection: String = e.selected_text().chars().take(1500).collect();
                match e.ask_context(&block) {
                    Some(ctx) => {
                        let confidence = if source == "click" { 0.95 } else { 0.4 };
                        st.send(Ev::Ask(serde_json::json!({
                            "turn": turn, "question": question, "spoken": false,
                            "focus": { "block": ctx["block"], "source": source, "confidence": confidence, "line": "", "alternatives": [] },
                            "selection": selection, "nearby": ctx["nearby"], "position": ctx["position"], "edits": ctx["edits"], "deep": deep,
                        })))
                    }
                    None => st.send(Ev::Notice("Nothing to ask about yet.".into())),
                }
            }
        }
        Cmd::Edit(c) => {
            if let Backend::Html(e) = be {
                edit(c, e, st);
            }
        }
    }
    true
}

/// edit() - one command about Claude's edits.
fn edit(c: EditCmd, e: &mut Engine, st: &mut State) {
    let y = match c {
        EditCmd::Begin { rec, want, focus } => {
            let id = rec["id"].as_str().unwrap_or("").to_string();
            let y = e.edit_begin(rec, want.as_deref(), &focus);
            if y.is_none() {
                // no place for it in this document (a point, a block gone): nothing to show
                st.send(Ev::Dropped(id));
            }
            y
        }
        EditCmd::Update { id, content } => {
            st.dirty.insert(id, content);
            None
        }
        EditCmd::Commit { id, content } => {
            st.dirty.remove(&id);
            let (rec, y) = e.edit_commit(&id, &content);
            st.send(match rec {
                Some(r) => Ev::Committed(r),
                None => Ev::Dropped(id),
            });
            y
        }
        EditCmd::Cancel(id) => {
            st.dirty.remove(&id);
            e.edit_cancel(&id)
        }
        EditCmd::RemoveAt { block, edit } => match e.edit_remove_at(&block, edit.as_deref()) {
            Ok((rec, y)) => {
                st.send(Ev::Removed(rec));
                y
            }
            Err(why) => {
                st.send(Ev::Notice(why));
                None
            }
        },
        EditCmd::Restore(rec) => {
            let id = rec["id"].as_str().unwrap_or("").to_string();
            let (n, y) = e.edits_add(std::slice::from_ref(&rec), true);
            st.send(Ev::Restored { id, placed: n > 0 });
            y
        }
        EditCmd::Sync(list) => e.edits_sync(&list),
        EditCmd::Versions(block) => {
            let list = e.versions(&block);
            st.send(Ev::Versions { block, list });
            None
        }
        EditCmd::Choose { block, version } => {
            let (patches, y) = e.choose(&block, &version);
            st.send(Ev::Patched(patches));
            y
        }
    };
    if let Some(y) = y {
        st.version += 1;
        st.stale(y, f32::MAX);
        // the edit's place and size, for the mark and for j and k
        html_layout(e, st);
    }
}
