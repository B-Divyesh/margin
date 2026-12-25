//! margin - a document reader in which Claude writes explanations into the text.
//!
//!     margin [FILE ...]        open the reader, one window per FILE
//!     margin serve [--port N]  run the server in the foreground
//!     margin stop              stop the running server
//!     margin status            server, browser profile, window class, windows
//!
//! One executable is both the server and the launcher. The launcher starts the server if none
//! is running, then opens a window of Margin's own on it (src/shell.rs).
mod agent;
mod assets;
mod claude;
mod coach;
mod connect;
mod connections;
mod crash;
mod gazerec;
mod http;
mod native;
mod ops;
mod policy;
mod prompt;
mod pty;
mod reader;
mod server;
mod shell;
mod store;
mod usage;
mod util;
mod voice;
mod work;

use serde_json::Value;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const DEFAULT_PORT: u16 = 47821;
/// The most pages one server can have. A browser opens at most six connections to one address
/// and every page keeps one for its event stream: with six pages open no page can send a
/// request any more (measured: scripts/shell-measure.mjs).
const MAX_PAGES: usize = 5;
const HELP: &str = "margin - read a document; ask about what you are looking at; Claude writes the answer into the text.

USAGE
    margin [FILE ...]        open the reader; one window per FILE (.html, .md, .txt)
    margin -- FILE           the same for a name that starts with \"-\"
    margin --native FILE     open FILE in margin-native, Margin's window without a browser
    margin --web FILE        open FILE in the browser window (the default)
    margin serve [--port N]  run the server in the foreground
    margin stop              stop the running server
    margin status            server, browser profile, window class, open windows
    margin codebase FILE     the codebases a document refers to, with points and reasons
    margin --wm-class        print the class (Wayland app id) of Margin's windows
    margin --version

FILES
    ~/.config/margin/config.json   settings (README, section 1)
    ~/.local/share/margin/         Claude's edits, per document; browser/ is the window's own browser profile

ENVIRONMENT
    MARGIN_NO_BROWSER=1   print the address instead of opening a window
    MARGIN_PORT           port for `margin serve` (default 47821; 0 picks a free port)
    MARGIN_ENGINE         web, native or auto (native when a display and margin-native are
                          there); --native and --web override it, it overrides window.engine
    MARGIN_NATIVE         the margin-native executable to run
";

/// say() - print a line on standard output.
/// @line: the text, without its line end.
///
/// println! panics when the reader of a pipe has gone (`margin status | head -1`). A line that
/// nobody reads is dropped instead, and the command goes on: the windows still open.
fn say(line: std::fmt::Arguments) {
    let _ = writeln!(std::io::stdout(), "{line}");
}

/// get() - GET @path from a local server with its session token.
/// Return: the JSON body of a 200 reply.
fn get(port: u16, token: &str, path: &str) -> Option<Value> {
    let mut s = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(400)).ok()?;
    s.set_read_timeout(Some(Duration::from_millis(1500))).ok()?;
    write!(s, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-margin-token: {token}\r\nConnection: close\r\n\r\n").ok()?;
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    let (head, body) = out.split_once("\r\n\r\n")?;
    if !head.starts_with("HTTP/1.1 200") { return None; }
    serde_json::from_str(body).ok()
}

/// running() - the recorded server, if it answers. Return: (port, token).
fn running() -> Option<(u16, String)> {
    let v = util::read_json(&server::state_file())?;
    let (port, token) = (v["port"].as_u64()? as u16, v["token"].as_str()?.to_string());
    (get(port, &token, "/api/ping")?["ok"] == true).then_some((port, token))
}

fn start_server() -> Result<(u16, String), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let log = std::fs::OpenOptions::new().create(true).append(true).open(util::dirs().state.join("server.log")).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(exe);
    cmd.arg("serve").stdin(Stdio::null()).stdout(log.try_clone().map_err(|e| e.to_string())?).stderr(log);
    unsafe { cmd.pre_exec(|| { libc::setsid(); Ok(()) }); }              // outlive the terminal that launched it
    cmd.spawn().map_err(|e| format!("cannot start the server: {e}"))?;
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_secs(5) {
        if let Some(r) = running() { return Ok(r); }
        std::thread::sleep(Duration::from_millis(8));
    }
    Err("the server did not start; see ~/.local/state/margin/server.log".into())
}

/// stop_server() - ask the recorded server to end.
/// @wait: how long to wait until its process is gone.
/// Return: false when no server runs; true also when the wait ran out.
fn stop_server(wait: Duration) -> bool {
    let Some(pid) = util::read_json(&server::state_file()).and_then(|v: Value| v["pid"].as_i64()).filter(|_| running().is_some()) else { return false };
    unsafe { libc::kill(pid as i32, libc::SIGTERM); }
    let t0 = Instant::now();
    while t0.elapsed() < wait && unsafe { libc::kill(pid as i32, 0) } == 0 { std::thread::sleep(Duration::from_millis(5)); }
    true
}

/// outdated() - is the recorded server from another build, with nothing open that would be lost?
///
/// A server outlives its last window by server.lingerMinutes, so after an update the next window
/// would open on the old program. Such a server is replaced. One with a window open, or with a
/// command running in a terminal, is left alone: the reader's work is in it.
fn outdated(port: u16, token: &str) -> bool {
    let other = util::read_json(&server::state_file()).is_some_and(|v| v["build"] != util::build());
    other && get(port, token, "/api/pages").is_some_and(|v| v["pages"].as_array().is_some_and(Vec::is_empty) && v["busy"] == false)
}

/// launch() - open one window per document, or the start page when @files is empty.
/// @files: names as typed; made absolute here.
///
/// A document that already has a connected page gets no second window: the launcher says so,
/// with the workspace under Hyprland, and never moves the focus. A name that cannot be opened
/// is reported and the others still open. A server left running by an earlier version of the
/// program knows neither the page list nor the launch path: its window opens at "/" as it
/// did then, and the reader is told how to get the current server.
/// Return: false when a name could not be opened.
fn launch(files: &[String], flag: Option<native::Engine>) -> Result<bool, String> {
    let engine = native::engine(flag)?;
    let mut docs: Vec<PathBuf> = Vec::new();
    let mut all = true;
    for f in files {
        if f.starts_with("http://") || f.starts_with("https://") {
            eprintln!("margin: {f}: Margin opens local files. Save the page first, then: margin FILE");
            all = false;
            continue;
        }
        match std::fs::canonicalize(f) {
            Ok(p) => { if !docs.contains(&p) { docs.push(p); } }
            Err(e) => { eprintln!("margin: {f}: {e}"); all = false; }
        }
    }
    if !files.is_empty() && docs.is_empty() { return Ok(false); }           // nothing to show: no server, no window
    let (port, token) = match running() {
        Some((p, t)) if outdated(p, &t) => { stop_server(Duration::from_secs(3)); start_server()? }
        Some(r) => r,
        None => start_server()?,
    };
    let print_only = std::env::var_os("MARGIN_NO_BROWSER").is_some();
    let known = get(port, &token, "/api/pages").and_then(|v| v["pages"].as_array().cloned());
    if known.is_none() { eprintln!("margin: the running server is an earlier version; its window opens as before. `margin stop` ends it, and the next `margin FILE` starts the current one."); }
    let base = format!("http://127.0.0.1:{port}{}?t={token}", if known.is_some() { shell::LAUNCH_PATH } else { "/" });
    let open_now: Vec<Value> = if print_only { vec![] } else { known.unwrap_or_default() };
    let mut pages = open_now.len();
    let mut window = |url: &str, what: &str| -> Result<(), String> {
        if print_only { say(format_args!("{url}")); return Ok(()); }
        if pages >= MAX_PAGES {
            eprintln!("margin: {what}: not opened. {MAX_PAGES} Margin windows are open, the most one browser can serve; close one first.");
            all = false;
            return Ok(());
        }
        pages += 1;
        shell::open_window(url, port)
    };
    if docs.is_empty() { window(&base, "start page")?; }
    // the native engine: margin-native, or the reason the web window opens instead (native.rs)
    let native_exe = match engine {
        native::Engine::Web => None,
        _ if print_only => None,
        e => match native::display().and_then(|_| native::find()) {
            Ok(exe) => Some(exe),
            Err(why) => { if e == native::Engine::Native { native::tell(&format!("{why}; opening the web window")); } None }
        },
    };
    for d in &docs {
        let path = d.to_string_lossy();
        if let Some(page) = open_now.iter().find(|p| p["path"].as_str() == Some(&*path)) {
            let title = format!("{} · Margin", page["title"].as_str().unwrap_or(""));
            let place = shell::hypr_windows().and_then(|ws| ws.into_iter().find(|w| w.own() && w.title == title)).map(|w| format!(" on workspace {}", w.workspace)).unwrap_or_default();
            say(format_args!("{path}: already open{place}"));
            continue;
        }
        if let Some(exe) = &native_exe {
            match native::open(exe, d, &util::dirs().state.join("native.log")) {
                Ok(()) => continue,
                Err(why) => native::tell(&format!("{path}: {why}; opening the web window")),
            }
        }
        window(&format!("{base}&doc={}", server::percent_encode(&path)), &path)?;
    }
    Ok(all)
}

/// status() - one screen on what is running: the check to make after a start.
fn status() {
    let run = running();
    match &run { Some((p, _)) => say(format_args!("running on 127.0.0.1:{p}")), None => say(format_args!("not running")) }
    if let Some((p, t)) = &run {
        match get(*p, t, "/api/pages").and_then(|v| v["pages"].as_array().map(Vec::len)) {
            Some(n) => say(format_args!("pages:    {n} connected")),
            None => say(format_args!("pages:    not known: the server is an earlier version; `margin stop`, then open again")),
        }
        if util::read_json(&server::state_file()).is_some_and(|v| v["build"].is_string() && v["build"] != util::build()) {
            say(format_args!("build:    the server is from another build; it is replaced once its windows are closed and a new one opens"));
        }
    }
    let expected = shell::expected_class();
    match &expected {
        Some(class) => {
            if shell::own_profile() {
                let dir = shell::profile_dir();
                say(format_args!("profile:  own, {}, {}", dir.display(), match shell::holder(&dir) { Some(pid) => format!("in use by browser pid {pid}"), None => "not in use".into() }));
            } else {
                say(format_args!("profile:  shared with your browser"));
            }
            say(format_args!("class:    {class} (expected on Wayland)"));
        }
        None => say(format_args!("browser:  no Chromium-based browser found; set \"browser\" in config.json")),
    }
    let Some(windows) = shell::hypr_windows() else { return };                // not Hyprland: nothing more to say
    let mine: Vec<_> = windows.iter().filter(|w| w.own()).collect();
    if mine.is_empty() { say(format_args!("windows:  none (Hyprland)")); }
    for w in mine {
        let differs = expected.as_ref().is_some_and(|e| *e != w.class);
        say(format_args!("window:   {}  {}x{}  workspace {}  \"{}\"{}", w.class, w.size.0, w.size.1, w.workspace, w.title, if differs { "  (class differs from the expected one)" } else { "" }));
    }
}

fn main() {
    util::exe_dir();                                                          // while the name still leads to this program
    let args: Vec<String> = std::env::args().skip(1).collect();
    let r: Result<bool, String> = match args.first().map(String::as_str) {
        Some("--version" | "-V") => { say(format_args!("margin {}", env!("CARGO_PKG_VERSION"))); Ok(true) }
        Some("--help" | "-h" | "help") => { say(format_args!("{}", HELP.trim_end())); Ok(true) }
        Some("--wm-class") => match shell::expected_class() { Some(c) => { say(format_args!("{c}")); Ok(true) } None => Err("no Chromium-based browser found".into()) },
        Some("serve") => {
            let port = args.iter().position(|a| a == "--port").and_then(|i| args.get(i + 1)).and_then(|p| p.parse().ok())
                .or_else(|| std::env::var("MARGIN_PORT").ok().and_then(|p| p.parse().ok()))
                .or_else(|| util::config()["port"].as_u64().map(|p| p as u16)).unwrap_or(DEFAULT_PORT);
            if let Some((p, _)) = running() { Err(format!("a server is already running on port {p}")) } else { server::run(port).map(|_| true) }
        }
        Some("stop") => { say(format_args!("{}", if stop_server(Duration::from_secs(3)) { "stopped" } else { "not running" })); Ok(true) }
        Some("status") => { status(); Ok(true) }
        Some("codebase") => connections::cli(&args[1..]),
        _ => {
            // Everything after "--" is a file name, whatever it starts with.
            let split = args.iter().position(|a| a == "--").unwrap_or(args.len());
            let mut flag = None;
            let mut opts: Vec<String> = vec![];
            for a in &args[..split] {
                match a.as_str() {
                    "--native" => flag = Some(native::Engine::Native),
                    "--web" => flag = Some(native::Engine::Web),
                    _ => opts.push(a.clone()),
                }
            }
            match opts.iter().find(|a| a.starts_with('-')) {
                Some(f) => Err(format!("unknown option {f}\n\n{HELP}")),
                None => launch(&opts.into_iter().chain(args.iter().skip(split + 1).cloned()).collect::<Vec<_>>(), flag),
            }
        }
    };
    match r {
        Ok(true) => {}
        Ok(false) => std::process::exit(1),
        Err(e) => { eprintln!("margin: {e}"); std::process::exit(1); }
    }
}
