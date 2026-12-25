//! pdf.rs - PDF pages with hayro, laid out one under the other.
//!
//! Each page is one tile: rendered at the window's scale when it comes near the window, and
//! drawn by gpui like the strips of an HTML page. There is no text layer yet (README 4).
use crate::engine::Opts;
use crate::tiles::{Tile, to_packed};
use hayro::hayro_interpret::InterpreterSettings;
use hayro::hayro_syntax::Pdf;
use hayro::vello_cpu::color::palette::css::WHITE;
use hayro::{PixmapSettings, RenderCache, RenderSettings, render};
use std::path::Path;

const GAP: f32 = 16.0;
const MARGIN: f32 = 24.0;

pub struct PdfDoc {
    pdf: Pdf,
    pub title: String,
    /// page sizes in points
    sizes: Vec<(f32, f32)>,
    pub view_w: f32,
    pub view_h: f32,
    pub scale: f32,
    /// CSS px per point
    zoom: f32,
    /// top of each page in CSS px
    tops: Vec<f32>,
}

impl PdfDoc {
    pub fn open(path: &Path, opts: &Opts) -> Result<PdfDoc, String> {
        let data = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let pdf = Pdf::new(data).map_err(|e| format!("not a PDF hayro can read: {e:?}"))?;
        let sizes: Vec<(f32, f32)> = pdf.pages().iter().map(|p| p.render_dimensions()).collect();
        if sizes.is_empty() {
            return Err("the PDF has no pages".into());
        }
        let title = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let mut d = PdfDoc { pdf, title, sizes, view_w: opts.width_css, view_h: opts.height_css, scale: opts.scale, zoom: 1.0, tops: vec![] };
        d.layout();
        Ok(d)
    }

    fn layout(&mut self) {
        let widest = self.sizes.iter().map(|s| s.0).fold(1.0, f32::max);
        // fit the widest page to the window, at most 1.5 times its printed size
        // fit the width, but no wider than a reading column of 1000 CSS px: a page is one
        // image, 20 MB at scale 2 for a US Letter page this wide
        self.zoom = ((self.view_w - 2.0 * MARGIN).min(1000.0) / widest).clamp(0.2, 1.5 * 96.0 / 72.0);
        let mut y = MARGIN;
        self.tops = self
            .sizes
            .iter()
            .map(|s| {
                let t = y;
                y += s.1 * self.zoom + GAP;
                t
            })
            .collect();
    }

    pub fn set_size(&mut self, w: f32, h: f32, scale: f32) -> bool {
        if (self.view_w, self.view_h, self.scale) == (w, h, scale) {
            return false;
        }
        self.view_w = w;
        self.view_h = h;
        self.scale = scale;
        self.layout();
        true
    }

    pub fn height(&self) -> f32 {
        self.tops.last().copied().unwrap_or(0.0) + self.sizes.last().map(|s| s.1 * self.zoom).unwrap_or(0.0) + MARGIN
    }

    pub fn pages_in(&self, y0: f32, y1: f32) -> Vec<u32> {
        (0..self.sizes.len()).filter(|&i| self.tops[i] < y1 && self.tops[i] + self.sizes[i].1 * self.zoom > y0).map(|i| i as u32).collect()
    }

    pub fn render(&mut self, key: u32) -> Option<Tile> {
        let i = key as usize;
        let (pw, ph) = *self.sizes.get(i)?;
        let pages = self.pdf.pages();
        let page = pages.get(i)?;
        let s = self.zoom * self.scale;
        let cache = RenderCache::new();
        let pix = render(page, &cache, &InterpreterSettings::default(), &RenderSettings::default(), &PixmapSettings { x_scale: s, y_scale: s, bg_color: WHITE });
        let (w, h) = (pix.width() as u32, pix.height() as u32);
        let rgba: Vec<u8> = pix.data_as_u8_slice().to_vec();
        let (cw, ch) = (pw * self.zoom, ph * self.zoom);
        Some(Tile { key, generation: 0, x: ((self.view_w - cw) / 2.0).max(0.0), y: self.tops[i], w: cw, h: ch, fill: 0, px: (w, h), packed: Some(to_packed(&rgba, w, h, 0, w)), image: None })
    }
}
