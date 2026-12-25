//! display.rs - is there a display server to open a window on?
//!
//! gpui's Linux platform panics when the environment names no display server it may use, or
//! when the one named cannot be reached. margin-native asks first and says why it cannot
//! open a window; the launcher (src/main.rs display()) asks the same question before it
//! starts margin-native at all.
use std::path::PathBuf;

/// Display - the display server a window would open on.
#[derive(Debug, PartialEq, Eq)]
pub enum Display {
    /// a Wayland compositor's socket
    Wayland(PathBuf),
    /// an X server ($DISPLAY)
    X11(String),
}

/// wayland_socket() - the socket WAYLAND_DISPLAY names: itself when absolute, else in
/// XDG_RUNTIME_DIR.
pub fn wayland_socket() -> Option<PathBuf> {
    let name = std::env::var_os("WAYLAND_DISPLAY").filter(|v| !v.is_empty())?;
    let p = PathBuf::from(&name);
    if p.is_absolute() {
        return Some(p);
    }
    Some(PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty())?).join(p))
}

/// x11_reachable() - is the X server @display there? A local display (":N", "unix:N") has its
/// socket in /tmp/.X11-unix; a remote one is taken on trust.
fn x11_reachable(display: &str) -> bool {
    let local = display.strip_prefix("unix").unwrap_or(display);
    match local.strip_prefix(':') {
        Some(rest) => {
            let n = rest.split('.').next().unwrap_or("");
            n.chars().all(|c| c.is_ascii_digit()) && !n.is_empty() && std::path::Path::new(&format!("/tmp/.X11-unix/X{n}")).exists()
        }
        None => !display.is_empty(),
    }
}

/// find() - the display server to use: the Wayland socket when it exists, else $DISPLAY.
/// Return: an error that says what was looked for.
pub fn find() -> Result<Display, String> {
    use std::os::unix::fs::FileTypeExt;
    let mut why = vec![];
    match wayland_socket() {
        Some(s) if std::fs::metadata(&s).is_ok_and(|m| m.file_type().is_socket()) => return Ok(Display::Wayland(s)),
        Some(s) => why.push(format!("no Wayland socket at {}", s.display())),
        None => why.push("WAYLAND_DISPLAY is not set".into()),
    }
    match std::env::var("DISPLAY").ok().filter(|d| !d.is_empty()) {
        Some(d) if x11_reachable(&d) => return Ok(Display::X11(d)),
        Some(d) => why.push(format!("no X server at DISPLAY={d}")),
        None => why.push("DISPLAY is not set".into()),
    }
    Err(format!("no display to open a window on ({})", why.join("; ")))
}
