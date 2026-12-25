//! usage.rs - the usage governor: what Claude cost today, the plan's limits, and when work
//! that nobody asked for pauses.
//!
//! Sources, all read from Claude Code itself (Margin holds no account data of its own):
//!
//!   total_cost_usd    of every result. The CLI reports a running total per process; the
//!                     session subtracts what it saw before (claude.rs), once() calls report
//!                     their own. The figure is Claude Code's estimate at API prices; on a
//!                     subscription nothing is billed per call.
//!   rate_limit_event  {status, rateLimitType, resetsAt, unifiedWindows: {seven_day:
//!                     {utilization 0..1, resetsAt, status}, five_hour: ...}}, sent before a
//!                     result when the plan's windows are known.
//!   a failed result   whose text names a usage or rate limit; system/api_retry likewise.
//!   ~/.claude.json    cachedUsageUtilization: the last meter reading Claude Code cached
//!                     (percent per window, resets_at). Used only while its window has not reset.
//!
//! Ceilings (agent settings, README 7.6.6): usage.ceilingPercent of a plan window (default 70)
//! and usage.dailyUsd of estimated cost today (default none). At a ceiling, or while a limit
//! refuses requests, paused() names the reason and background work does not start: coach turns
//! nobody asked for and automatic code maps. A question the reader asks, with its connector
//! look-up, is never held back by Margin.
//!
//! Stored in <state>/usage.json: {days: {"YYYY-MM-DD": {usd, turns, kinds: {kind: {usd,
//! turns}}}}, windows: {name: {percent, resetsAt, status, t}}, limit: {status, why,
//! resetsAt, t}}. Days older than 31 are dropped.
use crate::util::{dirs, home, now_ms, read_json, write_atomic};
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};

/// state() - the record, loaded once and kept in memory.
fn state() -> &'static Mutex<Value> {
    static S: OnceLock<Mutex<Value>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(read_json(&file()).filter(Value::is_object).unwrap_or_else(|| json!({}))))
}
fn file() -> std::path::PathBuf { dirs().state.join("usage.json") }
fn save(v: &Value) { let _ = write_atomic(&file(), v.to_string().as_bytes()); }

/// day() - the local date of @ms as YYYY-MM-DD.
pub fn day(ms: u64) -> String {
    let t = (ms / 1000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&t, &mut tm); }
    format!("{:04}-{:02}-{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday)
}

/// record() - add one call's estimated cost. @kind: "ask", "coach", "map", "connect", ...
pub fn record(kind: &str, usd: f64) {
    if !usd.is_finite() || usd < 0.0 { return; }
    let today = day(now_ms());
    let mut s = state().lock().unwrap();
    if !s["days"].is_object() { s["days"] = json!({}); }
    let d = &mut s["days"][&today];
    d["usd"] = json!(d["usd"].as_f64().unwrap_or(0.0) + usd);
    d["turns"] = json!(d["turns"].as_u64().unwrap_or(0) + 1);
    let k = &mut d["kinds"][kind];
    k["usd"] = json!(k["usd"].as_f64().unwrap_or(0.0) + usd);
    k["turns"] = json!(k["turns"].as_u64().unwrap_or(0) + 1);
    if let Some(days) = s["days"].as_object_mut() {
        let mut keys: Vec<String> = days.keys().cloned().collect();
        keys.sort();
        for k in keys.iter().take(keys.len().saturating_sub(31)) { days.remove(k); }
    }
    save(&s);
}

/// rate_limit() - keep the windows a rate_limit_event reports.
pub fn rate_limit(info: &Value) {
    let mut s = state().lock().unwrap();
    if let Some(w) = info["unifiedWindows"].as_object() {
        for (name, x) in w {
            let Some(u) = x["utilization"].as_f64() else { continue };
            let percent = if u <= 1.5 { u * 100.0 } else { u };                 // a fraction in the event; a percent in the cached meter
            s["windows"][name] = json!({ "percent": (percent * 10.0).round() / 10.0, "resetsAt": x["resetsAt"], "status": x["status"], "t": now_ms() });
        }
    }
    if info["status"] == "rejected" { s["limit"] = json!({ "status": "rejected", "why": format!("usage limit ({})", info["rateLimitType"].as_str().unwrap_or("plan")), "resetsAt": info["resetsAt"], "t": now_ms() }); }
    else if info["status"].is_string() && s["limit"]["status"] == "rejected" && s["limit"]["why"].as_str().is_some_and(|w| w.starts_with("usage limit (")) { s["limit"] = Value::Null; }
    save(&s);
}

/// limit_seen() - a request was refused or retried because of a limit. @v: {status, why}.
///
/// The CLI's own text is "Claude AI usage limit reached|SECONDS": the reset time follows the bar.
/// A rate_limit_event of the last minute already named the window; its words are kept.
pub fn limit_seen(v: &Value) {
    let mut s = state().lock().unwrap();
    let mut l = v.clone();
    let why = v["why"].as_str().unwrap_or("");
    if let Some((text, secs)) = why.rsplit_once('|') {
        if let Ok(n) = secs.trim().parse::<i64>() { l["resetsAt"] = json!(n); l["why"] = json!(text.trim().trim_start_matches("Claude AI ").to_string()); }
    }
    let old = &s["limit"];
    let recent = now_ms().saturating_sub(old["t"].as_u64().unwrap_or(0)) < 60_000;
    if recent && old["status"] == "rejected" && v["status"] == "rejected" && old["why"].as_str().is_some_and(|w| w.starts_with("usage limit (")) {
        l["why"] = old["why"].clone();
        if l["resetsAt"].is_null() { l["resetsAt"] = old["resetsAt"].clone(); }
    }
    l["t"] = json!(now_ms());
    s["limit"] = l;
    save(&s);
}

/// limit_message() - the error a reader sees for a limit: "Claude usage limit reached; resets at 14:05".
pub fn limit_message(msg: &str) -> String {
    let (text, secs) = match msg.rsplit_once('|') { Some((t, n)) => (t.trim(), n.trim().parse::<i64>().ok()), None => (msg.trim(), None) };
    let text = text.trim_start_matches("Claude AI ").trim_start_matches("Claude ");
    let mut out = format!("Claude {text}");
    if let Some(n) = secs { out.push_str(&format!("; resets at {}", clock(n))); }
    out
}

/// clock() - local "HH:MM", with the date when it is not today.
fn clock(secs: i64) -> String {
    let t = secs as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&t, &mut tm); }
    let d = day(secs.max(0) as u64 * 1000);
    if d == day(now_ms()) { format!("{:02}:{:02}", tm.tm_hour, tm.tm_min) } else { format!("{d} {:02}:{:02}", tm.tm_hour, tm.tm_min) }
}

/// is_limit() - true if an error text reads like a usage or rate limit.
pub fn is_limit(msg: &str) -> bool {
    let m = msg.to_lowercase();
    ["usage limit", "rate limit", "rate_limit", "limit reached", "out of extra usage", "overloaded_error: usage", "429"].iter().any(|w| m.contains(w))
}

/// iso_secs() - seconds since 1970 of "YYYY-MM-DDTHH:MM:SS[.fff](Z|+HH:MM|-HH:MM)".
fn iso_secs(s: &str) -> Option<i64> {
    let n = |a: usize, b: usize| s.get(a..b)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (n(0, 4)?, n(5, 7)?, n(8, 10)?, n(11, 13)?, n(14, 16)?, n(17, 19)?);
    let rest = &s[19..];
    let rest = rest.trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    let off = match rest.chars().next() { Some('+') | Some('-') => { let sign = if rest.starts_with('-') { -1 } else { 1 }; sign * (rest.get(1..3)?.parse::<i64>().ok()? * 3600 + rest.get(4..6).and_then(|m| m.parse::<i64>().ok()).unwrap_or(0) * 60) } _ => 0 };
    // days from civil (Howard Hinnant)
    let (y2, m2) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = if y2 >= 0 { y2 } else { y2 - 399 } / 400;
    let yoe = y2 - era * 400;
    let doy = (153 * m2 + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146097 + doe - 719468) * 86400 + h * 3600 + mi * 60 + se - off)
}

/// meter() - the plan windows from Claude Code's cached meter reading, those not yet reset.
/// Return: {name: {percent, resetsAt (s), read (ms)}}; {} when there is none, and always in
/// unit tests, which must not depend on the account of the machine they run on.
fn meter() -> Value {
    if cfg!(test) { return json!({}); }
    static CACHE: OnceLock<Mutex<(u64, Value)>> = OnceLock::new();
    let c = CACHE.get_or_init(|| Mutex::new((0, json!({}))));
    if let Ok(g) = c.lock() { if now_ms().saturating_sub(g.0) < 60_000 { return g.1.clone(); } }
    let path = std::env::var_os("MARGIN_CLAUDE_JSON").map(std::path::PathBuf::from).unwrap_or_else(|| home().join(".claude.json"));
    let out = if crate::util::config()["usage"]["readClaudeMeter"] != false { read_json(&path).map(|j| meter_in(&j, (now_ms() / 1000) as i64)).unwrap_or_else(|| json!({})) } else { json!({}) };
    if let Ok(mut g) = c.lock() { *g = (now_ms(), out.clone()); }
    out
}

/// meter_in() - the windows of @j (the contents of ~/.claude.json) that reset after @now (s).
/// Only cachedUsageUtilization is read.
fn meter_in(j: &Value, now: i64) -> Value {
    let mut out = json!({});
    let u = &j["cachedUsageUtilization"];
    for (name, w) in u["utilization"].as_object().into_iter().flatten() {
        let (Some(p), Some(r)) = (w["utilization"].as_f64(), w["resets_at"].as_str().and_then(iso_secs)) else { continue };
        if r > now { out[name] = json!({ "percent": p, "resetsAt": r, "read": u["fetchedAtMs"] }); }
    }
    out
}

/// ceilings() - (percent of a plan window, estimated dollars today); None for no ceiling.
pub fn ceilings() -> (Option<f64>, Option<f64>) {
    let a = crate::agent::settings();
    (a["ceilingPercent"].as_f64(), a["dailyUsd"].as_f64())
}

/// plan_percent() - the highest known utilization of a plan window that has not reset, and its name.
fn plan_percent(s: &Value) -> Option<(f64, String)> {
    let now = (now_ms() / 1000) as i64;
    let mut best: Option<(f64, String)> = None;
    let mut take = |p: f64, name: &str| { if best.as_ref().is_none_or(|b| p > b.0) { best = Some((p, name.to_string())); } };
    for (name, w) in s["windows"].as_object().into_iter().flatten() {
        let fresh = now_ms().saturating_sub(w["t"].as_u64().unwrap_or(0)) < 6 * 3_600_000;
        if fresh && w["resetsAt"].as_i64().is_none_or(|r| r > now) { if let Some(p) = w["percent"].as_f64() { take(p, name); } }
    }
    for (name, w) in meter().as_object().into_iter().flatten() { if let Some(p) = w["percent"].as_f64() { take(p, name); } }
    best
}

/// limit_now() - the limit that refuses requests now, if any.
fn limit_now(s: &Value) -> Option<Value> {
    let l = &s["limit"];
    if l["status"] != "rejected" { return None; }
    let now = (now_ms() / 1000) as i64;
    match l["resetsAt"].as_i64() {
        Some(r) => (r > now).then(|| l.clone()),
        None => (now_ms().saturating_sub(l["t"].as_u64().unwrap_or(0)) < 3_600_000).then(|| l.clone()),
    }
}

/// paused() - why work nobody asked for must not start now; None when it may.
pub fn paused() -> Option<String> {
    let s = state().lock().unwrap().clone();
    paused_in(&s, ceilings())
}

fn paused_in(s: &Value, (pct, usd): (Option<f64>, Option<f64>)) -> Option<String> {
    if let Some(l) = limit_now(s) { return Some(format!("{} reached", l["why"].as_str().unwrap_or("usage limit"))); }
    if let (Some(c), Some((p, name))) = (pct, plan_percent(s)) { if p >= c { return Some(format!("plan use {p:.0} % ({}) is at the ceiling of {c:.0} %", name.replace('_', " "))); } }
    let today = s["days"][day(now_ms())]["usd"].as_f64().unwrap_or(0.0);
    if let Some(c) = usd { if today >= c { return Some(format!("today's use ${today:.2} is at the ceiling of ${c:.2}")); } }
    None
}

/// summary() - what the page shows: today, the plan, the limit, the ceilings, and whether
/// background work is paused.
pub fn summary() -> Value {
    let s = state().lock().unwrap().clone();
    let (pct, usd) = ceilings();
    let today = &s["days"][day(now_ms())];
    let plan = plan_percent(&s).map(|(p, n)| json!({ "percent": p, "window": n })).unwrap_or(Value::Null);
    json!({
        "today": { "usd": today["usd"].as_f64().unwrap_or(0.0), "turns": today["turns"].as_u64().unwrap_or(0), "kinds": today["kinds"].clone() },
        "plan": plan, "limit": limit_now(&s), "ceilingPercent": pct, "dailyUsd": usd, "paused": paused_in(&s, (pct, usd)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_and_limits() {
        assert_eq!(iso_secs("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(iso_secs("2026-12-23T09:00:00+00:00"), Some(1798016400));
        assert_eq!(iso_secs("2026-12-23T10:00:00+01:00"), Some(1798016400));
        assert_eq!(iso_secs("2026-12-23T09:00:00.512Z"), Some(1798016400));
        assert!(is_limit("Claude AI usage limit reached|1798621200") && is_limit("API Error: 429 rate_limit_error") && !is_limit("mock failure"));
        assert!(limit_message("Claude AI usage limit reached|1798621200").starts_with("Claude usage limit reached; resets at 2026-12-"));
        assert_eq!(limit_message("API Error: 429 rate_limit_error"), "Claude API Error: 429 rate_limit_error");
        assert_eq!(day(0).len(), 10);
    }

    #[test]
    fn the_cached_meter() {
        let j = json!({ "cachedUsageUtilization": { "fetchedAtMs": 5, "utilization": {
            "seven_day": { "utilization": 73.0, "resets_at": "2026-12-23T09:00:00Z" },
            "five_hour": { "utilization": 12.5, "resets_at": "2026-12-23T12:00:00+00:00" } } }, "oauthAccount": { "x": 1 } });
        let before = 1798016400 - 1;                                         // a second before the seven-day window resets
        assert_eq!(meter_in(&j, before), json!({ "seven_day": { "percent": 73.0, "resetsAt": 1798016400, "read": 5 }, "five_hour": { "percent": 12.5, "resetsAt": 1798027200, "read": 5 } }));
        assert_eq!(meter_in(&j, 1798016400 + 60), json!({ "five_hour": { "percent": 12.5, "resetsAt": 1798027200, "read": 5 } }), "a window that has reset counts no more");
        assert_eq!(meter_in(&json!({}), 0), json!({}));
        assert_eq!(meter(), json!({}), "unit tests never read the real file");
    }

    #[test]
    fn what_pauses_background_work() {
        let now = (now_ms() / 1000) as i64;
        let empty = json!({});
        assert_eq!(paused_in(&empty, (Some(70.0), Some(1.0))), None);
        let s = json!({ "windows": { "seven_day": { "percent": 72.0, "resetsAt": now + 3600, "t": now_ms() } } });
        assert_eq!(paused_in(&s, (Some(70.0), None)).as_deref(), Some("plan use 72 % (seven day) is at the ceiling of 70 %"));
        assert_eq!(paused_in(&s, (Some(80.0), None)), None);
        assert_eq!(paused_in(&s, (None, None)), None, "no ceiling, no pause");
        let reset = json!({ "windows": { "seven_day": { "percent": 99.0, "resetsAt": now - 10, "t": now_ms() } } });
        assert_eq!(paused_in(&reset, (Some(70.0), None)), None, "a window that has reset counts no more");
        let lim = json!({ "limit": { "status": "rejected", "why": "usage limit (five_hour)", "resetsAt": now + 600, "t": now_ms() } });
        assert_eq!(paused_in(&lim, (None, None)).as_deref(), Some("usage limit (five_hour) reached"));
        let old = json!({ "limit": { "status": "rejected", "why": "usage limit", "resetsAt": now - 1, "t": now_ms() } });
        assert_eq!(paused_in(&old, (None, None)), None);
        let spent = json!({ "days": { day(now_ms()): { "usd": 1.25 } } });
        assert_eq!(paused_in(&spent, (None, Some(1.0))).as_deref(), Some("today's use $1.25 is at the ceiling of $1.00"));
    }
}
