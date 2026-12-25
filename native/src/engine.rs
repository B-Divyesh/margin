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
use std::collections::{BTreeSet, HashMap, VecDeque};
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
    /// --dark or --light was given: do not follow the system's colour scheme.
    pub fixed_scheme: bool,
    /// The desktop's colour scheme, being asked (sys.rs); open() waits for it after reading
    /// the file, so that the page is laid out once, in the scheme the window will have.
    pub scheme: Option<std::sync::Arc<crate::sys::SchemeProbe>>,
}

/// SCHEME_WAIT - how long the document thread and the window wait for the desktop's answer.
pub const SCHEME_WAIT: std::time::Duration = std::time::Duration::from_millis(150);

impl Default for Opts {
    fn default() -> Self {
        Self { width_css: 1920.0, height_css: 1080.0, scale: 2.0, dark: false, chunked: true, edits: None, auto_edits: false, fixed_scheme: false, scheme: None }
    }
}

/// Heading - an entry of the outline.
#[derive(Clone, Debug)]
pub struct Heading {
    pub level: u8,
    pub text: String,
    pub y: f32,
}

/// BlockBox - where a block is, in document CSS pixels.
#[derive(Clone, Debug)]
pub struct BlockBox {
    pub id: String,
    pub tag: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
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
    /// source text of children of the content element (source.rs split())
    Html(String),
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
        let chunks = if opts.chunked { source::split(&src.html, 24 * 1024, 24 * 1024) } else { None };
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
        let edits_from = opts.edits.clone().or_else(|| opts.auto_edits.then(|| crate::store::edits_path(&src.path)).flatten());
        let (edits, edits_error) = match &edits_from {
            Some(p) => match Edits::load(p) {
                Ok(e) => (e, None),
                Err(e) => (Edits::default(), Some(format!("edits not shown: {e}"))),
            },
            None => (Edits::default(), None),
        };
        edits.svg_values(&mut vals);
        let net = LocalNet::new();
        let t = Instant::now();
        let scheme = if opts.dark { ColorScheme::Dark } else { ColorScheme::Light };
        let colors = svgfix::probe(&head, &vals, scheme, net.clone());
        timings.push(("svg-colour-probe".into(), ms(t)));

        // A page the source cut cannot split (implied end tags, a stray tag) is parsed whole
        // and cut in the DOM instead (detach_parts()).
        let cut_in_dom = opts.chunked && chunks.is_none() && src.html.len() > 48 * 1024;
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
            e.detach_parts(24 * 1024, 24 * 1024);
        }
        e.timings.push(("prepare".into(), ms(t)));
        let t = Instant::now();
        e.resolve();
        if e.measure_tone() {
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
            let Some(n) = doc.get_node(id) else { return 0 };
            let own = match &n.data {
                blitz_dom::NodeData::Text(t) => t.content.len(),
                _ => 32,
            };
            own + n.children.iter().map(|&c| size(doc, c)).sum::<usize>()
        }
        let mut groups: Vec<Vec<NodeId>> = vec![];
        let (mut acc, mut cur, mut keeping) = (0usize, vec![], true);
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
            if acc >= part {
                groups.push(std::mem::take(&mut cur));
                acc = 0;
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
        let Ok(cells) = self.doc.query_selector_all(".stack td:not([data-l])") else { return };
        let mut sets = vec![];
        for &td in cells.iter() {
            let doc: &BaseDocument = &self.doc;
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
                if tn.element_data().is_some_and(|e| &*e.name.local == "table") {
                    break;
                }
                table = tn.parent;
            }
            let label = table
                .and_then(|t| doc.query_selector_all("tr").ok().map(|rows| (t, rows)))
                .and_then(|(t, rows)| rows.into_iter().find(|&r| is_descendant(doc, r, t)))
                .and_then(|r| doc.get_node(r))
                .and_then(|r| r.children.iter().filter_map(|&c| doc.get_node(c)).filter(|c| c.is_element()).nth(col))
                .map(|c| c.text_content())
                .unwrap_or_default();
            sets.push((td, label));
        }
        let mut m = self.doc.mutate();
        for (td, l) in sets {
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
        let range = self.tagger.tag(&self.doc, root);
        let last = self.pending.is_empty();
        if self.edits.apply(&mut self.doc, &self.tagger, range, last, &self.colors) {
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
            Part::Html(part) => {
                let part = svgfix::rewrite(&part, &self.colors);
                let mut m = self.doc.mutate();
                let tmp = m.create_element(QualName::new(None, ns!(html), local_name!("div")), vec![]);
                m.set_inner_html(tmp, &part);
                m.reparent_children(tmp, root);
                m.remove_and_drop_node(tmp);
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
        let scheme = self.scheme();
        self.colors = svgfix::probe(&self.head, &self.vals, scheme, self.net.clone());
        let vp = self.viewport();
        self.doc.set_viewport(vp);
        let mut sets = vec![];
        for name in svgfix::COLOR_ATTRS {
            let sel = format!("[data-mg-{name}]");
            if let Ok(ids) = self.doc.query_selector_all(&sel) {
                for id in ids {
                    let orig = self.doc.get_node(id).and_then(|n| n.attr(format!("data-mg-{name}").as_str().into())).map(str::to_string);
                    if let Some(c) = orig.and_then(|o| self.colors.get(&o).cloned()) {
                        sets.push((id, *name, c));
                    }
                }
            }
        }
        let html = self.doc.query_selector("html").ok().flatten();
        {
            let mut m = self.doc.mutate();
            for (id, name, c) in sets {
                m.set_attribute(id, QualName::new(None, ns!(), (*name).into()), &c);
            }
            let _ = html;
        }
        self.resolve();
        if self.measure_tone() {
            self.resolve();
        }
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
    pub fn boxes(&self) -> Vec<BlockBox> {
        self.tagger
            .blocks
            .iter()
            .filter_map(|b| {
                let (x, y, w, h) = self.abs_rect(b.node)?;
                (h > 0.0).then(|| BlockBox { id: b.id.clone(), tag: b.tag.clone(), x, y, w, h })
            })
            .collect()
    }

    /// outline() - the h1-h3 of the page.
    pub fn outline(&self) -> Vec<Heading> {
        let Some(root) = self.container else { return vec![] };
        let Ok(hs) = self.doc.query_selector_all("h1, h2, h3") else { return vec![] };
        hs.iter()
            .filter(|&&h| is_descendant(&self.doc, h, root))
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
        fn walk(doc: &BaseDocument, id: NodeId, q: &str, out: &mut Vec<Match>) {
            let Some(n) = doc.get_node(id) else { return };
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
            let kids: Vec<NodeId> = match n.layout_children.borrow().as_ref() {
                Some(k) => k.iter().copied().collect(),
                None => return,
            };
            for c in kids {
                walk(doc, c, q, out);
            }
        }
        walk(&self.doc, root, q, &mut out);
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

    /// block_at() - the block under a point in document CSS px.
    pub fn block_at(&mut self, x: f32, y: f32) -> Option<String> {
        self.doc.set_viewport_scroll(Point { x: 0.0, y: self.ui_scroll });
        let hit = self.doc.hit(x, y - self.ui_scroll as f32)?;
        let mut id = Some(hit.node_id);
        let by_node: HashMap<NodeId, &str> = self.tagger.blocks.iter().map(|b| (b.node, b.id.as_str())).collect();
        while let Some(n) = id {
            if let Some(b) = by_node.get(&n) {
                return Some(b.to_string());
            }
            id = self.doc.get_node(n).and_then(|n| n.parent);
        }
        None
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

    /// insert_note() - a note by Claude after block @id, as a live edit would add it.
    /// Return: whether it was placed. The caller resolves.
    pub fn insert_note(&mut self, id: &str, html: &str) -> bool {
        let n = self.edits.placed_count();
        self.edits.push(crate::edits::Edit {
            id: format!("live{n}"),
            t: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0),
            tag: "note".into(),
            block: Some(id.to_string()),
            prev: None,
            next: None,
            section: None,
            phrase: String::new(),
            content: html.to_string(),
            pick: 0.0,
            undone: 0.0,
        });
        let len = self.tagger.blocks.len();
        self.edits.apply(&mut self.doc, &self.tagger, len..len, false, &self.colors) && self.edits.placed_count() > n
    }

    /// toggle_edits() - hide Claude's edits, or show them again (key h).
    pub fn set_edits_shown(&mut self, shown: bool) {
        if self.edits.set_shown(&mut self.doc, shown) {
            self.resolve();
        }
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
