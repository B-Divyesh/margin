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
    /// --dark or --light was given: do not follow the system's colour scheme.
    pub fixed_scheme: bool,
}

impl Default for Opts {
    fn default() -> Self {
        Self { width_css: 1920.0, height_css: 1080.0, scale: 2.0, dark: false, chunked: true, edits: None, fixed_scheme: false }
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
    pending: VecDeque<String>,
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
    pub fn open(path: &Path, opts: Opts) -> Result<Engine, String> {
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

        let edits = match &opts.edits {
            Some(p) => Edits::load(p)?,
            None => Edits::default(),
        };
        edits.svg_values(&mut vals);
        let net = LocalNet::new();
        let t = Instant::now();
        let scheme = if opts.dark { ColorScheme::Dark } else { ColorScheme::Light };
        let colors = svgfix::probe(&head, &vals, scheme, net.clone());
        timings.push(("svg-colour-probe".into(), ms(t)));

        let (first, rest) = match chunks {
            Some(c) => (c.first, c.rest),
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
        };
        let t = Instant::now();
        e.prepare();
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
        let part = svgfix::rewrite(&part, &self.colors);
        let root = self.container?;
        let above = self.height();
        // The content element ends where its last child ends; what follows it (padding,
        // footer) moves down.
        let above = self.doc.get_node(root).map(|n| {
            let r = n.final_layout();
            let abs = n.absolute_position(0.0, 0.0);
            abs.y + r.size.height - r.padding.bottom - r.border.bottom
        }).unwrap_or(above).min(above);
        {
            let mut m = self.doc.mutate();
            let tmp = m.create_element(QualName::new(None, ns!(html), local_name!("div")), vec![]);
            m.set_inner_html(tmp, &part);
            m.reparent_children(tmp, root);
            m.remove_and_drop_node(tmp);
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

    /// find() - the matches of @q (case-insensitive) in document order: (text node, byte offset).
    pub fn find(&self, q: &str) -> Vec<(NodeId, usize)> {
        let q = q.to_lowercase();
        if q.is_empty() {
            return vec![];
        }
        let mut out = vec![];
        let Some(root) = self.container else { return out };
        fn walk(doc: &BaseDocument, id: NodeId, q: &str, out: &mut Vec<(NodeId, usize)>) {
            let Some(n) = doc.get_node(id) else { return };
            if let blitz_dom::NodeData::Text(t) = &n.data {
                let low = t.content.to_lowercase();
                if low.len() == t.content.len() {
                    let mut i = 0;
                    while let Some(o) = low[i..].find(q) {
                        out.push((id, i + o));
                        i += o + q.len().max(1);
                    }
                }
                return;
            }
            if n.element_data().is_some_and(|e| matches!(e.name.local.as_ref(), "script" | "style")) {
                return;
            }
            for &c in n.children.iter() {
                walk(doc, c, q, out);
            }
        }
        walk(&self.doc, root, &q, &mut out);
        out
    }

    /// show_match() - select match @m of length @len. Return: its y in document CSS px.
    pub fn show_match(&mut self, m: (NodeId, usize), len: usize) -> Option<f32> {
        self.doc.set_text_selection(m.0, m.1, m.0, m.1 + len);
        let parent = self.doc.get_node(m.0)?.parent?;
        self.abs_rect(parent).map(|r| r.1)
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
