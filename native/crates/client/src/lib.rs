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
//! Every request carries the session token in x-margin-token and a Content-Length (the server
//! refuses Transfer-Encoding, src/http.rs); nothing leaves 127.0.0.1. Requests share one
//! keep-alive connection (Link), opened again only when the server has closed it. The event
//! stream (?client=native, so the server counts the window as a native page) also tells the
//! server a page is open, so it does not stop while the window is.
//!
//! Neither thread polls: the request thread blocks on its channel while the stream is up,
//! and the stream thread blocks on the socket, which the server's beat wakes every 20 s
//! (native-plan M1, acceptance 11). The end of the stream arrives on the request channel.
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
    /// The document is open in Margin: its id, its title as the server gives it, the
    /// server's port, its stored edits.
    Opened { doc: String, title: String, port: u16, edits: Vec<Value> },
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
    /// request() - one HTTP/1.1 request on a connection of its own, closed after the answer.
    /// Return: (status, JSON body).
    pub fn request(&self, method: &str, path: &str, body: Option<&Value>, wait: Duration) -> Result<(u16, Value), String> {
        let mut link = Link::new(self.clone());
        link.keep = false;
        link.request(method, path, body, wait)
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

/// CONNECTIONS - connections a Link opened in this process (the trace reports it).
pub static CONNECTIONS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Link - requests to one server over one keep-alive connection.
///
/// A request is written with Content-Length (0 without a body) and its answer read to its
/// Content-Length; an answer without one is read to the end of the connection, which is then
/// dropped. A connection the server has closed (its idle limit is 75 s, src/http.rs) is
/// noticed before it is used (poll), or by an answer of no bytes at all, and the request is
/// sent once more on a new one: the server reads nothing from a connection it closes idle,
/// so nothing is done twice.
pub struct Link {
    pub server: Server,
    conn: Option<BufReader<TcpStream>>,
    /// keep the connection after an answer (false: Connection: close)
    keep: bool,
}

impl Link {
    pub fn new(server: Server) -> Link {
        Link { server, conn: None, keep: true }
    }

    /// stale() - has the server closed @s, or sent something nobody asked for?
    fn stale(s: &TcpStream) -> bool {
        use std::os::fd::AsRawFd;
        let mut p = libc::pollfd { fd: s.as_raw_fd(), events: libc::POLLIN | libc::POLLRDHUP, revents: 0 };
        // readable before a request: the end of the connection, or bytes that belong to no answer
        unsafe { libc::poll(&mut p, 1, 0) != 0 }
    }

    fn connect(&self) -> Result<BufReader<TcpStream>, String> {
        let s = TcpStream::connect_timeout(&([127, 0, 0, 1], self.server.port).into(), Duration::from_millis(800)).map_err(|e| format!("cannot reach Margin on port {}: {e}", self.server.port))?;
        let _ = s.set_nodelay(true);
        CONNECTIONS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Ok(BufReader::with_capacity(16 * 1024, s))
    }

    /// request() - @method @path with @body as JSON; @wait: the longest wait for the answer.
    /// Return: (status, JSON body). An error that starts with "cannot reach" means the server
    /// could not be talked to at all (handle() keeps such a request for the next server).
    pub fn request(&mut self, method: &str, path: &str, body: Option<&Value>, wait: Duration) -> Result<(u16, Value), String> {
        let lost = |e: &str| format!("cannot reach Margin on port {}: {method} {path}: {e}", self.server.port);
        let data = body.map(|b| b.to_string()).unwrap_or_default();
        let mut head = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nx-margin-token: {}\r\nContent-Length: {}\r\n", self.server.port, self.server.token, data.len());
        if body.is_some() {
            head.push_str("Content-Type: application/json\r\n");
        }
        if !self.keep {
            head.push_str("Connection: close\r\n");
        }
        head.push_str("\r\n");
        head.push_str(&data);
        for attempt in 0..2 {
            let reused = match self.conn.take() {
                Some(c) if !Self::stale(c.get_ref()) => Some(c),
                _ => None,
            };
            let fresh = reused.is_none();
            let mut c = match reused {
                Some(c) => c,
                None => self.connect()?,
            };
            c.get_ref().set_read_timeout(Some(wait)).map_err(|e| e.to_string())?;
            c.get_ref().set_write_timeout(Some(Duration::from_secs(5))).map_err(|e| e.to_string())?;
            if let Err(e) = c.get_mut().write_all(head.as_bytes()) {
                if fresh || attempt == 1 {
                    return Err(lost(&e.to_string()));
                }
                continue;
            }
            match read_answer(&mut c) {
                Ok((status, body, keep)) => {
                    if keep && self.keep {
                        self.conn = Some(c);
                    }
                    let text = String::from_utf8_lossy(&body);
                    let v = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "error": text.trim() }));
                    return Ok((status, v));
                }
                // a reused connection that ends before a byte of the answer: closed while idle
                Err(None) if !fresh && attempt == 0 => continue,
                Err(e) => return Err(lost(&e.unwrap_or_else(|| "no answer".into()))),
            }
        }
        Err(lost("no answer"))
    }

    /// call() - request() that wants a 200.
    pub fn call(&mut self, method: &str, path: &str, body: Option<&Value>) -> Result<Value, String> {
        match self.request(method, path, body, Duration::from_secs(15))? {
            (200, v) => Ok(v),
            (code, v) => Err(format!("{method} {path}: {code} {}", v["error"].as_str().or(v.as_str()).unwrap_or(""))),
        }
    }
}

/// read_answer() - one HTTP/1.1 answer from @r. Return: (status, body, whether the connection
/// may carry another request); Err(None) when the connection ended before the first byte.
fn read_answer(r: &mut BufReader<TcpStream>) -> Result<(u16, Vec<u8>, bool), Option<String>> {
    let mut line = String::new();
    match r.read_line(&mut line) {
        Ok(0) => return Err(None),
        Ok(_) => {}
        Err(e) => return Err(Some(e.to_string())),
    }
    let status: u16 = line.split_whitespace().nth(1).and_then(|c| c.parse().ok()).ok_or_else(|| Some(format!("not an HTTP answer: {}", line.trim())))?;
    let (mut len, mut close) = (None::<usize>, line.starts_with("HTTP/1.0"));
    loop {
        line.clear();
        match r.read_line(&mut line) {
            Ok(0) => return Err(Some("the answer ended in its header".into())),
            Ok(_) => {}
            Err(e) => return Err(Some(e.to_string())),
        }
        let l = line.trim_end();
        if l.is_empty() {
            break;
        }
        if let Some((k, v)) = l.split_once(':') {
            let (k, v) = (k.trim().to_ascii_lowercase(), v.trim());
            if k == "content-length" {
                len = v.parse().ok();
            } else if k == "connection" && v.eq_ignore_ascii_case("close") {
                close = true;
            } else if k == "transfer-encoding" {
                return Err(Some("the answer is chunked; Margin's server never sends that".into()));
            }
        }
    }
    let mut body = vec![];
    match len {
        Some(n) => {
            body.resize(n, 0);
            r.read_exact(&mut body).map_err(|e| Some(e.to_string()))?;
        }
        // no length: the body is the rest of the connection
        None => {
            r.read_to_end(&mut body).map_err(|e| Some(e.to_string()))?;
            close = true;
        }
    }
    Ok((status, body, !close))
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

/// Msg - what the request thread receives: a request of the window, or the end of an event
/// stream (its number: a stream that ended before the session was replaced is ignored).
enum Msg {
    Req(Req),
    StreamEnded(u64),
}

/// Client - the window's end of the server thread.
pub struct Client {
    tx: Sender<Msg>,
}

impl Client {
    pub fn send(&self, r: Req) {
        let _ = self.tx.send(Msg::Req(r));
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.tx.send(Msg::Req(Req::Quit));
    }
}

/// start() - open @path through the Margin server on a thread; what it hears goes to @out.
/// @spawn: start a server when none runs.
pub fn start(path: PathBuf, spawn: bool, out: UnboundedSender<Net>) -> Client {
    let (tx, rx) = channel();
    let tx2 = tx.clone();
    let _ = std::thread::Builder::new().name("margin-net".into()).spawn(move || run(path, spawn, rx, tx2, out));
    Client { tx }
}

struct Session {
    link: Link,
    doc: String,
    /// the number of its event stream
    stream: u64,
}

fn send(out: &UnboundedSender<Net>, n: Net) {
    let _ = out.unbounded_send(n);
}

/// open() - find the server, open the document, subscribe to its events.
/// @stream: the number the event stream's end is reported with.
/// Return: the session, the document's title and its stored edits.
fn open(path: &std::path::Path, spawn: bool, stream: u64, ended: &Sender<Msg>, out: &UnboundedSender<Net>) -> Result<(Session, String, Vec<Value>), String> {
    let mut link = Link::new(attach(spawn)?);
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let r = link.call("POST", "/api/open", Some(&json!({ "path": real.to_string_lossy() })))?;
    let doc = r["doc"]["id"].as_str().ok_or("Margin did not name the document")?.to_string();
    let title = r["doc"]["title"].as_str().unwrap_or("").to_string();
    let edits = r["edits"].as_array().cloned().unwrap_or_default();
    subscribe(&link.server, &doc, stream, ended.clone(), out.clone())?;
    Ok((Session { link, doc, stream }, title, edits))
}

/// subscribe() - read the document's event stream on a thread; Msg::StreamEnded(@stream) goes
/// to @ended when it ends.
///
/// The thread blocks on the socket: it wakes for an event and for the server's beat (every
/// 20 s), and nothing else. 60 s without a byte is a dead server.
fn subscribe(server: &Server, doc: &str, stream: u64, ended: Sender<Msg>, out: UnboundedSender<Net>) -> Result<(), String> {
    let mut s = TcpStream::connect_timeout(&([127, 0, 0, 1], server.port).into(), Duration::from_millis(800)).map_err(|e| e.to_string())?;
    write!(s, "GET /api/doc/{}/events?client=native HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nx-margin-token: {}\r\nAccept: text/event-stream\r\nContent-Length: 0\r\n\r\n", path_segment(doc), server.port, server.token).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(60))).map_err(|e| e.to_string())?;
    let mut r = BufReader::new(s);
    let mut status = String::new();
    r.read_line(&mut status).map_err(|e| e.to_string())?;
    if !status.starts_with("HTTP/1.1 200") {
        return Err(format!("the event stream was refused: {}", status.trim()));
    }
    std::thread::Builder::new()
        .name("margin-events".into())
        .spawn(move || {
            let mut line = String::new();
            let mut data = String::new();
            let mut body = false;
            loop {
                line.clear();
                // the body is read to the end of the connection: the stream has no length
                match r.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let l = line.trim_end_matches(['\r', '\n']);
                if !body {
                    body = l.is_empty();
                    continue;
                }
                // fields other than data (event:, id:, retry:, comments such as the beat) are
                // not used by Margin's server; they are skipped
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
            let _ = ended.send(Msg::StreamEnded(stream));
        })
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn run(path: PathBuf, spawn: bool, rx: Receiver<Msg>, ended: Sender<Msg>, out: UnboundedSender<Net>) {
    let mut sess: Option<Session> = None;
    let mut retry = Instant::now();
    let mut said_offline = false;
    let mut streams = 0u64;
    // requests that wait for the server: blocks and finished edits are kept, a question is not
    let mut held: Vec<Req> = vec![];
    loop {
        if sess.is_none() && Instant::now() >= retry {
            streams += 1;
            match open(&path, spawn, streams, &ended, &out) {
                Ok((mut s, title, mut edits)) => {
                    // what waited for the server goes first (a removal, a choice of version),
                    // so that the list the window resynchronises with already has it
                    let waited = !held.is_empty();
                    let mut again = vec![];
                    for r in std::mem::take(&mut held) {
                        match handle(&mut s, r, &out) {
                            Flow::Quit => return,
                            Flow::Retry(r) => again.push(r),
                            Flow::Go => {}
                        }
                    }
                    held = again;
                    if waited {
                        let path = format!("/api/doc/{}/edits", path_segment(&s.doc));
                        if let Ok(v) = s.link.call("GET", &path, None) {
                            edits = v["edits"].as_array().cloned().unwrap_or(edits);
                        }
                    }
                    send(&out, Net::Opened { doc: s.doc.clone(), title, port: s.link.server.port, edits });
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
        // connected: wait for the window or the stream's end, as long as it takes; not
        // connected: until the next try
        let m = match &sess {
            Some(_) => match rx.recv() {
                Ok(m) => m,
                Err(_) => return,
            },
            None => match rx.recv_timeout(retry.saturating_duration_since(Instant::now())) {
                Ok(m) => m,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => return,
            },
        };
        let r = match m {
            Msg::StreamEnded(n) => {
                if sess.as_ref().is_some_and(|s| s.stream == n) {
                    sess = None;
                    send(&out, Net::Offline("the Margin server went away; looking for it again".into()));
                    said_offline = true;
                    retry = Instant::now() + Duration::from_secs(1);
                }
                continue;
            }
            Msg::Req(r) => r,
        };
        match (&mut sess, r) {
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
fn handle(s: &mut Session, r: Req, out: &UnboundedSender<Net>) -> Flow {
    let doc = path_segment(&s.doc);
    let fail = |what: &str, e: String| send(out, Net::Failed(what.into(), e));
    // what must reach Margin is kept when it cannot be sent now
    let keep = |r: &Req| matches!(r, Req::Blocks(_) | Req::Save(_) | Req::Patch { .. });
    if keep(&r) {
        let res = match &r {
            Req::Blocks(list) => s.link.call("POST", &format!("/api/doc/{doc}/blocks"), Some(&json!({ "blocks": list }))),
            Req::Save(edit) => s.link.call("POST", &format!("/api/doc/{doc}/edits"), Some(edit)),
            Req::Patch { id, fields } => s.link.call("PATCH", &format!("/api/doc/{doc}/edits/{}", path_segment(id)), Some(fields)),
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
        Req::Ask { turn, body } => match s.link.call("POST", &format!("/api/doc/{doc}/ask"), Some(&body)) {
            Ok(v) => send(out, Net::Asked { turn, answer: v }),
            Err(e) => send(out, Net::Asked { turn, answer: json!({ "error": e }) }),
        },
        Req::Stop => {
            if let Err(e) = s.link.call("POST", &format!("/api/doc/{doc}/stop"), Some(&json!({}))) {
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
    use super::*;
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// a server of the kind src/http.rs is: keep-alive, answers with Content-Length, closes a
    /// connection idle for @idle; it counts the connections it accepted and the requests
    /// without a Content-Length
    fn server(idle: Duration) -> (u16, Arc<AtomicUsize>, Arc<AtomicUsize>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let (accepted, no_length) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (a, nl) = (accepted.clone(), no_length.clone());
        std::thread::spawn(move || {
            for s in l.incoming() {
                let Ok(s) = s else { continue };
                a.fetch_add(1, Ordering::SeqCst);
                let nl = nl.clone();
                std::thread::spawn(move || {
                    s.set_read_timeout(Some(idle)).unwrap();
                    let mut r = BufReader::new(s.try_clone().unwrap());
                    let mut w = s;
                    loop {
                        let mut line = String::new();
                        if r.read_line(&mut line).unwrap_or(0) == 0 {
                            return;
                        }
                        let path = line.split_whitespace().nth(1).unwrap_or("").to_string();
                        let (mut len, mut close) = (None, false);
                        loop {
                            let mut h = String::new();
                            if r.read_line(&mut h).unwrap_or(0) == 0 {
                                return;
                            }
                            let h = h.trim_end().to_ascii_lowercase();
                            if h.is_empty() {
                                break;
                            }
                            if let Some(v) = h.strip_prefix("content-length:") {
                                len = v.trim().parse::<usize>().ok();
                            }
                            close |= h == "connection: close";
                        }
                        if len.is_none() {
                            nl.fetch_add(1, Ordering::SeqCst);
                        }
                        let mut body = vec![0; len.unwrap_or(0)];
                        r.read_exact(&mut body).unwrap();
                        if path == "/stream" {
                            let _ = w.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"streamed\":true}");
                            return;
                        }
                        let out = format!("{{\"path\":\"{path}\",\"n\":{}}}", body.len());
                        let _ = write!(w, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: {}\r\n\r\n{out}", out.len(), if close { "close" } else { "keep-alive" });
                        if close {
                            return;
                        }
                    }
                });
            }
        });
        (port, accepted, no_length)
    }

    #[test]
    fn requests_share_one_connection() {
        let (port, accepted, no_length) = server(Duration::from_secs(30));
        let mut link = Link::new(Server { port, token: "t".into() });
        for i in 0..5 {
            let v = link.call("POST", &format!("/r{i}"), Some(&json!({ "i": i }))).unwrap();
            assert_eq!(v["path"], format!("/r{i}"));
        }
        assert_eq!(link.call("GET", "/g", None).unwrap()["n"], 0);
        assert_eq!(accepted.load(Ordering::SeqCst), 1, "six requests, one connection");
        assert_eq!(no_length.load(Ordering::SeqCst), 0, "every request carries Content-Length");
    }

    #[test]
    fn a_connection_closed_while_idle_is_replaced() {
        let (port, accepted, _) = server(Duration::from_millis(300));
        let mut link = Link::new(Server { port, token: "t".into() });
        link.call("GET", "/a", None).unwrap();
        std::thread::sleep(Duration::from_millis(700));
        // the server closed it meanwhile: the request goes out on a new one, once
        assert_eq!(link.call("POST", "/b", Some(&json!({}))).unwrap()["path"], "/b");
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
        link.call("GET", "/c", None).unwrap();
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_body_without_length_is_read_to_the_end() {
        let (port, accepted, _) = server(Duration::from_secs(30));
        let mut link = Link::new(Server { port, token: "t".into() });
        assert_eq!(link.call("GET", "/stream", None).unwrap()["streamed"], true);
        // that connection is gone; the next request opens another
        link.call("GET", "/a", None).unwrap();
        assert_eq!(accepted.load(Ordering::SeqCst), 2);
        // Server::request: a connection of its own, closed after the answer
        let s = Server { port, token: "t".into() };
        assert_eq!(s.request("GET", "/once", None, Duration::from_secs(2)).unwrap().0, 200);
        assert_eq!(accepted.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn segments_are_encoded() {
        assert_eq!(super::path_segment("e1a2"), "e1a2");
        assert_eq!(super::path_segment("a b/c"), "a%20b%2Fc");
        assert_eq!(super::random_hex(5).len(), 5);
    }
}
