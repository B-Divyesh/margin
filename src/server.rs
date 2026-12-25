//! server.rs - the Margin server: routes, access control and the event stream.
//!
//! A single-user HTTP server bound to 127.0.0.1. It serves the reader, the documents, and a
//! small JSON API. Live output (Claude's edits, terminal output) goes to the browser over one
//! Server-Sent Events stream per page. The same stream tells the server that the page exists:
//! when no page has been connected for a while, the server stops (see Pages and run()).
//!
//! Access control. The server can read files and run a shell for its owner, so every request
//! must carry the session token:
//!   - the launcher opens  http://127.0.0.1:PORT/margin?t=TOKEN...  which sets an HttpOnly cookie;
//!   - every later request must send that cookie (or the x-margin-token header);
//!   - the Host header must name this server (stops DNS rebinding);
//!   - writes with an Origin header must come from this origin (stops cross-site requests).
use crate::claude::{self, Session, TurnOpts};
use crate::http::{Body, Request, Response};
use crate::util::{config, ct_eq, dirs, inside, now_ms, random_hex, read_json, write_atomic};
use crate::{assets, prompt, shell, store, voice, work};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A document shares this origin with the API, so its own scripts must never run. This policy
/// forbids every script, plugin, frame and form in anything served from /docfile/. The
/// reader's code still reaches into the page from outside, which the policy does not restrict.
const DOC_CSP: &str = "script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'";
/// The reader itself runs only its own files.
const APP_CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";

// ------------------------------------------------------------------------------------ events

/// Hub - fans events out to the pages that have a document open. A page on the start page is
/// subscribed under the empty name, which no document has.
#[derive(Default)]
pub struct Hub {
    subs: Mutex<HashMap<String, Vec<(u64, Sender<Arc<str>>)>>>,
    next: AtomicU64,
}

impl Hub {
    /// push() - send an event to every page that has the document open.
    pub fn push(&self, doc: &str, event: &Value) {
        let mut subs = self.subs.lock().unwrap();
        let Some(list) = subs.get_mut(doc) else { return };
        let frame: Arc<str> = format!("data: {event}\n\n").into();
        list.retain(|(_, tx)| tx.send(frame.clone()).is_ok());
    }
    /// subscribe() - Return: (id, a sender into the same queue, the queue). An empty frame sent
    /// through the sender ends the stream; push() never sends one.
    fn subscribe(&self, doc: &str) -> (u64, Sender<Arc<str>>, Receiver<Arc<str>>) {
        let (tx, rx) = mpsc::channel();
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.subs.lock().unwrap().entry(doc.to_string()).or_default().push((id, tx.clone()));
        (id, tx, rx)
    }
    fn unsubscribe(&self, doc: &str, id: u64) {
        if let Some(list) = self.subs.lock().unwrap().get_mut(doc) { list.retain(|(i, _)| *i != id); }
    }
}

// ------------------------------------------------------------------------------------ pages

/// Pages - the pages connected now. Every page holds exactly one event stream, the start page
/// included; the stream's end is how the server learns that a window closed.
pub struct Pages {
    /// Stream number -> id of the document the page shows ("" on the start page).
    open: HashMap<u64, String>,
    next: u64,
    /// When the last page left, or the server started, or the launcher last asked for it.
    idle_from: Instant,
}

impl Default for Pages {
    fn default() -> Self { Pages { open: HashMap::new(), next: 0, idle_from: Instant::now() } }
}

impl Pages {
    fn enter(&mut self, doc: &str) -> u64 {
        self.next += 1;
        self.open.insert(self.next, doc.to_string());
        self.next
    }
    fn leave(&mut self, id: u64) {
        self.open.remove(&id);
        if self.open.is_empty() { self.idle_from = Instant::now(); }
    }
    /// has() - true if a page shows document @doc now.
    pub fn has(&self, doc: &str) -> bool {
        self.open.values().any(|d| d == doc)
    }
}

/// wait_closed() - block until the other side of @sock closes it.
///
/// A page never writes on its event stream after the request, so the first thing to arrive is
/// the end: POLLRDHUP, or a read of 0 bytes. Stray bytes are dropped.
fn wait_closed(sock: &TcpStream) {
    let fd = sock.as_raw_fd();
    let mut p = libc::pollfd { fd, events: libc::POLLIN | libc::POLLRDHUP, revents: 0 };
    let mut buf = [0u8; 256];
    loop {
        let n = unsafe { libc::poll(&mut p, 1, -1) };
        if n < 0 { if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) { continue; } return; }
        if p.revents & (libc::POLLRDHUP | libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 { return; }
        let r = unsafe { libc::recv(fd, buf.as_mut_ptr().cast(), buf.len(), libc::MSG_DONTWAIT) };
        if r == 0 { return; }
        if r < 0 && !matches!(std::io::Error::last_os_error().raw_os_error(), Some(libc::EAGAIN) | Some(libc::EINTR)) { return; }
    }
}

// ------------------------------------------------------------------------------------ state

#[derive(Default, Clone)]
pub struct DocState {
    /// Path of the greppable block list the reader sent.
    pub blocks_file: Option<String>,
    /// The turn being written now; a question asked meanwhile is written into it (steering).
    pub turn: Option<String>,
    /// One stop flag per turn of the document that has not ended yet, oldest first: the running
    /// turn and every turn that waits behind it. POST /stop sets them all, which ends
    /// each turn wherever it is (the connectors look-up, waiting for an earlier turn, or the answer).
    pub turn_stops: Vec<Arc<AtomicBool>>,
    /// The sentence in which the document names its reader (reader::audience()), once read.
    pub audience: Option<Option<String>>,
}

pub struct Ctx {
    pub token: String,
    pub port: u16,
    pub hub: Hub,
    pub pages: Mutex<Pages>,
    pub sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// The connectors sessions (connect.rs), by document.
    pub connectors: Mutex<HashMap<String, Arc<Session>>>,
    pub state: Mutex<HashMap<String, DocState>>,
    /// Serve the reader's files from this directory instead of the embedded copies.
    pub web_dir: Option<PathBuf>,
    pub work: work::Work,
}

fn fail(status: u16, msg: impl AsRef<str>) -> Response {
    Response::error(status, msg.as_ref())
}

fn ok_model(s: &str) -> bool {
    s.len() <= 60 && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'[' | b']'))
}
fn ok_effort(s: &str) -> bool {
    matches!(s, "" | "low" | "medium" | "high" | "xhigh" | "max")
}

impl Ctx {
    /// session_for() - the Claude session of a document, restarted if its settings changed.
    ///
    /// A change of model alone keeps the process: the next turn starts with set_model. Any other
    /// change (effort, directories) starts a new process that resumes the conversation.
    pub fn session_for(self: &Arc<Self>, doc: &store::Doc, model: Option<&str>, effort: Option<&str>) -> Arc<Session> {
        let cwd = self.work.root_of(&doc.id).unwrap_or_else(|| doc.dir.clone());
        let mut sessions = self.sessions.lock().unwrap();
        let old = sessions.get(&doc.id).cloned();
        let add_dirs = { let mut v = vec![doc.dir.clone(), store::doc_dir(&doc.id)]; let w = crate::work::scratch_dir(&doc.id); if w.is_dir() { v.push(w); } v.extend(crate::connections::extra_dirs(&doc.id, &cwd)); v.retain(|d| *d != cwd); v.dedup(); v };
        // No model given: the one the session runs at now, which a switch_model() may have changed since its start.
        let model = model.map(String::from).or_else(|| old.as_ref().map(|s| s.current_model())).unwrap_or_default();
        let effort = effort.map(String::from).or_else(|| old.as_ref().map(|s| s.cfg.effort.clone())).unwrap_or_default();
        let cfg = crate::agent::session_cfg(cwd, add_dirs, model.clone(), effort);
        if let Some(s) = &old {
            let mut same = cfg.clone();
            same.model = s.cfg.model.clone();
            if s.cfg == same { s.switch_model(&model); return s.clone(); }          // the model alone may differ: same process, set_model when it does
        }
        let resume = old.as_ref().filter(|s| s.cfg.cwd == cfg.cwd).and_then(|s| s.session_id());     // a conversation belongs to its directory
        if let Some(s) = old { s.close(); }
        let host: Arc<dyn claude::Host> = crate::agent::DocHost::new(self, doc, cfg.cwd.clone());       // the policy reads paths from where the session runs
        let s = Arc::new(Session::with_host(cfg, resume, Some(host)));
        sessions.insert(doc.id.clone(), s.clone());
        drop(sessions);
        self.cap_live(&doc.id);
        s
    }

    /// cap_live() - keep at most claude.maxLive Claude processes: the least recently used idle
    /// ones of other documents are stopped (they resume at their next question).
    fn cap_live(&self, keep: &str) {
        let max = config()["claude"]["maxLive"].as_u64().unwrap_or(3).max(1) as usize;
        let mut live: Vec<(u64, Arc<Session>)> = Vec::new();
        for map in [&self.sessions, &self.connectors] {
            for (id, s) in map.lock().unwrap().iter() { if s.running() && id != keep { live.push((s.idle_ms(), s.clone())); } }
        }
        live.sort_by(|a, b| b.0.cmp(&a.0));
        let over = (live.len() + 1).saturating_sub(max);
        for (_, s) in live.into_iter().filter(|(_, s)| !s.busy()).take(over) { s.close(); }
    }

    /// audience() - the sentence in which the document names its reader, read once.
    pub fn audience(&self, doc: &store::Doc) -> Option<String> {
        if let Some(a) = self.state.lock().unwrap().get(&doc.id).and_then(|s| s.audience.clone()) { return a; }
        let a = crate::reader::audience(&store::doc_text(doc, 6000));
        self.state.lock().unwrap().entry(doc.id.clone()).or_default().audience = Some(a.clone());
        a
    }
}

// ------------------------------------------------------------------------------------ access

fn cookie<'a>(req: &'a Request, name: &str) -> Option<&'a str> {
    req.header("cookie")?.split(';').filter_map(|c| c.trim().split_once('=')).find(|(k, _)| *k == name).map(|(_, v)| v)
}

/// authorise() - None if the request may proceed, else the response to send.
fn authorise(ctx: &Ctx, req: &Request) -> Option<Response> {
    let port = ctx.port;
    let host = req.header("host").unwrap_or("").to_ascii_lowercase();
    if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") { return Some(Response::text(403, "bad host")); }
    if req.method == "GET" && req.query("t").is_some_and(|t| ct_eq(t, &ctx.token)) {             // first visit from the launcher
        return Some(Response::empty(302).header("Set-Cookie", &format!("mg{port}={}; HttpOnly; SameSite=Strict; Path=/", ctx.token)).header("Location", &page_address(req)).header("Cache-Control", "no-store"));
    }
    let ok = cookie(req, &format!("mg{port}")).is_some_and(|c| ct_eq(c, &ctx.token)) || req.header("x-margin-token").is_some_and(|t| ct_eq(t, &ctx.token));
    if !ok { return Some(Response::text(401, "Open Margin with the `margin` command; this address needs its session token.")); }
    if let Some(origin) = req.header("origin") {
        if req.method != "GET" && origin != format!("http://127.0.0.1:{port}") && origin != format!("http://localhost:{port}") { return Some(Response::text(403, "bad origin")); }
    }
    None
}

/// page_address() - the address a request is sent on to: its own path and query, the token left out.
///
/// The launcher's address is /margin, which only names the window (shell::LAUNCH_PATH); the page
/// lives at "/". That holds with a slash at the end, and with the cookie already set (a window
/// opened again from the browser's history): the query, which names the document, goes along.
fn page_address(req: &Request) -> String {
    let rest: Vec<String> = req.query.iter().filter(|(k, _)| k != "t").map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v))).collect();
    let launch = req.path.len() > 1 && req.path.trim_end_matches('/') == shell::LAUNCH_PATH;
    let path = if launch { "/" } else { req.path.as_str() };
    format!("{}{}{}", percent_encode_path(path), if rest.is_empty() { "" } else { "?" }, rest.join("&"))
}

/// percent_encode() - escape everything but unreserved characters (RFC 3986).
pub fn percent_encode(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 8);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') { o.push(b as char); } else { o.push_str(&format!("%{b:02X}")); }
    }
    o
}
/// unescape() - drop the backslashes a shell puts before blanks and other characters.
fn unescape(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    let mut it = s.chars();
    while let Some(c) = it.next() { if c == '\\' { if let Some(n) = it.next() { o.push(n); } } else { o.push(c); } }
    o
}
fn percent_encode_path(s: &str) -> String {
    s.split('/').map(percent_encode).collect::<Vec<_>>().join("/")
}

// ------------------------------------------------------------------------------------ files

fn send_file(file: &Path, extra: &[(&'static str, &str)]) -> Response {
    let Ok(f) = fs::File::open(file) else { return Response::text(404, "not found") };
    let Ok(meta) = f.metadata() else { return Response::text(404, "not found") };
    if !meta.is_file() { return Response::text(404, "not found"); }
    let mut r = Response::new(200, assets::mime(&file.to_string_lossy()), Body::File(f, meta.len())).header("X-Content-Type-Options", "nosniff");
    if !extra.iter().any(|(k, _)| *k == "Cache-Control") { r = r.header("Cache-Control", "no-cache"); }
    for (k, v) in extra { r = r.header(k, v); }
    r
}

/// eyes_dir() - where the face-landmark model and its WebAssembly runtime are installed.
pub fn eyes_dir() -> Option<PathBuf> {
    let mut c: Vec<PathBuf> = Vec::new();
    if let Some(d) = std::env::var_os("MARGIN_EYES_DIR") { c.push(d.into()); }
    c.push(dirs().data.join("eyes"));
    if let Some(bin) = crate::util::exe_dir() {
        c.push(bin.join("../share/margin/eyes"));
        c.push(bin.join("../../web/vendor/mediapipe"));                        // running from target/release inside the repository
    }
    c.into_iter().find(|d| d.join("face_landmarker.task").is_file() && d.join("vision_bundle.mjs").is_file())
}

fn static_file(ctx: &Ctx, req: &Request) -> Response {
    let path = if req.path == "/" { "/index.html" } else { req.path.as_str() };
    if let Some(rest) = path.strip_prefix("/vendor/mediapipe/") {
        let Some(dir) = eyes_dir() else { return Response::text(404, "the eye-tracking files were not found") };
        let file = dir.join(rest);
        if !inside(&dir, &file) { return Response::text(404, "not found"); }
        return send_file(&file, &[("Cache-Control", "public, max-age=604800, immutable")]);      // cacheable, so the browser keeps the compiled WebAssembly
    }
    let page = path == "/index.html";
    if let Some(dir) = &ctx.web_dir {
        let file = dir.join(path.trim_start_matches('/'));
        if !inside(dir, &file) { return Response::text(404, "not found"); }
        return send_file(&file, if page { &[("Content-Security-Policy", APP_CSP), ("Cache-Control", "no-store")] } else { &[] });
    }
    let Some((bytes, gz)) = assets::get(path) else { return Response::text(404, "not found") };
    let etag = format!("\"{}\"", assets::BUILD_ID);
    if req.header("if-none-match") == Some(etag.as_str()) { return Response::empty(304).header("ETag", &etag); }
    if gz && !req.header("accept-encoding").is_some_and(|a| a.contains("gzip")) { return Response::text(406, "this server sends its files gzip-compressed; the client must accept gzip"); }
    let mut r = Response::new(200, assets::mime(path), Body::Static(bytes)).header("ETag", &etag).header("Cache-Control", "no-cache").header("X-Content-Type-Options", "nosniff");
    if gz { r = r.header("Content-Encoding", "gzip"); }
    if page { r = r.header("Content-Security-Policy", APP_CSP); }
    r
}

// ------------------------------------------------------------------------------------ routes

fn doc_or_404(id: &str) -> Result<store::Doc, Response> {
    store::get_doc(id).ok_or_else(|| fail(404, "unknown document"))
}

/// events() - the event stream of one page.
/// @id: the document the page shows, "" on the start page.
///
/// The page counts as connected from the first byte until its side closes. A second thread
/// watches the socket for that, so the server knows at once and not at the next heartbeat.
fn events(ctx: &Arc<Ctx>, id: String) -> Response {
    let ctx = ctx.clone();
    Response::new(200, "text/event-stream", Body::Stream(Box::new(move |mut sock| {
        let (sub, tx, rx) = ctx.hub.subscribe(&id);
        let page = ctx.pages.lock().unwrap().enter(&id);
        if let Ok(peer) = sock.try_clone() {
            let _ = std::thread::Builder::new().stack_size(64 * 1024).spawn(move || { wait_closed(&peer); let _ = tx.send("".into()); });
        }
        let _ = sock.write_all(b": connected\n\n");
        loop {
            let frame: Arc<str> = match rx.recv_timeout(Duration::from_secs(20)) {
                Ok(f) if f.is_empty() => break,                               // the page closed
                Ok(f) => f,
                Err(RecvTimeoutError::Timeout) => ": beat\n\n".into(),
                Err(RecvTimeoutError::Disconnected) => break,
            };
            if sock.write_all(frame.as_bytes()).is_err() { break; }
        }
        let _ = sock.shutdown(Shutdown::Both);                                // also ends the watching thread
        ctx.hub.unsubscribe(&id, sub);
        ctx.pages.lock().unwrap().leave(page);
    }))).header("Cache-Control", "no-store").header("X-Accel-Buffering", "no")
}

/// POST /api/doc/:id/ask - ask Claude about the document.
/// Body: {question, spoken, own, focus, selection, nearby, position, edits, model, effort, deep,
///        connectors, turn, images}. own: false when the page wrote the question (the coach's
///        buttons, the terminal's "ask about this error"), not the reader.
/// The reply streams on the event channel as {kind:"claude", turn, ...event}.
///
/// While a turn is being written, the question is written into it at once (steering) and the
/// answer is {turn: the running turn, steered: true}: its edits arrive with that turn.
fn ask(ctx: &Arc<Ctx>, doc: store::Doc, q: Value) -> Response {
    if q["question"].as_str().map(str::trim).unwrap_or("").is_empty() { return fail(400, "question required"); }
    let model = q["model"].as_str();
    let deep = q["deep"] == true;
    let mut effort = q["effort"].as_str();
    if model.is_some_and(|m| !ok_model(m)) || effort.is_some_and(|e| !ok_effort(e)) { return fail(400, "bad model or effort"); }
    let turn = q["turn"].as_str().filter(|t| !t.is_empty() && t.len() <= 40).map(String::from).unwrap_or_else(|| format!("t{}", random_hex(5)));
    crate::coach::stop(&doc.id, "question");                             // the reader asked: a coach turn in flight ends, without waiting for it
    let blocks = ctx.state.lock().unwrap().get(&doc.id).and_then(|s| s.blocks_file.clone());
    let workspace = ctx.work.context(ctx, &doc, &q);
    let kind = ctx.work.kind_of(&doc.id);
    let text = prompt::build_turn(&doc.title, &doc.path.to_string_lossy(), &kind, &q, blocks.as_deref(), &workspace, now_ms());
    let text = prompt::with_state(text, &crate::coach::state_line(&ctx.work, &doc, &q));      // one line about the workspace goes with every question
    let audience = ctx.audience(&doc);
    let text = crate::reader::with_reader(text, &crate::reader::line(&doc.id, audience.as_deref()));
    // After the line: it lists the questions before this one. Only the reader's own words can back a reader_profile statement.
    let own = q["own"] != false && !q["question"].as_str().unwrap_or("").trim_start().starts_with("The coach said");
    crate::reader::asked(&doc.id, q["question"].as_str().unwrap_or(""), q["position"].as_str().unwrap_or(""), own);
    let mut images: Vec<(String, String)> = q["images"].as_array().map(|a| a.iter().filter_map(|i| Some((i["mediaType"].as_str()?.to_string(), i["base64"].as_str()?.to_string()))).take(4).collect()).unwrap_or_default();
    match shell::capture(&q["screen"]) {                                          // only when the reader switched it on: true is the screen, a stableId one window
        Ok(img) => images.extend(img),
        Err(e) => ctx.hub.push(&doc.id, &json!({ "kind": "work", "type": "screen_error", "error": e })),
    }
    // Deeper: a stronger model for this turn, switched in the same process. Without one (claude.deeperModel ""),
    // or when the session already runs that model, high effort in a process of its own, as before.
    let deeper = config()["claude"]["deeperModel"].as_str().unwrap_or("").to_string();
    let mut opts = TurnOpts::default();
    if deep {
        let running = ctx.sessions.lock().unwrap().get(&doc.id).map(|s| s.model()).unwrap_or(Value::Null);
        let current = running.as_str().map(String::from).or_else(|| model.filter(|m| !m.is_empty()).map(String::from)).unwrap_or_else(|| crate::util::cfg_str("claude", "model"));
        if !deeper.is_empty() && !current.contains(&deeper) { opts.model = Some(deeper.clone()); } else { effort = Some("high"); }
    }
    // A turn is being written: the question goes into it now. Not a Deeper one that can switch the model
    // in the same process: written into the running turn it would get that turn's model, so it waits and
    // runs as a turn of its own. (Deeper at high effort needs a process of its own and cannot wait for
    // the running turn without ending it: it is written into it, and the reply says it ran at the usual depth.)
    let busy = ctx.sessions.lock().unwrap().get(&doc.id).cloned().filter(|s| s.busy());       // the map's lock is not held while writing to the process
    if let Some(s) = busy.filter(|_| opts.model.is_none()) {
        let running = ctx.state.lock().unwrap().get(&doc.id).and_then(|st| st.turn.clone());
        if let Some(running) = running { if s.steer(&text, &images) {
            ctx.hub.push(&doc.id, &json!({ "kind": "claude", "turn": running, "type": "steered", "question": q["question"] }));
            let mut r = json!({ "turn": running, "steered": true });
            if deep { r["deeper"] = json!(false); }                              // written into the running turn, at its depth
            return Response::json(200, &r);
        } }
    }
    let session = ctx.session_for(&doc, model, effort);
    let timeout = Duration::from_secs(if deep || effort.is_some_and(|e| e != "low" && !e.is_empty()) { 420 } else { 180 });
    let (ctx2, id, turn2, doc2) = (ctx.clone(), doc.id.clone(), turn.clone(), doc.clone());
    let cancel = Arc::new(AtomicBool::new(false));
    opts.cancel = Some(cancel.clone());
    session.enqueue(); opts.enqueued = true;                                 // a question that comes before the thread below starts is not steered past this turn
    { let mut st = ctx.state.lock().unwrap(); let d = st.entry(doc.id.clone()).or_default(); d.turn = Some(turn.clone()); d.turn_stops.push(cancel.clone()); }
    ctx.hub.push(&doc.id, &json!({ "kind": "claude", "turn": turn, "type": "turn_start", "question": q["question"], "deeper": opts.model }));
    let mut guard = crate::coach::Guard::new(&ctx.work, &doc);                // drops an <open> or <propose> whose path leaves the workspace
    let connectors = q["connectors"] == true;
    let (question, passage) = (q["question"].as_str().unwrap_or("").to_string(), q["focus"]["block"]["text"].as_str().unwrap_or("").to_string());
    std::thread::spawn(move || {
        let mut shape = crate::ops::Shape::default();                          // one Expand of at most 150 words
        let push = |e: Value| { let mut e = e; e["kind"] = json!("claude"); e["turn"] = json!(turn2); ctx2.hub.push(&id, &e); };
        let mut text = text;
        if connectors {
            match crate::connect::fetch(&ctx2, &doc2, &question, &passage, Some(cancel.clone()), &mut |e| push(e)) {
                Ok(Some(found)) => { push(json!({ "type": "connectors", "found": true, "chars": found.chars().count() })); text = crate::connect::with_results(text, &found); }
                Ok(None) => push(json!({ "type": "connectors", "found": false })),
                Err(e) => { let choose = e == crate::connect::NONE_ON; push(json!({ "type": "connectors", "found": false, "error": e, "choose": choose })) }
            }
        }
        // Stopped during the look-up: no answer is written (session.ask() returns at once too).
        let mut emit = |e: Value| { let Some(e) = guard.check(e) else { return }; let Some(mut e) = shape.check(e) else { return }; e["kind"] = json!("claude"); e["turn"] = json!(turn2); ctx2.hub.push(&id, &e); };
        let mut done = session.ask(&text, &images, &opts, timeout, &mut emit);
        { let mut st = ctx2.state.lock().unwrap(); if let Some(d) = st.get_mut(&id) {
            d.turn_stops.retain(|f| !Arc::ptr_eq(f, &cancel));
            if d.turn.as_deref() == Some(turn2.as_str()) { d.turn = None; }
        } }
        crate::agent::withdraw(&id);                                         // a confirm line of this turn does not outlive it
        done["kind"] = json!("claude");
        done["turn"] = json!(turn2);
        done["words"] = shape.sizes_json();
        done["usage"] = crate::usage::summary();
        ctx2.hub.push(&id, &done);
        // How full the conversation is: one control request to the idle process, after the answer.
        if let Some(c) = session.context_usage() { ctx2.hub.push(&id, &json!({ "kind": "claude", "turn": turn2, "type": "context", "context": c })); }
    });
    Response::json(200, &json!({ "turn": turn }))
}

fn route(ctx: &Arc<Ctx>, req: Request) -> Result<Response, Response> {
    let segs: Vec<&str> = req.path.trim_matches('/').split('/').collect();
    let m = req.method.as_str();
    Ok(match (m, segs.as_slice()) {
        ("GET", ["api", "ping"]) => {
            ctx.pages.lock().unwrap().idle_from = Instant::now();                 // the launcher asks just before it opens a window: do not stop under it
            Response::json(200, &json!({ "ok": true, "pid": std::process::id(), "version": env!("CARGO_PKG_VERSION") }))
        }
        // The pages connected now, for `margin FILE` (no second window for an open document) and `margin status`.
        ("GET", ["api", "pages"]) => {
            let ids: Vec<String> = ctx.pages.lock().unwrap().open.values().cloned().collect();
            let pages: Vec<Value> = ids.iter().map(|id| match store::get_doc(id) { Some(d) => json!({ "doc": d.id, "path": d.path, "title": d.title }), None => json!({ "doc": null }) }).collect();
            Response::json(200, &json!({ "pages": pages, "busy": ctx.work.busy() }))
        }
        ("GET", ["api", "events"]) => events(ctx, String::new()),
        ("GET", ["margin"]) => Response::empty(302).header("Location", &page_address(&req)).header("Cache-Control", "no-store"),
        // A link that leaves Margin opens in the reader's default browser, not in Margin's own browser instance.
        ("POST", ["api", "external"]) => {
            let b = req.json()?;
            shell::open_external(b["url"].as_str().unwrap_or("")).map_err(|(status, msg)| fail(status, msg))?;
            Response::json(200, &json!({ "ok": true }))
        }
        ("GET", ["api", "sys", "windows"]) => Response::json(200, &shell::other_windows()),
        // Where the page's own window is on its screen, for the eye tracking. The page names itself by its title.
        ("GET", ["api", "sys", "window"]) => match shell::own_window(req.query("title").unwrap_or("")) {
            Some(place) => Response::json(200, &place),
            None => return Err(fail(404, "no compositor answers, or it has no Margin window with this title")),
        },
        ("GET", ["api", "status"]) => {
            let c = config();
            Response::json(200, &json!({ "claude": claude::auth_status(), "voice": voice::available(), "eyes": eyes_dir().is_some(), "version": env!("CARGO_PKG_VERSION"),
                "config": { "claude": { "model": c["claude"]["model"], "effort": c["claude"]["effort"], "deeperModel": c["claude"]["deeperModel"] }, "editor": c["editor"] },
                "agent": crate::agent::settings(), "usage": crate::usage::summary() }))
        }
        // The usage governor: today's estimated cost, the plan's windows, the ceilings, whether background work pauses.
        ("GET", ["api", "usage"]) => Response::json(200, &crate::usage::summary()),
        ("GET", ["api", "agent"]) => Response::json(200, &json!({ "settings": crate::agent::settings(), "usage": crate::usage::summary(), "plugin": crate::agent::plugin_dir() })),
        ("POST", ["api", "agent", "settings"]) => Response::json(200, &json!({ "settings": crate::agent::set_settings(&req.json()?), "usage": crate::usage::summary() })),
        // The reader model (reader.rs): {stated} sets what the reader says they know; {clear: true} forgets the rest.
        ("GET", ["api", "reader"]) => {
            let doc = req.query("doc").and_then(store::get_doc);
            let aud = doc.as_ref().and_then(|d| ctx.audience(d));
            Response::json(200, &crate::reader::profile(doc.as_ref().map(|d| d.id.as_str()).unwrap_or(""), aud.as_deref()))
        }
        ("POST", ["api", "reader"]) => {
            let b = req.json()?;
            if let Some(t) = b["stated"].as_str() { crate::reader::set_stated(t); }
            if b["clear"] == true { crate::reader::clear(); }
            Response::json(200, &crate::reader::profile("", None))
        }
        // What the path box offers for the text typed so far: {home, dir, entries: [{name, dir}], more}.
        ("GET", ["api", "ls"]) => Response::json(200, &crate::util::list_dir(req.query("path").unwrap_or(""))),
        ("GET", ["api", "recent"]) => Response::json(200, &json!({ "docs": store::recent_docs(20) })),
        ("POST", ["api", "open"]) => {
            let b = req.json()?;
            let p = b["path"].as_str().filter(|p| !p.is_empty()).ok_or_else(|| fail(400, "path required"))?;
            let p = p.trim();
            let mut file = crate::util::normalise_path(p);
            if !file.exists() && p.contains('\\') { file = crate::util::normalise_path(&unescape(p)); }      // pasted from a shell: My\ Notes
            crate::util::check_openable(&file).map_err(|e| fail(if e == "no such file" { 404 } else { 415 }, format!("Cannot open {p}: {e}")))?;
            let doc = store::open_doc(&file).map_err(|e| fail(404, format!("Cannot open {p}: {e}")))?;
            let edits: Vec<Value> = store::list_edits(&doc.id).into_iter().filter(|e| e["removed"] != true).collect();
            if config()["claude"]["prewarm"] != false {
                let (model, effort) = (b["model"].as_str().filter(|m| ok_model(m)), b["effort"].as_str().filter(|e| ok_effort(e)));
                let s = ctx.session_for(&doc, model, effort);
                std::thread::spawn(move || s.warm());                        // boot Claude Code now; the first question then starts at once
            }
            let mut d = doc.to_json();
            d["work"] = ctx.work.summary(ctx, &doc);
            // the codebases of the document (connections.rs): the chip in the bar, the GitHub tab, the clone offer
            let root = (d["work"]["mode"] == "project").then(|| PathBuf::from(d["work"]["project"]["root"].as_str().unwrap_or("")));
            crate::connections::publish(&doc, root.as_deref(), "guess");
            d["connections"] = crate::connections::summary(&doc, root.as_deref());
            Response::json(200, &json!({ "doc": d, "edits": edits }))
        }
        // The document page and its own assets (images, stylesheets beside it).
        ("GET", ["docfile", id, rest @ ..]) => {
            let doc = doc_or_404(id)?;
            let rest = rest.join("/");
            if rest.is_empty() || rest == "__doc__" {
                let page = store::render_doc(&doc).map_err(|e| fail(404, e.to_string()))?;
                return Ok(Response::new(200, "text/html; charset=utf-8", Body::Bytes(page)).header("Cache-Control", "no-store").header("Content-Security-Policy", DOC_CSP).header("X-Content-Type-Options", "nosniff"));
            }
            let file = doc.dir.join(&rest);
            if !inside(&doc.dir, &file) { return Err(Response::text(403, "outside the document directory")); }
            send_file(&file, &[("Content-Security-Policy", DOC_CSP)])
        }
        ("POST", ["api", "doc", id, "blocks"]) => {
            let doc = doc_or_404(id)?;
            let b = req.json()?;
            let blocks = b["blocks"].as_array().ok_or_else(|| fail(400, "blocks required"))?;
            let file = store::save_blocks(&doc.id, blocks).map_err(|e| fail(500, e.to_string()))?;
            ctx.state.lock().unwrap().entry(doc.id.clone()).or_default().blocks_file = Some(file.to_string_lossy().into_owned());
            Response::json(200, &json!({ "ok": true, "count": blocks.len() }))
        }
        ("GET", ["api", "doc", id, "events"]) => { let doc = doc_or_404(id)?; events(ctx, doc.id) }
        ("GET", ["api", "doc", id, "edits"]) => {
            let doc = doc_or_404(id)?;
            Response::json(200, &json!({ "edits": store::list_edits(&doc.id).into_iter().filter(|e| e["removed"] != true).collect::<Vec<_>>() }))
        }
        ("POST", ["api", "doc", id, "edits"]) => {
            let doc = doc_or_404(id)?;
            Response::json(200, &json!({ "edit": store::save_edit(&doc.id, req.json()?).map_err(|e| fail(400, e))? }))
        }
        ("PATCH", ["api", "doc", id, "edits", eid]) => {
            let doc = doc_or_404(id)?;
            Response::json(200, &json!({ "edit": store::patch_edit(&doc.id, eid, &req.json()?).ok_or_else(|| fail(404, "no such edit"))? }))
        }
        ("POST", ["api", "doc", id, "ask"]) => { let doc = doc_or_404(id)?; ask(ctx, doc, req.json()?) }
        ("POST", ["api", "doc", id, "stop"]) => {
            // Every turn of the document first, the running one and those waiting behind it: a flag holds while
            // its turn looks up connectors or waits, and a waiting turn that finds it set writes nothing to Claude.
            let flags: Vec<Arc<AtomicBool>> = ctx.state.lock().unwrap().get(*id).map(|d| d.turn_stops.clone()).unwrap_or_default();
            let flagged = flags.iter().fold(false, |any, f| !f.swap(true, Ordering::SeqCst) || any);
            let s = ctx.sessions.lock().unwrap().get(*id).cloned();                  // interrupt() writes to the process: not under the map's lock
            let stopped = s.map(|s| s.interrupt()).unwrap_or(false);
            let c = ctx.connectors.lock().unwrap().get(*id).cloned();
            let stopped = c.map(|c| c.interrupt()).unwrap_or(false) || stopped || flagged;
            Response::json(200, &json!({ "stopped": stopped }))
        }
        // The reader's answer to a confirm line: {id, allow}.
        ("POST", ["api", "doc", id, "confirm"]) => {
            let b = req.json()?;
            let ok = crate::agent::answer_confirm(id, b["id"].as_str().unwrap_or(""), b["allow"] == true);
            if !ok { return Err(fail(404, "no such question waits")); }
            Response::json(200, &json!({ "ok": true }))
        }
        // What the page saw the reader do that the reader model keeps: {event: "expand", title, section}.
        ("POST", ["api", "doc", id, "reader"]) => {
            let doc = doc_or_404(id)?;
            let b = req.json()?;
            if b["event"] == "expand" { crate::reader::expanded(&doc.id, b["title"].as_str().unwrap_or(""), b["section"].as_str().unwrap_or("")); }
            let aud = ctx.audience(&doc);
            Response::json(200, &json!({ "line": crate::reader::line(&doc.id, aud.as_deref()) }))
        }
        // The session of a document as Claude Code described it: models, agents, skills, tools, context.
        ("GET", ["api", "doc", id, "agent"]) => {
            let s = ctx.sessions.lock().unwrap().get(*id).cloned();
            let Some(s) = s else { return Ok(Response::json(200, &json!({ "running": false }))) };
            let info = s.info();
            let init = &info["init"];
            let names = |v: &Value, k: &str| v.as_array().map(|a| a.iter().filter_map(|x| x[k].as_str().or(x.as_str()).map(String::from)).collect::<Vec<_>>()).unwrap_or_default();
            Response::json(200, &json!({ "running": s.running(), "busy": s.busy(), "model": s.model(), "tools": init["tools"], "mcp": init["mcp_servers"], "agents": init["agents"], "skills": init["skills"], "plugins": init["plugins"],
                "models": names(&info["initialize"]["models"], "value"), "commands": info["initialize"]["commands"].as_array().map(Vec::len), "initializeMs": info["initializeMs"], "context": if s.busy() { Value::Null } else { s.context_usage().unwrap_or(Value::Null) } }))
        }
        ("POST", ["api", "tts"]) => {
            let b = req.json()?;
            let text = match b["html"].as_str() { Some(h) => voice::speakable(h), None => b["text"].as_str().unwrap_or("").to_string() };
            match voice::speak(&text) {
                Ok(audio) => Response::new(200, "audio/mpeg", Body::Bytes(audio)).header("Cache-Control", "no-store"),
                Err(voice::VoiceError(status, msg)) => fail(status, msg),
            }
        }
        // The pieces a text is spoken in. The reader fetches the audio of each piece with /api/tts.
        ("POST", ["api", "tts", "plan"]) => {
            let b = req.json()?;
            let text = match b["html"].as_str() { Some(h) => voice::speakable(h), None => b["text"].as_str().unwrap_or("").to_string() };
            Response::json(200, &json!({ "chunks": voice::plan(&text) }))
        }
        ("POST", ["api", "stt"]) => match voice::transcribe(&req.body, req.header("content-type").unwrap_or("audio/webm")) {
            Ok(text) => Response::json(200, &json!({ "text": text })),
            Err(voice::VoiceError(status, msg)) => fail(status, msg),
        },
        ("POST", ["api", "voice", "warm"]) => match voice::warm() {
            Ok(()) => Response::json(200, &json!({ "ok": true })),
            Err(voice::VoiceError(status, msg)) => fail(status, msg),
        },
        (_, ["api", "doc", id, "coach", rest @ ..]) => { let doc = doc_or_404(id)?; crate::coach::route(ctx, &req, &doc, rest)? }
        (_, ["api", "gaze", "rec", rest @ ..]) => crate::gazerec::handle(&req, rest),
        ("GET", ["plugins", ..]) => match work::route(ctx, &req, &segs) { Some(r) => r?, None => fail(404, "no such route") },
        ("GET", _) if !req.path.starts_with("/api/") => static_file(ctx, &req),
        _ => match crate::connections::route(ctx, &req, &segs).or_else(|| work::route(ctx, &req, &segs)) { Some(r) => r?, None => fail(404, "no such route") },
    })
}

pub fn handle(ctx: &Arc<Ctx>, req: Request) -> Response {
    if let Some(r) = authorise(ctx, &req) { return r; }
    match route(ctx, req) { Ok(r) | Err(r) => r }
}

// ------------------------------------------------------------------------------------ start

pub fn state_file() -> PathBuf {
    dirs().state.join("server.json")
}

/// SIGINT and SIGTERM write their number, one byte, to this pipe; a thread reads it and shuts down cleanly.
static mut SIGNAL_PIPE: i32 = -1;
extern "C" fn on_signal(sig: i32) {
    unsafe { let fd = SIGNAL_PIPE; if fd >= 0 { let b = [sig as u8]; libc::write(fd, b.as_ptr().cast(), 1); } }
}

/// shutdown() - close the Claude sessions and the terminals, remove the launcher's record, exit.
/// Edits are already on disk: nothing else is kept in memory that a restart cannot rebuild.
fn shutdown(ctx: &Ctx, record: &Path) -> ! {
    static ONCE: AtomicBool = AtomicBool::new(false);
    if ONCE.swap(true, Ordering::SeqCst) { loop { std::thread::park(); } }       // a signal and the idle check at the same moment
    for s in ctx.sessions.lock().unwrap().values() { s.close(); }
    for s in ctx.connectors.lock().unwrap().values() { s.close(); }
    ctx.work.shutdown();
    crate::connections::shutdown();
    if read_json(record).is_some_and(|v| v["pid"] == std::process::id()) { let _ = fs::remove_file(record); }
    crate::crash::say(format_args!("margin: stopped"));
    std::process::exit(0);
}

/// run() - bind, record {port, token, pid} for the launcher, and serve until a signal arrives
/// or no page has been connected for a while.
pub fn run(port: u16) -> Result<(), String> {
    crate::crash::install();
    let listener = TcpListener::bind(("127.0.0.1", port)).or_else(|e| if port != 0 && std::env::var_os("MARGIN_PORT").is_none() { TcpListener::bind(("127.0.0.1", 0)) } else { Err(e) })
        .map_err(|e| format!("cannot listen on 127.0.0.1:{port}: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let token = std::env::var("MARGIN_TOKEN").ok().filter(|t| t.len() >= 8).unwrap_or_else(|| random_hex(24));
    let ctx = Arc::new(Ctx {
        token: token.clone(), port, hub: Hub::default(), pages: Default::default(), sessions: Default::default(), connectors: Default::default(), state: Default::default(),
        web_dir: std::env::var_os("MARGIN_WEB_DIR").map(PathBuf::from).filter(|d| d.join("index.html").is_file()),
        work: work::Work::default(),
    });
    let record = state_file();
    write_atomic(&record, json!({ "port": port, "token": token, "pid": std::process::id(), "started": now_ms(), "version": env!("CARGO_PKG_VERSION"), "build": crate::util::build() }).to_string().as_bytes()).map_err(|e| e.to_string())?;

    let mut fds = [0i32; 2];
    unsafe {
        if libc::pipe(fds.as_mut_ptr()) == 0 {
            SIGNAL_PIPE = fds[1];
            libc::signal(libc::SIGINT, on_signal as extern "C" fn(i32) as libc::sighandler_t);
            libc::signal(libc::SIGTERM, on_signal as extern "C" fn(i32) as libc::sighandler_t);
            libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        }
    }
    let (ctx2, record2) = (ctx.clone(), record.clone());
    std::thread::spawn(move || {
        let mut b = [0u8; 1];
        loop { if unsafe { libc::read(fds[0], b.as_mut_ptr().cast(), 1) } == 1 { break; } }
        let name = match b[0] as i32 { libc::SIGINT => "SIGINT", libc::SIGTERM => "SIGTERM", _ => "a signal" };
        crate::crash::say(format_args!("margin: {name}: stopping"));
        shutdown(&ctx2, &record2);
    });
    // The window is the application: when no page has been connected for "server.lingerMinutes"
    // (default 10; 0 keeps the server for ever) and no terminal runs a command, stop. A reload
    // or a move to another document reconnects within a second, far inside the wait.
    let ctx4 = ctx.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        let idle = { let p = ctx4.pages.lock().unwrap(); if !p.open.is_empty() { continue; } p.idle_from.elapsed().as_secs_f64() };
        let linger = config()["server"]["lingerMinutes"].as_f64().unwrap_or(10.0) * 60.0;
        if linger > 0.0 && idle >= linger && !ctx4.work.busy() {
            crate::crash::say(format_args!("margin: no page connected for {idle:.0} s: stopping"));
            shutdown(&ctx4, &record);
        }
    });
    // Stop Claude processes that have been idle for a while; each holds a few hundred MB.
    let ctx3 = ctx.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(20));
        crate::crash::zone();                                                   // the fatal-signal line's offset follows summer time
        let idle = config()["claude"]["idleMinutes"].as_f64().unwrap_or(10.0).max(0.2) * 60_000.0;
        for map in [&ctx3.sessions, &ctx3.connectors] { for s in map.lock().unwrap().values() { if s.running() && !s.busy() && s.idle_ms() as f64 > idle { s.close(); } } }
    });
    crate::crash::say(format_args!("margin listening on 127.0.0.1:{port} (pid {}, build {})", std::process::id(), crate::util::build()));
    if std::env::var_os("MARGIN_PRINT_URL").is_some() { println!("http://127.0.0.1:{port}/?t={token}"); }
    let _ = std::io::stdout().flush();
    // MARGIN_TEST_PANIC=1: a thread panics once the server listens (test/e2e/shell.test.js reads the log it leaves).
    if std::env::var_os("MARGIN_TEST_PANIC").is_some() {
        let _ = std::thread::Builder::new().name("test-panic".into()).spawn(|| { std::thread::sleep(Duration::from_millis(100)); panic!("MARGIN_TEST_PANIC is set"); });
    }
    crate::http::serve(listener, move |req| handle(&ctx, req));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn encoding() {
        assert_eq!(percent_encode("/home/a b/ü.html"), "%2Fhome%2Fa%20b%2F%C3%BC.html");
        assert_eq!(percent_encode_path("/a b/c"), "/a%20b/c");
        assert!(ok_model("claude-fable-5-2") && ok_model("opus[1m]") && ok_model("") && !ok_model("--flag x") && !ok_model("a;b"));
        assert!(ok_effort("low") && ok_effort("") && !ok_effort("LOW"));
        assert_eq!(unescape(r"/a/My\ Notes/b\(1\).md"), "/a/My Notes/b(1).md");
    }
}
