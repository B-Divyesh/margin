//! claude.rs - one long-lived Claude Code process per document, driven over the Agent SDK
//! control protocol.
//!
//! Margin does not talk to an API and holds no credentials. It runs the user's own `claude`
//! command in print mode with streaming JSON on stdin and stdout, so answers come from the
//! account the user is signed into in Claude Code.
//!
//!     margin ── stdin:  user message, control_request (initialize, interrupt, set_model,
//!            │          get_context_usage), control_response (answers to the CLI)
//!            ◀─ stdout: stream_event / assistant / user (replay) / result / rate_limit_event,
//!                       control_request (can_use_tool, mcp_message, hook_callback),
//!                       control_response (answers to Margin)
//!
//! The control protocol is the one the official Agent SDKs speak; it has no separate wire
//! specification. Its message shapes follow claude-agent-sdk-python (MIT) and were checked
//! against the installed CLI (README 9.6). Three threads per process:
//!
//!   reader    reads stdout. A control_request from the CLI is answered by the Host on a
//!             thread of its own (a permission may wait for the reader's key); a
//!             control_response is handed to the request that waits for it; everything
//!             else goes to the turn in flight.
//!   stderr    keeps the last 2000 characters for error messages.
//!   turn      the caller of ask(), which writes the question and reads until the result.
//!
//! Every user message carries a uuid of its own. Claude Code reports which message it works on
//! (command_lifecycle queued / started / completed / cancelled, with command_uuid) and which
//! messages a result answers (user_message_uuids), so ask() reads only what belongs to its own
//! turn: the text of another message is not shown, and its result is not taken for this turn's.
//!
//! Stop sends the interrupt request with cancel_queued, and keeps the process: the turn ends with
//! the result subtype error_during_execution, which is reported as "stopped", and a question that
//! was written into the turn but not yet taken up is cancelled with it. No question is written
//! into a turn once it was stopped. A turn that ends with a question of its own still unanswered
//! (a CLI that does not cancel queued messages would answer it later, into the next turn) ends
//! the process instead; so does one that gets no result within 3 s of the interrupt. The next
//! question then resumes the conversation in a new process.
//!
//! A question asked while a turn runs is written at once ("steering"). Claude Code takes it into
//! the running turn at its next step, or answers it in a turn of its own right after; ask() reads
//! on until every question of its turn is answered.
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
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// command() - the program and leading arguments that run Claude Code.
/// MARGIN_CLAUDE_CMD replaces the configured command; the tests use it to substitute a mock.
pub fn command() -> (String, Vec<String>) {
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

// ------------------------------------------------------------------------------------ host

/// Cancel - set when Claude Code withdraws a request it sent (control_cancel_request), for
/// example a permission it asked for before the turn was interrupted.
#[derive(Clone, Default)]
pub struct Cancel(Arc<AtomicBool>);

impl Cancel {
    pub fn cancelled(&self) -> bool { self.0.load(Ordering::SeqCst) }
    pub fn cancel(&self) { self.0.store(true, Ordering::SeqCst) }
}

/// Host - what Claude Code calls back into while a session runs.
///
/// Each call runs on a thread of its own and may block: a permission can wait for the reader.
pub trait Host: Send + Sync {
    /// mcp() - answer one JSON-RPC message for the in-process MCP server @server.
    /// Return: the JSON-RPC response; Null for a notification.
    fn mcp(&self, server: &str, msg: &Value) -> Value;
    /// permit() - answer can_use_tool. @req: {tool_name, input, tool_use_id, ...}.
    /// Return: {behavior:"allow", updatedInput} or {behavior:"deny", message}.
    fn permit(&self, req: &Value, cancel: &Cancel) -> Value;
    /// hook() - answer a hook_callback registered at initialize.
    /// Return: the hook output, e.g. {continue: true}.
    fn hook(&self, callback: &str, input: &Value, cancel: &Cancel) -> Value;
}

// ------------------------------------------------------------------------------------ session

#[derive(Clone, Debug, PartialEq)]
pub struct SessionCfg {
    pub cwd: PathBuf,
    pub add_dirs: Vec<PathBuf>,
    pub system_prompt: String,
    /// "" means the configured model, which in turn may be "" for the CLI's default.
    pub model: String,
    pub effort: String,
    /// Value of --tools: the built-in tools Claude may use.
    pub tools: String,
    /// Value of --allowedTools: tools that run without a permission request.
    pub allowed: Vec<String>,
    /// Value of --disallowedTools: tools, or whole MCP servers (mcp__name), Claude may not use.
    pub disallowed: Vec<String>,
    /// Names of in-process MCP servers (type "sdk"), answered by the Host.
    pub sdk_servers: Vec<String>,
    /// Plugin directories (--plugin-dir): skills and subagents.
    pub plugin_dirs: Vec<PathBuf>,
    /// --setting-sources for this session; None takes claude.settingSources.
    pub sources: Option<String>,
    /// Pass --strict-mcp-config: no MCP server but the ones named here.
    pub strict_mcp: bool,
    /// Hooks registered at initialize: (event, matcher, callback id).
    pub hooks: Vec<(String, String, String)>,
    /// What the session is for, in the usage record: "ask", "connect".
    pub kind: String,
}

impl SessionCfg {
    /// plain() - the settings of a session with read-only tools, no host and no hooks.
    #[cfg(test)]
    pub fn plain(cwd: PathBuf, system_prompt: String) -> Self {
        SessionCfg { cwd, add_dirs: vec![], system_prompt, model: String::new(), effort: String::new(), tools: "Read,Grep,Glob".into(), allowed: vec![], disallowed: vec![], sdk_servers: vec![], plugin_dirs: vec![], sources: None, strict_mcp: true, hooks: vec![], kind: "ask".into() }
    }
}

/// TurnOpts - what one question changes for its own turn only.
#[derive(Default, Clone)]
pub struct TurnOpts {
    /// A model for this turn (set_model before it, the session's model again after it).
    pub model: Option<String>,
    /// Set by another thread to stop this turn, also before it has begun (POST /stop).
    pub cancel: Option<Arc<AtomicBool>>,
    /// The caller counted this turn as waiting already (Session::enqueue()), before the thread
    /// that runs it started: ask() only takes it off the count once the turn begins.
    pub enqueued: bool,
}

/// Sent - the user messages of the turn in flight.
#[derive(Default)]
struct Sent {
    /// steer() may write into the turn; false once it has read its last result or was stopped.
    open: bool,
    /// (uuid, text) of every user message written during the turn, its own question first.
    msgs: Vec<(String, String)>,
}

enum Line {
    Msg(Value),
    Eof,
}

type Writer = Arc<Mutex<Option<ChildStdin>>>;
type Pending = Arc<Mutex<HashMap<String, Sender<Value>>>>;

/// write_line() - write one JSON line to the process. Return: false if it is gone.
fn write_line(w: &Writer, v: &Value) -> bool {
    let mut g = w.lock().unwrap();
    let Some(s) = g.as_mut() else { return false };
    let ok = s.write_all((v.to_string() + "\n").as_bytes()).and_then(|_| s.flush()).is_ok();
    if !ok { *g = None; }
    ok
}

struct Inner {
    child: Option<Child>,
    stdin: Writer,
    rx: Option<Receiver<Line>>,
    session_id: Option<String>,
    stderr: Arc<Mutex<String>>,
    resumed: bool,
    /// The model the running process reports (system/init).
    model: Value,
    /// The running process was started with --setting-sources.
    with_sources: bool,
    /// The last total_cost_usd of the running process: the CLI reports a running total.
    cost_seen: f64,
}

pub struct Session {
    pub cfg: SessionCfg,
    host: Option<Arc<dyn Host>>,
    inner: Mutex<Inner>,
    turn: Mutex<()>,
    /// Turns waiting for the running one to end: while one waits, a question is not steered into
    /// the running turn (it would be answered before the waiting one, under the wrong turn).
    queued: AtomicU64,
    stop: AtomicBool,
    busy: AtomicBool,
    last_used: AtomicU64,
    pending: Pending,
    seq: AtomicU64,
    /// The user messages of the turn in flight.
    sent: Mutex<Sent>,
    /// The running process names the user messages a result answers (user_message_uuids).
    named: AtomicBool,
    /// The running process echoes the user messages it takes up (--replay-user-messages).
    echoes: AtomicBool,
    /// What the process said at initialize and system/init: {initialize, init}.
    info: Arc<Mutex<Value>>,
    /// The model to switch to before the next turn, set by switch_model().
    want_model: Mutex<Option<String>>,
    /// The model the session runs at after a switch_model(); None: the configured one.
    normal: Mutex<Option<String>>,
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

/// new_uuid() - a random version 4 UUID: the id of one user message.
fn new_uuid() -> String {
    let mut h: Vec<u8> = crate::util::random_hex(16).into_bytes();
    h[12] = b'4';
    h[16] = b"89ab"[(h[16] as char).to_digit(16).unwrap_or(0) as usize & 3];
    let h = String::from_utf8(h).unwrap_or_default();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

/// user_line() - a user message with text and images, under the id @uuid.
fn user_line(uuid: &str, text: &str, images: &[(String, String)]) -> Value {
    let mut content = vec![json!({ "type": "text", "text": text })];
    for (media, data) in images { content.push(json!({ "type": "image", "source": { "type": "base64", "media_type": media, "data": data } })); }
    json!({ "type": "user", "uuid": uuid, "message": { "role": "user", "content": content }, "parent_tool_use_id": null })
}

/// replay() - (uuid, text) of a user message Claude Code echoed back, if @m is such an echo.
/// The uuid is "" when the CLI does not give one.
fn replay(m: &Value) -> Option<(String, String)> {
    if m["type"] != "user" || m["isReplay"] != true || !m["local_command_run"].is_null() { return None; }
    let text = m["message"]["content"].as_array()?.iter().find(|c| c["type"] == "text").and_then(|c| c["text"].as_str())?;
    Some((m["uuid"].as_str().unwrap_or("").to_string(), text.to_string()))
}

/// result_names() - the uuids of the user messages a result answers; empty from a CLI that
/// does not say.
fn result_names(m: &Value) -> Vec<String> {
    match m["user_message_uuids"].as_array() {
        Some(a) => a.iter().filter_map(Value::as_str).map(String::from).collect(),
        None => m["user_message_uuid"].as_str().map(|u| vec![u.to_string()]).unwrap_or_default(),
    }
}

/// result_error() - the message of a failed result.
fn result_error(m: &Value) -> String {
    m["result"].as_str().filter(|s| !s.is_empty()).map(String::from)
        .or_else(|| m["errors"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("; ")).filter(|s| !s.is_empty()))
        .or_else(|| m["subtype"].as_str().map(String::from)).unwrap_or_else(|| "error".into())
}

impl Session {
    #[cfg(test)]
    pub fn new(cfg: SessionCfg, session_id: Option<String>) -> Self {
        Self::with_host(cfg, session_id, None)
    }

    /// with_host() - a session whose control requests are answered by @host.
    pub fn with_host(cfg: SessionCfg, session_id: Option<String>, host: Option<Arc<dyn Host>>) -> Self {
        Session {
            cfg,
            host,
            inner: Mutex::new(Inner { child: None, stdin: Arc::new(Mutex::new(None)), rx: None, session_id, stderr: Default::default(), resumed: false, model: Value::Null, with_sources: false, cost_seen: 0.0 }),
            turn: Mutex::new(()),
            queued: AtomicU64::new(0),
            stop: AtomicBool::new(false),
            busy: AtomicBool::new(false),
            last_used: AtomicU64::new(now_ms()),
            pending: Default::default(),
            seq: AtomicU64::new(0),
            sent: Mutex::new(Sent::default()),
            named: AtomicBool::new(false),
            echoes: AtomicBool::new(false),
            info: Arc::new(Mutex::new(json!({}))),
            want_model: Mutex::new(None),
            normal: Mutex::new(None),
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
    /// info() - {initialize: the CLI's answer to initialize, init: the last system/init}.
    pub fn info(&self) -> Value {
        self.info.lock().unwrap().clone()
    }
    /// model() - the model the running process reported, or Null.
    pub fn model(&self) -> Value {
        self.inner.lock().unwrap().model.clone()
    }

    fn args(&self, resume: Option<&str>, sources: Option<&str>) -> Vec<String> {
        let c = config();
        let cfg = &self.cfg;
        let pick = |own: &str, key: &str| if own.is_empty() { c["claude"][key].as_str().unwrap_or("").to_string() } else { own.to_string() };
        let model = self.normal.lock().unwrap().clone().unwrap_or_else(|| pick(&cfg.model, "model"));
        let effort = pick(&cfg.effort, "effort");
        let mut a: Vec<String> = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--include-partial-messages", "--verbose", "--replay-user-messages",
            "--permission-mode", "default", "--permission-prompt-tool", "stdio"].iter().map(|s| s.to_string()).collect();
        a.push("--tools".into()); a.push(cfg.tools.clone());
        if !cfg.allowed.is_empty() { a.push("--allowedTools".into()); a.push(cfg.allowed.join(",")); }
        if !cfg.disallowed.is_empty() { a.push("--disallowedTools".into()); a.push(cfg.disallowed.join(",")); }
        if !cfg.sdk_servers.is_empty() {
            let servers: serde_json::Map<String, Value> = cfg.sdk_servers.iter().map(|n| (n.clone(), json!({ "type": "sdk", "name": n }))).collect();
            a.push("--mcp-config".into()); a.push(json!({ "mcpServers": servers }).to_string());
        }
        if cfg.strict_mcp { a.push("--strict-mcp-config".into()); }
        for d in &cfg.plugin_dirs { a.push("--plugin-dir".into()); a.push(d.to_string_lossy().into_owned()); }
        a.push("--system-prompt".into()); a.push(cfg.system_prompt.clone());
        if !model.is_empty() { a.push("--model".into()); a.push(model); }
        if !effort.is_empty() { a.push("--effort".into()); a.push(effort); }
        for d in &cfg.add_dirs { a.push("--add-dir".into()); a.push(d.to_string_lossy().into_owned()); }
        if let Some(id) = resume { a.push("--resume".into()); a.push(id.to_string()); }
        if let Some(s) = sources { a.push("--setting-sources".into()); a.push(s.to_string()); }
        a
    }

    fn spawn(&self, inner: &mut Inner) -> Result<(), String> {
        let (bin, pre) = command();
        let sources = setting_sources(self.cfg.sources.as_deref());
        let mut cmd = Command::new(&bin);
        cmd.args(pre).args(self.args(inner.session_id.as_deref(), sources.as_deref())).current_dir(&self.cfg.cwd).env("MARGIN", "1")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { format!("Cannot run \"{bin}\". Install Claude Code and sign in.") } else { format!("Cannot run \"{bin}\": {e}") })?;
        let writer: Writer = Arc::new(Mutex::new(child.stdin.take()));
        let (tx, rx) = mpsc::channel();
        let stdout = child.stdout.take().unwrap();
        let (w2, pending, host, info) = (writer.clone(), self.pending.clone(), self.host.clone(), self.info.clone());
        std::thread::spawn(move || {
            let cancels: Arc<Mutex<HashMap<String, Cancel>>> = Default::default();
            for line in BufReader::with_capacity(64 * 1024, stdout).lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() { continue; }
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                match v["type"].as_str().unwrap_or("") {
                    "control_request" => answer(&v, host.clone(), &w2, &cancels),
                    "control_response" => {
                        let id = v["response"]["request_id"].as_str().unwrap_or("").to_string();
                        if let Some(waiter) = pending.lock().unwrap().remove(&id) { let _ = waiter.send(v["response"].clone()); }
                    }
                    "control_cancel_request" => { if let Some(c) = cancels.lock().unwrap().get(v["request_id"].as_str().unwrap_or("")) { c.cancel(); } }
                    "keep_alive" => {}
                    _ => {
                        if v["type"] == "system" && v["subtype"] == "init" { info.lock().unwrap()["init"] = v.clone(); }
                        if tx.send(Line::Msg(v)).is_err() { return; }
                    }
                }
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
        inner.stdin = writer.clone();
        inner.rx = Some(rx);
        inner.stderr = tail;
        inner.resumed = inner.session_id.is_some();
        inner.with_sources = sources.is_some();
        inner.cost_seen = 0.0;
        inner.child = Some(child);
        self.named.store(false, Ordering::Relaxed);
        self.echoes.store(false, Ordering::Relaxed);
        // The first message is initialize: it registers the hooks. Its answer (commands, models,
        // agents) is kept for info(); nothing waits for it, since Claude Code reads its input in order.
        let mut hooks = serde_json::Map::new();
        for (event, matcher, id) in &self.cfg.hooks {
            let list = hooks.entry(event.clone()).or_insert_with(|| json!([]));
            list.as_array_mut().unwrap().push(json!({ "matcher": matcher, "hookCallbackIds": [id] }));
        }
        let (id, wait) = self.register();
        write_line(&writer, &json!({ "type": "control_request", "request_id": id, "request": { "subtype": "initialize", "hooks": if hooks.is_empty() { Value::Null } else { Value::Object(hooks) } } }));
        let (info, pending) = (self.info.clone(), self.pending.clone());
        let t0 = Instant::now();
        std::thread::spawn(move || {
            match wait.recv_timeout(Duration::from_secs(60)) {
                Ok(r) => { let mut i = info.lock().unwrap(); i["initialize"] = r["response"].clone(); i["initializeMs"] = json!(t0.elapsed().as_millis() as u64); }
                Err(_) => { pending.lock().unwrap().remove(&id); }                   // no answer (the process ended first): nobody waits any more
            }
        });
        Ok(())
    }

    /// register() - a fresh request id and the channel its control_response arrives on.
    fn register(&self) -> (String, Receiver<Value>) {
        let id = format!("mg-{}-{}", std::process::id(), self.seq.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        (id, rx)
    }

    /// control() - send a control request to the running process and wait for its answer.
    /// @req: e.g. {subtype: "set_model", model: "opus"}.
    ///
    /// Return: the response body, Err with the CLI's error, "not running", or "no answer".
    pub fn control(&self, req: Value, timeout: Duration) -> Result<Value, String> {
        let w = { let inner = self.inner.lock().unwrap(); if inner.child.is_none() { return Err("not running".into()); } inner.stdin.clone() };
        let (id, rx) = self.register();
        if !write_line(&w, &json!({ "type": "control_request", "request_id": id, "request": req })) { self.pending.lock().unwrap().remove(&id); return Err("not running".into()); }
        let r = rx.recv_timeout(timeout);
        self.pending.lock().unwrap().remove(&id);
        match r {
            Ok(r) if r["subtype"] == "success" => Ok(r["response"].clone()),
            Ok(r) => Err(r["error"].as_str().unwrap_or("error").to_string()),
            Err(_) => Err("no answer".into()),
        }
    }

    /// context_usage() - {tokens, max, percent} of the conversation, from get_context_usage.
    pub fn context_usage(&self) -> Option<Value> {
        let r = self.control(json!({ "subtype": "get_context_usage" }), Duration::from_secs(3)).ok()?;
        let tokens = r["totalTokens"].as_u64()?;
        Some(json!({ "tokens": tokens, "max": r["maxTokens"], "percent": r["percentage"] }))
    }

    /// switch_model() - use @model from the next turn on, without a new process.
    /// "" is the configured model (Claude Code's default when that is "" too). A model the
    /// session already runs at sends nothing.
    pub fn switch_model(&self, model: &str) {
        let m = if model.is_empty() { cfg_str("claude", "model") } else { model.to_string() };
        if self.normal_model() == m { return; }
        *self.want_model.lock().unwrap() = Some(m.clone());
        *self.normal.lock().unwrap() = Some(m);
    }

    /// current_model() - the model asked for, as the settings name it: the one of the last
    /// switch_model(), else the one the session started with ("" for the configured one).
    pub fn current_model(&self) -> String {
        self.normal.lock().unwrap().clone().unwrap_or_else(|| self.cfg.model.clone())
    }

    /// normal_model() - the model of this session outside a Deeper turn ("" for Claude Code's default).
    fn normal_model(&self) -> String {
        self.normal.lock().unwrap().clone().unwrap_or_else(|| if self.cfg.model.is_empty() { cfg_str("claude", "model") } else { self.cfg.model.clone() })
    }

    /// set_model() - switch the running process to @model ("" for Claude Code's default).
    fn set_model(&self, model: &str) -> Result<Value, String> {
        let r = self.control(json!({ "subtype": "set_model", "model": if model.is_empty() { Value::Null } else { json!(model) } }), Duration::from_secs(5))?;
        if let Some(m) = r["model"].as_str() { self.inner.lock().unwrap().model = json!(m); }
        Ok(r)
    }

    fn reap(inner: &mut Inner) {
        if let Some(c) = inner.child.as_mut() {
            if matches!(c.try_wait(), Ok(Some(_)) | Err(_)) { inner.child = None; *inner.stdin.lock().unwrap() = None; inner.rx = None; }
        }
    }

    fn kill(inner: &mut Inner, signal: i32) {
        *inner.stdin.lock().unwrap() = None;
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

    /// send_interrupt() - write the interrupt request; queued questions are cancelled with it.
    ///
    /// From here on steer() refuses: a question asked after Stop starts a turn of its own,
    /// which waits for this one to end instead of being written into it.
    fn send_interrupt(&self, w: &Writer) {
        self.sent.lock().unwrap().open = false;
        let (id, _rx) = self.register();
        self.pending.lock().unwrap().remove(&id);                              // nobody waits: ask() sees the result
        write_line(w, &json!({ "type": "control_request", "request_id": id, "request": { "subtype": "interrupt", "cancel_queued": true } }));
    }

    /// interrupt() - stop the turn in flight: the interrupt request is sent at once and the
    /// process is kept. Turns waiting behind it are not touched here; the caller stops them by
    /// their own flags (TurnOpts.cancel), so that each one ends before it writes anything.
    /// Return: true if there was a turn.
    pub fn interrupt(&self) -> bool {
        if !self.busy() { return false; }
        let w = self.inner.lock().unwrap().stdin.clone();
        self.stop.store(true, Ordering::SeqCst);
        self.send_interrupt(&w);
        true
    }

    /// steer() - write a question into the turn in flight.
    ///
    /// Claude Code takes it up at its next step, inside the running turn or as the next turn;
    /// ask() reads on until it is answered either way. Return: false if no turn runs, or the
    /// turn has read its last result or was stopped, or another turn waits for this one (the
    /// caller then starts a new turn).
    pub fn steer(&self, text: &str, images: &[(String, String)]) -> bool {
        if !self.busy() || self.queued.load(Ordering::SeqCst) > 0 { return false; }
        let w = self.inner.lock().unwrap().stdin.clone();
        let mut sent = self.sent.lock().unwrap();
        if !sent.open { return false; }
        let id = new_uuid();
        if !write_line(&w, &user_line(&id, text, images)) { return false; }
        sent.msgs.push((id, text.to_string()));
        true
    }

    /// enqueue() - count a turn as waiting before the thread that runs it calls ask() (with
    /// TurnOpts.enqueued): from now on no question is steered into the running turn.
    pub fn enqueue(&self) {
        self.queued.fetch_add(1, Ordering::SeqCst);
    }

    /// close() - stop the process. The next ask() starts a new one and resumes the session.
    pub fn close(&self) {
        if self.busy() { self.stop.store(true, Ordering::Relaxed); }
        Self::kill(&mut self.inner.lock().unwrap(), libc::SIGTERM);
    }

    /// ask() - send one message and stream the reply.
    /// @text:    the user message (see prompt::build_turn()).
    /// @images:  [(media type, base64 data)] attached to the message.
    /// @opts:    what changes for this turn only (a model), and a flag that stops it.
    /// @emit:    receives parser events (start, delta, end) and {type:"status", text}.
    ///
    /// Turns run one at a time, in order; a question for a running turn goes to steer().
    ///
    /// What belongs to this turn: the output of every message of its own (the question and
    /// the steered ones), told by uuid. A command_lifecycle "started" for another message hides
    /// the text that follows until one of this turn's starts again; a result that names only
    /// other messages is skipped. After the interrupt, a message of this turn that is neither
    /// answered nor cancelled within 300 ms ends the process (see the header).
    ///
    /// Return: the turn_end payload {type, ok, ms, firstMs, model, cost, stray, text, error,
    /// steered, limit}; the caller forwards it.
    pub fn ask(&self, text: &str, images: &[(String, String)], opts: &TurnOpts, timeout: Duration, emit: &mut dyn FnMut(Value)) -> Value {
        if !opts.enqueued { self.queued.fetch_add(1, Ordering::SeqCst); }
        let _turn = self.turn.lock().unwrap();
        self.queued.fetch_sub(1, Ordering::SeqCst);
        let cancelled = || opts.cancel.as_ref().is_some_and(|c| c.load(Ordering::SeqCst));
        self.busy.store(true, Ordering::Relaxed);
        self.stop.store(false, Ordering::SeqCst);
        let me = new_uuid();
        *self.sent.lock().unwrap() = Sent { open: true, msgs: vec![(me.clone(), text.to_string())] };
        let t0 = Instant::now();
        let mut parser = OpParser::new();
        let (mut acc, mut model, mut first_ms) = (String::new(), Value::Null, None::<u64>);
        let (mut saw_delta, mut thinking) = (false, false);
        let line = user_line(&me, text, images);
        let (mut cost, mut limit) = (0.0f64, Value::Null);
        let mut restore: Option<String> = None;
        // Per message of this turn: answered by a result, cancelled by Claude Code, echoed (taken up).
        let (mut answered, mut gone, mut taken) = (HashSet::<String>::new(), HashSet::<String>::new(), HashSet::<String>::new());
        // unsettled() - this turn's messages that may still get an answer of their own. A CLI that
        // names no messages: those not echoed, if it echoes at all; otherwise none can be told.
        let unsettled = |sent: &Sent, answered: &HashSet<String>, gone: &HashSet<String>, taken: &HashSet<String>| -> Vec<String> {
            let (named, echoes) = (self.named.load(Ordering::Relaxed), self.echoes.load(Ordering::Relaxed));
            sent.msgs.iter().map(|(u, _)| u).filter(|u| !answered.contains(*u) && !gone.contains(*u) && (named || echoes && !taken.contains(*u))).cloned().collect()
        };
        let mut live = false;                                                // the process is kept after the turn
        let settle_for = Duration::from_millis(300);

        let mut attempt = 0;
        let outcome: Result<(), String> = 'turn: loop {
            attempt += 1;
            if cancelled() { break Err("stopped".into()); }                  // stopped before it began: nothing is written
            let (rx, w) = {
                let mut inner = self.inner.lock().unwrap();
                Self::reap(&mut inner);
                if inner.child.is_some() && inner.rx.is_none() { Self::kill(&mut inner, libc::SIGTERM); }      // its output was left unread: start clean
                if inner.child.is_none() {
                    if let Err(e) = self.spawn(&mut inner) { break Err(e); }
                    self.want_model.lock().unwrap().take();                     // the new process was started with the session's model
                }
                (inner.rx.take().expect("a running process has a receiver"), inner.stdin.clone())
            };
            let give_back = |rx: Receiver<Line>| { self.inner.lock().unwrap().rx = Some(rx); };
            // A model asked for in the settings, then one for this turn only (Deeper): set_model, same process.
            if let Some(m) = self.want_model.lock().unwrap().take() { if let Err(e) = self.set_model(&m) { eprintln!("margin: could not switch the model to {m}: {e}"); } }
            restore = None;
            if let Some(m) = opts.model.as_deref().filter(|m| !m.is_empty()) {
                match self.set_model(m) { Ok(_) => restore = Some(self.normal_model()), Err(e) => eprintln!("margin: could not switch the model to {m}: {e}") }
            }
            if self.stop.load(Ordering::SeqCst) || cancelled() { gone.insert(me.clone()); give_back(rx); live = true; break 'turn Err("stopped".into()); }    // never written: nothing to settle
            if !write_line(&w, &line) {
                let mut inner = self.inner.lock().unwrap();
                Self::kill(&mut inner, libc::SIGTERM);
                if attempt < 2 { continue; }
                break Err("Claude is not accepting input.".into());
            }
            let mut heard = false;
            let mut foreign = false;                                         // the text now streaming answers an earlier turn's question
            let mut interrupted: Option<(Instant, bool)> = None;             // (when, sent once more)
            let mut settle: Option<Instant> = None;                          // the turn's own result is in; its other messages are awaited
            let mut reason = "stopped";
            loop {
                // Checked on every pass: a reply that streams without pause must still stop at once.
                let user_stop = self.stop.load(Ordering::SeqCst) || cancelled();
                if interrupted.is_none() && (user_stop || t0.elapsed() > timeout) {
                    interrupted = Some((Instant::now(), false));
                    if !user_stop { reason = "timed out"; }
                    if !self.stop.swap(true, Ordering::SeqCst) || !user_stop { self.send_interrupt(&w); }   // nobody sent one: the turn's flag or the time limit
                }
                if settle.is_some_and(|t| t.elapsed() > settle_for) { give_back(rx); live = true; break 'turn Err(reason.into()); }
                if let Some((t, again)) = interrupted {
                    if !again && t.elapsed() > Duration::from_secs(1) {      // it may have crossed the question on its way in
                        interrupted = Some((t, true));
                        self.send_interrupt(&w);
                    }
                    if t.elapsed() > Duration::from_secs(3) {                // no result after the interrupt: end the process, resume later
                        Self::kill(&mut self.inner.lock().unwrap(), libc::SIGINT);
                        break 'turn Err(reason.into());
                    }
                }
                match rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(Line::Msg(m)) => {
                        heard = true;
                        if let Some(id) = m["session_id"].as_str() { self.inner.lock().unwrap().session_id = Some(id.to_string()); }
                        if let Some((u, t)) = replay(&m) {
                            self.echoes.store(true, Ordering::Relaxed);
                            // taken into this turn; after its own result an echo starts a turn of its own instead
                            if settle.is_none() { if let Some((id, _)) = self.sent.lock().unwrap().msgs.iter().find(|(id, tx)| *id == u || *tx == t) { taken.insert(id.clone()); } }
                            continue;
                        }
                        match m["type"].as_str().unwrap_or("") {
                            "command_lifecycle" => {
                                let id = m["command_uuid"].as_str().unwrap_or("");
                                let ours = self.sent.lock().unwrap().msgs.iter().any(|(u, _)| u == id);
                                match m["state"].as_str().unwrap_or("") {
                                    "started" => foreign = !ours || settle.is_some(),
                                    "cancelled" if ours => {
                                        gone.insert(id.to_string());
                                        if interrupted.is_some() && unsettled(&self.sent.lock().unwrap(), &answered, &gone, &taken).is_empty() { give_back(rx); live = true; break 'turn Err(reason.into()); }
                                    }
                                    _ => {}
                                }
                            }
                            t if foreign && t != "result" && t != "rate_limit_event" => {}      // text, tools and status of an earlier turn's question
                            "system" if m["subtype"] == "init" => {
                                if model.is_null() || model != m["model"] { model = m["model"].clone(); self.inner.lock().unwrap().model = model.clone(); emit(json!({ "type": "status", "text": "connected", "model": model })); }
                            }
                            "system" if m["subtype"] == "api_retry" => {
                                let why = m["error"].as_str().or(m["error_status"].as_str()).unwrap_or("").to_string();
                                if why.contains("limit") { limit = json!({ "status": "retrying", "why": why }); crate::usage::limit_seen(&limit); }
                                emit(json!({ "type": "status", "text": "retrying", "why": why, "attempt": m["attempt"] }));
                            }
                            "rate_limit_event" => {
                                let info = &m["rate_limit_info"];
                                crate::usage::rate_limit(info);
                                if info["status"] == "rejected" { limit = info.clone(); emit(json!({ "type": "status", "text": "limit", "resetsAt": info["resetsAt"] })); }
                            }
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
                                        let detail = c["input"]["file_path"].as_str().or(c["input"]["pattern"].as_str()).or(c["input"]["block"].as_str()).or(c["input"]["query"].as_str()).unwrap_or("");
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
                                let total = m["total_cost_usd"].as_f64();
                                let (resumed, with_sources) = {
                                    let mut inner = self.inner.lock().unwrap();
                                    if let Some(t) = total { cost += if t >= inner.cost_seen { t - inner.cost_seen } else { t }; inner.cost_seen = t; }
                                    (inner.resumed, inner.with_sources)
                                };
                                // Whose result is it? Named: by its uuids; a result that names none of this turn's messages is skipped.
                                // Not named (an older CLI): the first message not yet answered, and those echoed while it ran.
                                let names = result_names(&m);
                                if !names.is_empty() { self.named.store(true, Ordering::Relaxed); }
                                let mine: Vec<String> = { let sent = self.sent.lock().unwrap(); names.iter().filter(|n| sent.msgs.iter().any(|(u, _)| u == *n)).cloned().collect() };
                                if !names.is_empty() && mine.is_empty() { foreign = false; continue; }
                                if mine.is_empty() {
                                    let first = self.sent.lock().unwrap().msgs.iter().map(|(u, _)| u).find(|u| !answered.contains(*u) && !gone.contains(*u)).cloned();
                                    answered.insert(first.unwrap_or_else(|| me.clone()));
                                    if settle.is_none() { answered.extend(taken.iter().cloned()); }
                                } else { answered.extend(mine); }
                                if interrupted.is_some() {
                                    // Stopped: the turn ends now, unless a message of its own may still be answered; then wait for it to settle.
                                    if unsettled(&self.sent.lock().unwrap(), &answered, &gone, &taken).is_empty() { give_back(rx); live = true; break 'turn Err(reason.into()); }
                                    settle.get_or_insert_with(Instant::now);
                                    foreign = true;
                                    continue;
                                }
                                foreign = false;
                                if failed {
                                    let msg = result_error(&m);
                                    let msg = if crate::usage::is_limit(&msg) { limit = json!({ "status": "rejected", "why": msg }); crate::usage::limit_seen(&limit); crate::usage::limit_message(&msg) } else { msg };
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
                                    give_back(rx);
                                    live = true;
                                    break 'turn Err(msg);
                                }
                                // A question written while this turn ran and not yet answered gets a result of its own.
                                {
                                    let mut sent = self.sent.lock().unwrap();
                                    if !unsettled(&sent, &answered, &gone, &taken).is_empty() { drop(sent); emit(json!({ "type": "status", "text": "writing", "steered": true })); continue; }
                                    sent.open = false;
                                }
                                give_back(rx);
                                live = true;
                                break 'turn Ok(());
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
                        if interrupted.is_some() { break 'turn Err(reason.into()); }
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
        let steered = {
            let mut sent = self.sent.lock().unwrap();
            sent.open = false;
            // A question of this turn that the process may still answer would land in the next turn: end the process.
            if live && !unsettled(&sent, &answered, &gone, &taken).is_empty() { Self::kill(&mut self.inner.lock().unwrap(), libc::SIGINT); }
            sent.msgs.len().saturating_sub(1)
        };
        let stray = parser.end(&mut |ev| emit(ev.to_json()));
        if let Some(m) = restore { let _ = self.set_model(&m); }
        if model.is_null() { model = self.inner.lock().unwrap().model.clone(); }
        if cost > 0.0 { crate::usage::record(&self.cfg.kind, cost); }
        self.busy.store(false, Ordering::Relaxed);
        self.last_used.store(now_ms(), Ordering::Relaxed);
        let (ok, error) = match outcome { Ok(()) => (true, Value::Null), Err(e) => (false, Value::String(e)) };
        json!({ "type": "turn_end", "ok": ok, "ms": t0.elapsed().as_millis() as u64, "firstMs": first_ms, "model": model, "cost": cost, "stray": stray, "text": acc, "error": error, "steered": steered, "limit": limit })
    }
}

/// answer() - answer one control request from Claude Code, on a thread of its own.
fn answer(v: &Value, host: Option<Arc<dyn Host>>, w: &Writer, cancels: &Arc<Mutex<HashMap<String, Cancel>>>) {
    let id = v["request_id"].clone();
    let req = v["request"].clone();
    let (w, cancels) = (w.clone(), cancels.clone());
    let key = id.as_str().unwrap_or("").to_string();
    let cancel = Cancel::default();
    cancels.lock().unwrap().insert(key.clone(), cancel.clone());
    std::thread::spawn(move || {
        let sub = req["subtype"].as_str().unwrap_or("");
        let body: Result<Value, String> = match (sub, host.as_ref()) {
            (_, None) => Err(format!("Margin does not answer {sub} here")),
            ("mcp_message", Some(h)) => {
                let r = h.mcp(req["server_name"].as_str().unwrap_or(""), &req["message"]);
                Ok(json!({ "mcp_response": if r.is_null() { json!({ "jsonrpc": "2.0", "result": {} }) } else { r } }))
            }
            ("can_use_tool", Some(h)) => Ok(h.permit(&req, &cancel)),
            ("hook_callback", Some(h)) => Ok(h.hook(req["callback_id"].as_str().unwrap_or(""), &req["input"], &cancel)),
            _ => Err(format!("unsupported control request {sub}")),
        };
        cancels.lock().unwrap().remove(&key);
        let response = match body {
            Ok(b) => json!({ "subtype": "success", "request_id": id, "response": b }),
            Err(e) => json!({ "subtype": "error", "request_id": id, "error": e }),
        };
        write_line(&w, &json!({ "type": "control_response", "response": response }));
    });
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
    /// What the call is for, in the usage record: "coach", "map", ...
    pub kind: &'a str,
}

impl Default for OnceOpts<'_> {
    fn default() -> Self {
        OnceOpts { cwd: None, add_dirs: vec![], system_prompt: "", schema: None, model: "", effort: "", tools: "", timeout: Duration::from_secs(60), setting_sources: None, env: &[], kill: None, kind: "once" }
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
/// the same time limit. The cost is added to the day's usage under @o.kind.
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
    if let Some(usd) = m["total_cost_usd"].as_f64() { crate::usage::record(o.kind, usd); }
    let text = m["result"].as_str().unwrap_or("").to_string();
    if m["is_error"] == true {
        if crate::usage::is_limit(&text) { crate::usage::limit_seen(&json!({ "status": "rejected", "why": text })); }
        return Err(if text.is_empty() { "Claude reported an error".into() } else { text });
    }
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
        assert!(d.setting_sources.is_none() && d.env.is_empty() && d.kill.is_none() && d.timeout == Duration::from_secs(60) && d.kind == "once");
        let k = Kill::default();
        let k2 = k.clone();
        assert!(!k.killed());
        k2.kill();
        assert!(k.killed(), "a clone stops the same call");
    }

    #[test]
    fn message_ids_are_version_4_uuids() {
        let (a, b) = (new_uuid(), new_uuid());
        assert_ne!(a, b);
        let parts: Vec<&str> = a.split('-').collect();
        assert_eq!(parts.iter().map(|p| p.len()).collect::<Vec<_>>(), [8, 4, 4, 4, 12], "{a}");
        assert!(parts[2].starts_with('4') && "89ab".contains(&parts[3][..1]), "{a}");
        assert!(a.bytes().all(|c| c == b'-' || c.is_ascii_hexdigit()));
        let line = user_line(&a, "q", &[]);
        assert_eq!(line["uuid"], a.as_str());
    }

    #[test]
    fn a_model_switch_back_to_the_start_model_is_sent() {
        let s = Session::new(SessionCfg::plain("/tmp".into(), "S".into()), None);
        let start = s.normal_model();
        s.switch_model("");
        assert!(s.want_model.lock().unwrap().is_none(), "the model it already runs: nothing to send");
        s.switch_model("sonnet");
        assert_eq!(s.want_model.lock().unwrap().take().as_deref(), Some("sonnet"));
        s.switch_model("sonnet");
        assert!(s.want_model.lock().unwrap().is_none(), "once per change, not per turn");
        s.switch_model("");
        assert_eq!(s.want_model.lock().unwrap().take(), Some(start.clone()), "back to the start model is a change too");
        assert_eq!(s.current_model(), start);
    }

    #[test]
    fn fences() {
        assert_eq!(strip_fence("```json\n{\"a\":1}\n```"), "{\"a\":1}");
        assert_eq!(strip_fence("  {\"a\":1} "), "{\"a\":1}");
        assert_eq!(strip_fence("```\nx\n```"), "x");
    }

    #[test]
    fn the_command_line_speaks_the_control_protocol() {
        let mut cfg = SessionCfg::plain("/tmp".into(), "SYS".into());
        cfg.sdk_servers = vec!["margin".into()];
        cfg.allowed = vec!["mcp__margin__read_block".into(), "mcp__margin__outline".into()];
        cfg.plugin_dirs = vec!["/p/margin-plugin".into()];
        cfg.tools = "Read,Grep,Glob,Task,Skill".into();
        let s = Session::new(cfg, None);
        let a = s.args(Some("sid"), Some(""));
        let val = |k: &str| a[a.iter().position(|x| x == k).unwrap() + 1].clone();
        assert_eq!(val("--permission-mode"), "default");
        assert_eq!(val("--permission-prompt-tool"), "stdio");
        assert_eq!(val("--tools"), "Read,Grep,Glob,Task,Skill");
        assert_eq!(val("--allowedTools"), "mcp__margin__read_block,mcp__margin__outline");
        assert_eq!(val("--mcp-config"), r#"{"mcpServers":{"margin":{"name":"margin","type":"sdk"}}}"#);
        assert_eq!(val("--plugin-dir"), "/p/margin-plugin");
        assert_eq!(val("--resume"), "sid");
        assert_eq!(val("--setting-sources"), "");
        assert!(a.contains(&"--replay-user-messages".to_string()) && a.contains(&"--strict-mcp-config".to_string()));
        assert!(!a.iter().any(|x| x.contains("dangerously") || x == "dontAsk"));
    }

    #[test]
    fn echoes_and_errors() {
        let echo = json!({ "type": "user", "isReplay": true, "message": { "content": [{ "type": "text", "text": "q" }] } });
        assert_eq!(replay(&echo), Some((String::new(), "q".to_string())));
        let named = json!({ "type": "user", "isReplay": true, "uuid": "u-1", "message": { "content": [{ "type": "text", "text": "q" }] } });
        assert_eq!(replay(&named), Some(("u-1".to_string(), "q".to_string())));
        let local = json!({ "type": "user", "isReplay": true, "local_command_run": true, "message": { "content": "<local-command-stdout>Set model</local-command-stdout>" } });
        assert_eq!(replay(&local), None, "the echo of a model switch is not a question");
        let tool = json!({ "type": "user", "message": { "content": [{ "type": "tool_result" }] } });
        assert_eq!(replay(&tool), None);
        assert_eq!(result_names(&json!({ "user_message_uuid": "a", "user_message_uuids": ["a", "b"] })), ["a", "b"]);
        assert_eq!(result_names(&json!({ "user_message_uuid": "a" })), ["a"]);
        assert!(result_names(&json!({ "type": "result" })).is_empty(), "an older CLI names nothing");
        assert_eq!(result_error(&json!({ "subtype": "error_during_execution", "result": "" })), "error_during_execution");
        assert_eq!(result_error(&json!({ "errors": ["a", "b"] })), "a; b");
    }
}
