//! sys.rs - what the desktop says before the window exists: its colour scheme, and the size
//! the window had last time.
//!
//! gpui learns the colour scheme from the XDG desktop portal after the window is open, and
//! the compositor picks the window's size. A page laid out for another size or scheme must be
//! laid out and painted again, so the document thread starts from the best guess:
//!
//!     colour scheme   the portal's org.freedesktop.appearance color-scheme (busctl, 4-5 ms
//!                     measured), else gsettings, asked on a thread at start-up
//!     size            the window's last size, kept in $XDG_STATE_HOME/margin-native/window.json
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// SchemeProbe - the desktop's colour scheme, asked once on a thread of its own.
#[derive(Default)]
pub struct SchemeProbe {
    /// None: no answer yet; Some(None): the desktop did not say; Some(Some(dark))
    slot: Mutex<Option<Option<bool>>>,
    cv: Condvar,
}

impl std::fmt::Debug for SchemeProbe {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SchemeProbe({:?})", self.slot.lock().map(|s| *s).unwrap_or(None))
    }
}

impl SchemeProbe {
    /// start() - ask the desktop on a new thread.
    pub fn start() -> Arc<SchemeProbe> {
        let p = Arc::new(SchemeProbe::default());
        let q = p.clone();
        let _ = std::thread::Builder::new().name("margin-scheme".into()).spawn(move || {
            let v = ask();
            *q.slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(v);
            q.cv.notify_all();
        });
        p
    }

    /// wait() - the answer, waiting at most @max for it. Return: Some(dark), or None when the
    /// desktop did not say in time.
    pub fn wait(&self, max: Duration) -> Option<bool> {
        let g = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        let (g, _) = self.cv.wait_timeout_while(g, max, |s| s.is_none()).unwrap_or_else(|e| e.into_inner());
        g.flatten()
    }
}

/// ask() - the portal's colour scheme (1 dark, 2 light, 0 no preference = light, as gpui
/// maps it), else the GNOME setting.
fn ask() -> Option<bool> {
    let out = std::process::Command::new("busctl")
        .args(["--user", "call", "org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Settings", "ReadOne", "ss", "org.freedesktop.appearance", "color-scheme"])
        .stderr(std::process::Stdio::null())
        .output();
    if let Some(o) = out.ok().filter(|o| o.status.success()) {
        // "v u 1"
        if let Some(v) = String::from_utf8_lossy(&o.stdout).split_whitespace().last().and_then(|v| v.parse::<u32>().ok()) {
            return Some(v == 1);
        }
    }
    let out = std::process::Command::new("gsettings").args(["get", "org.gnome.desktop.interface", "color-scheme"]).stderr(std::process::Stdio::null()).output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    out.status.success().then(|| s.contains("dark"))
}

fn state_file() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_STATE_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state")))?;
    Some(base.join("margin-native").join("window.json"))
}

/// last_size() - the window's size (CSS px) and scale when it was last closed.
pub fn last_size() -> Option<(f32, f32, f32)> {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(state_file()?).ok()?).ok()?;
    let f = |k: &str| v[k].as_f64().map(|x| x as f32).filter(|x| x.is_finite() && *x > 0.0);
    let (w, h, s) = (f("w")?, f("h")?, f("scale")?);
    (w >= 200.0 && h >= 150.0 && w <= 16384.0 && h <= 16384.0 && s <= 8.0).then_some((w, h, s))
}

/// save_size() - remember the window's size for the next start.
pub fn save_size(w: f32, h: f32, scale: f32) {
    let Some(p) = state_file() else { return };
    if let Some(d) = p.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let _ = std::fs::write(p, serde_json::json!({ "w": w, "h": h, "scale": scale }).to_string());
}
