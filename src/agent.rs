//! agent.rs - Margin's side of a Claude session: the tools it serves in-process, the answers
//! to permission requests and hooks, the confirm line, the settings, and the plugin.
//!
//!   in-process tools   one MCP server "margin" of type "sdk": Claude Code sends its JSON-RPC
//!                      over the session's own pipe (control_request mcp_message), so no
//!                      second process runs and the tools see Margin's live state.
//!
//!     tool             reads                              read-only  pre-allowed
//!     read_block       one passage, whole                 yes        yes
//!     outline          the headings with their ids        yes        yes
//!     search_doc       passages that hold given words     yes        yes
//!     code_links       the code a passage names (work.rs) yes        yes
//!     reader_profile   the reader model; records what     no         no (can_use_tool)
//!                      the reader says they know
//!
//!   permissions        can_use_tool and the PreToolUse hook ask policy::decide(). An action
//!                      that needs the reader's yes raises the confirm line on the page and
//!                      waits for Alt+Y or Alt+N, or a click (agent.confirmSeconds, then
//!                      refused).
//!   hooks              PreToolUse ".*": the confirm above and a line in the document's
//!                      agent.log for every tool call.
//!   plugin             share/margin-plugin, built into the binary and written once to the
//!                      cache directory, passed with --plugin-dir: skills explain-median,
//!                      kernel-doc, open-codebase; subagents code-scout, figure, verifier.
use crate::claude::{Cancel, Host, SessionCfg};
use crate::policy::{self, Decision, Scope};
use crate::server::Ctx;
use crate::store::{self, Doc};
use crate::util::{clip, config, dirs, now_ms, read_json, write_atomic};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

/// The tools Claude may run without asking: all read-only.
pub const READ_ONLY: [&str; 4] = ["read_block", "outline", "search_doc", "code_links"];

// ------------------------------------------------------------------------------------ settings

fn settings_file() -> PathBuf { dirs().data.join("agent.json") }

/// settings() - the agent settings: config.json's defaults, then what the reader set in the page.
/// {confirm, confirmSeconds, ceilingPercent, dailyUsd, connectors}
pub fn settings() -> Value {
    let c = config();
    let mut v = json!({
        "confirm": c["agent"]["confirm"] != false,
        "confirmSeconds": c["agent"]["confirmSeconds"].as_f64().unwrap_or(120.0),
        "ceilingPercent": c["usage"]["ceilingPercent"].clone(),
        "dailyUsd": c["usage"]["dailyUsd"].clone(),
        "connectors": c["connectors"]["enabled"] == true,
    });
    if let Some(Value::Object(own)) = read_json(&settings_file()) {
        for (k, x) in own { if v.get(&k).is_some() { v[&k] = x; } }
    }
    v
}

/// set_settings() - keep what the page sends; unknown keys and wrong types are left out.
pub fn set_settings(b: &Value) -> Value {
    let mut own = read_json(&settings_file()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    if let Some(x) = b["confirm"].as_bool() { own["confirm"] = json!(x); }
    if let Some(x) = b["connectors"].as_bool() { own["connectors"] = json!(x); }
    for k in ["ceilingPercent", "dailyUsd"] {
        match &b[k] { Value::Null if b.get(k).is_some() => own[k] = Value::Null, Value::Number(n) if n.as_f64().is_some_and(|f| f > 0.0) => own[k] = b[k].clone(), _ => {} }
    }
    let _ = write_atomic(&settings_file(), own.to_string().as_bytes());
    settings()
}

// ------------------------------------------------------------------------------------ plugin

const PLUGIN: &[(&str, &str)] = &[
    (".claude-plugin/plugin.json", include_str!("../share/margin-plugin/.claude-plugin/plugin.json")),
    ("skills/explain-median/SKILL.md", include_str!("../share/margin-plugin/skills/explain-median/SKILL.md")),
    ("skills/kernel-doc/SKILL.md", include_str!("../share/margin-plugin/skills/kernel-doc/SKILL.md")),
    ("skills/open-codebase/SKILL.md", include_str!("../share/margin-plugin/skills/open-codebase/SKILL.md")),
    ("agents/code-scout.md", include_str!("../share/margin-plugin/agents/code-scout.md")),
    ("agents/figure.md", include_str!("../share/margin-plugin/agents/figure.md")),
    ("agents/verifier.md", include_str!("../share/margin-plugin/agents/verifier.md")),
];

/// plugin_dir() - the plugin directory to pass with --plugin-dir, or None (claude.plugin false).
///
/// MARGIN_PLUGIN_DIR names one to use as it is. Otherwise the copy built into this program is
/// written to <cache>/margin-plugin-<hash>/ once, so the installed command needs no share/.
pub fn plugin_dir() -> Option<PathBuf> {
    if config()["claude"]["plugin"] == false { return None; }
    if let Some(d) = std::env::var_os("MARGIN_PLUGIN_DIR").map(PathBuf::from).filter(|d| d.is_dir()) { return Some(d); }
    static DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
    DIR.get_or_init(|| {
        let all: String = PLUGIN.iter().map(|(p, t)| format!("{p}\n{t}")).collect();
        let dir = dirs().cache.join(format!("margin-plugin-{:x}", crate::util::fnv64(all.as_bytes()) & 0xffff_ffff));
        if !dir.join(".claude-plugin/plugin.json").is_file() {
            for (p, t) in PLUGIN {
                let f = dir.join(p);
                crate::util::mkdirs(f.parent()?);
                std::fs::write(&f, t).ok()?;
            }
        }
        Some(dir)
    }).clone()
}

// ------------------------------------------------------------------------------------ session

/// session_cfg() - the settings of a document's note-writing session.
pub fn session_cfg(cwd: PathBuf, add_dirs: Vec<PathBuf>, model: String, effort: String) -> SessionCfg {
    let c = config();
    SessionCfg {
        cwd, add_dirs, model, effort,
        system_prompt: crate::prompt::SYSTEM_PROMPT.to_string(),
        tools: c["claude"]["tools"].as_str().unwrap_or("Read,Grep,Glob,Task,Skill").to_string(),
        allowed: READ_ONLY.iter().map(|t| format!("mcp__margin__{t}")).collect(),
        disallowed: vec![],
        sdk_servers: vec!["margin".into()],
        plugin_dirs: plugin_dir().into_iter().collect(),
        sources: None,
        strict_mcp: true,
        hooks: vec![("PreToolUse".into(), ".*".into(), "pre".into())],
        kind: "ask".into(),
    }
}

// ------------------------------------------------------------------------------------ confirm

/// The confirm lines waiting for the reader: id -> (document, where the answer goes). The
/// answer is Some(allow) from the reader, None when the turn that asked has ended.
type Waiting = HashMap<String, (String, Sender<Option<bool>>)>;
fn waiting() -> &'static Mutex<Waiting> {
    static W: OnceLock<Mutex<Waiting>> = OnceLock::new();
    W.get_or_init(Default::default)
}

/// answer_confirm() - the reader's answer to confirm line @id of document @doc.
/// Return: false if no such line waits.
pub fn answer_confirm(doc: &str, id: &str, allow: bool) -> bool {
    let w = waiting().lock().unwrap().remove(id);
    match w { Some((d, tx)) if d == doc => tx.send(Some(allow)).is_ok(), Some(x) => { waiting().lock().unwrap().insert(id.to_string(), x); false } None => false }
}

/// withdraw() - take back every confirm line of @doc: the turn that asked has ended (or was
/// stopped), so nobody waits for the answer. Each ends refused, with how "withdrawn".
/// Return: how many were taken back.
pub fn withdraw(doc: &str) -> usize {
    let mut w = waiting().lock().unwrap();
    let ids: Vec<String> = w.iter().filter(|(_, (d, _))| d == doc).map(|(id, _)| id.clone()).collect();
    for id in &ids { if let Some((_, tx)) = w.remove(id) { let _ = tx.send(None); } }
    ids.len()
}

/// confirm() - ask the reader on the page of @doc whether @tool may run.
/// @what: one line of what it would do.  @why: the rule that asks.
///
/// Return: (allowed, how): how is "reader", "off" (confirmations switched off), "nobody" (no
/// page is open), "timeout" or "withdrawn" (Claude Code took the request back).
pub fn confirm(ctx: &Ctx, doc: &str, tool: &str, what: &str, why: &str, cancel: &Cancel) -> (bool, &'static str) {
    let s = settings();
    if s["confirm"] == false { return (true, "off"); }
    if !ctx.pages.lock().unwrap().has(doc) { return (false, "nobody"); }
    let id = format!("k{}", crate::util::random_hex(5));
    let (tx, rx) = mpsc::channel();
    waiting().lock().unwrap().insert(id.clone(), (doc.to_string(), tx));
    let what = if !what.is_empty() && why.contains(what) { "" } else { what };          // "reads X, which holds credentials" names X already
    ctx.hub.push(doc, &json!({ "kind": "agent", "type": "confirm", "id": id, "tool": policy::short(tool), "what": what, "why": why }));
    let until = Instant::now() + Duration::from_secs_f64(s["confirmSeconds"].as_f64().unwrap_or(120.0).clamp(5.0, 3600.0));
    let out = loop {
        if cancel.cancelled() { break (false, "withdrawn"); }
        if Instant::now() > until { break (false, "timeout"); }
        match rx.recv_timeout(Duration::from_millis(100)) { Ok(Some(a)) => break (a, "reader"), Ok(None) => break (false, "withdrawn"), Err(mpsc::RecvTimeoutError::Timeout) => {}, Err(_) => break (false, "withdrawn") }
    };
    waiting().lock().unwrap().remove(&id);
    ctx.hub.push(doc, &json!({ "kind": "agent", "type": "confirm_end", "id": id, "allowed": out.0, "how": out.1 }));
    out
}

// ------------------------------------------------------------------------------------ host

/// Once - the tool calls the reader allowed, by Claude Code's tool_use_id. Claude Code may ask
/// about one call twice (the PreToolUse hook, then can_use_tool): the second time the reader's
/// yes answers it, once. Another call, in this turn or a later one, with the same tool and the
/// same input has an id of its own and asks again: the button says "Allow this once".
#[derive(Default)]
pub struct Once(Mutex<Vec<String>>);

impl Once {
    /// keep() - remember the reader's yes to call @id of @tool. A call without an id is not kept.
    pub fn keep(&self, id: &str, tool: &str) {
        if id.is_empty() { return; }
        let mut a = self.0.lock().unwrap();
        a.push(format!("{id}\u{1}{tool}"));
        if a.len() > 20 { a.remove(0); }
    }
    /// take() - true if the reader allowed call @id of @tool; the yes is used up.
    pub fn take(&self, id: &str, tool: &str) -> bool {
        if id.is_empty() { return false; }
        let mut a = self.0.lock().unwrap();
        let key = format!("{id}\u{1}{tool}");
        match a.iter().position(|k| *k == key) { Some(i) => { a.remove(i); true } None => false }
    }
}

/// DocHost - answers the control requests of one document's session.
pub struct DocHost {
    ctx: Weak<Ctx>,
    doc: Doc,
    /// The folder the session's Claude Code runs in (SessionCfg.cwd): a path a tool call leaves
    /// out or gives relative is read from here (policy::Scope).
    cwd: PathBuf,
    /// The calls the reader allowed in the PreToolUse hook: can_use_tool for the same call does
    /// not ask again.
    allowed: Once,
}

impl DocHost {
    /// new() - the host of @doc's session, which runs in @cwd.
    pub fn new(ctx: &Arc<Ctx>, doc: &Doc, cwd: PathBuf) -> Arc<Self> {
        Arc::new(DocHost { ctx: Arc::downgrade(ctx), doc: doc.clone(), cwd, allowed: Once::default() })
    }

    fn scope(&self) -> Scope {
        let mut roots = vec![crate::work::scratch_dir(&self.doc.id)];
        if let Some(c) = self.ctx.upgrade() { if let Some(r) = c.work.root_of(&self.doc.id) { roots.insert(0, r); } }
        Scope { doc_dir: self.doc.dir.clone(), roots, cwd: self.cwd.clone(), secrets: policy::known_secrets() }
    }

    /// log() - one line in the document's agent.log: every tool call and what was decided.
    fn log(&self, v: Value) {
        let f = store::doc_dir(&self.doc.id).join("agent.log");
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(f) { let _ = writeln!(file, "{v}"); }
    }

    /// decide() - the policy, and the reader when it asks for a yes.
    /// @id: Claude Code's tool_use_id of the call ("" if it sent none).
    /// Return: (allowed, reason).
    fn decide(&self, tool: &str, input: &Value, id: &str, cancel: &Cancel) -> (bool, String) {
        if self.allowed.take(id, tool) {
            self.log(json!({ "t": now_ms(), "tool": tool, "tool_use_id": id, "allowed": true, "how": "same call" }));
            return (true, "allowed (reader, this call)".into());
        }
        match policy::decide(tool, input, &self.scope()) {
            Decision::Allow => (true, String::new()),
            Decision::Deny(why) => (false, why),
            Decision::Confirm(why) => {
                let Some(ctx) = self.ctx.upgrade() else { return (false, "Margin is stopping".into()) };
                let (ok, how) = confirm(&ctx, &self.doc.id, tool, &policy::summary(tool, input), &why, cancel);
                self.log(json!({ "t": now_ms(), "tool": tool, "tool_use_id": id, "confirm": why, "allowed": ok, "how": how }));
                if ok && how == "reader" { self.allowed.keep(id, tool); }      // only the reader's own yes, and only for this call: not one given while the question was off
                (ok, if ok { format!("allowed ({how})") } else { format!("The reader did not allow this ({why}; {how}).") })
            }
        }
    }

    /// call() - run one of Margin's tools. Return: (text, is_error).
    fn call(&self, name: &str, a: &Value) -> (String, bool) {
        let blocks = crate::coach::blocks_of(&self.doc.id);
        if blocks.is_empty() && name != "reader_profile" { return ("The page has not sent the document's passages yet.".into(), true); }
        let row = |b: &crate::coach::Block, n: usize| format!("[{}] ({}) {}{}", b.id, b.tag, if b.section.is_empty() { String::new() } else { format!("§{}: ", clip(&b.section, 60)) }, clip(&b.text, n));
        match name {
            "read_block" => {
                let id = a["block"].as_str().unwrap_or("");
                match blocks.iter().position(|b| b.id == id) {
                    Some(i) => {
                        let mut out = row(&blocks[i], 4000);
                        if a["context"] == true {
                            if i > 0 { out = format!("{}\n{out}", row(&blocks[i - 1], 400)); }
                            if let Some(n) = blocks.get(i + 1) { out.push('\n'); out.push_str(&row(n, 400)); }
                        }
                        (out, false)
                    }
                    None => (format!("No passage has the id {}. Use outline or search_doc to find one.", clip(id, 40)), true),
                }
            }
            "outline" => {
                let heads: Vec<String> = blocks.iter().filter(|b| matches!(b.tag.as_str(), "h1" | "h2" | "h3" | "h4")).take(200).map(|b| format!("[{}] ({}) {}", b.id, b.tag, clip(&b.text, 120))).collect();
                if heads.is_empty() { return (format!("No headings. {} passages; the first ones:\n{}", blocks.len(), blocks.iter().take(12).map(|b| row(b, 100)).collect::<Vec<_>>().join("\n")), false); }
                (format!("{} passages, {} headings:\n{}", blocks.len(), heads.len(), heads.join("\n")), false)
            }
            "search_doc" => {
                let q = a["query"].as_str().unwrap_or("").to_lowercase();
                let words: Vec<&str> = q.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '√' && c != 'Σ').filter(|w| w.chars().count() >= 2 || w.chars().any(|c| !c.is_ascii())).collect();
                if words.is_empty() { return ("Give some words to search for.".into(), true); }
                let limit = a["limit"].as_u64().unwrap_or(8).clamp(1, 20) as usize;
                let mut hits: Vec<(usize, usize, &crate::coach::Block)> = blocks.iter().enumerate().filter_map(|(i, b)| {
                    let t = b.text.to_lowercase();
                    let n = words.iter().filter(|w| t.contains(**w)).count();
                    (n > 0).then_some((n, i, b))
                }).collect();
                // most words first; then prose before headings (a prose row names its section anyway), then document order
                let heading = |b: &crate::coach::Block| matches!(b.tag.as_str(), "h1" | "h2" | "h3" | "h4" | "h5" | "h6");
                hits.sort_by(|x, y| y.0.cmp(&x.0).then(heading(x.2).cmp(&heading(y.2))).then(x.1.cmp(&y.1)));
                if hits.is_empty() { return (format!("No passage holds {}.", words.join(" or ")), false); }
                (hits.iter().take(limit).map(|(_, _, b)| row(b, 240)).collect::<Vec<_>>().join("\n"), false)
            }
            "code_links" => {
                let id = a["block"].as_str().unwrap_or("");
                if !blocks.iter().any(|b| b.id == id) { return (format!("No passage has the id {}.", clip(id, 40)), true); }
                let Some(ctx) = self.ctx.upgrade() else { return ("Margin is stopping.".into(), true) };
                let links = ctx.work.links(&self.doc, id);
                if links.is_empty() { return ("No code found for this passage (no project, or it names no file or definition). Try Grep, or the margin:code-scout agent.".into(), false); }
                (links.iter().map(|l| format!("{}:{}-{}  {}", l["file"].as_str().unwrap_or(""), l["start"], l["end"], l["why"].as_str().unwrap_or(""))).collect::<Vec<_>>().join("\n"), false)
            }
            "reader_profile" => {
                let mut note = String::new();
                if let Some(s) = a["said"].as_str().filter(|s| !s.trim().is_empty()) { note = crate::reader::said(&self.doc.id, s) + "\n"; }
                let aud = self.ctx.upgrade().and_then(|c| c.audience(&self.doc));
                (format!("{note}{}", crate::reader::profile(&self.doc.id, aud.as_deref())), false)
            }
            _ => (format!("Margin has no tool {}.", clip(name, 40)), true),
        }
    }
}

/// tools() - the tools/list answer.
fn tools() -> Value {
    let ro = json!({ "readOnlyHint": true, "openWorldHint": false });
    json!([
        { "name": "read_block", "description": "Return one passage (block) of the open document, whole: its id, tag, section and full text. With context=true also the passages before and after it.",
          "inputSchema": { "type": "object", "properties": { "block": { "type": "string", "description": "Block id such as b3k9f2, from the context." }, "context": { "type": "boolean" } }, "required": ["block"] }, "annotations": ro },
        { "name": "outline", "description": "List the document's headings with their block ids, to find a section or a definition.",
          "inputSchema": { "type": "object", "properties": {} }, "annotations": ro },
        { "name": "search_doc", "description": "Find passages of the open document that contain the given words (case-insensitive), best matches first. Use it to find where the document defines or first uses a term before pointing at it.",
          "inputSchema": { "type": "object", "properties": { "query": { "type": "string" }, "limit": { "type": "integer", "minimum": 1, "maximum": 20 } }, "required": ["query"] }, "annotations": ro },
        { "name": "code_links", "description": "The code a passage refers to in the reader's project: files and line ranges it names or defines, and links from Margin's map. Local, fast.",
          "inputSchema": { "type": "object", "properties": { "block": { "type": "string" } }, "required": ["block"] }, "annotations": ro },
        { "name": "reader_profile", "description": "Read what Margin knows about the reader (what they stated, Expand blocks opened, questions asked). With `said`, record something the reader stated about their own knowledge in this question, e.g. 'knows linear algebra'. Never record a guess.",
          "inputSchema": { "type": "object", "properties": { "said": { "type": "string", "description": "The reader's own statement, in a few words." } } }, "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": false } },
    ])
}

impl Host for DocHost {
    fn mcp(&self, server: &str, m: &Value) -> Value {
        let id = m["id"].clone();
        if id.is_null() { return Value::Null; }                                // a notification
        let result = match (server, m["method"].as_str().unwrap_or("")) {
            ("margin", "initialize") => json!({ "protocolVersion": m["params"]["protocolVersion"].as_str().unwrap_or("2025-06-18"), "capabilities": { "tools": {} }, "serverInfo": { "name": "margin", "version": env!("CARGO_PKG_VERSION") } }),
            ("margin", "tools/list") => json!({ "tools": tools() }),
            ("margin", "tools/call") => {
                let name = m["params"]["name"].as_str().unwrap_or("");
                let t0 = Instant::now();
                let (text, err) = self.call(name, &m["params"]["arguments"]);
                self.log(json!({ "t": now_ms(), "tool": format!("mcp__margin__{name}"), "ms": t0.elapsed().as_micros() as f64 / 1000.0, "error": err }));
                json!({ "content": [{ "type": "text", "text": text }], "isError": err })
            }
            ("margin", "ping") => json!({}),
            _ => return json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("no method {} on {server}", m["method"]) } }),
        };
        json!({ "jsonrpc": "2.0", "id": id, "result": result })
    }

    fn permit(&self, req: &Value, cancel: &Cancel) -> Value {
        let tool = req["tool_name"].as_str().unwrap_or("");
        let (ok, why) = self.decide(tool, &req["input"], req["tool_use_id"].as_str().unwrap_or(""), cancel);
        self.log(json!({ "t": now_ms(), "tool": tool, "permit": ok }));
        if ok { json!({ "behavior": "allow", "updatedInput": req["input"] }) } else { json!({ "behavior": "deny", "message": why }) }
    }

    fn hook(&self, callback: &str, input: &Value, cancel: &Cancel) -> Value {
        if callback != "pre" || input["hook_event_name"] != "PreToolUse" { return json!({ "continue": true }); }
        let tool = input["tool_name"].as_str().unwrap_or("");
        self.log(json!({ "t": now_ms(), "tool": tool, "input": clip(&input["tool_input"].to_string(), 300) }));
        match policy::decide(tool, &input["tool_input"], &self.scope()) {
            Decision::Allow => json!({ "continue": true }),
            _ => {
                let (ok, why) = self.decide(tool, &input["tool_input"], input["tool_use_id"].as_str().unwrap_or(""), cancel);
                json!({ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": if ok { "allow" } else { "deny" }, "permissionDecisionReason": why } })
            }
        }
    }
}

/// PolicyHost - answers permissions only, for a session without Margin's tools (connectors).
///
/// A call to an MCP tool whose server the document does not allow (connections.json
/// connectors.effective, read at each call) is refused before the policy is asked: a connector
/// the reader did not switch on for the document is never used, also one that `claude mcp list`
/// did not show when the session started, and one switched off while the session runs.
pub struct PolicyHost(pub DocHostRef);
pub type DocHostRef = Arc<DocHost>;

/// mcp_refused() - why the tool @tool may not run when only the servers @allow (names as
/// `claude mcp list` prints them) are allowed, or None. Only MCP tools are judged.
pub fn mcp_refused(tool: &str, allow: &[String]) -> Option<String> {
    let rest = tool.strip_prefix("mcp__")?;
    if allow.iter().any(|n| rest.strip_prefix(crate::connect::mcp_name(n).as_str()).is_some_and(|t| t.starts_with("__"))) { return None; }
    let server = rest.split("__").next().unwrap_or(rest);
    Some(format!("the connector {server} is not switched on for this document (Connections tab)"))
}

impl PolicyHost {
    fn refused(&self, tool: &str) -> Option<String> {
        if !tool.starts_with("mcp__") { return None; }
        mcp_refused(tool, &crate::connections::connectors(&self.0.doc.id).0)
    }
}

impl Host for PolicyHost {
    fn mcp(&self, server: &str, m: &Value) -> Value {
        json!({ "jsonrpc": "2.0", "id": m["id"], "error": { "code": -32601, "message": format!("no server {server}") } })
    }
    fn permit(&self, req: &Value, cancel: &Cancel) -> Value {
        let tool = req["tool_name"].as_str().unwrap_or("");
        if let Some(why) = self.refused(tool) {
            self.0.log(json!({ "t": now_ms(), "tool": tool, "permit": false, "why": why }));
            return json!({ "behavior": "deny", "message": why });
        }
        self.0.permit(req, cancel)
    }
    fn hook(&self, callback: &str, input: &Value, cancel: &Cancel) -> Value {
        let tool = input["tool_name"].as_str().unwrap_or("");
        if callback == "pre" && input["hook_event_name"] == "PreToolUse" {
            if let Some(why) = self.refused(tool) {
                self.0.log(json!({ "t": now_ms(), "tool": tool, "input": clip(&input["tool_input"].to_string(), 300), "denied": why }));
                return json!({ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": why } });
            }
        }
        self.0.hook(callback, input, cancel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_tool_list() {
        let t = tools();
        let names: Vec<&str> = t.as_array().unwrap().iter().map(|x| x["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["read_block", "outline", "search_doc", "code_links", "reader_profile"]);
        for x in t.as_array().unwrap() {
            let ro = READ_ONLY.contains(&x["name"].as_str().unwrap());
            assert_eq!(x["annotations"]["readOnlyHint"] == true, ro, "{}: read-only tools say so, and only they", x["name"]);
            assert_eq!(x["inputSchema"]["type"], "object");
        }
        let cfg = session_cfg("/w".into(), vec![], String::new(), String::new());
        assert_eq!(cfg.allowed, ["mcp__margin__read_block", "mcp__margin__outline", "mcp__margin__search_doc", "mcp__margin__code_links"], "the read-only tools run without a permission request; reader_profile asks");
        assert_eq!(cfg.sdk_servers, ["margin"]);
        assert_eq!(cfg.hooks, [("PreToolUse".to_string(), ".*".to_string(), "pre".to_string())]);
    }

    #[test]
    fn allow_this_once_is_once() {
        let a = Once::default();
        a.keep("toolu_1", "Read");
        assert!(!a.take("toolu_2", "Read"), "another call of the same tool asks again");
        assert!(!a.take("toolu_1", "Bash"), "the id names one call of one tool");
        assert!(a.take("toolu_1", "Read"), "Claude Code asking again for the same call: the reader's yes answers it");
        assert!(!a.take("toolu_1", "Read"), "once");
        a.keep("", "Read");
        assert!(!a.take("", "Read"), "a call without an id is never answered from memory");
        for i in 0..25 { a.keep(&format!("toolu_x{i}"), "Read"); }
        assert!(!a.take("toolu_x0", "Read") && a.take("toolu_x24", "Read"), "at most 20 are kept, the oldest go first");
    }

    #[test]
    fn connectors_outside_the_document_list_are_refused() {
        let allow = vec!["claude.ai Google Calendar".to_string(), "posthog".to_string()];
        assert_eq!(mcp_refused("mcp__claude_ai_Google_Calendar__list_events", &allow), None);
        assert_eq!(mcp_refused("mcp__posthog__exec", &allow), None);
        assert_eq!(mcp_refused("ToolSearch", &allow), None, "only MCP tools are judged here");
        assert_eq!(mcp_refused("Read", &[]), None);
        for t in ["mcp__claude_ai_Gmail__send_message", "mcp__claude_ai_Google__x", "mcp__posthog2__exec", "mcp__claude_ai_Google_Calendar_x__y"] {
            assert!(mcp_refused(t, &allow).is_some_and(|w| w.contains("not switched on")), "{t}");
        }
        assert!(mcp_refused("mcp__posthog__exec", &[]).is_some(), "nothing allowed: every connector is refused");
    }

    #[test]
    fn the_plugin_is_written_once_and_complete() {
        let d = plugin_dir().expect("a plugin directory");
        for (p, t) in PLUGIN { assert_eq!(std::fs::read_to_string(d.join(p)).unwrap(), *t); }
        for (p, t) in PLUGIN.iter().filter(|(p, _)| p.ends_with(".md")) { assert!(t.starts_with("---\nname: "), "{p} has front matter"); }
        assert!(PLUGIN.iter().any(|(p, t)| p.contains("code-scout") && t.contains("model: haiku")));
        let manifest: Value = serde_json::from_str(PLUGIN[0].1).unwrap();
        assert_eq!(manifest["name"], "margin");
        assert_eq!(plugin_dir(), Some(d), "the same directory every time");
    }

    #[test]
    fn settings_are_typed() {
        let before = settings();
        assert_eq!(before["confirm"], true);
        let after = set_settings(&json!({ "confirm": false, "ceilingPercent": 60, "dailyUsd": "lots", "unknown": 1 }));
        assert_eq!((after["confirm"].clone(), after["ceilingPercent"].as_f64(), after["dailyUsd"].clone()), (json!(false), Some(60.0), before["dailyUsd"].clone()));
        assert!(after.get("unknown").is_none());
        let off = set_settings(&json!({ "ceilingPercent": null, "confirm": true }));
        assert!(off["ceilingPercent"].is_null());
        assert_eq!(off["confirm"], true);
    }
}
