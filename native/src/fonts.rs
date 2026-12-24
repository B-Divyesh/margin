//! fonts.rs - the fonts compiled into margin-native, and the font context of a document.
//!
//! Four families (assets/fonts/OFL.txt): Source Serif 4, IBM Plex Sans, IBM Plex Mono and
//! JetBrains Mono. They are registered under their family names, so a page that names them
//! (or loads them from Google Fonts, which net.rs answers with an empty sheet) gets them
//! without a network request. System fonts stay available for every other family and as
//! fallback for scripts the bundled fonts lack.
use parley::FontContext;
use parley::fontique::{Blob, FontInfoOverride, FontStyle, FontWeight};
use std::sync::Arc;

pub struct Face {
    pub family: &'static str,
    pub file: &'static str,
    pub data: &'static [u8],
    /// Weight for a static face; None for a variable font.
    pub weight: Option<f32>,
    pub italic: bool,
}

macro_rules! face {
    ($fam:expr, $file:expr, $w:expr, $it:expr) => {
        Face { family: $fam, file: $file, data: include_bytes!(concat!("../assets/fonts/", $file)), weight: $w, italic: $it }
    };
}

pub static FACES: &[Face] = &[
    face!("Source Serif 4", "SourceSerif4-Var.ttf", None, false),
    face!("Source Serif 4", "SourceSerif4-Italic-Var.ttf", None, true),
    face!("IBM Plex Sans", "IBMPlexSans-Var.ttf", None, false),
    face!("IBM Plex Mono", "IBMPlexMono-Regular.ttf", Some(400.0), false),
    face!("IBM Plex Mono", "IBMPlexMono-SemiBold.ttf", Some(600.0), false),
    face!("JetBrains Mono", "JetBrainsMono-Var.ttf", None, false),
];

/// bare_context() - a font context without system fonts: for scratch documents that are
/// styled but never drawn (svgfix probe, sanitiser). Scanning the system fonts costs 50 ms.
pub fn bare_context() -> FontContext {
    use parley::fontique::{Collection, CollectionOptions, SourceCache};
    FontContext { collection: Collection::new(CollectionOptions { shared: false, system_fonts: false }), source_cache: SourceCache::default() }
}

static PRELOAD: std::sync::Mutex<Option<std::thread::JoinHandle<FontContext>>> = std::sync::Mutex::new(None);

/// preload() - start building the font context on another thread (system font scan, 50 ms),
/// so that it is ready when the first part of the page is laid out.
pub fn preload() {
    let mut p = PRELOAD.lock().unwrap();
    if p.is_none() {
        *p = Some(std::thread::spawn(build));
    }
}

/// font_context() - a parley font context with the system fonts and the bundled faces.
pub fn font_context() -> FontContext {
    if let Some(h) = PRELOAD.lock().unwrap().take() {
        if let Ok(c) = h.join() {
            return c;
        }
    }
    build()
}

fn build() -> FontContext {
    let mut ctx = FontContext::new();
    for f in FACES {
        let blob = Blob::new(Arc::new(f.data));
        let ov = FontInfoOverride {
            family_name: Some(f.family),
            weight: f.weight.map(FontWeight::new),
            style: f.italic.then_some(FontStyle::Italic),
            ..Default::default()
        };
        ctx.collection.register_fonts(blob, Some(ov));
    }
    ctx
}

/// ui_fonts() - the bundled faces as owned byte vectors, for gpui's text system.
pub fn ui_fonts() -> Vec<std::borrow::Cow<'static, [u8]>> {
    FACES.iter().filter(|f| matches!(f.family, "IBM Plex Sans" | "IBM Plex Mono")).map(|f| std::borrow::Cow::Borrowed(f.data)).collect()
}
