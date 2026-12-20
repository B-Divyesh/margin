//! shell.rs - Margin as an application of its own: the browser it is drawn by and the desktop around it.
//!
//! Margin needs a browser engine (arbitrary HTML, WebAssembly, camera, microphone) and uses the
//! Chromium-family browser that is installed, in app mode. This file decides how that browser is
//! started, prepares Margin's own profile, names the window as the compositor will report it,
//! asks Hyprland about windows, photographs one window for Claude, and hands links that leave
//! Margin to the reader's default browser.
//!
//! ```text
//!   margin FILE ─▶ prepare(profile) ─▶ <browser> --user-data-dir=<data>/browser --app=http://127.0.0.1:PORT/margin?t=…
//!                    │  no restored session                         │
//!                    │  camera, microphone: allowed for             └─▶ window class (Wayland app id)
//!                    │  http://127.0.0.1:PORT only                      <exe>-127.0.0.1__margin-Default
//! ```
use crate::util::{config, dirs, mkdirs, read_json, write_atomic};
use base64::Engine;
use serde_json::{json, Map, Value};
use std::fs;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// The path the launcher opens. Chromium derives the window's class from the host and path of
/// the --app address, so a path of its own gives Margin a class no other local program has.
pub const LAUNCH_PATH: &str = "/margin";
const HOST: &str = "127.0.0.1";
/// Chromium names the first profile of a user data directory "Default".
const PROFILE: &str = "Default";
const CANDIDATES: &[&str] = &["brave", "brave-browser", "chromium", "google-chrome-stable", "google-chrome", "microsoft-edge-stable", "vivaldi-stable"];
/// Switches that keep a browser instance of Margin's own quiet: no first-run pages, no extensions,
/// no account sync, no background downloads (a fresh profile otherwise grows to about 100 MB).
const QUIET: &[&str] = &["--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--disable-default-apps", "--disable-background-networking", "--disable-component-update", "--password-store=basic"];
/// A switch given twice counts once, the last one: every disabled feature goes into one list.
const FEATURES_OFF: &[&str] = &["Translate", "MediaRouter", "OptimizationHints", "SpareRendererForSitePerProcess"];

// ------------------------------------------------------------------------------------ browser

pub fn which(name: &str) -> Option<String> {
    if name.contains('/') { return Path::new(name).is_file().then(|| name.to_string()); }
    std::env::var("PATH").ok()?.split(':').map(|d| format!("{d}/{name}")).find(|p| Path::new(p).is_file())
}

pub struct Browser {
    pub bin: String,
    /// Words that follow the command in the "browser" setting.
    pub extra: Vec<String>,
}

/// browser() - the Chromium-family browser Margin's windows are drawn by.
///
/// Return: the "browser" setting if its command exists, else the first known browser on PATH.
pub fn browser() -> Option<Browser> {
    let configured = config()["browser"].as_str().unwrap_or("").to_string();
    let mut words = configured.split_whitespace().map(String::from);
    words.next().and_then(|b| which(&b)).map(|bin| Browser { bin, extra: words.collect() })
        .or_else(|| CANDIDATES.iter().find_map(|b| which(b)).map(|bin| Browser { bin, extra: vec![] }))
}

/// own_profile() - true unless the "window.profile" setting is "shared".
pub fn own_profile() -> bool { config()["window"]["profile"].as_str() != Some("shared") }
fn grant_media() -> bool { config()["window"]["grantMedia"].as_bool().unwrap_or(true) }
/// profile_dir() - the user data directory of Margin's own browser instance.
pub fn profile_dir() -> PathBuf { dirs().data.join("browser") }

// ------------------------------------------------------------------------------------ identity

/// exe_name() - the name Chromium puts in front of an app window's class for the browser @bin.
///
/// It is a constant of the browser build (kBrowserProcessExecutableName), not the command typed:
/// "brave" for Brave, "chrome" for Chrome and Chromium. Other browsers are a guess from the name.
pub fn exe_name(bin: &str) -> String {
    let name = bin.rsplit('/').next().unwrap_or(bin).to_ascii_lowercase();
    for (part, exe) in [("brave", "brave"), ("chrom", "chrome"), ("edge", "msedge"), ("vivaldi", "vivaldi"), ("opera", "opera")] {
        if name.contains(part) { return exe.to_string(); }
    }
    name
}

/// app_id() - the Wayland app id ("class") Chromium gives the window of `--app=@url`.
/// @exe: exe_name() of the browser. @profile: base name of the profile directory.
///
/// Chromium 154, shell_integration_linux.cc GetXdgAppIdForWebApp() and web_app_shortcut_linux.cc
/// GetShortcutFileName(): <exe>-<host>_<path>-<profile>, then every character that is illegal in
/// a file name, and every space, becomes "_". Port and query are not part of it.
pub fn app_id(exe: &str, url: &str, profile: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let rest = &rest[..rest.find(['?', '#']).unwrap_or(rest.len())];
    let (authority, path) = match rest.find('/') { Some(i) => (&rest[..i], &rest[i..]), None => (rest, "/") };
    let host = authority.rsplit('@').next().unwrap_or(authority);
    let host = if host.starts_with('[') { host } else { host.split(':').next().unwrap_or(host) };
    format!("{exe}-{host}_{path}-{profile}").chars().map(|c| if c.is_control() || " \"*/:<>?\\|".contains(c) { '_' } else { c }).collect()
}

/// expected_class() - the class of Margin's windows with the browser that would be started now.
pub fn expected_class() -> Option<String> {
    browser().map(|b| app_id(&exe_name(&b.bin), &format!("http://{HOST}{LAUNCH_PATH}"), PROFILE))
}

/// is_margin_class() - true for the class of a Margin window under any browser and profile name:
/// the regular expression ^.+-127\.0\.0\.1__margin-.+$ written out.
pub fn is_margin_class(class: &str) -> bool {
    let mid = app_id("", &format!("http://{HOST}{LAUNCH_PATH}"), "");                // "-127.0.0.1__margin-"
    class.find(&mid).is_some_and(|i| i > 0 && i + mid.len() < class.len())
}

// ------------------------------------------------------------------------------------ profile

fn alive(pid: i32) -> bool {
    pid > 0 && (unsafe { libc::kill(pid, 0) } == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
}

/// holder() - the browser process that has the profile in @dir open.
///
/// Chromium keeps a symbolic link <dir>/SingletonLock whose target is "<host>-<pid>".
/// Return: the pid when that process is alive.
pub fn holder(dir: &Path) -> Option<i32> {
    let target = fs::read_link(dir.join("SingletonLock")).ok()?;
    let pid = target.to_string_lossy().rsplit('-').next()?.parse::<i32>().ok()?;
    alive(pid).then_some(pid)
}

fn origin_key(port: u64) -> String { format!("http://{HOST}:{port},*") }

/// exceptions() - the object profile.content_settings.exceptions.@kind of @prefs, created if missing.
/// Return: None when something that is not an object stands in the way; nothing is replaced.
fn exceptions<'a>(prefs: &'a mut Value, kind: &str) -> Option<&'a mut Map<String, Value>> {
    let mut at = prefs;
    for key in ["profile", "content_settings", "exceptions", kind] {
        let here = at;
        at = here.as_object_mut()?.entry(key).or_insert_with(|| json!({}));
    }
    at.as_object_mut()
}

/// prepare() - housekeeping on Margin's own browser profile before a browser starts on it.
/// @dir: the user data directory. @port: the server's port. @grant: the "window.grantMedia" setting.
///
/// Nothing is done while a browser holds the profile: it would write its own state over the
/// change. Otherwise:
///   - Default/Sessions is removed, so a window that was open when the browser ended is not
///     opened again beside the new one;
///   - camera and microphone are allowed for http://127.0.0.1:@port, and for no other address,
///     by merging two entries into Default/Preferences. The port is recorded in margin.json; the
///     file is touched again only when the port or the setting changes, so a permission the
///     reader later takes back in the browser stays taken back. A grant for an earlier port is
///     removed: that address may belong to another program now.
///
/// Return: false when a browser holds the profile.
pub fn prepare(dir: &Path, port: u16, grant: bool) -> Result<bool, String> {
    mkdirs(dir);
    if holder(dir).is_some() { return Ok(false); }
    let _ = fs::remove_dir_all(dir.join(PROFILE).join("Sessions"));
    let record = dir.join("margin.json");
    let had = read_json(&record).and_then(|v| v["grantedPort"].as_u64());
    let want = grant.then_some(port as u64);
    if had == want { return Ok(true); }
    let file = dir.join(PROFILE).join("Preferences");
    let mut prefs = match fs::read(&file) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).map_err(|e| format!("{}: {e}; left as it is", file.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(format!("{}: {e}", file.display())),
    };
    for kind in ["media_stream_camera", "media_stream_mic"] {
        let ex = exceptions(&mut prefs, kind).ok_or_else(|| format!("{}: unexpected shape; left as it is", file.display()))?;
        if let Some(old) = had { ex.remove(&origin_key(old)); }
        if let Some(new) = want { ex.insert(origin_key(new), json!({ "setting": 1 })); }
    }
    write_atomic(&file, prefs.to_string().as_bytes()).map_err(|e| format!("{}: {e}", file.display()))?;
    match want {
        Some(p) => write_atomic(&record, json!({ "grantedPort": p }).to_string().as_bytes()).map_err(|e| e.to_string())?,
        None => { let _ = fs::remove_file(&record); }
    }
    Ok(true)
}

/// window_args() - the browser's arguments for one Margin window.
/// @own: Margin's own profile in @dir, else the profile the reader's browser uses.
/// @extra: the words after the command in the "browser" setting.
///
/// With the shared profile only --app is given: every other switch would either be ignored (the
/// running browser takes over the new window) or change the reader's whole browser.
pub fn window_args(own: bool, url: &str, dir: &Path, extra: &[String]) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    if !own {
        args.extend(extra.iter().cloned());
        args.push(format!("--app={url}"));
        return args;
    }
    let mut off: Vec<String> = FEATURES_OFF.iter().map(|f| f.to_string()).collect();
    for a in extra {
        match a.strip_prefix("--disable-features=") {
            Some(list) => for f in list.split(',').filter(|f| !f.is_empty()) { if !off.iter().any(|o| o == f) { off.push(f.to_string()); } },
            None => args.push(a.clone()),
        }
    }
    args.push(format!("--user-data-dir={}", dir.display()));
    args.push(format!("--app={url}"));
    args.push("--class=margin".into());                 // X11 only; on Wayland the class is app_id()
    args.extend(QUIET.iter().map(|q| q.to_string()));
    args.push(format!("--disable-features={}", off.join(",")));
    args
}

/// open_window() - show @url in a window of Margin's own; fall back to the default browser.
/// @port: the server's port, for the camera and microphone grant.
pub fn open_window(url: &str, port: u16) -> Result<(), String> {
    let mut cmd = match browser() {
        Some(b) => {
            let (own, dir) = (own_profile(), profile_dir());
            if own { if let Err(e) = prepare(&dir, port, grant_media()) { eprintln!("margin: browser profile: {e}"); } }
            let mut c = Command::new(&b.bin);
            c.args(window_args(own, url, &dir, &b.extra));
            c
        }
        None => { let mut c = Command::new(which("xdg-open").ok_or("no browser found; open the address yourself")?); c.arg(url); c }
    };
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    unsafe { cmd.pre_exec(|| { libc::setsid(); Ok(()) }); }              // the window outlives the terminal that launched it
    cmd.spawn().map(|_| ()).map_err(|e| format!("cannot open a browser window: {e}"))
}

// ------------------------------------------------------------------------------------ Hyprland

/// hypr_request() - one read-only request to the running Hyprland, e.g. "j/clients".
///
/// The instance is the one whose lock file names a live process; the signature this process
/// inherited may be that of a compositor that has since been restarted. The compositor answers
/// requests one at a time, so the connection is closed at once: 1 s at most.
/// Return: the reply, or None when Hyprland is not running.
fn hypr_request(req: &str) -> Option<String> {
    let rt = std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(format!("/run/user/{}", unsafe { libc::getuid() })));
    let mine = std::env::var("HYPRLAND_INSTANCE_SIGNATURE").unwrap_or_default();
    let mut instances: Vec<PathBuf> = fs::read_dir(rt.join("hypr")).ok()?.flatten().map(|e| e.path()).collect();
    instances.sort_by_key(|d| d.file_name().map(|n| n.to_string_lossy() != mine.as_str()).unwrap_or(true));
    for dir in instances {
        let pid = fs::read_to_string(dir.join("hyprland.lock")).ok().and_then(|s| s.lines().next().and_then(|l| l.trim().parse::<i32>().ok()));
        if !pid.is_some_and(alive) { continue; }
        let Ok(mut s) = UnixStream::connect(dir.join(".socket.sock")) else { continue };
        let limit = Duration::from_secs(1);
        let _ = s.set_read_timeout(Some(limit));
        let _ = s.set_write_timeout(Some(limit));
        if s.write_all(req.as_bytes()).is_err() { continue; }
        let (mut out, mut buf, t0) = (Vec::new(), [0u8; 16 * 1024], Instant::now());
        loop {
            match s.read(&mut buf) {
                Ok(0) => return Some(String::from_utf8_lossy(&out).into_owned()),
                Ok(n) if t0.elapsed() < limit && out.len() < 8_000_000 => out.extend_from_slice(&buf[..n]),
                _ => break,
            }
        }
    }
    None
}

/// Win - one window as Hyprland describes it.
pub struct Win {
    pub class: String,
    pub title: String,
    initial_title: String,
    /// Name of the workspace, and its address for comparing with a monitor's active workspace.
    pub workspace: String,
    ws_addr: String,
    /// The identifier `grim -T` takes.
    pub stable_id: String,
    pub at: (i64, i64),
    pub size: (i64, i64),
    /// Identifier of the monitor the window is on.
    monitor: i64,
    mapped: bool,
    /// 0 is the window focused last.
    focus: i64,
}

impl Win {
    /// own() - true for a window of Margin itself: by class, or by title when the class has
    /// another form (a window opened before the launch path existed, or through XWayland).
    pub fn own(&self) -> bool {
        is_margin_class(&self.class) || self.class == "margin"
            || ((self.title == "Margin" || self.title.ends_with(" · Margin")) && (self.class.contains("127.0.0.1_") || self.initial_title.starts_with("127.0.0.1_")))
    }
}

/// hypr_windows() - every window of the running Hyprland. Return: None without Hyprland.
pub fn hypr_windows() -> Option<Vec<Win>> {
    let v: Value = serde_json::from_str(&hypr_request("j/clients")?).ok()?;
    let s = |v: &Value| v.as_str().unwrap_or("").to_string();
    let pair = |v: &Value| (v[0].as_i64().unwrap_or(0), v[1].as_i64().unwrap_or(0));
    Some(v.as_array()?.iter().map(|w| Win {
        class: s(&w["class"]), title: s(&w["title"]), initial_title: s(&w["initialTitle"]), workspace: s(&w["workspace"]["name"]), ws_addr: s(&w["workspace"]["address"]),
        stable_id: s(&w["stableId"]), at: pair(&w["at"]), size: pair(&w["size"]), monitor: w["monitor"].as_i64().unwrap_or(-1), mapped: w["mapped"] == true && w["hidden"] != true, focus: w["focusHistoryID"].as_i64().unwrap_or(-1),
    }).collect())
}

/// other_windows() - what GET /api/sys/windows answers: the windows of other programs that
/// could be shown to Claude, the one focused last first. Margin's own windows are never listed.
pub fn other_windows() -> Value {
    let Some(mut wins) = hypr_windows() else { return json!({ "hyprland": false, "windows": [] }) };
    wins.retain(|w| w.mapped && !w.own() && !w.stable_id.is_empty());
    wins.sort_by_key(|w| if w.focus < 0 { i64::MAX } else { w.focus });
    json!({ "hyprland": true, "windows": wins.iter().map(|w| json!({ "class": w.class, "title": w.title, "workspace": w.workspace, "stableId": w.stable_id })).collect::<Vec<_>>() })
}

/// place_of() - where the Margin window titled @title is on its screen.
/// @wins: the windows, as hypr_windows() gives them.
/// @monitors: the reply to `j/monitors`.
/// @title: the title of the page that asks (document.title); empty takes any window of Margin.
///
/// Of several windows with that title, the one focused last is taken. Hyprland gives a window's
/// position and size in logical pixels of the whole layout; a monitor's mode in device pixels,
/// with its scale, its place in the layout, and its size in millimetres. The answer is in
/// logical pixels with the origin at the top left corner of the window's monitor. A monitor
/// turned by a quarter (transform 1, 3, 5, 7) has width and height exchanged.
///
/// Return: {x, y, w, h, screen: {w, h, mmW, mmH}}; mmW and mmH are null when the monitor does
/// not state its size. None when no window matches or its monitor is not listed.
fn place_of(wins: &[Win], monitors: &Value, title: &str) -> Option<Value> {
    let w = wins.iter().filter(|w| w.mapped && w.own() && (title.is_empty() || w.title == title)).min_by_key(|w| if w.focus < 0 { i64::MAX } else { w.focus })?;
    let logical = |m: &Value| -> Option<(f64, f64, f64, f64, bool)> {
        let scale = m["scale"].as_f64().filter(|s| *s > 0.0)?;
        let turned = m["transform"].as_i64().unwrap_or(0) % 2 == 1;
        let (pw, ph) = (m["width"].as_f64()? / scale, m["height"].as_f64()? / scale);
        let (lw, lh) = if turned { (ph, pw) } else { (pw, ph) };
        Some((m["x"].as_f64().unwrap_or(0.0), m["y"].as_f64().unwrap_or(0.0), lw.round(), lh.round(), turned))
    };
    let all = monitors.as_array()?;
    // The monitor the compositor names; failing that, the one that holds the middle of the window.
    let (cx, cy) = (w.at.0 as f64 + w.size.0 as f64 / 2.0, w.at.1 as f64 + w.size.1 as f64 / 2.0);
    let m = all.iter().find(|m| m["id"].as_i64() == Some(w.monitor) && logical(m).is_some())
        .or_else(|| all.iter().find(|m| logical(m).is_some_and(|(x, y, lw, lh, _)| cx >= x && cx < x + lw && cy >= y && cy < y + lh)))?;
    let (mx, my, lw, lh, turned) = logical(m)?;
    let mm = |key: &str| m[key].as_f64().filter(|v| *v > 0.0);
    let (mm_w, mm_h) = if turned { (mm("physicalHeight"), mm("physicalWidth")) } else { (mm("physicalWidth"), mm("physicalHeight")) };
    Some(json!({ "x": w.at.0 as f64 - mx, "y": w.at.1 as f64 - my, "w": w.size.0, "h": w.size.1, "screen": { "w": lw, "h": lh, "mmW": mm_w, "mmH": mm_h } }))
}

/// own_window() - what GET /api/sys/window answers: see place_of().
/// @title: the title of the page that asks.
///
/// Two read-only questions to the compositor (`j/clients`, `j/monitors`); no command is sent.
/// Return: None when Hyprland does not answer or no window of Margin has that title.
pub fn own_window(title: &str) -> Option<Value> {
    let wins = hypr_windows()?;
    let monitors: Value = serde_json::from_str(&hypr_request("j/monitors")?).ok()?;
    place_of(&wins, &monitors, title)
}

/// on_visible_workspace() - true when @w is on a workspace some monitor shows now.
fn on_visible_workspace(w: &Win) -> bool {
    let Some(v) = hypr_request("j/monitors").and_then(|r| serde_json::from_str::<Value>(&r).ok()) else { return false };
    !w.ws_addr.is_empty() && v.as_array().is_some_and(|ms| ms.iter().any(|m| m["activeWorkspace"]["address"] == w.ws_addr.as_str() || m["specialWorkspace"]["address"] == w.ws_addr.as_str()))
}

// ------------------------------------------------------------------------------------ capture

/// short() - @text cut to @max characters, the last one an ellipsis: a window title can be a whole
/// path, and the message that names the window is shown in one small box.
fn short(text: &str, max: usize) -> String {
    if text.chars().count() <= max { return text.to_string(); }
    text.chars().take(max - 1).chain(std::iter::once('…')).collect()
}

/// png_of() - run a capture command, given as an argument vector, and take the PNG it writes.
fn png_of(argv: &[String]) -> Option<(String, String)> {
    let out = Command::new(argv.first()?).args(&argv[1..]).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    (out.status.success() && out.stdout.len() > 100 && out.stdout.len() < 12_000_000 && out.stdout.starts_with(b"\x89PNG"))
        .then(|| ("image/png".to_string(), base64::engine::general_purpose::STANDARD.encode(&out.stdout)))
}

/// capture() - the picture that goes with a question.
/// @what: true for the whole screen ("screen.command"), or the stableId of one window.
///
/// One window is taken with `grim -T <stableId> -`. When that fails and the window is on a
/// visible workspace, the rectangle it occupies is taken instead (`grim -s 1 -g "X,Y WxH" -`).
/// The program is the first word of "screen.command"; the geometry is one argument.
/// Margin's own windows are refused. A window that cannot be taken is never replaced by the
/// whole screen.
///
/// Return: (media type, base64) or None when nothing was asked for; an error says why a
/// window could not be taken.
pub fn capture(what: &Value) -> Result<Option<(String, String)>, String> {
    let id = match what {
        Value::Bool(true) => return Ok(crate::work::screenshot()),
        Value::String(s) => s.as_str(),
        _ => return Ok(None),
    };
    if id.is_empty() || id.len() > 16 || !id.bytes().all(|b| b.is_ascii_hexdigit()) { return Err("not a window identifier".into()); }
    let wins = hypr_windows().ok_or("one window can be captured only under Hyprland")?;
    let w = wins.iter().find(|w| w.stable_id == id && w.mapped && !w.own()).ok_or("that window is no longer open")?;
    let prog = crate::util::cfg_str("screen", "command").split_whitespace().next().unwrap_or("grim").to_string();
    if let Some(img) = png_of(&[prog.clone(), "-T".into(), id.into(), "-".into()]) { return Ok(Some(img)); }
    let name = short(&w.title, 60);
    if !on_visible_workspace(w) { return Err(format!("the window \"{name}\" is on a workspace that is not shown; nothing was sent")); }
    let geometry = format!("{},{} {}x{}", w.at.0, w.at.1, w.size.0, w.size.1);
    png_of(&[prog, "-s".into(), "1".into(), "-g".into(), geometry, "-".into()]).map(Some).ok_or_else(|| format!("the window \"{name}\" could not be captured; nothing was sent"))
}

// ------------------------------------------------------------------------------------ links

/// open_external() - hand @url to the reader's default browser.
///
/// Only http and https addresses are taken. The address is one argument of the opener
/// ("opener" setting, default xdg-open; MARGIN_OPENER overrides it), never part of a shell line.
/// Return: (HTTP status, message) on refusal or failure.
pub fn open_external(url: &str) -> Result<(), (u16, String)> {
    let scheme_end = url.find("://").filter(|i| *i <= 5).ok_or((400, "only http and https links are opened".to_string()))?;
    let (scheme, rest) = (url[..scheme_end].to_ascii_lowercase(), &url[scheme_end + 3..]);
    if scheme != "http" && scheme != "https" { return Err((400, "only http and https links are opened".into())); }
    if url.len() > 4096 || url.bytes().any(|b| b <= b' ' || b == 0x7f) || rest.is_empty() || rest.starts_with(['/', '?', '#']) { return Err((400, "not an address".into())); }
    let opener = std::env::var("MARGIN_OPENER").ok().filter(|o| !o.trim().is_empty()).unwrap_or_else(|| config()["opener"].as_str().filter(|o| !o.trim().is_empty()).unwrap_or("xdg-open").to_string());
    let mut words = opener.split_whitespace();
    let bin = words.next().and_then(which).ok_or((500, format!("{opener}: not found; set \"opener\" in config.json")))?;
    let mut child = Command::new(bin).args(words).arg(url).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(|e| (500, format!("{opener}: {e}")))?;
    std::thread::spawn(move || { let _ = child.wait(); });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn class_formula() {
        // observed on a live desktop for the old launch address: class brave-127.0.0.1__-Default
        assert_eq!(app_id("brave", "http://127.0.0.1:47821/?t=abc", "Default"), "brave-127.0.0.1__-Default");
        assert_eq!(app_id("brave", "http://127.0.0.1:47821/margin?t=abc&doc=%2Fa%2Fb.md", "Default"), "brave-127.0.0.1__margin-Default");
        assert_eq!(app_id("chrome", "http://127.0.0.1/margin", "Profile 1"), "chrome-127.0.0.1__margin-Profile_1", "a space becomes _");
        assert_eq!(app_id("brave", "http://localhost:8787", "Default"), "brave-localhost__-Default", "no path is the path /");
        assert_eq!(app_id("brave", "http://127.0.0.1:1/a/b#c", "Default"), "brave-127.0.0.1__a_b-Default");
        assert_eq!(exe_name("/usr/bin/brave"), "brave");
        assert_eq!(exe_name("brave-browser"), "brave");
        assert_eq!(exe_name("/usr/bin/google-chrome-stable"), "chrome");
        assert_eq!(exe_name("chromium"), "chrome");
        for c in ["brave-127.0.0.1__margin-Default", "chrome-127.0.0.1__margin-Profile_1"] { assert!(is_margin_class(c), "{c}"); }
        for c in ["brave-127.0.0.1__-Default", "-127.0.0.1__margin-Default", "brave-127.0.0.1__margin-", "margin", "brave-browser", "brave-127.0.0.1__marginalia-Default"] { assert!(!is_margin_class(c), "{c}"); }
    }

    #[test]
    fn arguments() {
        let dir = Path::new("/data/browser");
        let url = "http://127.0.0.1:47821/margin?t=x";
        let own = window_args(true, url, dir, &["--ozone-platform=wayland".into(), "--disable-features=Foo,Translate".into()]);
        assert_eq!(own[..4], ["--ozone-platform=wayland", "--user-data-dir=/data/browser", "--app=http://127.0.0.1:47821/margin?t=x", "--class=margin"]);
        assert_eq!(own.iter().filter(|a| a.starts_with("--disable-features=")).count(), 1, "one list: a second one would replace the first");
        assert_eq!(own.last().unwrap(), "--disable-features=Translate,MediaRouter,OptimizationHints,SpareRendererForSitePerProcess,Foo");
        for q in QUIET { assert!(own.iter().any(|a| a == q), "{q}"); }
        for never in ["--use-fake-ui-for-media-stream", "--auto-accept-camera-and-microphone-capture", "--remote-debugging-port", "--remote-debugging-pipe", "--no-sandbox", "--disable-web-security", "--disable-gpu", "--incognito", "--kiosk", "--enable-automation", "--enable-features"] {
            assert!(!own.iter().any(|a| a.starts_with(never)), "{never} must never be passed");
        }
        let shared = window_args(false, url, dir, &["--ozone-platform=wayland".into()]);
        assert_eq!(shared, ["--ozone-platform=wayland", "--app=http://127.0.0.1:47821/margin?t=x"], "nothing that would change the reader's own browser");
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("margin-shell-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        d
    }
    fn grants(dir: &Path, kind: &str) -> Vec<String> {
        let p = read_json(&dir.join("Default/Preferences")).unwrap_or(Value::Null);
        let mut keys: Vec<String> = p["profile"]["content_settings"]["exceptions"][kind].as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
        keys.sort();
        keys
    }

    #[test]
    fn profile_is_prepared() {
        let dir = scratch("prepare");
        // first start: the file is created with the two grants and nothing else
        assert_eq!(prepare(&dir, 47821, true), Ok(true));
        assert_eq!(read_json(&dir.join("Default/Preferences")).unwrap(), json!({ "profile": { "content_settings": { "exceptions": {
            "media_stream_camera": { "http://127.0.0.1:47821,*": { "setting": 1 } }, "media_stream_mic": { "http://127.0.0.1:47821,*": { "setting": 1 } } } } } }));
        // the browser has run: it wrote other keys, the reader blocked the microphone, a page was left open
        let theirs = json!({ "browser": { "window_placement": { "left": 10 } }, "profile": { "name": "Person 1", "content_settings": { "exceptions": {
            "media_stream_camera": { "http://127.0.0.1:47821,*": { "setting": 1, "last_modified": "13370000000000000" }, "https://meet.example,*": { "setting": 1 } },
            "media_stream_mic": { "http://127.0.0.1:47821,*": { "setting": 2 } }, "notifications": { "https://a.example,*": { "setting": 2 } } } } } });
        fs::write(dir.join("Default/Preferences"), theirs.to_string()).unwrap();
        fs::create_dir_all(dir.join("Default/Sessions")).unwrap();
        fs::write(dir.join("Default/Sessions/Session_1"), "x").unwrap();
        assert_eq!(prepare(&dir, 47821, true), Ok(true));
        assert!(!dir.join("Default/Sessions").exists(), "a window left open is not reopened");
        assert_eq!(read_json(&dir.join("Default/Preferences")).unwrap(), theirs, "same port: the file is not written again, the reader's block stands");
        // the port changes: the grant moves with it, every other key stays
        assert_eq!(prepare(&dir, 5000, true), Ok(true));
        assert_eq!(grants(&dir, "media_stream_camera"), ["http://127.0.0.1:5000,*", "https://meet.example,*"]);
        assert_eq!(grants(&dir, "media_stream_mic"), ["http://127.0.0.1:5000,*"]);
        let p = read_json(&dir.join("Default/Preferences")).unwrap();
        assert_eq!(p["browser"], theirs["browser"]);
        assert_eq!(p["profile"]["name"], "Person 1");
        assert_eq!(p["profile"]["content_settings"]["exceptions"]["notifications"], theirs["profile"]["content_settings"]["exceptions"]["notifications"]);
        // the setting is switched off: Margin's entries go, the others stay
        assert_eq!(prepare(&dir, 5000, false), Ok(true));
        assert_eq!(grants(&dir, "media_stream_camera"), ["https://meet.example,*"]);
        assert!(grants(&dir, "media_stream_mic").is_empty());
        assert!(!dir.join("margin.json").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_running_browser_keeps_its_profile() {
        let dir = scratch("held");
        fs::create_dir_all(dir.join("Default/Sessions")).unwrap();
        std::os::unix::fs::symlink(format!("some-host-{}", std::process::id()), dir.join("SingletonLock")).unwrap();
        assert_eq!(holder(&dir), Some(std::process::id() as i32));
        assert_eq!(prepare(&dir, 47821, true), Ok(false));
        assert!(dir.join("Default/Sessions").exists() && !dir.join("Default/Preferences").exists(), "nothing is touched while a browser holds the profile");
        // the browser is gone, its lock is left behind (pid 2^22 + 1 is above the kernel's largest)
        fs::remove_file(dir.join("SingletonLock")).unwrap();
        std::os::unix::fs::symlink("some-host-4194305", dir.join("SingletonLock")).unwrap();
        assert_eq!(holder(&dir), None);
        assert_eq!(prepare(&dir, 47821, true), Ok(true));
        assert!(!dir.join("Default/Sessions").exists() && dir.join("Default/Preferences").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_damaged_preferences_file_is_left_alone() {
        let dir = scratch("damaged");
        fs::create_dir_all(dir.join("Default")).unwrap();
        fs::write(dir.join("Default/Preferences"), "{ not json").unwrap();
        assert!(prepare(&dir, 47821, true).is_err());
        assert_eq!(fs::read_to_string(dir.join("Default/Preferences")).unwrap(), "{ not json");
        fs::write(dir.join("Default/Preferences"), r#"{"profile":"a string where an object is expected"}"#).unwrap();
        assert!(prepare(&dir, 47821, true).is_err());
        assert_eq!(fs::read_to_string(dir.join("Default/Preferences")).unwrap(), r#"{"profile":"a string where an object is expected"}"#);
        let _ = fs::remove_dir_all(&dir);
    }

    fn win(class: &str, title: &str, at: (i64, i64), size: (i64, i64), monitor: i64, focus: i64) -> Win {
        Win { class: class.into(), title: title.into(), initial_title: String::new(), workspace: "1".into(), ws_addr: "1".into(), stable_id: "18000001".into(), at, size, monitor, mapped: true, focus }
    }

    #[test]
    fn the_place_of_margins_window() {
        let own = "brave-127.0.0.1__margin-Default";
        // a laptop panel at scale 2 (logical 1920 x 1080) and, right of it, an upright monitor at scale 1.25 (2560 x 1440 turned: logical 1152 x 2048)
        let monitors = json!([
            { "id": 0, "width": 3840, "height": 2160, "x": 0, "y": 0, "scale": 2.0, "transform": 0, "physicalWidth": 344, "physicalHeight": 194 },
            { "id": 1, "width": 2560, "height": 1440, "x": 1920, "y": 0, "scale": 1.25, "transform": 1, "physicalWidth": 597, "physicalHeight": 336 },
            { "id": 2, "width": 1920, "height": 1080, "x": 3072, "y": 0, "scale": 1.0, "transform": 0, "physicalWidth": 0, "physicalHeight": 0 },
        ]);
        let wins = vec![
            win("firefox", "Notes · Margin", (0, 0), (500, 500), 0, 0),
            win(own, "Sample · Margin", (10, 50), (1900, 1020), 0, 3),
            win(own, "Margin", (1930, 50), (1132, 989), 1, 2),
            win(own, "Margin", (20, 60), (944, 504), 0, 1),
            win(own, "Projected · Margin", (3082, 50), (1900, 1020), 2, 4),
            win(own, "Lost · Margin", (9000, 50), (800, 600), 7, 5),
        ];
        assert_eq!(place_of(&wins, &monitors, "Sample · Margin").unwrap(), json!({ "x": 10.0, "y": 50.0, "w": 1900, "h": 1020, "screen": { "w": 1920.0, "h": 1080.0, "mmW": 344.0, "mmH": 194.0 } }));
        assert_eq!(place_of(&wins, &monitors, "Margin").unwrap()["w"], 944, "two windows with one title: the one focused last");
        assert_eq!(place_of(&wins, &monitors, "").unwrap()["w"], 944, "no title: any window of Margin, the one focused last");
        // on the upright monitor: the origin is that monitor's corner, width and height are exchanged, in pixels and in millimetres
        let mut second = wins; second.remove(3);
        assert_eq!(place_of(&second, &monitors, "Margin").unwrap(), json!({ "x": 10.0, "y": 50.0, "w": 1132, "h": 989, "screen": { "w": 1152.0, "h": 2048.0, "mmW": 336.0, "mmH": 597.0 } }));
        assert_eq!(place_of(&second, &monitors, "Projected · Margin").unwrap()["screen"], json!({ "w": 1920.0, "h": 1080.0, "mmW": null, "mmH": null }), "a monitor that does not state its size");
        assert!(place_of(&second, &monitors, "Notes · Margin").is_none(), "another program's window is never taken, whatever its title");
        assert!(place_of(&second, &monitors, "Nothing · Margin").is_none());
        assert!(place_of(&second, &monitors, "Lost · Margin").is_none(), "a window on no listed monitor");
        assert!(place_of(&second, &json!("unknown request"), "Margin").is_none());
    }

    #[test]
    fn a_long_title_is_cut() {
        assert_eq!(short("Blender", 60), "Blender");
        assert_eq!(short(&"é".repeat(60), 60), "é".repeat(60), "characters are counted, not bytes");
        let cut = short(&"é".repeat(61), 60);
        assert_eq!((cut.chars().count(), cut.chars().last()), (60, Some('…')));
    }

    #[test]
    fn only_web_addresses_leave_margin() {
        for bad in ["file:///etc/passwd", "javascript:alert(1)", "mailto:a@b.example", "ftp://a.example/", "-oProxyCommand=x", "http://", "https:///x", "http://a.example/ b", "http://a.example/\nb", "", "//a.example/"] {
            assert_eq!(open_external(bad).unwrap_err().0, 400, "{bad:?}");
        }
        assert_eq!(open_external(&format!("https://a.example/{}", "x".repeat(5000))).unwrap_err().0, 400);
    }
}
