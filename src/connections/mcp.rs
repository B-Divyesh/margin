//! mcp.rs - the MCP servers and claude.ai connectors the reader's Claude Code has, and which of
//! them a document switches on.
//!
//! The list comes from `claude mcp list`, run in an empty directory (so that no project's
//! .mcp.json is read or started) at most once a day or when the reader asks. Only names, kinds,
//! transports and states are kept: never an address, a command or a header, which may hold keys.
//! It is cached in <cache>/connectors.json.
//!
//! Per document, connections.json holds the reader's choices (connectors.on, connectors.off)
//! and the result (connectors.effective), which Margin's Claude sessions read. Format: README 7.11.4.
use super::{strs, Resolution};
use crate::util::*;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const DAY_MS: u64 = 24 * 3600 * 1000;
static RUNNING: AtomicBool = AtomicBool::new(false);

fn cache_file() -> PathBuf { dirs().cache.join("connectors.json") }

/// parse_list() - the servers in the output of `claude mcp list`.
///
/// A line is `NAME: TARGET [(TRANSPORT)] - SYMBOL STATE`: `claude.ai Claude Docs: https://... - ✔ Connected`,
/// `plugin:finance:gmail:  (HTTP) - - Not configured`, `posthog: https://... (HTTP) - ! Needs authentication`.
/// TARGET (an address or a command) is dropped here.
///
/// Return: [{name, kind, transport, status, ok}]: kind is "claude.ai", "plugin" or "mcp".
pub fn parse_list(out: &str) -> Vec<Value> {
    let mut v = Vec::new();
    for line in out.lines().map(str::trim) {
        if line.is_empty() || line.starts_with("Checking") || line.starts_with("No MCP") { continue; }
        // the state: after the last " - " that is followed by a state symbol
        let mut cut = None;
        for (i, _) in line.match_indices(" - ").collect::<Vec<_>>().into_iter().rev() {
            let rest = &line[i + 3..];
            if let Some(sym) = ["✔", "✓", "✗", "✘", "!", "-", "⚠"].iter().find(|s| rest.starts_with(*s) && rest[s.len()..].starts_with(' ')) { cut = Some((i, rest[sym.len()..].trim().to_string(), *sym)); break; }
        }
        let Some((i, status, sym)) = cut else { continue };
        let left = &line[..i];
        let Some((name, target)) = left.split_once(": ").or_else(|| left.strip_suffix(':').map(|n| (n, ""))) else { continue };
        let target = target.trim();
        let transport = target.rfind('(').filter(|i| *i == 0 || target[..*i].ends_with(' ')).and_then(|i| target[i + 1..].strip_suffix(')')).map(|t| t.to_lowercase())
            .unwrap_or_else(|| if target.starts_with("http") { "http".into() } else if target.is_empty() { String::new() } else { "stdio".into() });
        let name = name.trim();
        if name.is_empty() || name.len() > 120 { continue; }
        let kind = if name.starts_with("claude.ai ") { "claude.ai" } else if name.starts_with("plugin:") { "plugin" } else { "mcp" };
        v.push(json!({ "name": name, "kind": kind, "transport": transport, "status": status, "ok": sym == "✔" || sym == "✓" }));
    }
    v
}

/// command() - what lists the servers: MARGIN_MCP_LIST_CMD (tests), else claude.command + `mcp list`.
/// With the claude command replaced (MARGIN_CLAUDE_CMD, a mock) and no listing command named,
/// nothing is run: the real `claude mcp list` starts every server the reader configured.
fn command() -> Result<Vec<String>, String> {
    if let Ok(c) = std::env::var("MARGIN_MCP_LIST_CMD") { if !c.trim().is_empty() { return Ok(c.split_whitespace().map(String::from).collect()); } }
    if std::env::var("MARGIN_CLAUDE_CMD").is_ok_and(|c| !c.trim().is_empty()) { return Err("the claude command is replaced (MARGIN_CLAUDE_CMD) and MARGIN_MCP_LIST_CMD is not set".into()); }
    let mut v: Vec<String> = cfg_str("claude", "command").split_whitespace().map(String::from).collect();
    if v.is_empty() { v.push("claude".into()); }
    v.extend(["mcp".to_string(), "list".to_string()]);
    Ok(v)
}

/// refresh() - run the listing (at most 40 s) and cache what it says.
fn refresh() {
    let cwd = dirs().cache.join("mcp-cwd");
    mkdirs(&cwd);
    let t0 = Instant::now();
    let res = (|| -> Result<Vec<Value>, String> {
        let argv = command()?;
        let mut child = Command::new(&argv[0]).args(&argv[1..]).current_dir(&cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| format!("{}: {e}", argv[0]))?;
        let mut out = child.stdout.take().ok_or("no output")?;
        let reader = std::thread::spawn(move || { let mut s = String::new(); use std::io::Read; let _ = out.read_to_string(&mut s); s });
        loop {
            match child.try_wait() {
                Ok(Some(st)) => { let s = reader.join().unwrap_or_default(); return if st.success() || !s.trim().is_empty() { Ok(parse_list(&s)) } else { Err(format!("`{} mcp list` failed", argv[0])) }; }
                Ok(None) if t0.elapsed() < Duration::from_secs(40) => std::thread::sleep(Duration::from_millis(50)),
                _ => { let _ = child.kill(); let _ = child.wait(); return Err("`claude mcp list` took longer than 40 s".into()); }
            }
        }
    })();
    let mut v = read_json(&cache_file()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    match res {
        Ok(list) => { v["servers"] = json!(list); v["checkedAt"] = json!(now_ms()); v["error"] = Value::Null; }
        Err(e) => { v["error"] = json!(e); v["failedAt"] = json!(now_ms()); }
    }
    v["ms"] = json!(t0.elapsed().as_millis() as u64);
    let _ = write_atomic(&cache_file(), v.to_string().as_bytes());
}

/// list() - the known servers, with the time of the listing. A listing older than a day, or
/// @again, starts a new one in the background; `running` says so and the page asks again.
pub fn list(again: bool) -> Value {
    let mut v = read_json(&cache_file()).filter(Value::is_object).unwrap_or_else(|| json!({ "servers": [] }));
    let old = v["checkedAt"].as_u64().is_none_or(|t| now_ms().saturating_sub(t) > DAY_MS) && v["failedAt"].as_u64().is_none_or(|t| now_ms().saturating_sub(t) > 60_000);
    if (again || old) && !RUNNING.swap(true, Ordering::SeqCst) {
        std::thread::spawn(|| { refresh(); RUNNING.store(false, Ordering::SeqCst); });
    }
    v["running"] = json!(RUNNING.load(Ordering::SeqCst));
    v["age"] = json!(v["checkedAt"].as_u64().map(|t| now_ms().saturating_sub(t) / 1000));
    v
}

/// known() - the names of every server the last listing gave, without starting a new one.
pub fn known() -> Vec<String> {
    read_json(&cache_file()).and_then(|v| v["servers"].as_array().cloned()).unwrap_or_default().iter().filter_map(|s| s["name"].as_str().map(String::from)).collect()
}

/// HOSTS - link hosts and the word a connector's name holds for them: a document that links
/// linear.app suggests a connector named "... Linear ...". config connections.hostMap adds to it.
const HOSTS: &[(&str, &str)] = &[("linear.app", "linear"), ("atlassian.net", "atlassian"), ("jira.", "jira"), ("sentry.io", "sentry"), ("figma.com", "figma"), ("notion.so", "notion"),
    ("slack.com", "slack"), ("docs.google.com", "google"), ("drive.google.com", "google"), ("calendar.google.com", "calendar"), ("sharepoint.com", "microsoft"), ("office.com", "microsoft"),
    ("miro.com", "miro"), ("posthog.com", "posthog"), ("snowflake", "snowflake"), ("databricks", "databricks"), ("asana.com", "asana"), ("hubspot.com", "hubspot"), ("stripe.com", "stripe")];

/// effective() - the connectors of a document: those on, and why; those the text suggests.
/// On: the reader's own choice (connectors.on), plus the defaults of the document's kind
/// (config connections.defaults, e.g. {"ops": ["sentry"]}) unless the reader switched them off.
/// Suggested, never switched on without the reader: a connector whose host the text links.
pub fn effective(res: Option<&Resolution>, conn: &Value) -> Value {
    let known: Vec<Value> = read_json(&cache_file()).and_then(|v| v["servers"].as_array().cloned()).unwrap_or_default();
    let (on_r, off_r) = (strs(&conn["connectors"]["on"]), strs(&conn["connectors"]["off"]));
    let kind = res.map(|r| r.kind.as_str()).unwrap_or("");
    let cfg = config();
    let defaults: Vec<String> = strs(&cfg["connections"]["defaults"][kind]).into_iter().map(|s| s.to_lowercase()).collect();
    let mut map: Vec<(String, String)> = HOSTS.iter().map(|(h, w)| (h.to_string(), w.to_string())).collect();
    if let Some(m) = cfg["connections"]["hostMap"].as_object() { for (h, w) in m { if let Some(w) = w.as_str() { map.push((h.to_lowercase(), w.to_lowercase())); } } }
    let hosts: Vec<String> = res.map(|r| r.hosts.clone()).unwrap_or_default();
    let mut on: Vec<String> = on_r.clone();
    let mut why: Vec<Value> = on_r.iter().map(|n| json!({ "name": n, "why": "you switched it on for this document" })).collect();
    let mut suggested: Vec<Value> = Vec::new();
    for s in &known {
        let name = s["name"].as_str().unwrap_or("");
        let low = name.to_lowercase();
        if !on.iter().any(|o| o == name) && !off_r.iter().any(|o| o == name) {
            if let Some(d) = defaults.iter().find(|d| low.contains(d.as_str())) { on.push(name.to_string()); why.push(json!({ "name": name, "why": format!("on for every {kind} document (connections.defaults: {d})") })); continue; }
        }
        if on.iter().any(|o| o == name) || off_r.iter().any(|o| o == name) { continue; }
        if let Some((h, _)) = map.iter().find(|(h, w)| low.contains(w.as_str()) && hosts.iter().any(|x| x.contains(h.as_str()))) { suggested.push(json!({ "name": name, "why": format!("the text links {h}") })); }
    }
    json!({ "on": on, "off": off_r, "why": why, "suggested": suggested, "known": known.len() })
}
