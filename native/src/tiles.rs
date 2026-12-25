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
///
/// A strip travels and waits packed (run-length coded, pack()); the window unpacks it into
/// @image only while it is on screen, so only the strips in view cost their full size.
#[derive(Clone)]
pub struct Tile {
    pub key: u32,
    /// layout generation (worker.rs): a strip of an older width or colour scheme is not drawn
    pub generation: u32,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub fill: u32,
    /// size of the image in physical px
    pub px: (u32, u32),
    pub packed: Option<Arc<Vec<u32>>>,
    pub image: Option<Arc<RenderImage>>,
}

impl Tile {
    /// bytes() - memory held for the pixels: packed plus unpacked.
    pub fn bytes(&self) -> usize {
        self.packed.as_ref().map(|p| p.len() * 4).unwrap_or(0) + self.image.as_ref().map(|_| (self.px.0 * self.px.1 * 4) as usize).unwrap_or(0)
    }

    /// unpacked() - the image of the strip, made from the packed pixels if need be.
    pub fn unpacked(&mut self) -> Option<Arc<RenderImage>> {
        if self.image.is_none() {
            let p = self.packed.as_ref()?;
            self.image = Some(image_of(unpack_bytes(p, (self.px.0 * self.px.1) as usize), self.px.0, self.px.1));
        }
        self.image.clone()
    }
}

/// pack() - run-length code BGRA pixels as u32 words.
///
/// A word with the top bit set is a run: (word & 0x7fff_ffff) copies of the next word.
/// Otherwise it counts the literal pixels that follow. A page strip is mostly background,
/// so this cuts it 4-10 times (measured: see README) at about 1 ms a strip.
pub fn pack(px: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(px.len() / 4);
    let mut i = 0;
    let mut lit_at: Option<usize> = None;
    while i < px.len() {
        let v = px[i];
        let mut j = i + 1;
        while j < px.len() && px[j] == v && j - i < 0x7fff_ffff {
            j += 1;
        }
        if j - i >= 3 {
            lit_at = None;
            out.push(0x8000_0000 | (j - i) as u32);
            out.push(v);
            i = j;
        } else {
            match lit_at {
                Some(at) => out[at] += 1,
                None => {
                    lit_at = Some(out.len());
                    out.push(1);
                }
            }
            out.push(v);
            i += 1;
        }
    }
    out
}

/// unpack() - the pixels of pack(), @n of them.
pub fn unpack(p: &[u32], n: usize) -> Vec<u32> {
    let mut out = Vec::with_capacity(n);
    let mut i = 0;
    while i < p.len() {
        let w = p[i];
        if w & 0x8000_0000 != 0 {
            let c = (w & 0x7fff_ffff) as usize;
            out.resize(out.len() + c, p[i + 1]);
            i += 2;
        } else {
            let c = w as usize;
            out.extend_from_slice(&p[i + 1..i + 1 + c]);
            i += 1 + c;
        }
    }
    out
}

/// unpack_bytes() - the pixels of pack(), @n of them, as the bytes of little-endian words:
/// the buffer gpui takes, written in place (one pass, no copy).
pub fn unpack_bytes(p: &[u32], n: usize) -> Vec<u8> {
    let mut out = vec![0u8; n * 4];
    // SAFETY: every bit pattern is a valid u32; align_to_mut() gives the aligned middle part
    let (head, words, _) = unsafe { out.align_to_mut::<u32>() };
    if !head.is_empty() || words.len() != n {
        // an allocation not aligned to 4 bytes: word by word
        let v = unpack(p, n);
        for (d, w) in out.chunks_exact_mut(4).zip(v) {
            d.copy_from_slice(&w.to_le_bytes());
        }
        return out;
    }
    let mut at = 0usize;
    let mut i = 0;
    while i < p.len() && at < n {
        let w = p[i];
        if w & 0x8000_0000 != 0 {
            let c = ((w & 0x7fff_ffff) as usize).min(n - at);
            words[at..at + c].fill(u32::from_le(p[i + 1]));
            at += c;
            i += 2;
        } else {
            let c = (w as usize).min(n - at);
            for (d, s) in words[at..at + c].iter_mut().zip(&p[i + 1..i + 1 + c]) {
                *d = u32::from_le(*s);
            }
            at += c;
            i += 1 + w as usize;
        }
    }
    out
}

/// image_from_packed() - the image of packed pixels @w x @h (any thread).
pub fn image_from_packed(p: &[u32], w: u32, h: u32) -> Arc<RenderImage> {
    image_of(unpack_bytes(p, (w * h) as usize), w, h)
}

fn image_of(bytes: Vec<u8>, w: u32, h: u32) -> Arc<RenderImage> {
    let buf = image::RgbaImage::from_raw(w, h, bytes).expect("buffer of w*h*4 bytes");
    Arc::new(RenderImage::new(SmallVec::from_elem(image::Frame::new(buf), 1)))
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

/// to_packed() - columns [x0, x1) and the first @h rows of an RGBA8 strip @w wide, as packed
/// BGRA words (gpui keeps images as BGRA).
pub fn to_packed(rgba: &[u8], w: u32, h: u32, x0: u32, x1: u32) -> Arc<Vec<u32>> {
    let (w, cw) = (w as usize, (x1 - x0) as usize);
    let mut px = Vec::with_capacity(cw * h as usize);
    for y in 0..h as usize {
        let row = &rgba[(y * w + x0 as usize) * 4..(y * w + x1 as usize) * 4];
        for p in row.chunks_exact(4) {
            px.push(u32::from_le_bytes([p[2], p[1], p[0], p[3]]));
        }
    }
    Arc::new(pack(&px))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_round_trips() {
        let mut px = vec![7u32; 1000];
        px[10] = 1;
        px[11] = 2;
        px[500..503].copy_from_slice(&[3, 3, 4]);
        px.extend([9, 9]);
        let p = pack(&px);
        assert!(p.len() < 30, "{}", p.len());
        assert_eq!(unpack(&p, px.len()), px);
        assert_eq!(unpack(&pack(&[]), 0), Vec::<u32>::new());
        assert_eq!(unpack(&pack(&[5]), 1), vec![5]);
        let bytes: Vec<u8> = px.iter().flat_map(|w| w.to_le_bytes()).collect();
        assert_eq!(unpack_bytes(&p, px.len()), bytes);
    }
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
