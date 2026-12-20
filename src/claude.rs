//! claude.rs - one long-lived Claude Code process per document.
//!
//! Margin does not talk to an API and holds no credentials. It runs the user's own `claude`
//! command in print mode with streaming JSON on stdin and stdout, so answers come from the
//! account the user is signed into in Claude Code.
//!
//!     margin ── stdin: {"type":"user",...} ──▶ claude -p --input-format stream-json
//!            ◀─ stdout: stream_event / assistant / result ──
//!
//! The process is started when a document opens (so the first question does not wait for the
//! command to boot), kept while the reader keeps asking, stopped after an idle period, and
//! resumed with --resume so the conversation is not lost.
//!
//! The tool set is fixed to Read, Grep and Glob. Nothing Claude writes is executed.
//!
//! Every process is started with `--setting-sources` and the value of claude.settingSources
//! (default ""), so that no user, project or local settings file, hook or CLAUDE.md is loaded:
//! the working directory can be a folder that was chosen because a document names files in it,
//! and such a folder must not get to run its hooks. A setup that keeps its sign-in in a
//! settings file cannot start that way; the first such failure is logged and the flag is left
//! out for the rest of the run (see setting_sources()).
use crate::ops::OpParser;
use crate::util::{cfg_str, config, now_ms, tail_chars};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// command() - the program and leading arguments that run Claude Code.
/// MARGIN_CLAUDE_CMD replaces the configured command; the tests use it to substitute a mock.
fn command() -> (String, Vec<String>) {
    let cmd = std::env::var("MARGIN_CLAUDE_CMD").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| cfg_str("claude", "command"));
    let mut parts = cmd.split_whitespace().map(String::from);
    (parts.next().unwrap_or_else(|| "claude".into()), parts.collect())
}

/// Set once a start with --setting-sources failed to sign in: the flag is left out from then on.
static NO_SOURCES: AtomicBool = AtomicBool::new(false);

/// setting_sources() - the value to pass with --setting-sources, or None to leave the flag out.
/// @own: a value for this call; None takes claude.settingSources from the configuration, where
///       a string is passed as it is ("" loads no settings file) and any other value (null,
///       false) leaves the flag out.
///
/// Return: None also after an earlier start with the flag failed (see sources_failed()).
fn setting_sources(own: Option<&str>) -> Option<String> {
    if NO_SOURCES.load(Ordering::Relaxed) { return None; }
    match own { Some(s) => Some(s.to_string()), None => config()["claude"]["settingSources"].as_str().map(String::from) }
}

/// sources_dropped() - true once the flag was given up for this run.
pub fn sources_dropped() -> bool {
    NO_SOURCES.load(Ordering::Relaxed)
}

/// start_failed() - true if @msg reads like Claude Code could not sign in, or did not know an option.
fn start_failed(msg: &str) -> bool {
    let m = msg.to_lowercase();
    ["/login", "not logged in", "invalid api key", "authentication", "unauthorized", "credential", "unknown option", "setting-sources"].iter().any(|w| m.contains(w))
}

/// sources_failed() - decide whether a failed start is retried without --setting-sources.
/// @with_flag: the process that failed was started with the flag.  @msg: what it reported.
///
/// Return: true if the caller should start again; the flag is then left out for the rest of the
/// run, and one line says so on standard error.
fn sources_failed(with_flag: bool, msg: &str) -> bool {
    if !with_flag || !start_failed(msg) { return false; }
    if !NO_SOURCES.swap(true, Ordering::SeqCst) {
        eprintln!("margin: Claude Code did not start with --setting-sources ({}). Starting it without the flag for the rest of this run: settings files, hooks and CLAUDE.md load again.", crate::util::clip(msg, 160));
    }
    true
}

#[derive(Clone, Debug, PartialEq)]
pub struct SessionCfg {
    pub cwd: PathBuf,
    pub add_dirs: Vec<PathBuf>,
    pub system_prompt: String,
    /// "" means the configured model, which in turn may be "" for the CLI's default.
    pub model: String,
    pub effort: String,
}

enum Line {
    Msg(Value),
    Eof,
}

struct Inner {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    rx: Option<Receiver<Line>>,
    session_id: Option<String>,
    stderr: Arc<Mutex<String>>,
    resumed: bool,
    model: Value,
    /// The running process was started with --setting-sources.
    with_sources: bool,
}

pub struct Session {
    pub cfg: SessionCfg,
    inner: Mutex<Inner>,
    turn: Mutex<()>,
    stop: AtomicBool,
    busy: AtomicBool,
    last_used: AtomicU64,
}

/// kill_later() - ask a process to stop, then make sure it has.
fn kill_later(mut child: Child, signal: i32) {
    unsafe { libc::kill(child.id() as i32, signal); }
    std::thread::spawn(move || {
        for _ in 0..40 {
            if matches!(child.try_wait(), Ok(Some(_))) { return; }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        let _ = child.wait();
    });
}

impl Session {
    pub fn new(cfg: SessionCfg, session_id: Option<String>) -> Self {
        Session {
            cfg,
            inner: Mutex::new(Inner { child: None, stdin: None, rx: None, session_id, stderr: Default::default(), resumed: false, model: Value::Null, with_sources: false }),
            turn: Mutex::new(()),
            stop: AtomicBool::new(false),
            busy: AtomicBool::new(false),
            last_used: AtomicU64::new(now_ms()),
        }
    }

    pub fn session_id(&self) -> Option<String> {
        self.inner.lock().unwrap().session_id.clone()
    }
    pub fn busy(&self) -> bool {
        self.busy.load(Ordering::Relaxed)
    }
    pub fn running(&self) -> bool {
        self.inner.lock().unwrap().child.is_some()
    }
    pub fn idle_ms(&self) -> u64 {
        now_ms().saturating_sub(self.last_used.load(Ordering::Relaxed))
    }

    fn args(&self, resume: Option<&str>, sources: Option<&str>) -> Vec<String> {
        let c = config();
        let pick = |own: &str, key: &str| if own.is_empty() { c["claude"][key].as_str().unwrap_or("").to_string() } else { own.to_string() };
        let (model, effort) = (pick(&self.cfg.model, "model"), pick(&self.cfg.effort, "effort"));
        let mut a: Vec<String> = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages", "--verbose",
            "--tools", "Read,Grep,Glob", "--permission-mode", "dontAsk", "--disallowedTools", "mcp__*", "--strict-mcp-config", "--system-prompt"].iter().map(|s| s.to_string()).collect();
        a.push(self.cfg.system_prompt.clone());
        if !model.is_empty() { a.push("--model".into()); a.push(model); }
        if !effort.is_empty() { a.push("--effort".into()); a.push(effort); }
        for d in &self.cfg.add_dirs { a.push("--add-dir".into()); a.push(d.to_string_lossy().into_owned()); }
        if let Some(id) = resume { a.push("--resume".into()); a.push(id.to_string()); }
        if let Some(s) = sources { a.push("--setting-sources".into()); a.push(s.to_string()); }
        a
    }

    fn spawn(&self, inner: &mut Inner) -> Result<(), String> {
        let (bin, pre) = command();
        let sources = setting_sources(None);
        let mut cmd = Command::new(&bin);
        cmd.args(pre).args(self.args(inner.session_id.as_deref(), sources.as_deref())).current_dir(&self.cfg.cwd).env("MARGIN", "1")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { format!("Cannot run \"{bin}\". Install Claude Code and sign in.") } else { format!("Cannot run \"{bin}\": {e}") })?;
        let (tx, rx) = mpsc::channel();
        let stdout = child.stdout.take().unwrap();
        std::thread::spawn(move || {
            for line in BufReader::with_capacity(64 * 1024, stdout).lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() { continue; }
                if let Ok(v) = serde_json::from_str::<Value>(&line) { if tx.send(Line::Msg(v)).is_err() { return; } }
            }
            let _ = tx.send(Line::Eof);
        });
        let tail = Arc::new(Mutex::new(String::new()));
        let (tail2, mut stderr) = (tail.clone(), child.stderr.take().unwrap());
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while let Ok(n) = stderr.read(&mut buf) {
                if n == 0 { break; }
                let mut t = tail2.lock().unwrap();
                t.push_str(&String::from_utf8_lossy(&buf[..n]));
                if t.len() > 4000 { *t = tail_chars(&t, 2000).to_string(); }
            }
        });
        inner.stdin = child.stdin.take();
        inner.rx = Some(rx);
        inner.stderr = tail;
        inner.resumed = inner.session_id.is_some();
        inner.with_sources = sources.is_some();
        inner.child = Some(child);
        Ok(())
    }

    fn reap(inner: &mut Inner) {
        if let Some(c) = inner.child.as_mut() {
            if matches!(c.try_wait(), Ok(Some(_)) | Err(_)) { inner.child = None; inner.stdin = None; inner.rx = None; }
        }
    }

    fn kill(inner: &mut Inner, signal: i32) {
        inner.stdin = None;
        inner.rx = None;
        if let Some(c) = inner.child.take() { kill_later(c, signal); }
    }

    /// warm() - start the process now so that the first question does not wait for it.
    pub fn warm(&self) {
        if self.busy() { return; }
        let mut inner = self.inner.lock().unwrap();
        Self::reap(&mut inner);
        if inner.child.is_none() { let _ = self.spawn(&mut inner); }
        self.last_used.store(now_ms(), Ordering::Relaxed);
    }

    /// interrupt() - stop the turn in flight. Return: true if there was one.
    pub fn interrupt(&self) -> bool {
        if !self.busy() { return false; }
        self.stop.store(true, Ordering::Relaxed);
        true
    }

    /// close() - stop the process. The next ask() starts a new one and resumes the session.
    pub fn close(&self) {
        if self.busy() { self.stop.store(true, Ordering::Relaxed); }
        Self::kill(&mut self.inner.lock().unwrap(), libc::SIGTERM);
    }

    /// ask() - send one message and stream the reply.
    /// @text:    the user message (see prompt::build_turn()).
    /// @images:  [(media type, base64 data)] attached to the message.
    /// @emit:    receives parser events (start, delta, end) and {type:"status", text}.
    ///
    /// Turns run one at a time, in order. Return: the turn_end payload
    /// {type, ok, ms, firstMs, model, cost, stray, text, error}; the caller forwards it.
    pub fn ask(&self, text: &str, images: &[(String, String)], timeout: Duration, emit: &mut dyn FnMut(Value)) -> Value {
        let _turn = self.turn.lock().unwrap();
        self.busy.store(true, Ordering::Relaxed);
        self.stop.store(false, Ordering::Relaxed);
        let t0 = Instant::now();
        let mut parser = OpParser::new();
        let (mut acc, mut model, mut first_ms) = (String::new(), Value::Null, None::<u64>);
        let (mut saw_delta, mut thinking) = (false, false);
        let mut content = vec![json!({ "type": "text", "text": text })];
        for (media, data) in images { content.push(json!({ "type": "image", "source": { "type": "base64", "media_type": media, "data": data } })); }
        let line = json!({ "type": "user", "message": { "role": "user", "content": content }, "parent_tool_use_id": null }).to_string() + "\n";

        let mut attempt = 0;
        let outcome: Result<(Value, Value), String> = 'turn: loop {
            attempt += 1;
            let rx = {
                let mut inner = self.inner.lock().unwrap();
                Self::reap(&mut inner);
                if inner.child.is_none() { if let Err(e) = self.spawn(&mut inner) { break Err(e); } }
                let wrote = inner.stdin.as_mut().map(|s| s.write_all(line.as_bytes()).and_then(|_| s.flush()).is_ok()).unwrap_or(false);
                if !wrote {
                    Self::kill(&mut inner, libc::SIGTERM);
                    if attempt < 2 { continue; }
                    break Err("Claude is not accepting input.".into());
                }
                inner.rx.take().expect("a running process has a receiver")
            };
            let mut heard = false;
            loop {
                // Checked on every pass: a reply that streams without pause must still stop at once.
                let stopped = self.stop.load(Ordering::Relaxed);
                if stopped || t0.elapsed() > timeout {
                    Self::kill(&mut self.inner.lock().unwrap(), libc::SIGINT);
                    break 'turn Err(if stopped { "stopped".into() } else { "timed out".into() });
                }
                match rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(Line::Msg(m)) => {
                        heard = true;
                        if let Some(id) = m["session_id"].as_str() { self.inner.lock().unwrap().session_id = Some(id.to_string()); }
                        match m["type"].as_str().unwrap_or("") {
                            "system" if m["subtype"] == "init" => { model = m["model"].clone(); self.inner.lock().unwrap().model = model.clone(); emit(json!({ "type": "status", "text": "connected", "model": model })); }
                            "stream_event" => {
                                let e = &m["event"];
                                let (et, dt) = (e["type"].as_str().unwrap_or(""), e["delta"]["type"].as_str().unwrap_or(""));
                                if et == "content_block_delta" && dt == "text_delta" {
                                    let piece = e["delta"]["text"].as_str().unwrap_or("");
                                    if first_ms.is_none() { let ms = t0.elapsed().as_millis() as u64; first_ms = Some(ms); emit(json!({ "type": "status", "text": "writing", "firstMs": ms })); }
                                    saw_delta = true;
                                    acc.push_str(piece);
                                    parser.feed(piece, &mut |ev| emit(ev.to_json()));
                                } else if et == "content_block_delta" && dt == "thinking_delta" {
                                    if !thinking { thinking = true; emit(json!({ "type": "status", "text": "thinking" })); }
                                } else if et == "content_block_start" && e["content_block"]["type"] == "tool_use" {
                                    emit(json!({ "type": "status", "text": "looking", "tool": e["content_block"]["name"] }));
                                }
                            }
                            "assistant" => {
                                for c in m["message"]["content"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
                                    if c["type"] == "tool_use" {
                                        let detail = c["input"]["file_path"].as_str().or(c["input"]["pattern"].as_str()).unwrap_or("");
                                        emit(json!({ "type": "status", "text": "looking", "tool": c["name"], "detail": detail }));
                                    } else if c["type"] == "text" && !saw_delta {          // no partial messages arrived: use the whole block
                                        let piece = c["text"].as_str().unwrap_or("");
                                        acc.push_str(piece);
                                        parser.feed(piece, &mut |ev| emit(ev.to_json()));
                                    }
                                }
                                saw_delta = false;
                            }
                            "result" => {
                                let failed = m["is_error"] == true;
                                let (resumed, with_sources) = { let mut inner = self.inner.lock().unwrap(); inner.rx = Some(rx); (inner.resumed, inner.with_sources) };
                                if failed {
                                    let msg = m["result"].as_str().map(String::from)
                                        .or_else(|| m["errors"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("; ")).filter(|s| !s.is_empty()))
                                        .or_else(|| m["subtype"].as_str().map(String::from)).unwrap_or_else(|| "error".into());
                                    if resumed && attempt < 2 && acc.is_empty() && msg.to_lowercase().contains("no conversation found") {
                                        let mut inner = self.inner.lock().unwrap();
                                        inner.session_id = None;
                                        Self::kill(&mut inner, libc::SIGTERM);
                                        continue 'turn;
                                    }
                                    if attempt < 3 && acc.is_empty() && sources_failed(with_sources, &msg) {          // could not sign in without the settings files: once more with them
                                        Self::kill(&mut self.inner.lock().unwrap(), libc::SIGTERM);
                                        continue 'turn;
                                    }
                                    break 'turn Err(msg);
                                }
                                break 'turn Ok((m["total_cost_usd"].clone(), Value::Null));
                            }
                            _ => {}
                        }
                    }
                    Ok(Line::Eof) | Err(RecvTimeoutError::Disconnected) => {
                        if !heard { std::thread::sleep(Duration::from_millis(60)); }          // a process that refused its arguments: let its complaint arrive
                        let mut inner = self.inner.lock().unwrap();
                        let tail = inner.stderr.lock().unwrap().trim().lines().last().unwrap_or("").to_string();
                        let resumed = inner.resumed;
                        Self::kill(&mut inner, libc::SIGTERM);
                        if !heard && attempt < 3 && sources_failed(inner.with_sources, &tail) { continue 'turn; }
                        if !heard && resumed && attempt < 2 {                     // the stored session could not be resumed: start a new one
                            inner.session_id = None;
                            continue 'turn;
                        }
                        break 'turn Err(format!("Claude exited before finishing. {tail}").trim().to_string());
                    }
                    Err(RecvTimeoutError::Timeout) => {}
                }
            }
        };
        let stray = parser.end(&mut |ev| emit(ev.to_json()));
        if model.is_null() { model = self.inner.lock().unwrap().model.clone(); }
        self.busy.store(false, Ordering::Relaxed);
        self.last_used.store(now_ms(), Ordering::Relaxed);
        let (ok, cost, error) = match outcome { Ok((cost, _)) => (true, cost, Value::Null), Err(e) => (false, Value::Null, Value::String(e)) };
        json!({ "type": "turn_end", "ok": ok, "ms": t0.elapsed().as_millis() as u64, "firstMs": first_ms, "model": model, "cost": cost, "stray": stray, "text": acc, "error": error })
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Ok(mut inner) = self.inner.lock() { Self::kill(&mut inner, libc::SIGTERM); }
    }
}

/// Kill - lets another thread stop a once() call.
#[derive(Clone, Default)]
pub struct Kill(Arc<AtomicBool>);

impl Kill {
    /// kill() - stop the call. once() sees it within 20 ms, ends the process and returns Err("stopped").
    pub fn kill(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    pub fn killed(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

pub struct OnceOpts<'a> {
    pub cwd: Option<PathBuf>,
    pub add_dirs: Vec<PathBuf>,
    pub system_prompt: &'a str,
    pub schema: Option<&'a Value>,
    pub model: &'a str,
    pub effort: &'a str,
    pub tools: &'a str,
    pub timeout: Duration,
    /// Value for --setting-sources. None: claude.settingSources of the configuration.
    pub setting_sources: Option<&'a str>,
    /// Environment variables added to the process.
    pub env: &'a [(&'a str, &'a str)],
    /// A handle that stops the call from another thread.
    pub kill: Option<&'a Kill>,
}

impl Default for OnceOpts<'_> {
    fn default() -> Self {
        OnceOpts { cwd: None, add_dirs: vec![], system_prompt: "", schema: None, model: "", effort: "", tools: "", timeout: Duration::from_secs(60), setting_sources: None, env: &[], kill: None }
    }
}

/// strip_fence() - remove a Markdown code fence around a reply.
fn strip_fence(s: &str) -> &str {
    let t = s.trim();
    let Some(rest) = t.strip_prefix("```") else { return t };
    let rest = rest.split_once('\n').map(|(_, r)| r).unwrap_or(rest);
    rest.trim_end().strip_suffix("```").unwrap_or(rest).trim()
}

/// once() - run a single request to completion, optionally with a JSON schema, for background
/// analysis and for coach turns.
///
/// A start that cannot sign in with --setting-sources is repeated once without the flag, within
/// the same time limit.
///
/// Return: (data, text). data is the object that matches the schema, or Null without one.
/// Err("stopped") when @o.kill was used, Err("Claude took too long") at the time limit.
pub fn once(prompt: &str, o: &OnceOpts) -> Result<(Value, String), String> {
    let deadline = Instant::now() + o.timeout;
    let sources = setting_sources(o.setting_sources);
    match once_run(prompt, o, sources.as_deref(), deadline) {
        Err(e) if !o.kill.is_some_and(Kill::killed) && sources_failed(sources.is_some(), &e) => once_run(prompt, o, None, deadline),
        r => r,
    }
}

/// once_run() - one process of once(). @sources: value for --setting-sources, if the flag is passed.
fn once_run(prompt: &str, o: &OnceOpts, sources: Option<&str>, deadline: Instant) -> Result<(Value, String), String> {
    let (bin, pre) = command();
    let c = config();
    let mut a: Vec<String> = pre;
    for s in ["-p", "--output-format", "json", "--tools", o.tools, "--permission-mode", "dontAsk", "--disallowedTools", "mcp__*", "--strict-mcp-config", "--no-session-persistence"] { a.push(s.into()); }
    if !o.system_prompt.is_empty() { a.push("--system-prompt".into()); a.push(o.system_prompt.into()); }
    if let Some(s) = o.schema { a.push("--json-schema".into()); a.push(s.to_string()); }
    let model = if o.model.is_empty() { c["claude"]["model"].as_str().unwrap_or("") } else { o.model };
    let effort = if o.effort.is_empty() { c["claude"]["effort"].as_str().unwrap_or("") } else { o.effort };
    if !model.is_empty() { a.push("--model".into()); a.push(model.into()); }
    if !effort.is_empty() { a.push("--effort".into()); a.push(effort.into()); }
    for d in &o.add_dirs { a.push("--add-dir".into()); a.push(d.to_string_lossy().into_owned()); }
    if let Some(s) = sources { a.push("--setting-sources".into()); a.push(s.into()); }
    let mut cmd = Command::new(&bin);
    cmd.args(a).env("MARGIN", "1").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for (k, v) in o.env { cmd.env(k, v); }
    if let Some(d) = &o.cwd { cmd.current_dir(d); }
    let mut child = cmd.spawn().map_err(|e| format!("Cannot run \"{bin}\": {e}"))?;
    if let Some(mut stdin) = child.stdin.take() { let _ = stdin.write_all(prompt.as_bytes()); }
    let (mut stdout, mut stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || { let mut s = String::new(); let _ = stdout.read_to_string(&mut s); let _ = tx.send(s); });
    let err_tail = Arc::new(Mutex::new(String::new()));
    let err2 = err_tail.clone();
    std::thread::spawn(move || { let mut s = String::new(); let _ = stderr.read_to_string(&mut s); *err2.lock().unwrap() = tail_chars(&s, 600).to_string(); });
    let out = loop {
        if o.kill.is_some_and(Kill::killed) { kill_later(child, libc::SIGTERM); return Err("stopped".into()); }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() { kill_later(child, libc::SIGTERM); return Err("Claude took too long".into()); }
        // With a kill handle the wait is cut into short pieces, so a stop is acted on at once.
        match rx.recv_timeout(if o.kill.is_some() { left.min(Duration::from_millis(20)) } else { left }) {
            Ok(s) => { let _ = child.wait(); break s; }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => { let _ = child.wait(); break String::new(); }
        }
    };
    let mut m: Value = serde_json::from_str(out.trim()).map_err(|_| { let e = err_tail.lock().unwrap().trim().to_string(); if e.is_empty() { "no output from Claude".to_string() } else { e } })?;
    if let Value::Array(items) = &m { m = items.iter().find(|x| x["type"] == "result").cloned().unwrap_or(Value::Null); }
    let text = m["result"].as_str().unwrap_or("").to_string();
    if m["is_error"] == true { return Err(if text.is_empty() { "Claude reported an error".into() } else { text }); }
    if o.schema.is_none() { return Ok((Value::Null, text)); }
    let data = if m["structured_output"].is_object() { m["structured_output"].clone() } else { serde_json::from_str(strip_fence(&text)).unwrap_or(Value::Null) };
    if data.is_object() { Ok((data, text)) } else { Err("the reply did not match the schema".into()) }
}

/// auth_status() - {loggedIn, subscriptionType} from `claude auth status`, cached for five minutes.
pub fn auth_status() -> Value {
    static CACHE: OnceLock<Mutex<Option<(Instant, Value)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    if let Some((t, v)) = cache.lock().unwrap().as_ref() { if t.elapsed() < Duration::from_secs(300) && v["loggedIn"] == true { return v.clone(); } }
    let (bin, pre) = command();
    let v = match Command::new(&bin).args(pre).args(["auth", "status", "--json"]).stdin(Stdio::null()).stderr(Stdio::null()).output() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({ "loggedIn": false, "error": "Claude Code is not installed" }),
        Err(e) => json!({ "loggedIn": false, "error": e.to_string() }),
        Ok(o) => match serde_json::from_slice::<Value>(&o.stdout) {
            Ok(j) => json!({ "loggedIn": j["loggedIn"] == true, "subscriptionType": j["subscriptionType"], "authMethod": j["authMethod"] }),
            Err(_) => json!({ "loggedIn": false, "error": "could not read the sign-in status" }),
        },
    };
    *cache.lock().unwrap() = Some((Instant::now(), v.clone()));
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_failed_sign_in_is_told_from_other_errors() {
        for m in ["Not logged in · Please run /login", "Invalid API key · Fix external API key", "error: unknown option '--setting-sources'", "OAuth authentication is currently not supported", "401 Unauthorized"] { assert!(start_failed(m), "{m}"); }
        for m in ["mock failure", "Claude took too long", "stopped", "no conversation found with session ID x", "the reply did not match the schema", "rate limit reached"] { assert!(!start_failed(m), "{m}"); }
        assert!(!sources_failed(false, "Not logged in · Please run /login"), "a process started without the flag is not started again");
        assert!(!sources_failed(true, "mock failure"));
        let d = OnceOpts::default();
        assert!(d.setting_sources.is_none() && d.env.is_empty() && d.kill.is_none() && d.timeout == Duration::from_secs(60));
        let k = Kill::default();
        let k2 = k.clone();
        assert!(!k.killed());
        k2.kill();
        assert!(k.killed(), "a clone stops the same call");
    }

    #[test]
    fn fences() {
        assert_eq!(strip_fence("```json\n{\"a\":1}\n```"), "{\"a\":1}");
        assert_eq!(strip_fence("  {\"a\":1} "), "{\"a\":1}");
        assert_eq!(strip_fence("```\nx\n```"), "x");
    }
}
