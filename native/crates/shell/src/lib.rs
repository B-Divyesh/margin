//! margin-shell - margin-native's frame around the views: the process set-up, the theme the
//! design tokens give, and the gpui application with its window.
//!
//!     init()     first thing in main: the start time, GL probing off, malloc tuned, the
//!                ready pipe taken, the display server chosen
//!     theme      the colours, shadow and type styles of the window's own elements
//!     app        the gpui application and its one window (native-plan 2.2: the Root of M3)
//!     ready      the ready byte for the launcher (native-plan 2.1)
//!     display    is there a display server to open a window on?
//!
//! Feature crates (margin-reader) build on this; it knows no document.
pub mod app;
pub mod display;
pub mod ready;
pub mod theme;

/// START - when the process began; first-paint times count from here.
pub static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// init() - set up the process: record START, keep wgpu from loading the GL driver, tune
/// malloc, take the ready pipe (ready.rs), and drop a WAYLAND_DISPLAY whose socket is gone
/// when an X server is there (gpui would try the Wayland one and panic). Call it first thing
/// in main, before any thread exists (it changes environment variables).
pub fn init() {
    START.get_or_init(std::time::Instant::now);
    skip_gl_probe();
    tune_malloc();
    ready::take();
    if matches!(display::find(), Ok(display::Display::X11(_))) && std::env::var_os("WAYLAND_DISPLAY").is_some() {
        // SAFETY: before any thread exists (above)
        unsafe { std::env::remove_var("WAYLAND_DISPLAY") };
    }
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
        // SAFETY: init() is called first thing in main, before any thread exists
        unsafe { std::env::set_var("__EGL_VENDOR_LIBRARY_FILENAMES", "/nonexistent") };
    }
}
