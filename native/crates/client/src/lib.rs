//! margin-client - margin-native as a page of the Margin server.
//!
//! The window asks Claude through the server, as the web reader does. This module finds the
//! server the way the `margin` launcher does (src/main.rs): the state directory holds
//! server.json with {port, token, pid}; a server that answers GET /api/ping with that token is
//! used, else `margin serve` is started and waited for. Then, on a thread of its own:
//!
//!     POST /api/open {path}                 the document's id and its stored edits
//!     GET  /api/doc/:id/events              Server-Sent Events, read on a second thread
//!     POST /api/doc/:id/blocks              the passages, for Claude's look-ups
//!     POST /api/doc/:id/ask                 a question; the answer streams as events
//!     POST /api/doc/:id/stop                stop the answer being written
//!     POST /api/doc/:id/edits               store a finished edit
//!     PATCH /api/doc/:id/edits/:eid         {removed}, {pick}, {undone}
//!
//! Every request carries the session token in x-margin-token; nothing leaves 127.0.0.1. The
//! event stream also tells the server a page is open, so it does not stop while the window is.
//! When the stream ends (the server stopped or was replaced), the thread finds the server
//! again, opens the document again and hands its edits to the window, which keeps what it
//! has and adds or takes out the difference (margin-doc worker.rs EditCmd::Sync).
//!
//! What the thread hears goes out as Net on a channel of its own; the window reads it beside
//! the document thread's events. No gpui and no document here.
use futures::channel::mpsc::UnboundedSender;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

/// Net - what the window hears from the server.
#[derive(Debug)]
pub enum Net {
    /// The document is open in Margin: its id, the server's port, its stored edits.
    Opened { doc: String, port: u16, edits: Vec<Value> },
    /// No server, or it went away; the window reads on, and asking waits for it.
    Offline(String),
    /// One event of the document's stream.
    Event(Value),
    /// The answer to a question: {turn} or {turn, steered: true}.
    Asked { turn: String, answer: Value },
    /// A request failed: what, and why.
    Failed(String, String),
}

/// Req - what the window asks of the server.
pub enum Req {
    Ask { turn: String, body: Value },
    Stop,
    Blocks(Vec<Value>),
    Save(Value),
    Patch { id: String, fields: Value },
    Quit,
}

/// Server - a running Margin server.
#[derive(Clone, Debug)]
pub struct Server {
    pub port: u16,
    pub token: String,
}

/// state_dir() - Margin's state directory (src/util.rs dirs()): $MARGIN_STATE_DIR, else
/// $XDG_STATE_HOME/margin, else ~/.local/state/margin.
pub fn state_dir() -> Option<PathBuf> {
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    var("MARGIN_STATE_DIR").or_else(|| var("XDG_STATE_HOME").map(|d| d.join("margin"))).or_else(|| var("HOME").map(|h| h.join(".local/state/margin")))
}

impl Server {
    /// request() - one HTTP/1.1 request on its own connection. Return: (status, JSON body).
    pub fn request(&self, method: &str, path: &str, body: Option<&Value>, wait: Duration) -> Result<(u16, Value), String> {
        let mut s = TcpStream::connect_timeout(&([127, 0, 0, 1], self.port).into(), Duration::from_millis(800)).map_err(|e| format!("cannot reach Margin on port {}: {e}", self.port))?;
        s.set_read_timeout(Some(wait)).map_err(|e| e.to_string())?;
        s.set_write_timeout(Some(Duration::from_secs(5))).map_err(|e| e.to_string())?;
        let data = body.map(|b| b.to_string()).unwrap_or_default();
        let mut head = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nx-margin-token: {}\r\nConnection: close\r\n", self.port, self.token);
        if body.is_some() {
            head.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n", data.len()));
        }
        head.push_str("\r\n");
        // a failure to talk at all says "cannot reach": handle() keeps such a request for
        // the next server
        let lost = |e: String| format!("cannot reach Margin on port {}: {method} {path}: {e}", self.port);
        s.write_all(head.as_bytes()).and_then(|_| s.write_all(data.as_bytes())).map_err(|e| lost(e.to_string()))?;
        let mut out = Vec::new();
        s.read_to_end(&mut out).map_err(|e| lost(e.to_string()))?;
        let text = String::from_utf8_lossy(&out);
        let (head, body) = text.split_once("\r\n\r\n").ok_or_else(|| lost("no answer".into()))?;
        let status: u16 = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
        let v = serde_json::from_str(body).unwrap_or_else(|_| json!({ "error": body.trim() }));
        Ok((status, v))
    }

    /// call() - request() that wants a 200.
    pub fn call(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        match self.request(method, path, body, Duration::from_secs(15))? {
            (200, v) => Ok(v),
            (code, v) => Err(format!("{method} {path}: {code} {}", v["error"].as_str().or(v.as_str()).unwrap_or(""))),
        }
    }

    fn ping(&self) -> bool {
        self.request("GET", "/api/ping", None, Duration::from_millis(1500)).is_ok_and(|(c, v)| c == 200 && v["ok"] == true)
    }
}

/// running() - the recorded server, if it answers.
pub fn running() -> Option<Server> {
    let raw = std::fs::read_to_string(state_dir()?.join("server.json")).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let s = Server { port: v["port"].as_u64()? as u16, token: v["token"].as_str()?.to_string() };
    s.ping().then_some(s)
}

/// margin_bin() - the server's program: $MARGIN_BIN, else `margin` on the PATH.
fn margin_bin() -> PathBuf {
    std::env::var_os("MARGIN_BIN").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("margin"))
}

/// attach() - the running server, or one started now (`margin serve`, its output appended to
/// server.log in the state directory, in a session of its own so that it outlives this
/// window, as the launcher starts it).
pub fn attach(start: bool) -> Result<Server, String> {
    if let Some(s) = running() {
        return Ok(s);
    }
    if !start {
        return Err("no Margin server runs".into());
    }
    let dir = state_dir().ok_or("no state directory (HOME is not set)")?;
    let _ = std::fs::create_dir_all(&dir);
    let log = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("server.log")).map_err(|e| e.to_string())?;
    let mut cmd = std::process::Command::new(margin_bin());
    cmd.arg("serve").stdin(std::process::Stdio::null()).stdout(log.try_clone().map_err(|e| e.to_string())?).stderr(log);
    use std::os::unix::process::CommandExt;
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| format!("cannot start `{} serve`: {e}", margin_bin().display()))?;
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_secs(8) {
        if let Some(s) = running() {
            // reap it if it ends while this window is open; it runs on after the window
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Ok(s);
        }
        if let Ok(Some(st)) = child.try_wait() {
            return Err(format!("`margin serve` stopped ({st}); see {}", dir.join("server.log").display()));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Err(format!("the Margin server did not start; see {}", dir.join("server.log").display()))
}

/// Client - the window's end of the server thread.
pub struct Client {
    tx: Sender<Req>,
}

impl Client {
    pub fn send(&self, r: Req) {
        let _ = self.tx.send(r);
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.tx.send(Req::Quit);
    }
}

/// start() - open @path through the Margin server on a thread; what it hears goes to @out.
/// @spawn: start a server when none runs.
pub fn start(path: PathBuf, spawn: bool, out: UnboundedSender<Net>) -> Client {
    let (tx, rx) = channel();
    let _ = std::thread::Builder::new().name("margin-net".into()).spawn(move || run(path, spawn, rx, out));
    Client { tx }
}

struct Session {
    server: Server,
    doc: String,
    /// raised when the event stream ends
    stream_end: Receiver<()>,
}

fn send(out: &UnboundedSender<Net>, n: Net) {
    let _ = out.unbounded_send(n);
}

/// open() - find the server, open the document, subscribe to its events.
/// Return: the session and the document's stored edits.
fn open(path: &std::path::Path, spawn: bool, out: &UnboundedSender<Net>) -> Result<(Session, Vec<Value>), String> {
    let server = attach(spawn)?;
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let r = server.call("POST", "/api/open", Some(&json!({ "path": real.to_string_lossy() })))?;
    let doc = r["doc"]["id"].as_str().ok_or("Margin did not name the document")?.to_string();
    let edits = r["edits"].as_array().cloned().unwrap_or_default();
    let stream_end = subscribe(&server, &doc, out.clone())?;
    Ok((Session { server, doc, stream_end }, edits))
}

/// subscribe() - read the document's event stream on a thread. Return: a channel that
/// receives () when the stream ends.
fn subscribe(server: &Server, doc: &str, out: UnboundedSender<Net>) -> Result<Receiver<()>, String> {
    let mut s = TcpStream::connect_timeout(&([127, 0, 0, 1], server.port).into(), Duration::from_millis(800)).map_err(|e| e.to_string())?;
    write!(s, "GET /api/doc/{doc}/events HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nx-margin-token: {}\r\nAccept: text/event-stream\r\n\r\n", server.port, server.token).map_err(|e| e.to_string())?;
    // the server writes a beat every 20 s; 60 s of silence is a dead server
    s.set_read_timeout(Some(Duration::from_secs(60))).map_err(|e| e.to_string())?;
    let mut r = BufReader::new(s);
    let mut status = String::new();
    r.read_line(&mut status).map_err(|e| e.to_string())?;
    if !status.starts_with("HTTP/1.1 200") {
        return Err(format!("the event stream was refused: {}", status.trim()));
    }
    let (end_tx, end_rx) = channel();
    std::thread::Builder::new()
        .name("margin-events".into())
        .spawn(move || {
            let mut line = String::new();
            let mut data = String::new();
            let mut body = false;
            loop {
                line.clear();
                match r.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let l = line.trim_end_matches(['\r', '\n']);
                if !body {
                    body = l.is_empty();
                    continue;
                }
                if let Some(d) = l.strip_prefix("data:") {
                    data.push_str(d.strip_prefix(' ').unwrap_or(d));
                } else if l.is_empty() && !data.is_empty() {
                    if let Ok(v) = serde_json::from_str::<Value>(&data) {
                        if out.unbounded_send(Net::Event(v)).is_err() {
                            break;
                        }
                    }
                    data.clear();
                }
            }
            let _ = end_tx.send(());
        })
        .map_err(|e| e.to_string())?;
    Ok(end_rx)
}

fn run(path: PathBuf, spawn: bool, rx: Receiver<Req>, out: UnboundedSender<Net>) {
    let mut sess: Option<Session> = None;
    let mut retry = Instant::now();
    let mut said_offline = false;
    // requests that wait for the server: blocks and finished edits are kept, a question is not
    let mut held: Vec<Req> = vec![];
    loop {
        if sess.as_ref().is_some_and(|s| s.stream_end.try_recv().is_ok()) {
            sess = None;
            send(&out, Net::Offline("the Margin server went away; looking for it again".into()));
            said_offline = true;
            retry = Instant::now() + Duration::from_secs(1);
        }
        if sess.is_none() && Instant::now() >= retry {
            match open(&path, spawn, &out) {
                Ok((s, mut edits)) => {
                    // what waited for the server goes first (a removal, a choice of version),
                    // so that the list the window resynchronises with already has it
                    let waited = !held.is_empty();
                    let mut again = vec![];
                    for r in std::mem::take(&mut held) {
                        match handle(&s, r, &out) {
                            Flow::Quit => return,
                            Flow::Retry(r) => again.push(r),
                            Flow::Go => {}
                        }
                    }
                    held = again;
                    if waited {
                        if let Ok(v) = s.server.call("GET", &format!("/api/doc/{}/edits", s.doc), None) {
                            edits = v["edits"].as_array().cloned().unwrap_or(edits);
                        }
                    }
                    send(&out, Net::Opened { doc: s.doc.clone(), port: s.server.port, edits });
                    sess = Some(s);
                    said_offline = false;
                }
                Err(e) => {
                    if !said_offline {
                        send(&out, Net::Offline(e));
                        said_offline = true;
                    }
                    retry = Instant::now() + Duration::from_secs(3);
                }
            }
        }
        let r = match rx.recv_timeout(Duration::from_millis(500)) {
            Ok(r) => r,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => return,
        };
        match (&sess, r) {
            (_, Req::Quit) => return,
            (Some(s), r) => match handle(s, r, &out) {
                Flow::Quit => return,
                Flow::Retry(r) => {
                    // the server is gone: find it again, then send this
                    held.push(r);
                    sess = None;
                    send(&out, Net::Offline("the Margin server went away; looking for it again".into()));
                    said_offline = true;
                    retry = Instant::now() + Duration::from_secs(1);
                }
                Flow::Go => {}
            },
            (None, Req::Ask { turn, .. }) => send(&out, Net::Asked { turn, answer: json!({ "error": "Margin's server is not reachable; the question was not sent" }) }),
            (None, Req::Stop) => {}
            (None, r) => held.push(r),
        }
    }
}

/// Flow - what run() does after a request.
enum Flow {
    Go,
    Quit,
    /// The server could not be reached: keep the request for the next one.
    Retry(Req),
}

fn unreachable(e: &str) -> bool {
    e.starts_with("cannot reach")
}

/// handle() - one request.
fn handle(s: &Session, r: Req, out: &UnboundedSender<Net>) -> Flow {
    let doc = &s.doc;
    let fail = |what: &str, e: String| send(out, Net::Failed(what.into(), e));
    // what must reach Margin is kept when it cannot be sent now
    let keep = |r: &Req| matches!(r, Req::Blocks(_) | Req::Save(_) | Req::Patch { .. });
    if keep(&r) {
        let res = match &r {
            Req::Blocks(list) => s.server.call("POST", &format!("/api/doc/{doc}/blocks"), Some(&json!({ "blocks": list }))),
            Req::Save(edit) => s.server.call("POST", &format!("/api/doc/{doc}/edits"), Some(edit)),
            Req::Patch { id, fields } => s.server.call("PATCH", &format!("/api/doc/{doc}/edits/{}", path_segment(id)), Some(fields)),
            _ => unreachable!(),
        };
        return match res {
            Ok(_) => Flow::Go,
            Err(e) if unreachable(&e) => Flow::Retry(r),
            Err(e) => {
                fail(match r { Req::Blocks(_) => "blocks", Req::Save(_) => "save", _ => "patch" }, e);
                Flow::Go
            }
        };
    }
    match r {
        Req::Quit => return Flow::Quit,
        Req::Ask { turn, body } => match s.server.call("POST", &format!("/api/doc/{doc}/ask"), Some(&body)) {
            Ok(v) => send(out, Net::Asked { turn, answer: v }),
            Err(e) => send(out, Net::Asked { turn, answer: json!({ "error": e }) }),
        },
        Req::Stop => {
            if let Err(e) = s.server.call("POST", &format!("/api/doc/{doc}/stop"), Some(&json!({}))) {
                fail("stop", e);
            }
        }
        Req::Blocks(_) | Req::Save(_) | Req::Patch { .. } => {}
    }
    Flow::Go
}

/// path_segment() - @s percent-encoded for one segment of a path.
pub fn path_segment(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') { o.push(b as char) } else { o.push_str(&format!("%{b:02X}")) }
    }
    o
}

/// random_hex() - @n hex digits from the kernel's random source (ids of turns and edits).
pub fn random_hex(n: usize) -> String {
    let mut b = vec![0u8; n.div_ceil(2)];
    let ok = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut b)).is_ok();
    if !ok {
        let t = Instant::now().elapsed().as_nanos() ^ std::process::id() as u128;
        for (i, x) in b.iter_mut().enumerate() {
            *x = (t >> (i % 16 * 8)) as u8;
        }
    }
    b.iter().map(|x| format!("{x:02x}")).collect::<String>()[..n].to_string()
}

#[cfg(test)]
mod tests {
    #[test]
    fn segments_are_encoded() {
        assert_eq!(super::path_segment("e1a2"), "e1a2");
        assert_eq!(super::path_segment("a b/c"), "a%20b%2Fc");
        assert_eq!(super::random_hex(5).len(), 5);
    }
}
