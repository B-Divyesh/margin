//! server.rs - the Margin server: routes, access control and the event stream.
//!
//! A single-user HTTP server bound to 127.0.0.1. It serves the reader, the documents, and a
//! small JSON API. Live output (Claude's edits, terminal output) goes to the browser over one
//! Server-Sent Events stream per open document.
//!
//! Access control. The server can read files and run a shell for its owner, so every request
//! must carry the session token:
//!   - the launcher opens  http://127.0.0.1:PORT/?t=TOKEN...  which sets an HttpOnly cookie;
//!   - every later request must send that cookie (or the x-margin-token header);
//!   - the Host header must name this server (stops DNS rebinding);
//!   - writes with an Origin header must come from this origin (stops cross-site requests).
use crate::claude::{self, Session, SessionCfg};
use crate::http::{Body, Request, Response};
use crate::util::{config, ct_eq, dirs, inside, now_ms, random_hex, read_json, write_atomic};
use crate::{assets, prompt, store, voice, work};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// A document shares this origin with the API, so its own scripts must never run. This policy
/// forbids every script, plugin, frame and form in anything served from /docfile/. The
/// reader's code still reaches into the page from outside, which the policy does not restrict.
const DOC_CSP: &str = "script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'";
/// The reader itself runs only its own files.
const APP_CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";

// ------------------------------------------------------------------------------------ events

/// Hub - fans events out to the pages that have a document open.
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
    fn subscribe(&self, doc: &str) -> (u64, Receiver<Arc<str>>) {
        let (tx, rx) = mpsc::channel();
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.subs.lock().unwrap().entry(doc.to_string()).or_default().push((id, tx));
        (id, rx)
    }
    fn unsubscribe(&self, doc: &str, id: u64) {
        if let Some(list) = self.subs.lock().unwrap().get_mut(doc) { list.retain(|(i, _)| *i != id); }
    }
}

// ------------------------------------------------------------------------------------ state

#[derive(Default, Clone)]
pub struct DocState {
    /// Path of the greppable block list the reader sent.
    pub blocks_file: Option<String>,
}

pub struct Ctx {
    pub token: String,
    pub port: u16,
    pub hub: Hub,
    pub sessions: Mutex<HashMap<String, Arc<Session>>>,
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
    pub fn session_for(&self, doc: &store::Doc, model: Option<&str>, effort: Option<&str>) -> Arc<Session> {
        let cwd = self.work.root_of(&doc.id).unwrap_or_else(|| doc.dir.clone());
        let mut sessions = self.sessions.lock().unwrap();
        let old = sessions.get(&doc.id).cloned();
        let cfg = SessionCfg {
            add_dirs: { let mut v = vec![doc.dir.clone(), store::doc_dir(&doc.id)]; v.retain(|d| *d != cwd); v.dedup(); v },
            system_prompt: prompt::SYSTEM_PROMPT.to_string(),
            model: model.map(String::from).or_else(|| old.as_ref().map(|s| s.cfg.model.clone())).unwrap_or_default(),
            effort: effort.map(String::from).or_else(|| old.as_ref().map(|s| s.cfg.effort.clone())).unwrap_or_default(),
            cwd,
        };
        if let Some(s) = &old { if s.cfg == cfg { return s.clone(); } }
        let resume = old.as_ref().filter(|s| s.cfg.cwd == cfg.cwd).and_then(|s| s.session_id());     // a conversation belongs to its directory
        if let Some(s) = old { s.close(); }
        let s = Arc::new(Session::new(cfg, resume));
        sessions.insert(doc.id.clone(), s.clone());
        s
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
        let rest: Vec<String> = req.query.iter().filter(|(k, _)| k != "t").map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v))).collect();
        let location = format!("{}{}{}", percent_encode_path(&req.path), if rest.is_empty() { "" } else { "?" }, rest.join("&"));
        return Some(Response::empty(302).header("Set-Cookie", &format!("mg{port}={}; HttpOnly; SameSite=Strict; Path=/", ctx.token)).header("Location", &location).header("Cache-Control", "no-store"));
    }
    let ok = cookie(req, &format!("mg{port}")).is_some_and(|c| ct_eq(c, &ctx.token)) || req.header("x-margin-token").is_some_and(|t| ct_eq(t, &ctx.token));
    if !ok { return Some(Response::text(401, "Open Margin with the `margin` command; this address needs its session token.")); }
    if let Some(origin) = req.header("origin") {
        if req.method != "GET" && origin != format!("http://127.0.0.1:{port}") && origin != format!("http://localhost:{port}") { return Some(Response::text(403, "bad origin")); }
    }
    None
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
    if let Ok(exe) = std::env::current_exe().and_then(fs::canonicalize) {
        if let Some(bin) = exe.parent() {
            c.push(bin.join("../share/margin/eyes"));
            c.push(bin.join("../../web/vendor/mediapipe"));                    // running from target/release inside the repository
        }
    }
    c.into_iter().find(|d| d.join("face_landmarker.task").is_file() && d.join("vision_bundle.mjs").is_file())
}

fn static_file(ctx: &Ctx, req: &Request) -> Response {
    let path = if req.path == "/" { "/index.html" } else { req.path.as_str() };
    if let Some(rest) = path.strip_prefix("/vendor/mediapipe/") {
        let Some(dir) = eyes_dir() else { return Response::text(404, "eye tracking files are not installed") };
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

fn events(ctx: &Arc<Ctx>, id: String) -> Response {
    let ctx = ctx.clone();
    Response::new(200, "text/event-stream", Body::Stream(Box::new(move |mut sock| {
        let (sub, rx) = ctx.hub.subscribe(&id);
        let _ = sock.write_all(b": connected\n\n");
        loop {
            let frame: Arc<str> = match rx.recv_timeout(Duration::from_secs(20)) {
                Ok(f) => f,
                Err(RecvTimeoutError::Timeout) => ": beat\n\n".into(),
                Err(RecvTimeoutError::Disconnected) => break,
            };
            if sock.write_all(frame.as_bytes()).is_err() { break; }
        }
        ctx.hub.unsubscribe(&id, sub);
    }))).header("Cache-Control", "no-store").header("X-Accel-Buffering", "no")
}

/// POST /api/doc/:id/ask - ask Claude about the document.
/// Body: {question, spoken, focus, selection, nearby, position, edits, model, effort, turn, images}
/// The reply streams on the event channel as {kind:"claude", turn, ...event}.
fn ask(ctx: &Arc<Ctx>, doc: store::Doc, q: Value) -> Response {
    if q["question"].as_str().map(str::trim).unwrap_or("").is_empty() { return fail(400, "question required"); }
    let model = q["model"].as_str();
    let effort = q["effort"].as_str();
    if model.is_some_and(|m| !ok_model(m)) || effort.is_some_and(|e| !ok_effort(e)) { return fail(400, "bad model or effort"); }
    let turn = q["turn"].as_str().filter(|t| !t.is_empty() && t.len() <= 40).map(String::from).unwrap_or_else(|| format!("t{}", random_hex(5)));
    crate::coach::stop(&doc.id, "question");                             // the reader asked: a coach turn in flight ends, without waiting for it
    let blocks = ctx.state.lock().unwrap().get(&doc.id).and_then(|s| s.blocks_file.clone());
    let workspace = ctx.work.context(ctx, &doc, &q);
    let kind = ctx.work.kind_of(&doc.id);
    let text = prompt::build_turn(&doc.title, &doc.path.to_string_lossy(), &kind, &q, blocks.as_deref(), &workspace, now_ms());
    let text = prompt::with_state(text, &crate::coach::state_line(&ctx.work, &doc, &q));      // one line about the workspace goes with every question
    let mut images: Vec<(String, String)> = q["images"].as_array().map(|a| a.iter().filter_map(|i| Some((i["mediaType"].as_str()?.to_string(), i["base64"].as_str()?.to_string()))).take(4).collect()).unwrap_or_default();
    if q["screen"] == true { if let Some(img) = work::screenshot() { images.push(img); } }      // only when the reader switched screen sharing on
    let session = ctx.session_for(&doc, model, effort);
    let timeout = Duration::from_secs(if effort.is_some_and(|e| e != "low" && !e.is_empty()) { 420 } else { 180 });
    let (ctx2, id, turn2) = (ctx.clone(), doc.id.clone(), turn.clone());
    ctx.hub.push(&doc.id, &json!({ "kind": "claude", "turn": turn, "type": "turn_start", "question": q["question"] }));
    let mut guard = crate::coach::Guard::new(&ctx.work, &doc);                // drops an <open> or <propose> whose path leaves the workspace
    std::thread::spawn(move || {
        let mut emit = |e: Value| { let Some(mut e) = guard.check(e) else { return }; e["kind"] = json!("claude"); e["turn"] = json!(turn2); ctx2.hub.push(&id, &e); };
        let mut done = session.ask(&text, &images, timeout, &mut emit);
        done["kind"] = json!("claude");
        done["turn"] = json!(turn2);
        ctx2.hub.push(&id, &done);
    });
    Response::json(200, &json!({ "turn": turn }))
}

fn route(ctx: &Arc<Ctx>, req: Request) -> Result<Response, Response> {
    let segs: Vec<&str> = req.path.trim_matches('/').split('/').collect();
    let m = req.method.as_str();
    Ok(match (m, segs.as_slice()) {
        ("GET", ["api", "ping"]) => Response::json(200, &json!({ "ok": true, "pid": std::process::id(), "version": env!("CARGO_PKG_VERSION") })),
        ("GET", ["api", "status"]) => {
            let c = config();
            Response::json(200, &json!({ "claude": claude::auth_status(), "voice": voice::available(), "eyes": eyes_dir().is_some(), "version": env!("CARGO_PKG_VERSION"),
                "config": { "claude": { "model": c["claude"]["model"], "effort": c["claude"]["effort"] }, "editor": c["editor"] } }))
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
            let stopped = ctx.sessions.lock().unwrap().get(*id).map(|s| s.interrupt()).unwrap_or(false);
            Response::json(200, &json!({ "stopped": stopped }))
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
        ("GET", ["plugins", ..]) => match work::route(ctx, &req, &segs) { Some(r) => r?, None => fail(404, "no such route") },
        ("GET", _) if !req.path.starts_with("/api/") => static_file(ctx, &req),
        _ => match work::route(ctx, &req, &segs) { Some(r) => r?, None => fail(404, "no such route") },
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

/// SIGINT and SIGTERM write one byte to this pipe; a thread reads it and shuts down cleanly.
static mut SIGNAL_PIPE: i32 = -1;
extern "C" fn on_signal(_: i32) {
    unsafe { let fd = SIGNAL_PIPE; if fd >= 0 { libc::write(fd, b"x".as_ptr().cast(), 1); } }
}

/// run() - bind, record {port, token, pid} for the launcher, and serve until a signal arrives.
pub fn run(port: u16) -> Result<(), String> {
    let listener = TcpListener::bind(("127.0.0.1", port)).or_else(|e| if port != 0 && std::env::var_os("MARGIN_PORT").is_none() { TcpListener::bind(("127.0.0.1", 0)) } else { Err(e) })
        .map_err(|e| format!("cannot listen on 127.0.0.1:{port}: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let token = std::env::var("MARGIN_TOKEN").ok().filter(|t| t.len() >= 8).unwrap_or_else(|| random_hex(24));
    let ctx = Arc::new(Ctx {
        token: token.clone(), port, hub: Hub::default(), sessions: Default::default(), state: Default::default(),
        web_dir: std::env::var_os("MARGIN_WEB_DIR").map(PathBuf::from).filter(|d| d.join("index.html").is_file()),
        work: work::Work::default(),
    });
    let record = state_file();
    write_atomic(&record, json!({ "port": port, "token": token, "pid": std::process::id(), "started": now_ms(), "version": env!("CARGO_PKG_VERSION") }).to_string().as_bytes()).map_err(|e| e.to_string())?;

    let mut fds = [0i32; 2];
    unsafe {
        if libc::pipe(fds.as_mut_ptr()) == 0 {
            SIGNAL_PIPE = fds[1];
            libc::signal(libc::SIGINT, on_signal as usize);
            libc::signal(libc::SIGTERM, on_signal as usize);
            libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        }
    }
    let ctx2 = ctx.clone();
    std::thread::spawn(move || {
        let mut b = [0u8; 1];
        loop { if unsafe { libc::read(fds[0], b.as_mut_ptr().cast(), 1) } == 1 { break; } }
        for s in ctx2.sessions.lock().unwrap().values() { s.close(); }
        ctx2.work.shutdown();
        if read_json(&record).is_some_and(|v| v["pid"] == std::process::id()) { let _ = fs::remove_file(&record); }
        std::process::exit(0);
    });
    // Stop Claude processes that have been idle for a while; each holds a few hundred MB.
    let ctx3 = ctx.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(20));
        let idle = config()["claude"]["idleMinutes"].as_f64().unwrap_or(10.0).max(0.2) * 60_000.0;
        for s in ctx3.sessions.lock().unwrap().values() { if s.running() && !s.busy() && s.idle_ms() as f64 > idle { s.close(); } }
    });
    println!("margin listening on 127.0.0.1:{port}");
    if std::env::var_os("MARGIN_PRINT_URL").is_some() { println!("http://127.0.0.1:{port}/?t={token}"); }
    let _ = std::io::stdout().flush();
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
