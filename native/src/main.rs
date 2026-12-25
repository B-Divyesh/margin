//! margin-native - Margin's reader without a browser.
//!
//!     margin-native FILE [--edits EDITS.json|--no-edits] [--dark|--light]   open a window
//!     margin-native                                                 open the document read last
//!     margin-native blocks FILE                                     block ids, one JSON line each
//!     margin-native bench FILE [options]                            Phase 0 gate measurements
//!     margin-native png FILE OUT.png [--y CSS_PX] [options]         one viewport, engine only
//!     margin-native edits FILE --edits EDITS.json                   what each edit shows, one JSON line each
//!     margin-native shots FILE OUTDIR [options]                     gpui headless window shots
mod ask;
mod blocks;
mod client;
mod edits;
mod engine;
mod fold;
mod fonts;
mod net;
mod pdf;
mod sanitize;
mod source;
mod store;
mod sys;
mod svgfix;
mod tiles;
mod tokens;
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
    /// --auto-edits / --no-edits: read Margin's stored edits of the document (store.rs).
    /// The window does unless --no-edits; the other commands do only with --auto-edits.
    pub auto_edits: Option<bool>,
}

fn parse_args() -> Args {
    let mut a = std::env::args().skip(1);
    let mut pos = vec![];
    let mut opts = engine::Opts::default();
    let mut y = 0.0;
    let mut flags = vec![];
    let mut dark = None;
    let mut auto_edits = None;
    while let Some(x) = a.next() {
        match x.as_str() {
            "--edits" => opts.edits = a.next().map(PathBuf::from),
            "--no-edits" => auto_edits = Some(false),
            "--auto-edits" => auto_edits = Some(true),
            "--dark" => dark = Some(true),
            "--light" => dark = Some(false),
            "--w" => opts.width_css = a.next().and_then(|v| v.parse().ok()).unwrap_or(opts.width_css),
            "--h" => opts.height_css = a.next().and_then(|v| v.parse().ok()).unwrap_or(opts.height_css),
            "--scale" => opts.scale = a.next().and_then(|v| v.parse().ok()).unwrap_or(opts.scale),
            "--y" => y = a.next().and_then(|v| v.parse().ok()).unwrap_or(0.0),
            "--whole" => opts.chunked = false,
            "--pre-w" => flags.push(format!("--pre-w={}", a.next().unwrap_or_default())),
            f if f.starts_with("--") => flags.push(f.to_string()),
            _ => pos.push(x),
        }
    }
    if let Some(d) = dark {
        opts.dark = d;
        opts.fixed_scheme = true;
    }
    opts.auto_edits = opts.edits.is_none() && auto_edits == Some(true);
    Args { pos, opts, y, flags, auto_edits }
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
    // The commands without a window walk documents on this thread: give it the document
    // thread's stack (worker.rs DOC_STACK), so a deeply nested page does not overflow it.
    let deep = |f: fn(&Args) -> Result<(), String>, args: Args| -> Result<(), String> {
        std::thread::Builder::new().name("margin-cmd".into()).stack_size(worker::DOC_STACK).spawn(move || f(&args)).map_err(|e| e.to_string())?.join().unwrap_or_else(|_| Err("the command panicked".into()))
    };
    // a window was asked for (not one of the commands that only print or write files)
    let window = !matches!(args.pos.first().map(String::as_str), Some("blocks" | "bench" | "png" | "edits" | "shots"));
    let r = match args.pos.first().map(String::as_str) {
        Some("blocks") => deep(bench::blocks, args),
        Some("bench") => deep(bench::bench, args),
        Some("png") => deep(bench::png, args),
        Some("edits") => deep(bench::edits, args),
        #[cfg(feature = "shots")]
        Some("shots") => shots::shots(&args),
        Some(_) => ui::run(args),
        // No FILE, as from an application launcher: the document read last.
        None => match store::recent() {
            Some(p) => {
                let mut args = args;
                args.pos.push(p.to_string_lossy().into_owned());
                ui::run(args)
            }
            None => Err("no document has been read yet; open one with: margin-native FILE".into()),
        },
    };
    if let Err(e) = r {
        eprintln!("margin-native: {e}");
        if window { tell_desktop(&e); }
        std::process::exit(1);
    }
}

/// tell_desktop() - show @msg as a desktop notification when a window was asked for on a desktop
/// and no terminal shows standard error, as when an application launcher or a file manager started
/// the reader. Never in a headless run (GPUI_HEADLESS) or without a display. Nothing happens if
/// notify-send is missing.
fn tell_desktop(msg: &str) {
    use std::io::IsTerminal;
    let var = |k: &str| std::env::var_os(k).is_some_and(|v| !v.is_empty());
    if std::io::stderr().is_terminal() || var("GPUI_HEADLESS") || !(var("WAYLAND_DISPLAY") || var("DISPLAY")) { return; }
    let _ = std::process::Command::new("notify-send").args(["-a", "Margin", "Margin", msg])
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
}
