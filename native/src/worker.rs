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
use crate::engine::{BlockBox, Engine, Heading, Opts, ms};
use crate::pdf::PdfDoc;
use crate::source::{Kind, kind_of};
use crate::tiles::{inked, TILE_CSS, Tile, tiles_in, to_packed};
use futures::channel::mpsc::UnboundedSender;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

pub enum Cmd {
    /// The reader's scroll position, CSS px from the top.
    Scroll(f64),
    Resize { w: f32, h: f32, scale: f32 },
    Dark(bool),
    ShowEdits(bool),
    /// Select text between two points in document CSS px.
    Select((f32, f32), (f32, f32)),
    ClearSelection,
    Copy,
    /// Find text; the i32 is +1 for the next match, -1 for the previous, 0 for the first.
    Find(String, i32),
    BlockAt(f32, f32),
    Quit,
}

pub enum Ev {
    Ready { title: String, kind: Kind, parts: usize },
    Layout { height: f32, width: f32, boxes: Vec<BlockBox>, outline: Vec<Heading>, loaded: bool, edits_total: usize, edits_placed: usize },
    Tile(Tile),
    Evict(Vec<u32>),
    Copied(String),
    Found { count: usize, index: usize, y: Option<f32> },
    Block(Option<String>),
    /// name, milliseconds since the worker started
    Mark(String, f64),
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

/// spawn() - open @path on a new thread; events go to @out.
pub fn spawn(path: PathBuf, opts: Opts, out: UnboundedSender<Ev>) -> Handle {
    let (tx, rx) = channel();
    let thread = std::thread::Builder::new()
        .name("margin-doc".into())
        .spawn(move || run(path, opts, rx, out))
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
    matches: Vec<(blitz_dom::NodeId, usize)>,
    query: String,
    current: usize,
    buf: Vec<u8>,
    first_paint: bool,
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
    let t0 = Instant::now();
    let mut st = State { out, t0, scroll: 0.0, fresh: HashSet::new(), held: HashSet::new(), matches: vec![], query: String::new(), current: 0, buf: vec![], first_paint: false };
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
            st.send(Ev::Ready { title: e.src.title.clone(), kind: e.src.kind, parts: e.parts_total });
            for (k, v) in &e.timings {
                st.send(Ev::Mark(format!("open/{k}"), *v));
            }
        }
        Backend::Pdf(p) => st.send(Ev::Ready { title: p.title.clone(), kind: Kind::Pdf, parts: 1 }),
    }
    send_layout(&be, &st);
    loop {
        // commands first; wait only when there is nothing to do
        let idle = !has_work(&be, &st);
        let cmd = if idle {
            // nothing to paint: give the 8 MB strip buffer back while waiting
            st.buf = Vec::new();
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
        work(&mut be, &mut st);
    }
}

fn viewport_h(be: &Backend) -> f32 {
    match be {
        Backend::Html(e) => e.opts.height_css,
        Backend::Pdf(p) => p.view_h,
    }
}

fn height(be: &Backend) -> f32 {
    match be {
        Backend::Html(e) => e.height(),
        Backend::Pdf(p) => p.height(),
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
    vis.iter().chain(pre.iter()).any(|k| !st.fresh.contains(k)) || !loaded(be)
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
                st.stale(above, f32::MAX);
                st.send(Ev::Mark("part".into(), ms(t)));
                if e.loaded() {
                    st.mark("loaded");
                }
                send_layout(be, st);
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
            Tile { key, x, y, w, h: h_phys as f32 / scale, fill: bg, px, packed, image: None }
        }
        Backend::Pdf(p) => match p.render(key) {
            Some(t) => t,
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

fn send_layout(be: &Backend, st: &State) {
    match be {
        Backend::Html(e) => st.send(Ev::Layout {
            height: e.height(),
            width: e.opts.width_css,
            boxes: e.boxes(),
            outline: e.outline(),
            loaded: e.loaded(),
            edits_total: e.edits.total,
            edits_placed: e.edits.placed_count(),
        }),
        Backend::Pdf(p) => st.send(Ev::Layout { height: p.height(), width: p.view_w, boxes: vec![], outline: vec![], loaded: true, edits_total: 0, edits_placed: 0 }),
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
        Cmd::Resize { w, h, scale } => match be {
            Backend::Html(e) => {
                if (e.opts.width_css, e.opts.height_css, e.opts.scale) != (w, h, scale) {
                    let width_changed = e.opts.width_css != w || e.opts.scale != scale;
                    e.set_size(w, h, scale);
                    if width_changed {
                        st.fresh.clear();
                    }
                    send_layout(be, st);
                }
            }
            Backend::Pdf(p) => {
                if p.set_size(w, h, scale) {
                    st.fresh.clear();
                    send_layout(be, st);
                }
            }
        },
        Cmd::Dark(d) => {
            if let Backend::Html(e) = be {
                if e.opts.dark != d {
                    e.set_dark(d);
                    st.fresh.clear();
                    send_layout(be, st);
                }
            }
        }
        Cmd::ShowEdits(s) => {
            if let Backend::Html(e) = be {
                e.set_edits_shown(s);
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
                if q != st.query {
                    st.matches = e.find(&q);
                    st.query = q.clone();
                    let y = st.scroll as f32;
                    // first match at or after the top of the window
                    st.current = 0;
                    for (i, m) in st.matches.iter().enumerate() {
                        let my = e.doc.get_node(m.0).and_then(|n| n.parent).and_then(|p| e.abs_rect(p)).map(|r| r.1).unwrap_or(0.0);
                        if my >= y {
                            st.current = i;
                            break;
                        }
                    }
                } else if !st.matches.is_empty() {
                    let n = st.matches.len() as i64;
                    st.current = ((st.current as i64 + dir as i64).rem_euclid(n)) as usize;
                }
                let y = st.matches.get(st.current).copied().and_then(|m| e.show_match(m, q.len()));
                let s = st.scroll as f32;
                st.stale(s - e.opts.height_css, s + 2.0 * e.opts.height_css);
                if let Some(y) = y {
                    st.stale(y - TILE_CSS, y + 2.0 * TILE_CSS);
                }
                st.send(Ev::Found { count: st.matches.len(), index: st.current, y });
            }
        }
        Cmd::BlockAt(x, y) => {
            if let Backend::Html(e) = be {
                st.send(Ev::Block(e.block_at(x, y)));
            }
        }
    }
    true
}
