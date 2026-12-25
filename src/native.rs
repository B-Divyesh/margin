//! native.rs - the native window: choosing the engine, finding margin-native, starting it.
//!
//! `margin FILE` opens a web window (src/shell.rs) unless the native engine is chosen
//! (native-plan 2.1):
//!
//!     engine := --native | --web | MARGIN_ENGINE | config window.engine     (default web)
//!     auto   := native, unless no display is reachable or margin-native is not found
//!     native := spawn margin-native FILE (setsid, MARGIN_READY_FD), wait for the ready byte
//!
//! The web window opens instead, and the launcher says why, when there is no display, when
//! margin-native is not found, when it exits before it is ready, and when no ready byte comes
//! within READY_WAIT. With no terminal on standard error the reason goes to notify-send.
//!
//!     launcher                                  margin-native FILE
//!     pipe2(r, w), w kept open across exec ──►  takes MARGIN_READY_FD, first frame painted
//!     poll(r): "R" ─ ready, the launcher ends   ──── "R" ────
//!              EOF ─ it exited: the web window
//!              3 s ─ "waiting for the native window"
//!             20 s ─ killed, the web window
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// READY_WAIT - how long the launcher waits for the ready byte before the web window opens.
const READY_WAIT: Duration = Duration::from_secs(20);
/// WAITING_NOTE - when the launcher says it is still waiting.
const WAITING_NOTE: Duration = Duration::from_secs(3);

/// Engine - the kind of window a document opens in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Engine { Web, Native, Auto }

impl Engine {
    fn parse(s: &str) -> Option<Engine> {
        match s.trim().to_ascii_lowercase().as_str() { "web" => Some(Engine::Web), "native" => Some(Engine::Native), "auto" => Some(Engine::Auto), _ => None }
    }
}

/// engine() - the engine asked for: @flag (--native or --web) first, then MARGIN_ENGINE,
/// then config window.engine. Return: Web when none names one; an unknown name is an error.
pub fn engine(flag: Option<Engine>) -> Result<Engine, String> {
    if let Some(e) = flag { return Ok(e); }
    if let Some(v) = std::env::var("MARGIN_ENGINE").ok().filter(|v| !v.is_empty()) {
        return Engine::parse(&v).ok_or_else(|| format!("MARGIN_ENGINE={v}: expected auto, native or web"));
    }
    match crate::util::config()["window"]["engine"].as_str() {
        None | Some("") => Ok(Engine::Web),
        Some(v) => Engine::parse(v).ok_or_else(|| format!("config window.engine \"{v}\": expected auto, native or web")),
    }
}

/// display() - is there a display server to open a native window on? The same question as
/// margin-native's own (native/crates/shell/src/display.rs). Return: why not.
pub fn display() -> Result<(), String> {
    use std::os::unix::fs::FileTypeExt;
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty());
    if let Some(name) = var("WAYLAND_DISPLAY") {
        let p = PathBuf::from(&name);
        let sock = if p.is_absolute() { Some(p) } else { var("XDG_RUNTIME_DIR").map(|d| PathBuf::from(d).join(p)) };
        if sock.is_some_and(|s| std::fs::metadata(s).is_ok_and(|m| m.file_type().is_socket())) { return Ok(()); }
    }
    if let Some(d) = var("DISPLAY").and_then(|d| d.into_string().ok()) {
        let n = d.strip_prefix("unix").unwrap_or(&d).strip_prefix(':').map(|r| r.split('.').next().unwrap_or("").to_string());
        match n {
            Some(n) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => { if Path::new(&format!("/tmp/.X11-unix/X{n}")).exists() { return Ok(()); } }
            Some(_) => {}
            None => return Ok(()),                                            // a remote X server: taken on trust
        }
    }
    Err("no display to open a native window on (neither a Wayland socket nor an X server)".into())
}

/// executable() - is @p a file this user may run?
fn executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// find() - margin-native: $MARGIN_NATIVE, beside this executable, the workspace's
/// native/target/release (this executable in target/release), then PATH.
/// Return: why it was not found.
pub fn find() -> Result<PathBuf, String> {
    if let Some(p) = std::env::var_os("MARGIN_NATIVE").filter(|v| !v.is_empty()).map(PathBuf::from) {
        return if executable(&p) { Ok(p) } else { Err(format!("MARGIN_NATIVE={} is not an executable file", p.display())) };
    }
    let mut look: Vec<PathBuf> = vec![];
    if let Some(d) = crate::util::exe_dir() {
        look.push(d.join("margin-native"));
        if let Some(root) = d.parent().and_then(Path::parent) { look.push(root.join("native/target/release/margin-native")); }
    }
    if let Some(path) = std::env::var_os("PATH") { look.extend(std::env::split_paths(&path).map(|d| d.join("margin-native"))); }
    look.into_iter().find(|p| executable(p)).ok_or_else(|| "margin-native was not found (MARGIN_NATIVE, beside margin, native/target/release, PATH)".into())
}

/// log_tail() - the last line written to @log after byte @from: what margin-native said
/// before it ended.
fn log_tail(log: &Path, from: u64) -> String {
    let text = std::fs::read(log).ok().map(|b| String::from_utf8_lossy(b.get(from as usize..).unwrap_or_default()).into_owned()).unwrap_or_default();
    text.lines().rev().find(|l| !l.trim().is_empty()).map(|l| format!(": {}", l.trim())).unwrap_or_default()
}

/// open() - start margin-native on @doc and wait until its window is ready.
/// @exe: margin-native (find()).
/// @log_path: where what it prints goes (native.log in the state directory).
///
/// It runs in a session of its own, so it outlives the terminal. Return: Ok once the ready byte arrived or it ended with
/// status 0 (it had nothing to show); Err with the reason when the web window should open.
pub fn open(exe: &Path, doc: &Path, log_path: &Path) -> Result<(), String> {
    let log = std::fs::OpenOptions::new().create(true).append(true).open(log_path).map_err(|e| format!("{}: {e}", log_path.display()))?;
    let from = log.metadata().map(|m| m.len()).unwrap_or(0);
    let mut fds = [0; 2];
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } != 0 { return Err(format!("pipe: {}", std::io::Error::last_os_error())); }
    let (r, w) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
    let wfd = w.as_raw_fd();
    let mut cmd = Command::new(exe);
    cmd.arg(doc).env("MARGIN_READY_FD", wfd.to_string()).stdin(Stdio::null())
        .stdout(log.try_clone().map_err(|e| e.to_string())?).stderr(log);
    // In the child only: a session of its own, and the write end kept across exec. The read
    // end stays close-on-exec, so margin-native never holds it.
    unsafe {
        cmd.pre_exec(move || {
            libc::setsid();
            if libc::fcntl(wfd, libc::F_SETFD, 0) != 0 { return Err(std::io::Error::last_os_error()); }
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| format!("cannot start {}: {e}", exe.display()))?;
    drop(w);                                                                  // EOF on r once the child has gone
    let t0 = Instant::now();
    let mut noted = false;
    loop {
        let mut p = libc::pollfd { fd: r.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        let n = unsafe { libc::poll(&mut p, 1, 100) };
        if n > 0 {
            let mut b = [0u8; 1];
            let got = unsafe { libc::read(r.as_raw_fd(), b.as_mut_ptr().cast(), 1) };
            if got == 1 { return Ok(()); }
            if got == 0 {
                // the pipe closed without the byte: margin-native ended (or closed it)
                let st = wait_briefly(&mut child, Duration::from_millis(500));
                return match st {
                    Some(s) if s.success() => Ok(()),
                    Some(s) => Err(format!("margin-native ended before its window was ready ({s}){}", log_tail(log_path, from))),
                    None => { let _ = child.kill(); let _ = child.wait(); Err(format!("margin-native closed its ready pipe without a window{}", log_tail(log_path, from))) }
                };
            }
        }
        let waited = t0.elapsed();
        if waited >= WAITING_NOTE && !noted {
            noted = true;
            eprintln!("margin: {}: waiting for the native window", doc.display());
        }
        if waited >= READY_WAIT {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("margin-native was not ready after {} s; it was stopped", READY_WAIT.as_secs()));
        }
    }
}

/// wait_briefly() - the exit status of @child if it ends within @t.
fn wait_briefly(child: &mut std::process::Child, t: Duration) -> Option<std::process::ExitStatus> {
    let t0 = Instant::now();
    loop {
        if let Ok(Some(s)) = child.try_wait() { return Some(s); }
        if t0.elapsed() >= t { return None; }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// tell() - say @msg on standard error, and with no terminal there (a file manager or an
/// application launcher started margin) as a desktop notification too. Nothing happens if
/// notify-send is missing.
pub fn tell(msg: &str) {
    use std::io::IsTerminal;
    eprintln!("margin: {msg}");
    if std::io::stderr().is_terminal() { return; }
    let _ = Command::new("notify-send").args(["-a", "Margin", "Margin", msg])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map(|mut c| { let _ = c.wait(); });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_names() {
        assert_eq!(Engine::parse("Native"), Some(Engine::Native));
        assert_eq!(Engine::parse(" web "), Some(Engine::Web));
        assert_eq!(Engine::parse("auto"), Some(Engine::Auto));
        assert_eq!(Engine::parse("gpu"), None);
        assert_eq!(engine(Some(Engine::Native)), Ok(Engine::Native));
    }

    #[test]
    fn a_ready_byte_a_failure_and_a_quiet_exit() {
        let dir = std::env::temp_dir().join(format!("margin-native-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("native.log");
        let script = |name: &str, body: &str| {
            let p = dir.join(name);
            std::fs::write(&p, format!("#!/bin/bash\n{body}\n")).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        let doc = Path::new("/nonexistent/doc.html");
        // the byte, then it runs on: ready
        let ok = script("ok", "printf R >&\"$MARGIN_READY_FD\"; exec {MARGIN_READY_FD}>&-; sleep 0.3");
        assert_eq!(open(&ok, doc, &log), Ok(()));
        // it says why and exits 1 before the byte: the reason carries its last line
        let bad = script("bad", "echo 'no GPU for a window' >&2; exit 1");
        let e = open(&bad, doc, &log).unwrap_err();
        assert!(e.contains("ended before its window was ready") && e.ends_with("no GPU for a window"), "{e}");
        // exit 0 without the byte: nothing to show, no fallback
        let quiet = script("quiet", "exit 0");
        assert_eq!(open(&quiet, doc, &log), Ok(()));
        // MARGIN_NATIVE=/bin/false: it fails at once
        assert!(open(Path::new("/bin/false"), doc, &log).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
