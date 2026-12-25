//! engine.rs - one document in Blitz: open in parts, style, lay out, paint tiles, answer queries.
//!
//! The engine owns the Blitz document and is used from one thread (worker.rs). Opening is
//! chunked: the page is cut between the children of its content element (source.rs split()),
//! the first part is laid out and painted, and the other parts are appended one per step()
//! while the reader looks at the first screen.
use crate::blocks::{self, Tagger};
use crate::edits::Edits;
use crate::net::LocalNet;
use crate::source::{self, Kind, Source};
use crate::svgfix;
use anyrender::{ImageRenderer, PaintScene};
use anyrender_vello_cpu::VelloCpuImageRenderer;
use blitz_dom::{BaseDocument, DocumentConfig, NodeId, Point, QualName, local_name, ns};
use blitz_html::{HtmlDocument, HtmlProvider};
use blitz_traits::shell::{ColorScheme, Viewport};
use peniko::kurbo::Rect;
use peniko::{Color, Fill};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Instant;

/// Margin's style for Claude's writing, from web/doc.js STYLE with the palette of
/// web/lib/mark.js. Keep the two equal.
pub const MG_STYLE: &str = include_str!("mg_style.css");

#[derive(Clone, Debug)]
pub struct Opts {
    pub width_css: f32,
    pub height_css: f32,
    pub scale: f32,
    pub dark: bool,
    /// Insert the page in parts (default); false lays out the whole page at once.
    pub chunked: bool,
    pub edits: Option<std::path::PathBuf>,
    /// Without --edits, read the edits Margin stored for this document (store::edits_path()).
    pub auto_edits: bool,
    /// Margin's data directory for auto_edits; None: the one the environment names
    /// (store.rs data_dir()). The parity tests name a scratch one.
    pub data_dir: Option<std::path::PathBuf>,
    /// --dark or --light was given: do not follow the system's colour scheme.
    pub fixed_scheme: bool,
    /// The desktop's colour scheme, being asked (sys.rs); open() waits for it after reading
    /// the file, so that the page is laid out once, in the scheme the window will have.
    pub scheme: Option<std::sync::Arc<crate::sys::SchemeProbe>>,
    /// The window opens the document through the Margin server (margin-client), to ask Claude.
    pub margin: bool,
    /// ... and starts `margin serve` when no server runs.
    pub start_margin: bool,
}

/// SCHEME_WAIT - how long the document thread and the window wait for the desktop's answer.
pub const SCHEME_WAIT: std::time::Duration = std::time::Duration::from_millis(150);

/// FIRST_PART, NEXT_PART - the page is inserted in parts: the first of about 24 KB of
/// markup, then parts that double in size (24, 48, 96 KB ...). Each part costs a layout of
/// the page so far, so equal parts made the whole open quadratic (a 1.7 MB page took 42.6 s
/// in 70 parts); doubling keeps it within about twice one whole layout.
///
/// A part costs a layout of its own nodes and a pass over the page so far, so the largest
/// part is MAX_PART: the document thread is busy for one part at a time, and strips for a
/// scroll wait while it is.
pub const FIRST_PART: usize = 24 * 1024;
pub const NEXT_PART: usize = 24 * 1024;
pub const MAX_PART: usize = 512 * 1024;

impl Default for Opts {
    fn default() -> Self {
        Self { width_css: 1920.0, height_css: 1080.0, scale: 2.0, dark: false, chunked: true, edits: None, auto_edits: false, data_dir: None, fixed_scheme: false, scheme: None, margin: false, start_margin: false }
    }
}

/// Heading - an entry of the outline.
#[derive(Clone, Debug)]
pub struct Heading {
    pub level: u8,
    pub text: String,
    pub y: f32,
}

/// BlockBox - where a block is, in document CSS pixels: the version of it that shows.
#[derive(Clone, Debug)]
pub struct BlockBox {
    pub id: String,
    pub tag: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    /// its first words, for the ask bar
    pub words: String,
}

pub struct Engine {
    pub doc: HtmlDocument,
    pub src: Source,
    pub net: Arc<LocalNet>,
    pub opts: Opts,
    container: Option<NodeId>,
    pending: VecDeque<Part>,
    pub parts_total: usize,
    colors: HashMap<String, String>,
    vals: BTreeSet<String>,
    head: String,
    pub tagger: Tagger,
    pub edits: Edits,
    renderer: Option<(VelloCpuImageRenderer, u32, u32)>,
    pub timings: Vec<(String, f64)>,
    /// The scroll position the reader sees (CSS px); queries in viewport coordinates use it.
    pub ui_scroll: f64,
    /// Why the edits file could not be read; the document opens without its edits.
    pub edits_error: Option<String>,
    /// Where the edits came from, when there are any.
    pub edits_from: Option<std::path::PathBuf>,
}

/// Part - a part of the page not yet in the document.
enum Part {
    /// source text of children of the content element, in pieces (source.rs split())
    Html(Vec<String>),
    /// children of the content element, parsed with the page and detached (detach_parts())
    Nodes(Vec<NodeId>),
}

/// Match - one match of find(): a range of the text of an inline formatting context.
#[derive(Clone, Copy, Debug)]
pub struct Match {
    /// the inline root (or anonymous block) whose text holds the match
    pub root: NodeId,
    pub start: usize,
    pub end: usize,
}

/// parse_rgba() - "rgb(r, g, b)" or "rgba(r, g, b, a)" as [r, g, b, a] (0-255, alpha 0-1).
fn parse_rgba(s: &str) -> Option<[f64; 4]> {
    let inner = s.trim().strip_prefix("rgba(").or_else(|| s.trim().strip_prefix("rgb("))?.strip_suffix(')')?;
    let v: Vec<f64> = inner.split([',', ' ', '/']).filter(|x| !x.is_empty()).map(|x| x.trim().parse::<f64>()).collect::<Result<_, _>>().ok()?;
    match v.as_slice() {
        [r, g, b] => Some([*r, *g, *b, 1.0]),
        [r, g, b, a] => Some([*r, *g, *b, *a]),
        _ => None,
    }
}

/// luminance() - relative luminance of an sRGB colour (web/lib/mark.js luminance).
fn luminance(c: [f64; 3]) -> f64 {
    let lin = |v: f64| {
        let v = v / 255.0;
        if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
    };
    0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2])
}

pub fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

impl Engine {
    pub fn scheme(&self) -> ColorScheme {
        if self.opts.dark { ColorScheme::Dark } else { ColorScheme::Light }
    }

    fn viewport(&self) -> Viewport {
        let o = &self.opts;
        Viewport::new((o.width_css * o.scale) as u32, (o.height_css * o.scale) as u32, o.scale, self.scheme())
    }

    /// open() - read @path and lay out its first part.
    pub fn open(path: &Path, mut opts: Opts) -> Result<Engine, String> {
        let mut timings = vec![];
        let t = Instant::now();
        let src = source::load(path)?;
        if src.kind == Kind::Pdf {
            return Err("PDF is shown by pdf.rs".into());
        }
        timings.push(("read".into(), ms(t)));

        let t = Instant::now();
        let chunks = if opts.chunked { source::split(&src.html, FIRST_PART, NEXT_PART) } else { None };
        let mut vals = BTreeSet::new();
        svgfix::values(&src.html, &mut vals);
        let head = svgfix::head_of(&src.html).to_string();
        timings.push(("split".into(), ms(t)));
        if let (false, Some(p)) = (opts.fixed_scheme, &opts.scheme) {
            let t = Instant::now();
            if let Some(d) = p.wait(SCHEME_WAIT) {
                opts.dark = d;
            }
            timings.push(("scheme-wait".into(), ms(t)));
        }

        // A bad edits file is reported, not fatal: the document opens without the edits.
        let edits_from = opts.edits.clone().or_else(|| opts.auto_edits.then(|| crate::store::edits_path_in(opts.data_dir.clone(), &src.path)).flatten());
        let (edits, edits_error) = match &edits_from {
            Some(p) => match Edits::load(p) {
                Ok(e) => (e, None),
                Err(e) => (Edits::default(), Some(format!("edits not shown: {e}"))),
            },
            None => (Edits::default(), None),
        };
        edits.svg_values(&mut vals);
        // the folder of the document: a file: URL reads only below it (net.rs)
        let net = LocalNet::new(src.path.parent());
        let t = Instant::now();
        let scheme = if opts.dark { ColorScheme::Dark } else { ColorScheme::Light };
        let colors = svgfix::probe(&head, &vals, scheme, if opts.dark { "dark" } else { "light" }, net.clone());
        timings.push(("svg-colour-probe".into(), ms(t)));

        // A page the source cut cannot split (implied end tags, a stray tag) is parsed whole
        // and cut in the DOM instead (detach_parts()).
        let cut_in_dom = opts.chunked && chunks.is_none() && src.html.len() > 2 * FIRST_PART;
        let (first, rest) = match chunks {
            Some(c) => (c.first, c.rest.into_iter().map(Part::Html).collect::<Vec<_>>()),
            None => (src.html.clone(), vec![]),
        };
        let parts_total = 1 + rest.len();
        let first = svgfix::rewrite(&first, &colors);

        let t = Instant::now();
        let font_ctx = crate::fonts::font_context();
        timings.push(("fonts".into(), ms(t)));

        let t = Instant::now();
        let vp = Viewport::new((opts.width_css * opts.scale) as u32, (opts.height_css * opts.scale) as u32, opts.scale, scheme);
        let doc = HtmlDocument::from_html(
            &first,
            DocumentConfig {
                base_url: Some(src.base_url.clone()),
                net_provider: Some(net.clone() as _),
                html_parser_provider: Some(Arc::new(HtmlProvider) as _),
                viewport: Some(vp),
                font_ctx: Some(font_ctx),
                ..Default::default()
            },
        );
        timings.push(("parse".into(), ms(t)));

        let mut e = Engine {
            doc,
            src,
            net,
            opts,
            container: None,
            pending: rest.into(),
            parts_total,
            colors,
            vals,
            head,
            tagger: Tagger::default(),
            edits,
            renderer: None,
            timings,
            ui_scroll: 0.0,
            edits_error,
            edits_from,
        };
        let t = Instant::now();
        e.prepare();
        if cut_in_dom {
            e.detach_parts(FIRST_PART, NEXT_PART);
        }
        e.timings.push(("prepare".into(), ms(t)));
        let t = Instant::now();
        e.resolve();
        if e.measure_tone() {
            // Claude's palette takes the other tone on this page: its colours in drawings too
            e.recolor();
            e.resolve();
        }
        e.timings.push(("first-layout".into(), ms(t)));
        let t = Instant::now();
        e.after_part();
        e.timings.push(("blocks+edits".into(), ms(t)));
        Ok(e)
    }

    /// prepare() - fix-ups before the first layout: the lang attribute (fontique keeps no
    /// fallback for an untracked script/locale pair such as Latin/"en", so every text run asked
    /// fontconfig again: 4.5 s against 1.4 s on the course document), Margin's style sheet, and
    /// the labels of stacked tables that the page's own script would set.
    fn prepare(&mut self) {
        let html = self.doc.query_selector("html").ok().flatten();
        let head = self.doc.query_selector("head").ok().flatten();
        self.container = blocks::root_of(&self.doc);
        if let Some(h) = html {
            self.tagger.root_lang = self.doc.get_node(h).and_then(|n| n.attr(local_name!("lang"))).unwrap_or("").to_string();
        }
        let mut m = self.doc.mutate();
        if let Some(h) = html {
            m.clear_attribute(h, QualName::new(None, ns!(), local_name!("lang")));
            let tone = if self.opts.dark { "dark" } else { "light" };
            m.set_attribute(h, QualName::new(None, ns!(), "data-mg-tone".into()), tone);
        }
        if let Some(h) = head {
            let st = m.create_element(QualName::new(None, ns!(html), local_name!("style")), vec![]);
            let txt = m.create_text_node(MG_STYLE);
            m.append_children(st, &[txt]);
            m.append_children(h, &[st]);
        }
        drop(m);
        self.label_cells();
    }

    /// detach_parts() - cut a page parsed whole: keep the children of the content element up
    /// to about @first bytes of markup, and detach the others, in runs of about @part bytes,
    /// to be appended again one run per step(). The parser saw the whole page, so implied
    /// end tags and mis-nesting are as a browser reads them.
    fn detach_parts(&mut self, first: usize, part: usize) {
        let Some(root) = self.container else { return };
        let kids: Vec<NodeId> = self.doc.get_node(root).map(|n| n.children.iter().copied().collect()).unwrap_or_default();
        if kids.len() < 2 {
            return;
        }
        // the size of a subtree's markup, roughly: its text and 32 bytes a node
        fn size(doc: &BaseDocument, id: NodeId) -> usize {
            let mut total = 0;
            let mut stack = vec![id];
            while let Some(id) = stack.pop() {
                let Some(n) = doc.get_node(id) else { continue };
                total += match &n.data {
                    blitz_dom::NodeData::Text(t) => t.content.len(),
                    _ => 32,
                };
                stack.extend(n.children.iter().copied());
            }
            total
        }
        let mut groups: Vec<Vec<NodeId>> = vec![];
        let (mut acc, mut cur, mut keeping, mut want) = (0usize, vec![], true, part);
        for k in kids {
            acc += size(&self.doc, k);
            if keeping {
                if acc >= first {
                    keeping = false;
                    acc = 0;
                }
                continue;
            }
            cur.push(k);
            if acc >= want {
                groups.push(std::mem::take(&mut cur));
                acc = 0;
                want = (want * 2).min(crate::source::max_part());
            }
        }
        if !cur.is_empty() {
            groups.push(cur);
        }
        let mut m = self.doc.mutate();
        for &k in groups.iter().flatten() {
            m.remove_node(k);
        }
        drop(m);
        self.parts_total = 1 + groups.len();
        self.pending = groups.into_iter().map(Part::Nodes).collect();
    }

    /// label_cells() - data-l on every cell of a .stack table, named by its column's header
    /// (the page's script does this in a browser; web/doc.js #labelCells() does it in Margin).
    fn label_cells(&mut self) {
        // One walk over the tree, with a stack of its own. (query_selector_all() finds the
        // next sibling by searching the parent's children: on a page of 68,000 paragraphs in
        // one element it took 6 s, and the first row was looked up that way for every cell.)
        let doc: &BaseDocument = &self.doc;
        let is = |n: &blitz_dom::Node, tag: &str| n.element_data().is_some_and(|e| &*e.name.local == tag);
        let mut sets = vec![];
        let mut first_rows: HashMap<NodeId, Option<NodeId>> = HashMap::new();
        let mut stack: Vec<(NodeId, bool)> = vec![(doc.root_node().id, false)];
        while let Some((id, in_stack)) = stack.pop() {
            let Some(n) = doc.get_node(id) else { continue };
            if in_stack && is(n, "td") && n.attr("data-l".into()).is_none() {
                sets.push(id);
            }
            let here = in_stack || n.attr(local_name!("class")).is_some_and(|c| c.split_whitespace().any(|x| x == "stack"));
            stack.extend(n.children.iter().rev().map(|&c| (c, here)));
        }
        if sets.is_empty() {
            return;
        }
        let mut labels = vec![];
        for td in sets {
            let Some(n) = doc.get_node(td) else { continue };
            let Some(tr) = n.parent.and_then(|p| doc.get_node(p)) else { continue };
            let mut col = 0usize;
            for &c in tr.children.iter() {
                if c == td {
                    break;
                }
                if let Some(cn) = doc.get_node(c).filter(|c| c.is_element()) {
                    col += cn.element_data().and_then(|e| e.attr(local_name!("colspan"))).and_then(|v| v.trim().parse().ok()).unwrap_or(1usize);
                }
            }
            // the table's first row
            let mut table = tr.parent;
            while let Some(t) = table {
                let tn = doc.get_node(t).unwrap();
                if is(tn, "table") {
                    break;
                }
                table = tn.parent;
            }
            let row = table.and_then(|t| {
                *first_rows.entry(t).or_insert_with(|| {
                    let mut st = vec![t];
                    while let Some(x) = st.pop() {
                        let Some(xn) = doc.get_node(x) else { continue };
                        if x != t && is(xn, "tr") {
                            return Some(x);
                        }
                        st.extend(xn.children.iter().rev().copied());
                    }
                    None
                })
            });
            let label = row
                .and_then(|r| doc.get_node(r))
                .and_then(|r| r.children.iter().filter_map(|&c| doc.get_node(c)).filter(|c| c.is_element()).nth(col))
                .map(|c| c.text_content())
                .unwrap_or_default();
            labels.push((td, label));
        }
        let mut m = self.doc.mutate();
        for (td, l) in labels {
            m.set_attribute(td, QualName::new(None, ns!(), "data-l".into()), &l);
        }
    }

    /// resolve() - style and lay out; load what the page asked for, until nothing is pending.
    pub fn resolve(&mut self) {
        for _ in 0..8 {
            self.net.arrived.store(false, Ordering::Release);
            self.doc.resolve_at_frame_time();
            if !self.doc.has_pending_critical_resources() && !self.net.arrived.load(Ordering::Acquire) {
                break;
            }
        }
    }

    /// after_part() - ids for the blocks that arrived, and the edits anchored on them.
    fn after_part(&mut self) {
        let Some(root) = self.container.or_else(|| blocks::root_of(&self.doc)) else { return };
        self.container = Some(root);
        self.tagger.tag(&self.doc, root);
        let last = self.pending.is_empty();
        if !self.edits.apply(&mut self.doc, &self.tagger, last, &self.colors).is_empty() {
            self.label_cells();
            self.resolve();
        }
    }

    /// loaded() - all parts are in the document.
    pub fn loaded(&self) -> bool {
        self.pending.is_empty()
    }

    /// step() - append the next part. Return: the document y (CSS px) above which nothing
    /// moved, or None when every part was already in.
    pub fn step(&mut self) -> Option<f32> {
        let part = self.pending.pop_front()?;
        let root = self.container?;
        let above = self.height();
        // The content element ends where its last child ends; what follows it (padding,
        // footer) moves down.
        let above = self.doc.get_node(root).map(|n| {
            let r = n.final_layout();
            let abs = n.absolute_position(0.0, 0.0);
            abs.y + r.size.height - r.padding.bottom - r.border.bottom
        }).unwrap_or(above).min(above);
        match part {
            Part::Html(pieces) => {
                let mut m = self.doc.mutate();
                for piece in pieces {
                    let piece = svgfix::rewrite(&piece, &self.colors);
                    let tmp = m.create_element(QualName::new(None, ns!(html), local_name!("div")), vec![]);
                    m.set_inner_html(tmp, &piece);
                    m.reparent_children(tmp, root);
                    m.remove_and_drop_node(tmp);
                }
            }
            Part::Nodes(ids) => self.doc.mutate().append_children(root, &ids),
        }
        self.label_cells();
        self.resolve();
        self.after_part();
        Some(above.max(0.0))
    }

    /// height() - the height of the page in CSS px.
    pub fn height(&self) -> f32 {
        self.doc.root_element().final_layout().size.height
    }

    /// bg() - the canvas: dark only when the system is dark and the page allows a dark scheme
    /// (color-scheme on the root), as in Chrome.
    pub fn bg(&self) -> Color {
        let allows_dark = self.doc.query_selector("html").ok().flatten().is_some_and(|h| self.doc.resolved_style_value(h, "color-scheme").contains("dark"));
        if self.opts.dark && allows_dark { Color::from_rgb8(0x12, 0x12, 0x12) } else { Color::WHITE }
    }

    /// measure_tone() - Claude's palette from the page as painted (web/doc.js measureTone):
    /// the first opaque background from the content up, else the canvas; light text on a
    /// picture means a dark ground. Return: whether the tone changed.
    fn measure_tone(&mut self) -> bool {
        let mut ground: Option<[f64; 3]> = None;
        let mut picture = false;
        let mut cur = self.container.or_else(|| blocks::root_of(&self.doc));
        while let (Some(id), None, false) = (cur, ground, picture) {
            let Some(n) = self.doc.get_node(id) else { break };
            if n.is_element() && n.primary_styles().is_some() {
                match parse_rgba(&self.doc.resolved_style_value(id, "background-color")) {
                    Some(c) if c[3] > 0.5 => ground = Some([c[0], c[1], c[2]]),
                    _ => picture = self.doc.resolved_style_value(id, "background-image") != "none",
                }
            }
            cur = n.parent;
        }
        let ground = match ground {
            Some(g) => g,
            None if !picture => {
                let c = self.bg().to_rgba8();
                [c.r as f64, c.g as f64, c.b as f64]
            }
            None => {
                let root = self.container.unwrap_or(self.doc.root_element().id);
                let ink = parse_rgba(&self.doc.resolved_style_value(root, "color")).unwrap_or([0.0, 0.0, 0.0, 1.0]);
                if luminance([ink[0], ink[1], ink[2]]) >= 0.18 { [18.0, 18.0, 18.0] } else { [255.0, 255.0, 255.0] }
            }
        };
        let tone = if luminance(ground) < 0.18 { "dark" } else { "light" };
        let Some(h) = self.doc.query_selector("html").ok().flatten() else { return false };
        let now = self.doc.get_node(h).and_then(|n| n.attr("data-mg-tone".into())).map(str::to_string);
        if now.as_deref() == Some(tone) {
            return false;
        }
        self.doc.mutate().set_attribute(h, QualName::new(None, ns!(), "data-mg-tone".into()), tone);
        true
    }

    /// render() - the strip of the page from @y_css, @h_phys physical pixels high and the
    /// viewport wide, as RGBA8.
    pub fn render(&mut self, y_css: f64, h_phys: u32, out: &mut Vec<u8>) {
        let w = (self.opts.width_css * self.opts.scale) as u32;
        let bg = self.bg();
        self.doc.set_viewport_scroll(Point { x: 0.0, y: y_css });
        let r = match &mut self.renderer {
            Some((r, rw, rh)) if *rw == w && *rh == h_phys => r,
            slot => {
                *slot = Some((VelloCpuImageRenderer::new(w, h_phys), w, h_phys));
                &mut slot.as_mut().unwrap().0
            }
        };
        r.reset();
        let doc: &mut BaseDocument = &mut self.doc;
        r.render_to_vec(
            |scene| {
                scene.fill(Fill::NonZero, Default::default(), bg, Default::default(), &Rect::new(0.0, 0.0, w as f64, h_phys as f64), anyrender::AntiAliasing::Enabled);
                blitz_paint::paint_scene(scene, doc, 1.0, w, h_phys, 0, 0);
            },
            out,
        );
        self.doc.set_viewport_scroll(Point { x: 0.0, y: self.ui_scroll });
    }

    /// release() - drop the rasteriser (its tile and strip buffers) while nothing is painted;
    /// render() makes a new one when it is needed (MARGIN_NATIVE_KEEP_RENDERER=1 keeps it).
    pub fn release(&mut self) {
        if std::env::var_os("MARGIN_NATIVE_KEEP_RENDERER").is_none() {
            self.renderer = None;
        }
    }

    /// set_size() - a new viewport size (CSS px) or scale.
    pub fn set_size(&mut self, w_css: f32, h_css: f32, scale: f32) {
        self.opts.width_css = w_css;
        self.opts.height_css = h_css;
        self.opts.scale = scale;
        let vp = self.viewport();
        self.doc.set_viewport(vp);
        self.resolve();
    }

    /// set_dark() - follow the system's colour scheme: restyle, and resolve the SVG colours
    /// again for the new scheme.
    pub fn set_dark(&mut self, dark: bool) {
        if self.opts.dark == dark {
            return;
        }
        self.opts.dark = dark;
        let vp = self.viewport();
        self.doc.set_viewport(vp);
        self.recolor();
        self.resolve();
        if self.measure_tone() {
            self.recolor();
            self.resolve();
        }
    }

    /// tone() - the tone of Claude's palette on this page (data-mg-tone on <html>).
    fn tone(&self) -> String {
        self.doc.query_selector("html").ok().flatten().and_then(|h| self.doc.get_node(h)).and_then(|n| n.attr("data-mg-tone".into())).unwrap_or("light").to_string()
    }

    /// recolor() - resolve the SVG colours again for the scheme and tone now, and write them
    /// into every SVG attribute that holds one (svgfix.rs).
    fn recolor(&mut self) {
        let scheme = self.scheme();
        let tone = self.tone();
        self.colors = svgfix::probe(&self.head, &self.vals, scheme, &tone, self.net.clone());
        let mut sets = vec![];
        let keys: Vec<(&str, String)> = svgfix::COLOR_ATTRS.iter().map(|n| (*n, format!("data-mg-{n}"))).collect();
        let colors = &self.colors;
        blocks::walk(&self.doc, self.doc.root_node().id, |n| {
            if n.is_element() {
                for (name, key) in &keys {
                    if let Some(c) = n.attr(key.as_str().into()).and_then(|o| colors.get(o)) {
                        sets.push((n.id, *name, c.clone()));
                    }
                }
            }
            true
        });
        let mut m = self.doc.mutate();
        for (id, name, c) in sets {
            m.set_attribute(id, QualName::new(None, ns!(), (*name).into()), &c);
        }
    }

    /// learn_colors() - resolve the colour values of drawing @svg that are new (a drawing
    /// Claude has just written).
    fn learn_colors(&mut self, svg: &str) {
        let mut v = BTreeSet::new();
        svgfix::values(svg, &mut v);
        if v.iter().all(|x| self.vals.contains(x)) {
            return;
        }
        self.vals.extend(v);
        let tone = self.tone();
        self.colors = svgfix::probe(&self.head, &self.vals, self.scheme(), &tone, self.net.clone());
    }

    /// displayed() - @node and all its ancestors have a display other than none.
    pub fn displayed(&self, node: NodeId) -> bool {
        let mut cur = Some(node);
        while let Some(id) = cur {
            let Some(n) = self.doc.get_node(id) else { return false };
            if n.is_element() && n.primary_styles().is_some() && self.doc.resolved_style_value(id, "display") == "none" {
                return false;
            }
            cur = n.parent;
        }
        true
    }

    /// abs_rect() - the border box of @node in document CSS px.
    pub fn abs_rect(&self, node: NodeId) -> Option<(f32, f32, f32, f32)> {
        let n = self.doc.get_node(node)?;
        let p = n.absolute_position(0.0, 0.0);
        let l = n.final_layout();
        Some((p.x, p.y, l.size.width, l.size.height))
    }

    /// boxes() - every block with its box, in document order.
    ///
    /// A rewritten passage is where its rewrite shows (web/doc.js #visibleEl()): j and k stop
    /// there, and a click on the rewrite marks the passage.
    pub fn boxes(&self) -> Vec<BlockBox> {
        let shown = self.edits.shown_versions();
        self.tagger
            .blocks
            .iter()
            .filter_map(|b| {
                let node = shown.get(&b.node).copied().unwrap_or(b.node);
                let (x, y, w, h) = self.abs_rect(node)?;
                (h > 0.0).then(|| BlockBox { id: b.id.clone(), tag: b.tag.clone(), x, y, w, h, words: b.text.chars().take(90).collect() })
            })
            .collect()
    }

    /// outline() - the h1-h3 of the page.
    pub fn outline(&self) -> Vec<Heading> {
        let Some(root) = self.container else { return vec![] };
        let mut hs = vec![];
        blocks::walk(&self.doc, root, |n| {
            if n.element_data().is_some_and(|e| matches!(&*e.name.local, "h1" | "h2" | "h3")) {
                hs.push(n.id);
            }
            true
        });
        hs.iter()
            .filter(|&&h| h != root)
            .filter_map(|&h| {
                let n = self.doc.get_node(h)?;
                let level = (&*n.element_data()?.name.local)[1..].parse().ok()?;
                let (_, y, _, hh) = self.abs_rect(h)?;
                (hh > 0.0).then(|| Heading { level, text: blocks::norm(&n.text_content()), y })
            })
            .collect()
    }

    // -------------------------------------------------------------------- selection, find

    /// select() - select text between two points in document CSS px.
    pub fn select(&mut self, a: (f32, f32), b: (f32, f32)) -> bool {
        self.doc.set_viewport_scroll(Point { x: 0.0, y: self.ui_scroll });
        let s = self.ui_scroll as f32;
        let p0 = self.doc.find_text_position(a.0, a.1 - s);
        let p1 = self.doc.find_text_position(b.0, b.1 - s);
        match (p0, p1) {
            (Some((n0, o0)), Some((n1, o1))) => {
                self.doc.set_text_selection(n0, o0, n1, o1);
                true
            }
            _ => false,
        }
    }

    pub fn clear_selection(&mut self) {
        self.doc.clear_text_selection();
    }

    pub fn selected_text(&self) -> String {
        self.doc.get_selected_text().unwrap_or_default()
    }

    /// find() - the matches of @q (case-insensitive) in the text the reader sees, in
    /// document order.
    ///
    /// The search runs over the text of each inline formatting context (Blitz keeps it, white
    /// space collapsed, in inline_layout_data.text), reached through the layout tree: content
    /// that is display:none (a closed <details>, a passage hidden by a rewrite, a gloss's
    /// meaning) has no layout box and is not searched. Text that is visibility:hidden is
    /// skipped too. The offsets are the ones set_text_selection() takes.
    pub fn find(&self, q: &str) -> Vec<Match> {
        let mut out = vec![];
        if q.trim().is_empty() {
            return out;
        }
        let Some(root) = self.container else { return out };
        // document order, with a stack of its own (a deep page costs no call stack)
        let doc: &BaseDocument = &self.doc;
        let mut stack = vec![root];
        while let Some(id) = stack.pop() {
            let Some(n) = doc.get_node(id) else { continue };
            if n.flags.is_inline_root() {
                let visible = n.primary_styles().is_none_or(|s| s.get_inherited_box().visibility == style::computed_values::visibility::T::Visible);
                if let (true, Some(tl)) = (visible, n.element_data().and_then(|e| e.inline_layout_data.as_ref())) {
                    for (a, b) in crate::fold::find_all(&tl.text, q) {
                        // U+FFFC stands for an inline box (an image, an inline-block): not text
                        if !tl.text[a..b].contains('\u{fffc}') {
                            out.push(Match { root: id, start: a, end: b });
                        }
                    }
                }
            }
            if let Some(k) = n.layout_children.borrow().as_ref() {
                stack.extend(k.iter().rev().copied());
            }
        }
        out
    }

    /// match_y() - the top of the line that holds @m, in document CSS px.
    pub fn match_y(&self, m: &Match) -> Option<f32> {
        self.match_rect(m).map(|r| r.1)
    }

    /// match_rect() - where @m starts: (x, top of its line, line height), document CSS px.
    pub fn match_rect(&self, m: &Match) -> Option<(f32, f32, f32)> {
        let n = self.doc.get_node(m.root)?;
        let tl = n.element_data()?.inline_layout_data.as_ref()?;
        let l = n.final_layout();
        let p = n.absolute_position(0.0, 0.0);
        let left = p.x + l.border.left + l.padding.left;
        let top = p.y + l.border.top + l.padding.top + tl.block_offset;
        let scale = tl.layout.scale().max(f32::EPSILON);
        let cursor = parley::Cursor::from_byte_index(&tl.layout, m.start, parley::Affinity::Downstream);
        let r = cursor.geometry(&tl.layout, 1.0);
        Some((left + r.x0 as f32 / scale, top + r.y0 as f32 / scale, (r.y1 - r.y0) as f32 / scale))
    }

    /// show_match() - select @m, so that it is painted as selected. Return: its y in document
    /// CSS px.
    pub fn show_match(&mut self, m: &Match) -> Option<f32> {
        self.doc.set_text_selection(m.root, m.start, m.root, m.end);
        self.match_y(m)
    }

    /// block_at() - the block under a point in document CSS px, and the edit there, if any.
    /// A note or a rewrite stands for the block it belongs to (web/doc.js #blockOf()).
    pub fn block_at(&mut self, x: f32, y: f32) -> (Option<String>, Option<String>) {
        self.doc.set_viewport_scroll(Point { x: 0.0, y: self.ui_scroll });
        let Some(hit) = self.doc.hit(x, y - self.ui_scroll as f32) else { return (None, None) };
        let mut id = Some(hit.node_id);
        let by_node: HashMap<NodeId, &str> = self.tagger.blocks.iter().map(|b| (b.node, b.id.as_str())).collect();
        let mut edit: Option<String> = None;
        while let Some(n) = id {
            if let Some(b) = by_node.get(&n) {
                return (Some(b.to_string()), edit);
            }
            let node = self.doc.get_node(n);
            if edit.is_none() {
                edit = node.and_then(|n| n.attr("data-edit".into())).filter(|e| self.edits.has(e)).map(str::to_string);
                if let Some(e) = &edit {
                    if let Some(b) = self.edits.edit_block(e) {
                        return (Some(b), edit);
                    }
                }
            }
            id = node.and_then(|n| n.parent);
        }
        (None, edit)
    }

    /// toggle_gloss_at() - a click at (@x, @y), document CSS px, on a gloss opens its meaning
    /// in the text, as in the web reader (data-open); a click on an open meaning closes it.
    /// Return: whether one was toggled. The caller repaints.
    pub fn toggle_gloss_at(&mut self, x: f32, y: f32) -> bool {
        self.doc.set_viewport_scroll(Point { x: 0.0, y: self.ui_scroll });
        let Some(hit) = self.doc.hit(x, y - self.ui_scroll as f32) else { return false };
        let class = |n: &blitz_dom::Node, c: &str| n.element_data().is_some_and(|e| e.classes.iter().any(|x| AsRef::<str>::as_ref(x) == c));
        let open = QualName::new(None, ns!(), "data-open".into());
        let mut id = Some(hit.node_id);
        while let Some(i) = id {
            let Some(n) = self.doc.get_node(i) else { return false };
            // "Expand: ..." opens and closes what Claude left out
            if n.element_data().is_some_and(|e| &*e.name.local == "summary") {
                if let Some(d) = n.parent.filter(|&p| self.doc.get_node(p).is_some_and(|p| class(p, "mg-expand"))) {
                    let is_open = self.doc.get_node(d).and_then(|p| p.attr("open".into())).is_some();
                    let name = QualName::new(None, ns!(), "open".into());
                    let mut m = self.doc.mutate();
                    if is_open { m.clear_attribute(d, name) } else { m.set_attribute(d, name, "") }
                    drop(m);
                    self.resolve();
                    return true;
                }
            }
            if class(n, "mg-gloss") && !class(n, "mg-off") {
                let is_open = n.attr("data-open".into()).is_some();
                let mut m = self.doc.mutate();
                if is_open { m.clear_attribute(i, open) } else { m.set_attribute(i, open, "") }
                drop(m);
                self.resolve();
                return true;
            }
            if class(n, "mg-def") {
                let Some(g) = n.parent.and_then(|p| self.doc.get_node(p)).and_then(|p| {
                    let k = p.children.iter().position(|&c| c == i)?;
                    p.children[..k].iter().rev().copied().find(|&c| self.doc.get_node(c).is_some_and(|c| c.is_element()))
                }) else {
                    return false;
                };
                self.doc.mutate().clear_attribute(g, open);
                self.resolve();
                return true;
            }
            id = n.parent;
        }
        false
    }

    /// insert_note() - a note by Claude after block @id, as a live edit adds it (bench).
    /// Return: whether it was placed. The caller resolves.
    pub fn insert_note(&mut self, id: &str, html: &str) -> bool {
        let n = self.edits.total();
        let e = json!({ "id": format!("live{n}"), "t": crate::edits::now_ms() as u64, "tag": "note", "anchor": self.anchor_for(id), "attrs": {}, "content": "" });
        let Some(edit) = crate::edits::Edit::from_json(&e) else { return false };
        if self.edits.begin_live(&mut self.doc, &self.tagger, edit).is_none() {
            return false;
        }
        self.edits.commit(&mut self.doc, &format!("live{n}"), html, &self.colors).is_some()
    }

    /// set_edits_shown() - hide Claude's edits, or show them again (key h).
    pub fn set_edits_shown(&mut self, shown: bool) {
        if self.edits.set_shown(&mut self.doc, shown) {
            self.resolve();
        }
    }

    // -------------------------------------------------------------------- live edits

    /// top_of() - where the change at block @node starts: the top of the block or of the
    /// version of it that shows, document CSS px. Strips below it are painted again.
    fn top_of(&self, node: NodeId) -> f32 {
        let shown = self.edits.visible_el(&self.doc, node);
        let y = [node, shown].iter().filter_map(|&n| self.abs_rect(n)).filter(|r| r.3 > 0.0).map(|r| r.1).fold(f32::MAX, f32::min);
        // a block that is not laid out (hidden, folded away): paint everything again
        if y == f32::MAX { 0.0 } else { y - 24.0 }
    }

    /// changed() - lay out after a change of Claude's edits that started at @tops (the values
    /// top_of() gave before the change). Return: the y below which strips are stale.
    fn changed(&mut self, tops: Vec<f32>) -> Option<f32> {
        if tops.is_empty() {
            return None;
        }
        self.label_cells();
        self.resolve();
        Some(tops.into_iter().fold(f32::MAX, f32::min).max(0.0))
    }

    /// anchor_for() - a durable anchor for block @id: its id, its neighbours and its section
    /// (web/doc.js anchorFor()).
    pub fn anchor_for(&self, id: &str) -> Value {
        let bs = &self.tagger.blocks;
        match bs.iter().position(|b| b.id == id) {
            Some(i) => json!({ "block": id, "prev": i.checked_sub(1).map(|p| bs[p].id.clone()), "next": bs.get(i + 1).map(|n| n.id.clone()), "section": bs[i].section }),
            None => json!({ "block": id }),
        }
    }

    /// edit_begin() - an edit starts to stream: {id, t, turn, tag, attrs, question, source},
    /// placed at block @want, or at @focus when @want is not a block of this page.
    /// Return: the y below which the page changed.
    pub fn edit_begin(&mut self, mut rec: Value, want: Option<&str>, focus: &str) -> Option<f32> {
        let known = |id: &str| self.tagger.blocks.iter().any(|b| b.id == id);
        let at = want.filter(|w| known(w)).unwrap_or(focus).to_string();
        rec["anchor"] = self.anchor_for(&at);
        let e = crate::edits::Edit::from_json(&rec)?;
        let node = self.edits.begin_live(&mut self.doc, &self.tagger, e)?;
        let top = self.top_of(node);
        self.changed(vec![top])
    }

    /// edit_update() - the content of a streaming edit so far.
    pub fn edit_update(&mut self, id: &str, content: &str) -> Option<f32> {
        let node = self.edits.update(&mut self.doc, id, content)?;
        let top = self.top_of(node);
        self.changed(vec![top])
    }

    /// edit_commit() - a streaming edit is complete. Return: its record to store (None when it
    /// came to nothing and was taken out), and the y below which the page changed.
    pub fn edit_commit(&mut self, id: &str, content: &str) -> (Option<Value>, Option<f32>) {
        if content.contains("<svg") {
            self.learn_colors(content);
        }
        let tops: Vec<f32> = self.edits.edit_block(id).and_then(|b| self.tagger.blocks.iter().find(|x| x.id == b).map(|x| x.node)).map(|n| vec![self.top_of(n)]).unwrap_or_default();
        let colors = self.colors.clone();
        match self.edits.commit(&mut self.doc, id, content, &colors) {
            Some((e, _)) => (Some(e.to_json()), self.changed(tops)),
            None => (None, self.changed(tops)),
        }
    }

    /// edit_cancel() - take out an edit that will not be finished.
    pub fn edit_cancel(&mut self, id: &str) -> Option<f32> {
        let tops: Vec<f32> = self.edits.edit_block(id).and_then(|b| self.tagger.blocks.iter().find(|x| x.id == b).map(|x| x.node)).map(|n| vec![self.top_of(n)]).unwrap_or_default();
        self.edits.cancel(&mut self.doc, id)?;
        self.changed(tops)
    }

    /// edit_remove_at() - x: remove the edit under the mark on block @block (@clicked: the one
    /// the reader clicked). Return: Ok((its record, y)), or Err(what to tell the reader).
    pub fn edit_remove_at(&mut self, block: &str, clicked: Option<&str>) -> Result<(Value, Option<f32>), String> {
        let Some(id) = self.edits.edit_at(block, clicked) else { return Err("No edit at the marked passage.".into()) };
        if self.edits.is_writing(&id) {
            return Err("This edit is still being written. Esc stops it.".into());
        }
        let node = self.tagger.blocks.iter().find(|b| b.id == block).map(|b| b.node);
        let tops: Vec<f32> = node.map(|n| vec![self.top_of(n)]).unwrap_or_default();
        let (e, _) = self.edits.remove(&mut self.doc, &id).ok_or("No edit at the marked passage.")?;
        Ok((e.to_json(), self.changed(tops)))
    }

    /// edits_add() - stored edits to show: brought back by the reader (@restored), or found in
    /// Margin's store and not here yet. Return: (how many were placed, y).
    pub fn edits_add(&mut self, list: &[Value], restored: bool) -> (usize, Option<f32>) {
        let before = self.edits.placed_count();
        for v in list {
            if let Some(e) = crate::edits::Edit::from_json(v) {
                if e.tag == "draw" {
                    self.learn_colors(&e.content);
                }
                self.edits.add(e, restored);
            }
        }
        let last = self.loaded();
        let colors = self.colors.clone();
        let nodes = self.edits.apply(&mut self.doc, &self.tagger, last, &colors);
        let tops: Vec<f32> = nodes.iter().map(|&n| self.top_of(n)).collect();
        (self.edits.placed_count().saturating_sub(before), self.changed(tops))
    }

    /// edits_sync() - Margin's list of the document's edits: those not here are added, those
    /// no longer there (removed in another window) are taken out. Live edits stay.
    pub fn edits_sync(&mut self, list: &[Value]) -> Option<f32> {
        let keep: HashSet<String> = list.iter().filter(|e| e["removed"] != true).filter_map(|e| e["id"].as_str().map(String::from)).collect();
        let gone = self.edits.keep_only(&mut self.doc, &keep);
        let mut tops: Vec<f32> = gone.iter().map(|&n| self.top_of(n)).collect();
        let have = self.edits.ids();
        let new: Vec<Value> = list.iter().filter(|e| e["removed"] != true && e["id"].as_str().is_some_and(|i| !have.contains(i))).cloned().collect();
        let (_, y) = self.edits_add(&new, false);
        tops.extend(y);
        if tops.is_empty() { None } else { self.changed(tops) }
    }

    /// versions() - the versions of passage @block, oldest first (key v).
    pub fn versions(&self, block: &str) -> Vec<crate::edits::Version> {
        self.edits.versions(&self.doc, &self.tagger, block)
    }

    /// choose() - make @version ("" the author's) the version of passage @block that shows.
    /// Return: [(edit id, fields to store)], and the y below which the page changed.
    pub fn choose(&mut self, block: &str, version: &str) -> (Vec<(String, Value)>, Option<f32>) {
        let tops: Vec<f32> = self.tagger.blocks.iter().find(|b| b.id == block).map(|b| vec![self.top_of(b.node)]).unwrap_or_default();
        let out = self.edits.choose(&mut self.doc, block, version);
        let y = if out.is_empty() { None } else { self.changed(tops) };
        (out, y)
    }

    /// ask_context() - what Claude is told about block @id with a question: the block, its
    /// neighbours, its section, the edits near it (web/doc.js context()).
    pub fn ask_context(&self, id: &str) -> Option<Value> {
        let bs = &self.tagger.blocks;
        let i = bs.iter().position(|b| b.id == id)?;
        let slim = |b: &blocks::Block| json!({ "id": b.id, "tag": b.tag, "text": b.text });
        let near: Vec<&blocks::Block> = bs[i.saturating_sub(3)..(i + 4).min(bs.len())].iter().filter(|b| b.id != id).collect();
        let ids: HashSet<&str> = std::iter::once(id).chain(near.iter().map(|b| b.id.as_str())).collect();
        Some(json!({ "block": slim(&bs[i]), "nearby": near.iter().map(|b| slim(b)).collect::<Vec<_>>(), "position": bs[i].section, "edits": self.edits.near(&ids) }))
    }

    /// block_list() - the passages, for Margin's copy of the document (web: blockList()).
    pub fn block_list(&self) -> Vec<Value> {
        self.tagger.blocks.iter().map(|b| json!({ "id": b.id, "tag": b.tag, "text": b.text.chars().take(1200).collect::<String>(), "section": b.section })).collect()
    }
}

pub fn is_descendant(doc: &BaseDocument, mut n: NodeId, anc: NodeId) -> bool {
    loop {
        if n == anc {
            return true;
        }
        match doc.get_node(n).and_then(|x| x.parent) {
            Some(p) => n = p,
            None => return false,
        }
    }
}
