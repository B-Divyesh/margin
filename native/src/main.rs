//! margin-native - Margin's reader without a browser.
//!
//!     margin-native FILE [--edits EDITS.json] [--dark|--light]     open a window
//!     margin-native blocks FILE                                     block ids, one JSON line each
//!     margin-native bench FILE [options]                            Phase 0 gate measurements
//!     margin-native png FILE OUT.png [--y CSS_PX] [options]         one viewport, engine only
//!     margin-native shots FILE OUTDIR [options]                     gpui headless window shots
mod blocks;
mod edits;
mod engine;
mod fonts;
mod net;
mod pdf;
mod sanitize;
mod source;
mod svgfix;
mod tiles;
mod ui;
mod worker;
#[cfg(feature = "shots")]
mod shots;
mod bench;

use std::path::PathBuf;

pub struct Args {
    pub pos: Vec<String>,
    pub opts: engine::Opts,
    pub y: f64,
    pub flags: Vec<String>,
}

fn parse_args() -> Args {
    let mut a = std::env::args().skip(1);
    let mut pos = vec![];
    let mut opts = engine::Opts::default();
    let mut y = 0.0;
    let mut flags = vec![];
    let mut dark = None;
    while let Some(x) = a.next() {
        match x.as_str() {
            "--edits" => opts.edits = a.next().map(PathBuf::from),
            "--dark" => dark = Some(true),
            "--light" => dark = Some(false),
            "--w" => opts.width_css = a.next().and_then(|v| v.parse().ok()).unwrap_or(opts.width_css),
            "--h" => opts.height_css = a.next().and_then(|v| v.parse().ok()).unwrap_or(opts.height_css),
            "--scale" => opts.scale = a.next().and_then(|v| v.parse().ok()).unwrap_or(opts.scale),
            "--y" => y = a.next().and_then(|v| v.parse().ok()).unwrap_or(0.0),
            "--whole" => opts.chunked = false,
            f if f.starts_with("--") => flags.push(f.to_string()),
            _ => pos.push(x),
        }
    }
    if let Some(d) = dark {
        opts.dark = d;
        opts.fixed_scheme = true;
    }
    Args { pos, opts, y, flags }
}

/// tune_malloc() - give large buffers back to the system when they are freed.
///
/// glibc raises its mmap threshold each time a large mmapped block is freed, after which
/// painted strips (5-8 MB each) come from the heap and stay resident after use. A fixed
/// threshold keeps every strip in its own mapping; fewer arenas keep the worker threads of
/// the rasteriser from each holding a heap.
fn tune_malloc() {
    #[cfg(target_env = "gnu")]
    unsafe {
        libc::mallopt(libc::M_MMAP_THRESHOLD, 256 * 1024);
        libc::mallopt(libc::M_TRIM_THRESHOLD, 1024 * 1024);
        libc::mallopt(libc::M_ARENA_MAX, 4);
    }
}

/// skip_gl_probe() - keep wgpu from loading the GL driver when Vulkan is there.
///
/// gpui asks wgpu for Vulkan and GL adapters; probing GL loads Mesa's GL driver and LLVM
/// (26 MB of Pss, measured) only to pick the Vulkan adapter afterwards. With a Vulkan
/// driver installed, the EGL vendor list is pointed at nothing. MARGIN_NATIVE_GL=1 keeps it.
fn skip_gl_probe() {
    let icd = ["/usr/share/vulkan/icd.d", "/etc/vulkan/icd.d"].iter().any(|d| std::fs::read_dir(d).map(|mut r| r.next().is_some()).unwrap_or(false));
    if icd && std::env::var_os("MARGIN_NATIVE_GL").is_none() && std::env::var_os("__EGL_VENDOR_LIBRARY_FILENAMES").is_none() {
        // SAFETY: called first thing in main, before any thread exists
        unsafe { std::env::set_var("__EGL_VENDOR_LIBRARY_FILENAMES", "/nonexistent") };
    }
}

/// START - when the process began; first-paint times count from here.
pub static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

fn main() {
    START.get_or_init(std::time::Instant::now);
    skip_gl_probe();
    tune_malloc();
    fonts::preload();
    let args = parse_args();
    let r = match args.pos.first().map(String::as_str) {
        Some("blocks") => bench::blocks(&args),
        Some("bench") => bench::bench(&args),
        Some("png") => bench::png(&args),
        #[cfg(feature = "shots")]
        Some("shots") => shots::shots(&args),
        Some(_) => ui::run(args),
        None => Err("usage: margin-native FILE [--edits EDITS.json] [--dark|--light]".into()),
    };
    if let Err(e) = r {
        eprintln!("margin-native: {e}");
        std::process::exit(1);
    }
}
