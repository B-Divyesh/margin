//! margin - a document reader in which Claude writes explanations into the text.
//!
//!     margin [FILE]            open the reader, with FILE if given
//!     margin serve [--port N]  run the server in the foreground
//!     margin stop              stop the running server
//!     margin status            say whether a server is running
//!
//! One executable is both the server and the launcher. The launcher starts the server if none
//! is running, then opens a browser window on it.
mod assets;
mod claude;
mod gazerec;
mod http;
mod ops;
mod prompt;
mod pty;
mod server;
mod store;
mod util;
mod voice;
mod work;

use serde_json::Value;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const DEFAULT_PORT: u16 = 47821;
const HELP: &str = "margin - read a document; ask about what you are looking at; Claude writes the answer into the text.

USAGE
    margin [FILE]            open the reader, with FILE (.html, .md, .txt) if given
    margin serve [--port N]  run the server in the foreground
    margin stop              stop the running server
    margin status            say whether a server is running
    margin --version

FILES
    ~/.config/margin/config.json   settings (see README, section Configuration)
    ~/.local/share/margin/         Claude's edits, per document

ENVIRONMENT
    MARGIN_NO_BROWSER=1   print the address instead of opening a window
    MARGIN_PORT           port for `margin serve` (default 47821; 0 picks a free port)
";

/// running() - the recorded server, if it answers. Return: (port, token).
fn running() -> Option<(u16, String)> {
    let v = util::read_json(&server::state_file())?;
    let (port, token) = (v["port"].as_u64()? as u16, v["token"].as_str()?.to_string());
    let mut s = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(400)).ok()?;
    s.set_read_timeout(Some(Duration::from_millis(1500))).ok()?;
    write!(s, "GET /api/ping HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-margin-token: {token}\r\nConnection: close\r\n\r\n").ok()?;
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    (out.starts_with("HTTP/1.1 200") && out.contains("\"ok\":true")).then_some((port, token))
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

fn which(name: &str) -> Option<String> {
    if name.contains('/') { return Path::new(name).is_file().then(|| name.to_string()); }
    std::env::var("PATH").ok()?.split(':').map(|d| format!("{d}/{name}")).find(|p| Path::new(p).is_file())
}

/// open_window() - show @url in a chromeless browser window; fall back to the default browser.
fn open_window(url: &str) -> Result<(), String> {
    let configured = util::config()["browser"].as_str().unwrap_or("").to_string();
    let mut parts = configured.split_whitespace().map(String::from);
    let app = parts.next().and_then(|b| which(&b)).map(|b| (b, parts.collect::<Vec<_>>()))
        .or_else(|| ["brave", "brave-browser", "chromium", "google-chrome-stable", "google-chrome", "microsoft-edge-stable", "vivaldi-stable"].iter().find_map(|b| which(b)).map(|b| (b, vec![])));
    let mut cmd = match app {
        Some((bin, extra)) => { let mut c = Command::new(bin); c.args(extra).arg(format!("--app={url}")).arg("--class=margin"); c }
        None => { let mut c = Command::new(which("xdg-open").ok_or("no browser found; open the address yourself")?); c.arg(url); c }
    };
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    unsafe { cmd.pre_exec(|| { libc::setsid(); Ok(()) }); }
    cmd.spawn().map(|_| ()).map_err(|e| format!("cannot open a browser window: {e}"))
}

fn launch(file: Option<&str>) -> Result<(), String> {
    let doc = match file {
        Some(f) => Some(std::fs::canonicalize(f).map_err(|e| format!("{f}: {e}"))?),
        None => None,
    };
    let (port, token) = match running() { Some(r) => r, None => start_server()? };
    let mut url = format!("http://127.0.0.1:{port}/?t={token}");
    if let Some(d) = doc { url.push_str("&doc="); url.push_str(&server::percent_encode(&d.to_string_lossy())); }
    if std::env::var_os("MARGIN_NO_BROWSER").is_some() { println!("{url}"); return Ok(()); }
    open_window(&url)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let r: Result<(), String> = match args.first().map(String::as_str) {
        Some("--version" | "-V") => { println!("margin {}", env!("CARGO_PKG_VERSION")); Ok(()) }
        Some("--help" | "-h" | "help") => { print!("{HELP}"); Ok(()) }
        Some("serve") => {
            let port = args.iter().position(|a| a == "--port").and_then(|i| args.get(i + 1)).and_then(|p| p.parse().ok())
                .or_else(|| std::env::var("MARGIN_PORT").ok().and_then(|p| p.parse().ok()))
                .or_else(|| util::config()["port"].as_u64().map(|p| p as u16)).unwrap_or(DEFAULT_PORT);
            if let Some((p, _)) = running() { Err(format!("a server is already running on port {p}")) } else { server::run(port) }
        }
        Some("stop") => match util::read_json(&server::state_file()).and_then(|v: Value| v["pid"].as_i64()) {
            Some(pid) if running().is_some() => { unsafe { libc::kill(pid as i32, libc::SIGTERM); } println!("stopped"); Ok(()) }
            _ => { println!("not running"); Ok(()) }
        },
        Some("status") => { match running() { Some((p, _)) => println!("running on 127.0.0.1:{p}"), None => println!("not running") } Ok(()) }
        Some(f) if f.starts_with('-') => Err(format!("unknown option {f}\n\n{HELP}")),
        Some(f) => launch(Some(f)),
        None => launch(None),
    };
    if let Err(e) = r { eprintln!("margin: {e}"); std::process::exit(1); }
}
