//! ready.rs - the ready byte the launcher waits for (native-plan 2.1).
//!
//! `margin --native FILE` starts margin-native with the write end of a pipe and its number in
//! MARGIN_READY_FD. Ready is the first completed render of the window's root view after the
//! window opens: margin-reader calls signal() from the paint of its first frame. No frame
//! callback is awaited, so a window mapped on a workspace that is not on screen still reports
//! ready. The launcher opens the web window instead when margin-native exits non-zero before
//! the byte, or after 20 s without it.
//!
//!     launcher                       margin-native
//!     pipe(r, w) ── spawn ─────────► init(): take MARGIN_READY_FD, close-on-exec, unset it
//!     read(r) ...                    window opens, first render, paint
//!              ◄──────── "R" ─────── signal(): write one byte, close
use std::sync::atomic::{AtomicI32, Ordering};

static FD: AtomicI32 = AtomicI32::new(-1);
/// milliseconds signal() waits before it writes (MARGIN_TEST_READY_DELAY_MS with MARGIN_TEST=1)
static DELAY_MS: AtomicI32 = AtomicI32::new(0);

/// take() - adopt the descriptor MARGIN_READY_FD names, if it is open. It is made
/// close-on-exec, so a `margin serve` this process starts never holds the pipe, and the
/// variable is removed, so no child takes it for its own.
///
/// SAFETY of the environment change: called from margin_shell::init(), first thing in main,
/// before any thread exists.
pub(crate) fn take() {
    let Some(v) = std::env::var_os("MARGIN_READY_FD") else { return };
    unsafe { std::env::remove_var("MARGIN_READY_FD") };
    let Some(fd) = v.to_str().and_then(|s| s.parse::<i32>().ok()).filter(|fd| *fd > 2) else { return };
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return;
    }
    unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) };
    FD.store(fd, Ordering::Release);
    if std::env::var_os("MARGIN_TEST").is_some_and(|t| t == "1") {
        let ms = std::env::var("MARGIN_TEST_READY_DELAY_MS").ok().and_then(|s| s.parse().ok()).unwrap_or(0);
        DELAY_MS.store(ms, Ordering::Relaxed);
    }
}

/// signal() - write the ready byte once and close the pipe; later calls do nothing.
pub fn signal() {
    let fd = FD.swap(-1, Ordering::AcqRel);
    if fd < 0 {
        return;
    }
    let write = move || unsafe {
        let _ = libc::write(fd, b"R".as_ptr().cast(), 1);
        libc::close(fd);
    };
    match DELAY_MS.load(Ordering::Relaxed) {
        0 => write(),
        ms => {
            let _ = std::thread::Builder::new().name("margin-ready".into()).spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(ms as u64));
                write();
            });
        }
    }
}

/// pending() - true while the byte is still to be written.
pub fn pending() -> bool {
    FD.load(Ordering::Acquire) >= 0
}
