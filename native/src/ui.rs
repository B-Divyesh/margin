//! ui.rs - the window: painted strips of the page, the passage mark, outline, find, selection.
//!
//! Keys (as in Margin's web reader where they exist):
//!
//!     j / k              mark the next / previous passage
//!     Space, PageDown    one window down;  Shift+Space, b, PageUp  one window up
//!     Up / Down          a line;  Home / End  top and end
//!     g                  the outline; j / k / Enter or a click to go to a heading
//!     Ctrl+F             find; Enter next, Shift+Enter previous, Escape close
//!     Ctrl+C             copy the selected text (select with the mouse)
//!     h                  hide Claude's edits, or show them again
//!     Ctrl+Q, Ctrl+W     quit
//!
//! The page itself is never drawn here: strips arrive from the document thread (worker.rs)
//! as images and are placed with paint_image(). Everything else is gpui: the mark is a quad,
//! the outline and find bar are elements.
use crate::engine::{BlockBox, Heading, Opts, SCHEME_WAIT};
use crate::source::Kind;
use crate::tiles::{TILE_CSS, Tile};
use crate::worker::{self, Cmd, Ev};
use futures::StreamExt;
use futures::channel::mpsc::UnboundedReceiver;
use gpui::{
    App, Bounds, ClipboardItem, Context, Corners, FocusHandle, Hsla, KeyDownEvent, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Render, ScrollDelta, ScrollEvent, SharedString, Window, WindowAppearance, WindowBounds, WindowOptions, canvas, div, fill,
    point, prelude::*, px, rgb, rgba, size,
};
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
    pub opts: Opts,
}

/// prespawn() - start laying out @path for a window of @opts' size before gpui is up.
pub fn prespawn(path: PathBuf, opts: Opts) -> Pre {
    let (tx, rx) = futures::channel::mpsc::unbounded();
    Pre { handle: worker::spawn(path, opts.clone(), tx), rx, opts }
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
    pub outline_open: bool,
    outline_sel: usize,
    pub edits_shown: bool,
    edits: (usize, usize),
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
        let (handle, rx) = match pre {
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
                (p.handle, p.rx)
            }
            None => {
                let opts = Opts { width_css: vs.width.into(), height_css: vs.height.into(), scale, dark, ..opts.clone() };
                let (tx, rx) = futures::channel::mpsc::unbounded();
                (worker::spawn(path.clone(), opts, tx), rx)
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

    pub fn on_event(&mut self, ev: Ev, cx: &mut Context<Self>) {
        match ev {
            Ev::Ready { title, kind, .. } => {
                self.title = title;
                self.kind = kind;
            }
            Ev::Layout { generation: _, height, width, boxes, outline, loaded, edits_total, edits_placed } => {
                self.height = height;
                self.page_w = width;
                self.boxes = boxes;
                self.outline = outline;
                self.loaded = loaded;
                self.edits = (edits_placed, edits_total);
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
            Ev::Block(Some(id)) => {
                self.mark = self.boxes.iter().position(|b| b.id == id);
            }
            Ev::Block(None) => {}
            Ev::Mark(name, v) => {
                if name != "tile" && name != "part" {
                    self.trace.marks.push((name, v));
                }
            }
            Ev::Notice(n) => self.say(n),
            Ev::Error(e) => self.error = Some(e),
        }
        cx.notify();
    }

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
        self.mark = Some(next);
        let b = &self.boxes[next];
        if b.y < self.scroll + 24.0 || b.y + b.h.min(vh * 0.6) > self.scroll + vh - 24.0 {
            self.scroll_to(b.y - vh * 0.25);
        }
    }

    fn key(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let k = ev.keystroke.key.as_str();
        let m = &ev.keystroke.modifiers;
        let vh = self.view.1;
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
                    if let Some(ch) = ev.keystroke.key_char.as_ref().filter(|c| !c.chars().any(char::is_control)) {
                        f.query.push_str(ch);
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
        match (k, m.control, m.shift) {
            ("q" | "w", true, _) => cx.quit(),
            ("f", true, _) => self.find = Some(Find::default()),
            ("c", true, _) => self.send(Cmd::Copy),
            ("j", false, _) => self.mark_step(1),
            ("k", false, _) => self.mark_step(-1),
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
                self.mark = None;
                self.send(Cmd::ClearSelection);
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
            .when_some(error, |d, e| d.child(e))
            .when_some(status, |d, s| {
                d.child(
                    div()
                        .absolute()
                        .bottom(px(10.0))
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
    let opts = Opts { width_css: w, height_css: h, scale, scheme, auto_edits: args.opts.edits.is_none() && args.auto_edits != Some(false), ..args.opts.clone() };
    let pre = std::cell::RefCell::new(Some(prespawn(path.clone(), opts.clone())));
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
        // a broken driver) must not leave a process without a window: say why and quit.
        cx.spawn(async move |cx| {
            if let Err(e) = opened.await {
                eprintln!("margin-native: cannot open a window: {e:#}");
                eprintln!("margin-native: MARGIN_NATIVE_GL=1 lets wgpu try OpenGL as well");
                cx.update(|cx| cx.quit());
            }
        })
        .detach();
        cx.activate(true);
    });
    Ok(())
}
