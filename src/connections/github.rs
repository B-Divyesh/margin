//! github.rs - the GitHub tab: open issues and pull requests, CI of the checked-out branch, the
//! README, and one issue or pull request at a time.
//!
//! ```text
//!   token: GH_TOKEN / GITHUB_TOKEN, else `gh auth token` (4 s at most), held in memory only
//!     │
//!     ├─ with a token: one GraphQL query for the panel (cost 1 point), one per item
//!     └─ without:      REST, unauthenticated (public repositories, 60 requests an hour)
//!   both: workflow runs and the README over REST with If-None-Match; a 304 costs nothing
//!   cache: <cache>/forge/github.com/<owner>/<name>.json - shown with its age when offline
//! ```
//!
//! The token is never written to disk, never logged, never put in a process's arguments and
//! never part of what Claude is told. It travels only in the Authorization header to the API.
use super::RemoteKey;
use crate::util::*;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// How long `gh auth token` may take: it reads the keyring, which may be locked and wait.
const GH_TIME: Duration = Duration::from_secs(4);
/// A panel younger than this is served from the cache without asking GitHub.
const FRESH: Duration = Duration::from_secs(60);

/// Tok - what is known of the token. Pending: a lookup runs, with the lock released.
enum Tok { Unknown, Pending, Have(String, &'static str), Missing(String, Instant, Duration) }
fn tok() -> &'static (Mutex<Tok>, Condvar) { static T: OnceLock<(Mutex<Tok>, Condvar)> = OnceLock::new(); T.get_or_init(|| (Mutex::new(Tok::Unknown), Condvar::new())) }
/// How long a failure is remembered: a minute when gh answered (not signed in, not installed);
/// ten minutes when it did not answer at all (a locked keyring), so that a request does not wait
/// for it again every minute. Refresh in the tab asks again at once (retry_token()).
const MISSING_FOR: Duration = Duration::from_secs(60);
const SILENT_FOR: Duration = Duration::from_secs(600);

/// gh_token() - run `gh auth token` with a time limit. The token arrives on a pipe, never in argv.
/// Return: the token, or why there is none and whether gh failed to answer in time.
fn gh_token() -> Result<String, (String, bool)> {
    let gh = crate::shell::which("gh").ok_or(("gh is not installed: install it (pacman -S github-cli) and run `gh auth login`".to_string(), false))?;
    let mut child = Command::new(gh).args(["auth", "token", "--hostname", "github.com"]).env("GH_PROMPT_DISABLED", "1").env("NO_COLOR", "1")
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| (format!("gh: {e}"), false))?;
    let mut out = child.stdout.take().ok_or(("gh: no output".to_string(), false))?;
    let reader = std::thread::spawn(move || { let mut s = String::new(); use std::io::Read; let _ = out.read_to_string(&mut s); s });
    let t = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(st)) if st.success() => { let s = reader.join().unwrap_or_default().trim().to_string(); return if s.len() >= 20 && !s.contains(char::is_whitespace) { Ok(s) } else { Err(("gh gave no token: run `gh auth login`".into(), false)) }; }
            Ok(Some(_)) => return Err(("not signed in to GitHub: run `gh auth login` in the terminal".into(), false)),
            Ok(None) if t.elapsed() < GH_TIME => std::thread::sleep(Duration::from_millis(10)),
            _ => { let _ = child.kill(); let _ = child.wait(); return Err((format!("gh did not answer within {} s (is the keyring locked?)", GH_TIME.as_secs()), true)); }
        }
    }
}

/// known() - the token or the remembered failure, if either is current. None: look it up.
fn known(t: &Tok) -> Option<Result<(String, &'static str), String>> {
    match t {
        Tok::Have(s, from) => Some(Ok((s.clone(), from))),
        Tok::Missing(why, at, ttl) if at.elapsed() < *ttl => Some(Err(why.clone())),
        _ => None,
    }
}

/// token() - the GitHub token, asked for once per run. A failure is remembered (MISSING_FOR,
/// SILENT_FOR). The lookup runs with the lock released: a request that only asks whether a token
/// is known (signed_in_known()) never waits for gh; one that needs the token waits for the lookup
/// another request started, never runs a second one.
/// Return: (token, where it came from: "env" or "gh").
pub fn token() -> Result<(String, &'static str), String> {
    let (m, cv) = tok();
    let mut t = m.lock().unwrap();
    loop {
        if let Some(r) = known(&t) { return r; }
        if !matches!(*t, Tok::Pending) { break; }
        let (g, w) = cv.wait_timeout(t, GH_TIME + Duration::from_secs(2)).unwrap();
        t = g;
        if w.timed_out() && matches!(*t, Tok::Pending) { return Err(format!("gh did not answer within {} s (is the keyring locked?)", GH_TIME.as_secs())); }
    }
    *t = Tok::Pending;
    drop(t);
    let got = match offline_in_tests() {
        Some(e) => Err((e, false)),
        None => ["GH_TOKEN", "GITHUB_TOKEN"].iter().find_map(|v| std::env::var(v).ok().filter(|s| s.len() >= 20)).map(|s| Ok((s, "env"))).unwrap_or_else(|| gh_token().map(|s| (s, "gh"))),
    };
    let mut t = m.lock().unwrap();
    *t = match &got { Ok((s, from)) => Tok::Have(s.clone(), from), Err((e, silent)) => Tok::Missing(e.clone(), Instant::now(), if *silent { SILENT_FOR } else { MISSING_FOR }) };
    cv.notify_all();
    got.map_err(|(e, _)| e)
}
/// forget_token() - after a 401: the next call asks gh again.
fn forget_token() { *tok().0.lock().unwrap() = Tok::Unknown; }
/// retry_token() - a failure is forgotten: the next call asks gh again (Refresh in the tab).
pub fn retry_token() { let mut t = tok().0.lock().unwrap(); if matches!(*t, Tok::Missing(..)) { *t = Tok::Unknown; } }
/// signed_in_known() - whether a token is known now: Some(true) signed in, Some(false) known to
/// be missing, None not looked up yet (or being looked up). Never waits, not even for the lock,
/// and never starts a lookup: opening a document must not run gh, whose keyring may prompt.
pub fn signed_in_known() -> Option<bool> {
    let Ok(t) = tok().0.try_lock() else { return None };
    known(&t).map(|r| r.is_ok())
}

/// redact_token() - text that may hold the token (an error from a child), with it hidden.
pub fn redact_token(s: &str) -> String {
    let mut out = crate::work::redact(s, false);
    if let Tok::Have(t, _) = &*tok().0.lock().unwrap() { out = out.replace(t.as_str(), "[hidden]"); }
    out
}

/// offline_in_tests() - with the claude command replaced (MARGIN_CLAUDE_CMD: the tests' mock) and
/// no API named (MARGIN_GITHUB_API), GitHub is not asked and no token is looked up: a test never
/// reaches the network or the reader's own gh sign-in.
fn offline_in_tests() -> Option<String> {
    let mock = std::env::var("MARGIN_CLAUDE_CMD").is_ok_and(|c| !c.trim().is_empty());
    let named = std::env::var("MARGIN_GITHUB_API").is_ok_and(|c| !c.trim().is_empty());
    (mock && !named).then(|| "GitHub is not asked under the mock claude command unless MARGIN_GITHUB_API names a stand-in".to_string())
}

fn api_base() -> String {
    std::env::var("MARGIN_GITHUB_API").ok().filter(|s| !s.is_empty()).or_else(|| config()["connections"]["githubApi"].as_str().map(String::from)).unwrap_or_else(|| "https://api.github.com".into()).trim_end_matches('/').to_string()
}

fn agent() -> &'static ureq::Agent {
    static A: OnceLock<ureq::Agent> = OnceLock::new();
    A.get_or_init(|| {
        use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
        ureq::Agent::config_builder()
            .tls_config(TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build())
            .timeout_global(Some(Duration::from_secs(15))).http_status_as_error(false).user_agent("margin").build().into()
    })
}

/// Reply - status, ETag and body of one request.
struct Reply { status: u16, etag: Option<String>, body: Vec<u8> }

/// call() - one request to the API. @auth: the token, or None for an unauthenticated request.
fn call(method: &str, path: &str, body: Option<&str>, auth: Option<&str>, etag: Option<&str>, accept: &str) -> Result<Reply, String> {
    if let Some(e) = offline_in_tests() { return Err(e); }
    let url = format!("{}{path}", api_base());
    let r = if method == "POST" {
        let mut b = agent().post(&url).header("Accept", accept).header("Content-Type", "application/json").header("X-GitHub-Api-Version", "2022-11-28");
        if let Some(t) = auth { b = b.header("Authorization", &format!("bearer {t}")); }
        b.send(body.unwrap_or(""))
    } else {
        let mut b = agent().get(&url).header("Accept", accept).header("X-GitHub-Api-Version", "2022-11-28");
        if let Some(t) = auth { b = b.header("Authorization", &format!("bearer {t}")); }
        if let Some(e) = etag { b = b.header("If-None-Match", e); }
        b.call()
    };
    // ureq's error names the address only; no header of the request is in it.
    let mut r = r.map_err(|e| format!("GitHub could not be reached: {e}"))?;
    let status = r.status().as_u16();
    let etag = r.headers().get("etag").and_then(|v| v.to_str().ok()).map(String::from);
    let body = r.body_mut().with_config().limit(8 * 1024 * 1024).read_to_vec().map_err(|e| format!("GitHub: {e}"))?;
    Ok(Reply { status, etag, body })
}

fn api_error(status: u16, body: &[u8]) -> String {
    let msg = serde_json::from_slice::<Value>(body).ok().and_then(|v| v["message"].as_str().map(String::from)).unwrap_or_default();
    match status {
        401 => "GitHub refused the token (401): run `gh auth login` again".into(),
        403 | 429 if msg.to_lowercase().contains("rate limit") => format!("GitHub's rate limit is used up ({status}): {msg}"),
        404 => "GitHub has no such repository, or it is private and you are not signed in (404)".into(),
        _ => format!("GitHub answered {status}{}", if msg.is_empty() { String::new() } else { format!(": {}", clip(&msg, 160)) }),
    }
}

/// graphql() - one GraphQL query with the token. A 401 forgets the token and asks gh once more.
fn graphql(query: &str, vars: Value) -> Result<Value, String> {
    for attempt in 0..2 {
        let (t, _) = token()?;
        let r = call("POST", "/graphql", Some(&json!({ "query": query, "variables": vars }).to_string()), Some(&t), None, "application/json")?;
        if r.status == 401 && attempt == 0 { forget_token(); continue; }
        if r.status != 200 { return Err(api_error(r.status, &r.body)); }
        let v: Value = serde_json::from_slice(&r.body).map_err(|_| "GitHub's reply is not JSON".to_string())?;
        if v["data"].is_null() { return Err(v["errors"][0]["message"].as_str().map(|m| format!("GitHub: {}", clip(m, 200))).unwrap_or_else(|| "GitHub returned no data".into())); }
        return Ok(v);
    }
    Err("GitHub refused the token (401): run `gh auth login` again".into())
}

// ------------------------------------------------------------------------------------ cache

fn cache_file(k: &RemoteKey) -> PathBuf { dirs().cache.join("forge").join(&k.host).join(&k.owner).join(format!("{}.json", k.name)) }

/// rest() - GET with the cached ETag: a 304 returns the body kept from last time.
/// @cache: the repository's cache object; its "etags" member is read and updated.
fn rest(path: &str, accept: &str, auth: Option<&str>, cache: &mut Value) -> Result<(Vec<u8>, bool), String> {
    let kept = cache["etags"][path].clone();
    let r = call("GET", path, None, auth, kept["etag"].as_str(), accept)?;
    if r.status == 304 { if let Some(b) = kept["body"].as_str() { return Ok((b.as_bytes().to_vec(), true)); } }
    if r.status == 401 { forget_token(); }
    if r.status != 200 { return Err(api_error(r.status, &r.body)); }
    if let Some(e) = &r.etag { if r.body.len() < 400_000 { if !cache["etags"].is_object() { cache["etags"] = json!({}); } cache["etags"][path] = json!({ "etag": e, "body": String::from_utf8_lossy(&r.body) }); } }
    Ok((r.body, false))
}

// ------------------------------------------------------------------------------------ the panel

const PANEL_QUERY: &str = r#"query($owner: String!, $name: String!, $branch: String!, $hasBranch: Boolean!) {
  rateLimit { cost remaining }
  repository(owner: $owner, name: $name) {
    nameWithOwner url description isPrivate
    defaultBranchRef { name target { ... on Commit { oid statusCheckRollup { state } } } }
    branch: ref(qualifiedName: $branch) @include(if: $hasBranch) { name target { ... on Commit { oid committedDate statusCheckRollup { state contexts(first: 20) { nodes { __typename ... on CheckRun { name status conclusion detailsUrl } ... on StatusContext { context state targetUrl } } } } } } }
    openIssues: issues(states: OPEN) { totalCount }
    openPRs: pullRequests(states: OPEN) { totalCount }
    issues(first: 10, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title state updatedAt url author { login } comments { totalCount } labels(first: 3) { nodes { name } } } }
    pullRequests(first: 10, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number title state isDraft updatedAt url headRefName author { login } reviewDecision commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } }
    LINKED
  }
}"#;

fn login(v: &Value) -> Value { v["author"]["login"].clone() }
fn labels(v: &Value) -> Vec<Value> { v["labels"]["nodes"].as_array().into_iter().flatten().map(|l| l["name"].clone()).collect() }

/// from_graphql() - the panel's form of the GraphQL reply.
fn from_graphql(d: &Value, branch: &str) -> Value {
    let r = &d["data"]["repository"];
    let issue = |i: &Value| json!({ "number": i["number"], "title": i["title"], "state": i["state"], "author": login(i), "updated": i["updatedAt"], "url": i["url"], "comments": i["comments"]["totalCount"], "labels": labels(i), "kind": "issue" });
    let pr = |p: &Value| json!({ "number": p["number"], "title": p["title"], "state": p["state"], "draft": p["isDraft"], "author": login(p), "updated": p["updatedAt"], "url": p["url"], "branch": p["headRefName"], "review": p["reviewDecision"], "ci": p["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"], "kind": "pr" });
    let checks: Vec<Value> = r["branch"]["target"]["statusCheckRollup"]["contexts"]["nodes"].as_array().into_iter().flatten().map(|c| if c["__typename"] == "CheckRun" {
        json!({ "name": c["name"], "state": if c["status"] != "COMPLETED" { c["status"].clone() } else { c["conclusion"].clone() }, "url": c["detailsUrl"] })
    } else { json!({ "name": c["context"], "state": c["state"], "url": c["targetUrl"] }) }).collect();
    let mut linked: Vec<Value> = Vec::new();
    if let Some(o) = r.as_object() { for (k, v) in o { if k.starts_with("linked") && v.is_object() { let pr_like = v["__typename"] == "PullRequest"; let mut x = if pr_like { pr(v) } else { issue(v) }; x["kind"] = json!(if pr_like { "pr" } else { "issue" }); linked.push(x); } } }
    linked.sort_by_key(|x| x["number"].as_u64().unwrap_or(0));
    json!({ "repo": r["nameWithOwner"], "url": r["url"], "description": r["description"], "private": r["isPrivate"], "defaultBranch": r["defaultBranchRef"]["name"],
        "branch": branch, "branchOnGitHub": !r["branch"].is_null(),
        "ci": { "state": r["branch"]["target"]["statusCheckRollup"]["state"], "checks": checks, "commit": r["branch"]["target"]["oid"] }, "defaultCi": r["defaultBranchRef"]["target"]["statusCheckRollup"]["state"],
        "counts": { "issues": r["openIssues"]["totalCount"], "prs": r["openPRs"]["totalCount"] },
        "issues": r["issues"]["nodes"].as_array().into_iter().flatten().map(issue).collect::<Vec<_>>(),
        "prs": r["pullRequests"]["nodes"].as_array().into_iter().flatten().map(pr).collect::<Vec<_>>(),
        "linked": linked, "rate": d["data"]["rateLimit"] })
}

/// from_rest() - the panel without a token: the repository, and its open issues (pull requests among them).
fn from_rest(k: &RemoteKey, branch: &str, cache: &mut Value) -> Result<Value, String> {
    let (repo, _) = rest(&format!("/repos/{}", k.slug()), "application/vnd.github+json", None, cache)?;
    let repo: Value = serde_json::from_slice(&repo).unwrap_or(Value::Null);
    let (list, _) = rest(&format!("/repos/{}/issues?state=open&sort=updated&per_page=30", k.slug()), "application/vnd.github+json", None, cache)?;
    let list: Value = serde_json::from_slice(&list).unwrap_or(Value::Null);
    let (mut issues, mut prs) = (Vec::new(), Vec::new());
    for i in list.as_array().into_iter().flatten() {
        let is_pr = i["pull_request"].is_object();
        let x = json!({ "number": i["number"], "title": i["title"], "state": i["state"].as_str().unwrap_or("").to_uppercase(), "author": i["user"]["login"], "updated": i["updated_at"], "url": i["html_url"], "comments": i["comments"], "draft": i["draft"],
            "labels": i["labels"].as_array().into_iter().flatten().map(|l| l["name"].clone()).take(3).collect::<Vec<_>>(), "kind": if is_pr { "pr" } else { "issue" } });
        if is_pr { if prs.len() < 10 { prs.push(x); } } else if issues.len() < 10 { issues.push(x); }
    }
    let open = repo["open_issues_count"].as_u64();
    Ok(json!({ "repo": repo["full_name"], "url": repo["html_url"], "description": repo["description"], "private": repo["private"], "defaultBranch": repo["default_branch"], "branch": branch,
        "branchOnGitHub": Value::Null, "ci": { "state": null, "checks": [] }, "defaultCi": null,
        "counts": { "issuesAndPrs": open, "issues": null, "prs": null }, "issues": issues, "prs": prs, "linked": [] }))
}

/// runs() - the latest workflow runs of @branch (or of every branch), over REST with the ETag.
fn runs(k: &RemoteKey, branch: &str, auth: Option<&str>, cache: &mut Value) -> Result<Vec<Value>, String> {
    let q = if branch.is_empty() { String::new() } else { format!("&branch={}", crate::server::percent_encode(branch)) };
    let (b, _) = rest(&format!("/repos/{}/actions/runs?per_page=6{q}", k.slug()), "application/vnd.github+json", auth, cache)?;
    let v: Value = serde_json::from_slice(&b).unwrap_or(Value::Null);
    Ok(v["workflow_runs"].as_array().into_iter().flatten().take(6).map(|r| json!({ "name": r["name"], "status": r["status"], "conclusion": r["conclusion"], "url": r["html_url"], "branch": r["head_branch"], "event": r["event"], "updated": r["updated_at"], "commit": r["head_sha"].as_str().map(|s| s.chars().take(12).collect::<String>()) })).collect())
}

const README_NAMES: &[&str] = &["README.md", "readme.md", "Readme.md", "README.markdown", "README", "README.txt", "README.rst"];

/// readme() - the README as HTML: from the checkout when there is one (no request), else from GitHub.
fn readme(k: &RemoteKey, local: Option<&Path>, auth: Option<&str>, cache: &mut Value) -> Value {
    if let Some(root) = local {
        for n in README_NAMES {
            if let Ok(src) = fs::read_to_string(root.join(n)) {
                let src: String = src.chars().take(200_000).collect();
                let html = if n.ends_with(".md") || n.ends_with(".markdown") { crate::store::markdown(&src) } else { format!("<pre>{}</pre>", html_escape(&src)) };
                return json!({ "name": n, "from": "checkout", "html": html });
            }
        }
        return Value::Null;
    }
    match rest(&format!("/repos/{}/readme", k.slug()), "application/vnd.github.raw", auth, cache) {
        Ok((b, _)) => { let src: String = String::from_utf8_lossy(&b).chars().take(200_000).collect(); json!({ "name": "README", "from": "github", "html": crate::store::markdown(&src) }) }
        Err(_) => Value::Null,
    }
}

/// panel() - what the GitHub tab shows for repository @k.
/// @branch: the branch the checkout has out ("" without a checkout): its CI is shown.
/// @local: the checkout, whose README is read from disk.
/// @refresh: ask GitHub even if the cache is younger than a minute.
/// @items: the issue and pull-request links of the document; those of @k are fetched by number.
///
/// Return: the panel; offline, the cached one with `offline: true`, `error` and its `age` in seconds.
pub fn panel(k: &RemoteKey, branch: &str, local: Option<&Path>, refresh: bool, items: &Value) -> Value {
    let file = cache_file(k);
    let mut cache = read_json(&file).filter(Value::is_object).unwrap_or_else(|| json!({}));
    let age = |c: &Value| c["fetchedAt"].as_u64().map(|t| now_ms().saturating_sub(t) / 1000);
    if !refresh && cache["panel"]["branch"] == branch && age(&cache).is_some_and(|a| a < FRESH.as_secs()) {
        let mut p = cache["panel"].clone(); p["age"] = json!(age(&cache)); p["cached"] = json!(true); return p;
    }
    let t0 = Instant::now();
    if refresh { retry_token(); }
    let auth = token();
    let linked: Vec<u64> = items.as_array().into_iter().flatten().filter(|i| i["key"] == k.id().as_str()).filter_map(|i| i["number"].as_u64()).take(10).collect();
    let got = match &auth {
        Ok(_) => {
            let fields = "__typename ... on Issue { number title state updatedAt url author { login } comments { totalCount } labels(first: 3) { nodes { name } } } ... on PullRequest { number title state isDraft updatedAt url headRefName author { login } reviewDecision commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }";
            let q = PANEL_QUERY.replace("LINKED", &linked.iter().map(|n| format!("linked{n}: issueOrPullRequest(number: {n}) {{ {fields} }}")).collect::<Vec<_>>().join("\n    "));
            graphql(&q, json!({ "owner": k.owner, "name": k.name, "branch": format!("refs/heads/{branch}"), "hasBranch": !branch.is_empty() })).map(|d| from_graphql(&d, branch))
        }
        Err(_) => from_rest(k, branch, &mut cache),
    };
    let token = auth.as_ref().ok().map(|(t, _)| t.as_str());
    match got {
        Ok(mut p) => {
            let ci_branch = if branch.is_empty() { p["defaultBranch"].as_str().unwrap_or("").to_string() } else { branch.to_string() };
            match runs(k, &ci_branch, token, &mut cache) { Ok(r) => p["runs"] = json!(r), Err(e) => p["runsError"] = json!(e) }
            p["readme"] = readme(k, local, token, &mut cache);
            p["auth"] = match &auth { Ok((_, from)) => json!({ "signedIn": true, "source": from }), Err(e) => json!({ "signedIn": false, "note": e }) };
            p["fetchedAt"] = json!(now_ms()); p["ms"] = json!(t0.elapsed().as_millis() as u64);
            cache["panel"] = p.clone(); cache["fetchedAt"] = json!(now_ms());
            let _ = write_atomic(&file, cache.to_string().as_bytes());
            p["age"] = json!(0); p["offline"] = json!(false);
            p
        }
        Err(e) => {
            let e = redact_token(&e);
            let mut p = if cache["panel"].is_object() {
                let mut p = cache["panel"].clone(); p["age"] = json!(age(&cache)); p["offline"] = json!(true); p["error"] = json!(e);
                if let Err(a) = &auth { p["auth"] = json!({ "signedIn": false, "note": a }); }
                p
            } else { json!({ "repo": k.slug(), "url": k.web(), "offline": true, "error": e, "auth": match &auth { Ok((_, f)) => json!({ "signedIn": true, "source": f }), Err(a) => json!({ "signedIn": false, "note": a }) }, "issues": [], "prs": [], "linked": [] }) };
            // offline, the checkout's own README is still there (read from disk, no request)
            if local.is_some() && !p["readme"].is_object() { p["readme"] = readme(k, local, None, &mut cache); }
            p
        }
    }
}

// ------------------------------------------------------------------------------------ one item

const ITEM_QUERY: &str = r#"query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue { number title state url body createdAt author { login } labels(first: 6) { nodes { name } } comments(last: 8) { totalCount nodes { author { login } body createdAt } } }
      ... on PullRequest { number title state url body createdAt isDraft author { login } headRefName baseRefName additions deletions changedFiles reviewDecision
        labels(first: 6) { nodes { name } } comments(last: 8) { totalCount nodes { author { login } body createdAt } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } files(first: 40) { nodes { path additions deletions } } }
    }
  }
}"#;

fn items_cache() -> &'static Mutex<Vec<(String, Instant, Value)>> { static C: OnceLock<Mutex<Vec<(String, Instant, Value)>>> = OnceLock::new(); C.get_or_init(Default::default) }

fn body_of(md: &str) -> (String, String) { let md: String = md.chars().take(60_000).collect(); (crate::store::markdown(&md), md) }

/// item() - one issue or pull request: its text, labels, last comments, and for a pull request
/// its branches, size, review and CI state and changed files. Kept 30 seconds.
pub fn item(k: &RemoteKey, n: u64) -> Result<Value, String> {
    let id = format!("{}#{n}", k.id());
    if let Some((_, _, v)) = items_cache().lock().unwrap().iter().find(|(i, t, _)| *i == id && t.elapsed() < Duration::from_secs(30)) { return Ok(v.clone()); }
    let t0 = Instant::now();
    let comment = |c: &Value, who: Value, when: Value| { let (html, md) = body_of(c.as_str().unwrap_or("")); json!({ "author": who, "created": when, "html": html, "text": md }) };
    let v = if token().is_ok() {
        let d = graphql(ITEM_QUERY, json!({ "owner": k.owner, "name": k.name, "number": n }))?;
        let x = &d["data"]["repository"]["issueOrPullRequest"];
        if x.is_null() { return Err(format!("{} has no issue or pull request #{n}", k.slug())); }
        let pr = x["__typename"] == "PullRequest";
        let (html, md) = body_of(x["body"].as_str().unwrap_or(""));
        let mut v = json!({ "repo": k.slug(), "number": x["number"], "kind": if pr { "pr" } else { "issue" }, "title": x["title"], "state": x["state"], "url": x["url"], "author": login(x), "created": x["createdAt"], "html": html, "text": md, "labels": labels(x),
            "commentCount": x["comments"]["totalCount"], "comments": x["comments"]["nodes"].as_array().into_iter().flatten().map(|c| comment(&c["body"], login(c), c["createdAt"].clone())).collect::<Vec<_>>() });
        if pr { v["pr"] = json!({ "draft": x["isDraft"], "head": x["headRefName"], "base": x["baseRefName"], "additions": x["additions"], "deletions": x["deletions"], "changedFiles": x["changedFiles"], "review": x["reviewDecision"], "ci": x["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"], "files": x["files"]["nodes"] }); }
        v
    } else {
        let mut scratch = json!({});
        let get = |path: String, scratch: &mut Value| -> Result<Value, String> { rest(&path, "application/vnd.github+json", None, scratch).map(|(b, _)| serde_json::from_slice(&b).unwrap_or(Value::Null)) };
        let x = get(format!("/repos/{}/issues/{n}", k.slug()), &mut scratch)?;
        let pr = x["pull_request"].is_object();
        let cs = get(format!("/repos/{}/issues/{n}/comments?per_page=8", k.slug()), &mut scratch).unwrap_or(Value::Null);
        let (html, md) = body_of(x["body"].as_str().unwrap_or(""));
        let mut v = json!({ "repo": k.slug(), "number": x["number"], "kind": if pr { "pr" } else { "issue" }, "title": x["title"], "state": x["state"].as_str().unwrap_or("").to_uppercase(), "url": x["html_url"], "author": x["user"]["login"], "created": x["created_at"], "html": html, "text": md,
            "labels": x["labels"].as_array().into_iter().flatten().map(|l| l["name"].clone()).collect::<Vec<_>>(), "commentCount": x["comments"],
            "comments": cs.as_array().into_iter().flatten().map(|c| comment(&c["body"], c["user"]["login"].clone(), c["created_at"].clone())).collect::<Vec<_>>() });
        if pr { if let Ok(p) = get(format!("/repos/{}/pulls/{n}", k.slug()), &mut scratch) { v["pr"] = json!({ "draft": p["draft"], "head": p["head"]["ref"], "base": p["base"]["ref"], "additions": p["additions"], "deletions": p["deletions"], "changedFiles": p["changed_files"], "review": null, "ci": null, "files": [] }); } }
        v
    };
    let mut v = v;
    v["ms"] = json!(t0.elapsed().as_millis() as u64);
    let mut c = items_cache().lock().unwrap();
    c.retain(|(i, t, _)| *i != id && t.elapsed() < Duration::from_secs(300));
    c.push((id, Instant::now(), v.clone()));
    Ok(v)
}
