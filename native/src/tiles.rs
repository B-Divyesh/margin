//! tiles.rs - painted strips of the page, as gpui images.
//!
//! The page is cut into horizontal strips TILE_CSS high and the window wide. A strip is
//! painted once (Blitz paint + vello_cpu raster) and drawn by gpui with paint_image() until
//! the page under it changes; scrolling only moves strips.
use gpui::RenderImage;
use smallvec::SmallVec;
use std::sync::Arc;

/// Height of a strip in CSS px (512 physical px at scale 2).
pub const TILE_CSS: f32 = 256.0;

/// Tile - a painted strip of the document, in document CSS px.
///
/// Only the inked columns of a strip are kept as an image (@x, @w); the rest of the strip,
/// @y to @y + @h over the whole window width, is the single colour @fill. The course
/// document's text column is 60 % of a 1920 px window, so this saves 40 % of the pixels.
#[derive(Clone)]
pub struct Tile {
    pub key: u32,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub fill: u32,
    pub image: Option<Arc<RenderImage>>,
}

impl Tile {
    pub fn bytes(&self) -> usize {
        self.image.as_ref().map(|i| { let s = i.size(0); (s.width.0 * s.height.0 * 4) as usize }).unwrap_or(0)
    }
}

/// inked() - the columns [x0, x1) of an RGBA strip that hold any pixel other than @bg,
/// rounded out to 16 px; None when the strip is @bg throughout.
pub fn inked(rgba: &[u8], w: u32, h: u32, bg: u32) -> Option<(u32, u32)> {
    let (w, h) = (w as usize, h as usize);
    let px = |x: usize, y: usize| -> u32 { let i = (y * w + x) * 4; u32::from_le_bytes([rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]) };
    let (mut x0, mut x1) = (w, 0usize);
    for y in 0..h {
        // only the part of the row outside the columns found so far needs a look
        let mut x = 0;
        while x < x0 {
            if px(x, y) != bg {
                x0 = x;
                break;
            }
            x += 1;
        }
        let mut x = w;
        while x > x1.max(x0) {
            if px(x - 1, y) != bg {
                x1 = x;
                break;
            }
            x -= 1;
        }
    }
    if x0 >= x1 {
        return None;
    }
    Some(((x0 / 16 * 16) as u32, (x1.div_ceil(16) * 16).min(w) as u32))
}

/// to_image() - columns [x0, x1) and the first @h rows of an RGBA8 strip @w wide, as a gpui
/// image (gpui keeps images as BGRA).
pub fn to_image(rgba: &[u8], w: u32, h: u32, x0: u32, x1: u32) -> Arc<RenderImage> {
    let (w, cw) = (w as usize, (x1 - x0) as usize);
    let mut out = Vec::with_capacity(cw * h as usize * 4);
    for y in 0..h as usize {
        let row = &rgba[(y * w + x0 as usize) * 4..(y * w + x1 as usize) * 4];
        for p in row.chunks_exact(4) {
            out.extend_from_slice(&[p[2], p[1], p[0], p[3]]);
        }
    }
    let buf = image::RgbaImage::from_raw(cw as u32, h, out).expect("buffer of w*h*4 bytes");
    let frame = image::Frame::new(buf);
    Arc::new(RenderImage::new(SmallVec::from_elem(frame, 1)))
}

/// tiles_in() - indices of the strips that meet [y0, y1).
pub fn tiles_in(y0: f32, y1: f32, height: f32) -> std::ops::Range<u32> {
    let y0 = y0.max(0.0);
    let y1 = y1.min(height.max(1.0));
    if y1 <= y0 {
        return 0..0;
    }
    (y0 / TILE_CSS).floor() as u32..(y1 / TILE_CSS).ceil() as u32
}
