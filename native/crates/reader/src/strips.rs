//! strips.rs - a painted strip as the window holds it: the packed bytes the document thread
//! sent (margin-doc tiles.rs), and their gpui image while the strip is on screen.
//!
//! The image is made from the bytes when the strip comes into view, on gpui's background
//! executor when it is about to (render() in lib.rs), and dropped again once it leaves, so
//! that only the strips in view cost their full size.
use gpui::RenderImage;
use margin_doc::tiles::{Tile, unpack_bytes};
use smallvec::SmallVec;
use std::sync::Arc;

/// Strip - a strip of the page (@tile, read through Deref) and its image, if made.
#[derive(Clone)]
pub struct Strip {
    pub tile: Tile,
    pub image: Option<Arc<RenderImage>>,
}

impl std::ops::Deref for Strip {
    type Target = Tile;
    fn deref(&self) -> &Tile {
        &self.tile
    }
}

impl Strip {
    pub fn new(tile: Tile) -> Strip {
        Strip { tile, image: None }
    }

    /// bytes() - memory held for the pixels: packed plus unpacked.
    pub fn bytes(&self) -> usize {
        self.tile.bytes() + self.image.as_ref().map(|_| (self.px.0 * self.px.1 * 4) as usize).unwrap_or(0)
    }

    /// unpacked() - the image of the strip, made from the packed pixels if need be.
    pub fn unpacked(&mut self) -> Option<Arc<RenderImage>> {
        if self.image.is_none() {
            let p = self.tile.packed.as_ref()?;
            self.image = Some(image_of(unpack_bytes(p, (self.px.0 * self.px.1) as usize), self.px.0, self.px.1));
        }
        self.image.clone()
    }
}

/// image_from_packed() - the image of packed pixels @w x @h (any thread).
pub fn image_from_packed(p: &[u32], w: u32, h: u32) -> Arc<RenderImage> {
    image_of(unpack_bytes(p, (w * h) as usize), w, h)
}

fn image_of(bytes: Vec<u8>, w: u32, h: u32) -> Arc<RenderImage> {
    let buf = image::RgbaImage::from_raw(w, h, bytes).expect("buffer of w*h*4 bytes");
    Arc::new(RenderImage::new(SmallVec::from_elem(image::Frame::new(buf), 1)))
}
