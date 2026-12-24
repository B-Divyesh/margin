//! connections.rs - what a document is connected to: the codebases it refers to, the forge they
//! live on, and the MCP servers and claude.ai connectors of the reader's Claude Code.
//!
//! ```text
//!   open document
//!        │ resolve(): local signals only, budget 10 ms
//!        ▼
//!   candidates ── local checkouts (scored, with reasons) ──▶ work.rs roots the workspace at the best
//!        │                                                   (editor, terminal, Claude's directory)
//!        ├─ extra local codebases (score 6 or more) ──────────▶ Claude's --add-dir list
//!        └─ repositories with no checkout ────────────────────▶ clone offer (gh repo clone / git clone)
//!
//!   github.rs  issues, pull requests, CI, README of the codebase's GitHub repository
//!   mcp.rs     MCP servers and claude.ai connectors; per-document on/off in connections.json
//! ```
//!
//! Git is read from its files: `.git` directory or file (linked worktree, submodule), `commondir`,
//! every remote of the config, loose refs, then `packed-refs`. A reftable repository (git 3's
//! default) is read through `git rev-parse`. Nothing here asks the network.
mod github;
mod mcp;

use crate::http::{Request, Response};
use crate::server::Ctx;
use crate::store::{self, Doc};
use crate::util::*;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub use github::redact_token;

// ------------------------------------------------------------------------------------ remotes

/// RemoteKey - a repository on a forge, normalised: host, owner and name, all lower case.
/// A gist is host "gist.github.com", owner "gist", name its id.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct RemoteKey { pub host: String, pub owner: String, pub name: String }

impl RemoteKey {
    /// slug() - "owner/name".
    pub fn slug(&self) -> String { format!("{}/{}", self.owner, self.name) }
    /// id() - "host/owner/name": the key a document's choices are stored under.
    pub fn id(&self) -> String { format!("{}/{}/{}", self.host, self.owner, self.name) }
    pub fn gist(&self) -> bool { self.host == "gist.github.com" }
    /// web() - the repository's page.
    pub fn web(&self) -> String { if self.gist() { format!("https://gist.github.com/{}", self.name) } else { format!("https://{}/{}/{}", self.host, self.owner, self.name) } }
    /// clone_url() - the address git clones over HTTPS.
    pub fn clone_url(&self) -> String { if self.gist() { format!("https://gist.github.com/{}.git", self.name) } else { format!("{}.git", self.web()) } }
}

/// Forges whose links are read. raw.githubusercontent.com and gist.github.com are handled too.
const FORGES: &[&str] = &["github.com", "gitlab.com", "codeberg.org", "bitbucket.org", "git.sr.ht"];
/// First path segments on github.com that are not owners.
const GH_RESERVED: &[&str] = &["orgs", "settings", "features", "sponsors", "topics", "marketplace", "apps", "login", "about", "pricing", "enterprise", "collections",
    "explore", "search", "notifications", "site", "security", "customer-stories", "readme", "trending", "new", "pulls", "issues", "codespaces", "users", "contact", "join", "logout", "account"];

/// parse_remote() - a remote URL in any of git's forms, as a RemoteKey.
/// @url: https://github.com/o/n(.git), git@github.com:o/n.git, ssh://git@host:22/o/n, git://host/o/n,
///       https://gist.github.com/[user/]ID(.git).
///
/// Return: None for a local path, or an address without host, owner and name.
pub fn parse_remote(url: &str) -> Option<RemoteKey> {
    let u = url.trim().trim_end_matches('/');
    let rest = if let Some((_, r)) = u.split_once("://") { r.to_string() }
        else if let Some((userhost, path)) = u.split_once(':') { if userhost.contains('/') || userhost.is_empty() { return None; } format!("{userhost}/{path}") }
        else { return None };
    let rest = rest.split_once('@').filter(|(a, _)| !a.contains('/')).map(|(_, b)| b.to_string()).unwrap_or(rest);
    let mut parts = rest.split('/').filter(|s| !s.is_empty());
    let host = parts.next()?.split(':').next()?.trim_start_matches("www.").to_lowercase();
    if !host.contains('.') { return None; }
    let segs: Vec<String> = parts.map(|s| s.to_string()).collect();
    if host == "gist.github.com" {
        let id = segs.last()?.trim_end_matches(".git").to_lowercase();
        return (!id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric())).then(|| RemoteKey { host, owner: "gist".into(), name: id });
    }
    let owner = segs.first()?.trim_start_matches('~').to_lowercase();
    let name = segs.get(1)?.trim_end_matches(".git").to_lowercase();
    // A name that is only dots would make a clone destination of `..`; one that starts with `-` reads as an option.
    let ok = |s: &str| !s.is_empty() && !s.starts_with('-') && !s.chars().all(|c| c == '.') && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    (ok(&owner) && ok(&name)).then_some(RemoteKey { host, owner, name })
}

// ------------------------------------------------------------------------------------ git, read from its files

/// git_dirs() - the git directory of a work tree and the common directory that holds its config
/// and refs. A `.git` file (linked worktree, submodule) names the git directory; `commondir` in
/// it names the common one.
pub fn git_dirs(root: &Path) -> Option<(PathBuf, PathBuf)> {
    let dot = root.join(".git");
    let md = fs::metadata(&dot).ok()?;
    let gd = if md.is_dir() { dot } else {
        let s = fs::read_to_string(&dot).ok()?;
        let p = PathBuf::from(s.trim().strip_prefix("gitdir:")?.trim());
        if p.is_absolute() { p } else { root.join(p) }
    };
    let common = fs::read_to_string(gd.join("commondir")).ok().map(|c| { let p = PathBuf::from(c.trim()); if p.is_absolute() { p } else { gd.join(p) } }).unwrap_or_else(|| gd.clone());
    Some((gd, common))
}

/// remotes() - every remote of a repository: [(name, url)], from the common directory's config.
pub fn remotes(common: &Path) -> Vec<(String, String)> {
    let cfg = fs::read_to_string(common.join("config")).unwrap_or_default();
    let (mut out, mut cur) = (Vec::new(), None::<String>);
    for l in cfg.lines().map(str::trim) {
        if l.starts_with('[') { cur = l.strip_prefix("[remote \"").and_then(|r| r.split('"').next()).map(String::from); continue; }
        if let (Some(r), Some(v)) = (&cur, l.strip_prefix("url")) {
            let v = v.trim_start();
            if let Some(v) = v.strip_prefix('=') { out.push((r.clone(), v.trim().trim_matches('"').to_string())); }
        }
    }
    out
}

/// forge_remotes() - remotes() that name a forge repository, origin first.
pub fn forge_remotes(common: &Path) -> Vec<(String, RemoteKey)> {
    let mut v: Vec<(String, RemoteKey)> = remotes(common).into_iter().filter_map(|(n, u)| parse_remote(&u).map(|k| (n, k))).collect();
    v.sort_by_key(|(n, _)| (n != "origin", n != "upstream"));
    v
}

/// reftable() - true for a repository whose refs are kept in a reftable (git 3's default).
fn reftable(common: &Path) -> bool { common.join("reftable").is_dir() }

/// run_git() - run git in @root with a time limit. Return: its standard output, or None.
fn run_git(root: &Path, args: &[&str], limit: Duration) -> Option<String> {
    let mut child = Command::new("git").arg("-C").arg(root).args(["--no-optional-locks"]).args(args)
        .env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || { let mut s = String::new(); use std::io::Read; let _ = out.read_to_string(&mut s); s });
    let t = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(st)) => { let s = reader.join().unwrap_or_default(); return st.success().then_some(s); }
            Ok(None) if t.elapsed() < limit => std::thread::sleep(Duration::from_millis(2)),
            _ => { let _ = child.kill(); let _ = child.wait(); return None; }
        }
    }
}

/// head() - branch and commit (12 characters) that the work tree at @root has checked out.
///
/// Read as git does: HEAD of the git directory; the ref as a loose file, then in `packed-refs`.
/// A detached HEAD has no branch. A reftable repository is asked through `git rev-parse`.
/// Return: ("", "") when @root is no repository; (branch, "") for a branch without a commit.
pub fn head(root: &Path) -> (String, String) {
    let Some((gd, common)) = git_dirs(root) else { return Default::default() };
    if reftable(&common) {
        let out = run_git(root, &["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], Duration::from_secs(2)).unwrap_or_default();
        let mut l = out.lines();
        let (sha, name) = (l.next().unwrap_or(""), l.next().unwrap_or(""));
        let branch = name.strip_prefix("refs/heads/").unwrap_or("").to_string();
        if sha.len() >= 12 { return (branch, sha[..12].to_string()); }
        let sym = run_git(root, &["symbolic-ref", "-q", "HEAD"], Duration::from_secs(2)).unwrap_or_default();
        return (sym.trim().strip_prefix("refs/heads/").unwrap_or("").to_string(), String::new());
    }
    let h = fs::read_to_string(gd.join("HEAD")).unwrap_or_default();
    let Some(r) = h.trim().strip_prefix("ref: ") else { return (String::new(), h.trim().chars().take(12).collect()) };
    let branch = r.strip_prefix("refs/heads/").unwrap_or(r).to_string();
    for d in [&gd, &common] { if let Ok(c) = fs::read_to_string(d.join(r)) { let c = c.trim(); if c.len() >= 12 { return (branch, c[..12].to_string()); } } }
    if let Ok(p) = fs::read_to_string(common.join("packed-refs")) {
        if let Some(l) = p.lines().find(|l| !l.starts_with(['#', '^']) && l.split_once(' ').is_some_and(|(_, n)| n == r)) { return (branch, l.chars().take(12).collect()); }
    }
    (branch, String::new())
}

/// worktrees() - the linked worktrees of a repository, wherever they lie: <common>/worktrees/*/gitdir.
pub fn worktrees(common: &Path) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(common.join("worktrees")) else { return vec![] };
    rd.flatten().filter_map(|e| fs::read_to_string(e.path().join("gitdir")).ok()).filter_map(|g| PathBuf::from(g.trim()).parent().map(Path::to_path_buf)).filter(|p| p.join(".git").is_file()).take(40).collect()
}

/// repo_root() - the nearest directory at or above @start that is a work tree (holds `.git`).
pub fn repo_root(start: &Path) -> Option<PathBuf> {
    let mut d = Some(start);
    for _ in 0..12 { let p = d?; if p.join(".git").exists() { return Some(p.to_path_buf()); } d = p.parent(); }
    None
}

// ------------------------------------------------------------------------------------ the index of checkouts

/// Checkout - a local work tree found under a root, with the forge repositories it tracks.
#[derive(Clone, Debug)]
pub struct Checkout { pub root: PathBuf, pub remotes: Vec<(String, RemoteKey)>, pub common: PathBuf, pub main: bool }

/// Index - every checkout under the scanned roots, and what proves it is still current: the
/// modification time of every directory read, and of every repository's config.
struct Index { sig: String, repos: Vec<Checkout>, stamps: Vec<(PathBuf, u128)>, dirs_read: u32 }

/// Directories never entered: dependencies, build output, caches.
const SKIP: &[&str] = &["node_modules", "target", "dist", "build", "vendor", "venv", "__pycache__", "go", "snap", "Downloads", "pkg", "site-packages"];

fn mtime_ns(p: &Path) -> u128 { fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0) }

fn checkout(root: &Path) -> Option<(Checkout, PathBuf)> {
    let (gd, common) = git_dirs(root)?;
    Some((Checkout { root: root.to_path_buf(), remotes: forge_remotes(&common), common: fs::canonicalize(&common).unwrap_or_else(|_| common.clone()), main: gd == common }, common))
}

/// scan() - checkouts at and under @dir, @depth levels deep. Hidden directories and caches are
/// not entered; a work tree is not searched for nested ones. Linked worktrees are added
/// wherever they lie.
fn scan(dir: &Path, depth: u32, ix: &mut Index) {
    if dir.join(".git").exists() {
        if let Some((c, common)) = checkout(dir) {
            ix.stamps.push((common.join("config"), mtime_ns(&common.join("config"))));
            let wts = worktrees(&common);
            if !wts.is_empty() { ix.stamps.push((common.join("worktrees"), mtime_ns(&common.join("worktrees")))); }
            ix.repos.push(c);
            for w in wts { if let Some((c, _)) = checkout(&w) { ix.repos.push(c); } }
        }
        return;
    }
    if depth == 0 { return; }
    let Ok(rd) = fs::read_dir(dir) else { return };
    ix.dirs_read += 1;
    ix.stamps.push((dir.to_path_buf(), mtime_ns(dir)));
    let mut subs: Vec<PathBuf> = Vec::new();
    for e in rd.flatten() {
        let n = e.file_name(); let n = n.to_string_lossy();
        if n.starts_with('.') || SKIP.contains(&n.as_ref()) { continue; }
        if e.file_type().map(|t| t.is_dir()).unwrap_or(false) { subs.push(e.path()); }
        if subs.len() > 400 { break; }
    }
    for s in subs { scan(&s, depth - 1, ix); }
}

/// scan_roots() - the directories searched for checkouts, with their depth: projectRoots
/// (connections.scanDepth, default 3) and the clone directory (2: <dir>/<name>, <dir>/<owner>/<name>).
pub fn scan_roots() -> Vec<(PathBuf, u32)> {
    let c = config();
    let depth = c["connections"]["scanDepth"].as_u64().unwrap_or(3).min(6) as u32;
    let mut out: Vec<(PathBuf, u32)> = c["projectRoots"].as_array().into_iter().flatten().filter_map(Value::as_str).filter_map(|r| fs::canonicalize(if r == "~" { home() } else { expand(r) }).ok()).filter(|p| p.is_dir()).map(|p| (p, depth)).collect();
    if let Ok(cd) = fs::canonicalize(clone_dir()) { if cd.is_dir() && !out.iter().any(|(p, d)| cd.starts_with(p) && cd.components().count() - p.components().count() < *d as usize) { out.push((cd, 2)); } }
    out
}

fn index_slot() -> &'static Mutex<HashMap<String, Arc<Index>>> { static S: OnceLock<Mutex<HashMap<String, Arc<Index>>>> = OnceLock::new(); S.get_or_init(Default::default) }

/// index() - the checkouts under the scanned roots. Rebuilt only when a directory read for it,
/// or a repository's config, changed since; that check is one stat per entry.
fn index(roots: &[(PathBuf, u32)]) -> Arc<Index> {
    let sig = format!("{roots:?}");
    let kept = index_slot().lock().unwrap().get(&sig).cloned();
    if let Some(ix) = kept { if ix.stamps.iter().all(|(p, t)| mtime_ns(p) == *t) { return ix; } }
    let mut ix = Index { sig, repos: Vec::new(), stamps: Vec::new(), dirs_read: 0 };
    for (r, d) in roots { scan(r, *d, &mut ix); }
    let ix = Arc::new(ix);
    let mut slot = index_slot().lock().unwrap();
    if slot.len() >= 8 { slot.clear(); }
    slot.insert(ix.sig.clone(), ix.clone());
    ix
}
/// forget_index() - drop the indexes: the next resolve() scans again (after a clone).
fn forget_index() { index_slot().lock().unwrap().clear(); }

// ------------------------------------------------------------------------------------ what the document says

/// Signals - what a document's own text says about code.
#[derive(Default, Debug)]
pub struct Signals {
    /// Keys of front matter or <meta> that name code: repo, codebase, ...
    pub front: Vec<(String, String)>,
    /// Repositories linked, with the number of links.
    pub repos: Vec<(RemoteKey, u32)>,
    /// Links to a file of a repository: {key, ref, path, start, end}.
    pub deep: Vec<Value>,
    /// Links to an issue or a pull request: {repo, kind, number}.
    pub items: Vec<Value>,
    /// File names that code blocks carry.
    pub titled: Vec<String>,
    /// Repositories that a `git clone` or `gh repo clone` command clones.
    pub clones: Vec<RemoteKey>,
    /// Hosts of every web address in the text, lower case (for connector suggestions).
    pub hosts: Vec<String>,
}

const FRONT_KEYS: &[&str] = &["repo", "repository", "codebase", "project", "source", "github", "root", "code"];

fn front_matter(text: &str, s: &mut Signals) {
    let t = text.trim_start_matches('\u{feff}');
    let (open, close) = if t.starts_with("---\n") { ("---\n", "\n---") } else if t.starts_with("+++\n") { ("+++\n", "\n+++") } else { return };
    let Some(end) = t[open.len()..].find(close) else { return };
    for l in t[open.len()..open.len() + end].lines() {
        let Some((k, v)) = l.split_once([':', '=']) else { continue };
        let k = k.trim().to_lowercase();
        let v = v.trim().trim_matches(['"', '\'']).to_string();
        if FRONT_KEYS.contains(&k.as_str()) && !v.is_empty() { s.front.push((k, v)); }
    }
}

/// html_hints() - <meta name="codebase|repository" content>, <link rel="vcs-git" href>, read from
/// the first 64 kB (the head of a page).
fn html_hints(text: &str, s: &mut Signals) {
    let mut end = text.len().min(65_536);
    while !text.is_char_boundary(end) { end -= 1; }
    let text = &text[..end];
    if !text.contains("<meta") && !text.contains("<link") && !text.contains("<META") && !text.contains("<LINK") { return; }
    let low = text.to_lowercase();
    for (needle, attr) in [("name=\"codebase\"", "content=\""), ("name=\"repository\"", "content=\""), ("rel=\"vcs-git\"", "href=\""), ("name='codebase'", "content='")] {
        let mut from = 0;
        while let Some(i) = low[from..].find(needle).map(|i| i + from) {
            from = i + needle.len();
            let start = low[..i].rfind('<').unwrap_or(i);
            let end = low[i..].find('>').map(|j| i + j).unwrap_or(low.len());
            let tag = &text[start..end];
            let q = attr.chars().last().unwrap_or('"');
            if let Some(v) = tag.split(attr).nth(1).and_then(|r| r.split(q).next()) {
                let key = if needle.contains("codebase") { "codebase" } else { "repository" };
                if !v.trim().is_empty() { s.front.push((key.to_string(), html_unescape(v.trim()))); }
            }
            if s.front.len() > 20 { return; }
        }
    }
}
fn html_unescape(s: &str) -> String { s.replace("&amp;", "&").replace("&quot;", "\"").replace("&#39;", "'").replace("&lt;", "<").replace("&gt;", ">") }

/// links() - forge addresses in the text: repositories, files at lines, issues and pull requests.
fn links(text: &str, s: &mut Signals) {
    let mut counts: Vec<(RemoteKey, u32)> = Vec::new();
    let count = |k: RemoteKey, counts: &mut Vec<(RemoteKey, u32)>| match counts.iter_mut().find(|c| c.0 == k) { Some(c) => c.1 += 1, None => counts.push((k, 1)) };
    for host in FORGES.iter().chain(["raw.githubusercontent.com", "gist.github.com"].iter()) {
        if !text.contains(host) { continue; }          // one fast pass; most hosts are absent
        let mut at = 0;
        while let Some(i) = text[at..].find(host) {
            let start = at + i;
            at = start + host.len();
            if start > 0 && text[..start].ends_with(|c: char| c.is_ascii_alphanumeric() || c == '-' || c == '.') && !text[..start].ends_with("www.") { continue; }      // api.github.com, or gist.github.com for github.com
            if text[..start].ends_with('@') { continue; }                                                                                                            // git@host:o/n, below
            let tail: String = text[at..].chars().take_while(|c| !c.is_whitespace() && !"\"'<>()[]{}`,|\\".contains(*c)).take(400).collect();
            if !tail.starts_with('/') { continue; }
            let tail = tail.trim_start_matches('/').trim_end_matches(['.', ';', '!', '?', ':']);
            let seg: Vec<&str> = tail.split('/').collect();
            if *host == "gist.github.com" {
                if let Some(k) = parse_remote(&format!("https://gist.github.com/{}", seg.iter().take(2).map(|x| x.split('#').next().unwrap_or("")).collect::<Vec<_>>().join("/"))) { count(k, &mut counts); }
                continue;
            }
            if seg.len() < 2 || seg[0].is_empty() || seg[1].is_empty() { continue; }
            let raw = *host == "raw.githubusercontent.com";
            let h = if raw { "github.com" } else { host };
            if h == "github.com" && GH_RESERVED.contains(&seg[0].to_lowercase().as_str()) { continue; }
            let (name, frag) = seg[1].split_once('#').map(|(a, b)| (a, Some(b))).unwrap_or((seg[1], None));
            let Some(key) = parse_remote(&format!("https://{h}/{}/{}", seg[0], name.split('?').next().unwrap_or(name).trim_end_matches(".git"))) else { continue };
            count(key.clone(), &mut counts);
            // /blob/REF/PATH#L3-L9, /tree/REF/PATH, /raw/REF/PATH; raw host: /REF/PATH; GitLab: /-/blob/REF/PATH
            let base = if seg.get(2) == Some(&"-") { 3 } else { 2 };
            let (kind, rest): (&str, &[&str]) = if raw { ("blob", &seg[2..]) } else if seg.len() > base + 1 && ["blob", "tree", "raw"].contains(&seg[base]) { (seg[base], &seg[base + 1..]) } else { ("", &[]) };
            if rest.len() >= 2 {
                let last = rest[rest.len() - 1];
                let (file_last, lines) = last.split_once('#').map(|(a, b)| (a, Some(b))).unwrap_or((last, frag));
                let path = rest[1..rest.len() - 1].iter().copied().chain(std::iter::once(file_last.split('?').next().unwrap_or(file_last))).collect::<Vec<_>>().join("/");
                let (a, b) = lines.and_then(|l| l.strip_prefix('L')).map(|l| { let mut p = l.split("-L"); (p.next().and_then(|x| x.parse::<u32>().ok()), p.next().and_then(|x| x.parse::<u32>().ok())) }).unwrap_or((None, None));
                if s.deep.len() < 60 && !path.is_empty() && !path.contains("..") { s.deep.push(json!({ "key": key.id(), "repo": key.slug(), "host": key.host, "kind": kind, "ref": rest[0], "path": path, "start": a, "end": b.or(a) })); }
            } else if seg.len() > base + 1 && (seg[base] == "issues" || seg[base] == "pull" || seg[base] == "pulls" || seg[base] == "merge_requests") {
                if let Ok(n) = seg[base + 1].split(['#', '?']).next().unwrap_or("").parse::<u64>() {
                    let kind = if seg[base] == "issues" { "issue" } else { "pr" };
                    if s.items.len() < 60 && !s.items.iter().any(|x| x["key"] == key.id().as_str() && x["number"] == n) { s.items.push(json!({ "key": key.id(), "repo": key.slug(), "host": key.host, "kind": kind, "number": n })); }
                }
            }
        }
    }
    counts.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    // the ssh form: git@github.com:o/n.git
    for w in text.split_whitespace().filter(|w| w.starts_with("git@")).take(if text.contains("git@") { usize::MAX } else { 0 }) {
        if let Some(k) = parse_remote(w.trim_end_matches(['`', '.', ',', ')'])) { count(k, &mut counts); }
    }
    s.repos = counts;
}

/// code_blocks() - file names fenced code blocks carry (```rust title="src/a.rs", ```py:app/x.py,
/// or a first line that is a comment holding only a path), and `git clone URL` / `gh repo clone o/n`.
fn code_blocks(text: &str, s: &mut Signals) {
    let mut lines = text.lines();
    let clone_of = |bt: &str, s: &mut Signals| {
        let words: Vec<&str> = bt.split_whitespace().collect();
        if let Some(ci) = words.iter().position(|w| *w == "clone").filter(|&i| i > 0 && (words[i - 1] == "git" || words[i - 1] == "repo")) {
            let arg = words[ci + 1..].iter().find(|x| !x.starts_with('-')).copied().unwrap_or("");
            let k = if arg.contains("://") || arg.starts_with("git@") { parse_remote(arg) }
                else { arg.split_once('/').filter(|(o, n)| !o.is_empty() && !n.is_empty() && !n.contains('/') && !o.starts_with(['.', '~'])).and_then(|(o, n)| parse_remote(&format!("https://github.com/{o}/{n}"))) };
            if let Some(k) = k { if !s.clones.contains(&k) { s.clones.push(k); } }
        }
    };
    while let Some(l) = lines.next() {
        let t = l.trim_start();
        if t.starts_with("$ ") || t.starts_with("git clone") || t.starts_with("gh repo clone") { clone_of(t.trim_start_matches("$ "), s); }
        if !(t.starts_with("```") || t.starts_with("~~~")) { continue; }
        let info = t.trim_start_matches(['`', '~']).trim();
        for key in ["title=", "filename=", "file="] { if let Some(r) = info.split(key).nth(1) { s.titled.push(r.trim_start_matches(['"', '\'']).split(['"', '\'', ' ']).next().unwrap_or("").to_string()); } }
        if let Some((_, p)) = info.split_once(':') { if p.contains('.') && !p.contains(' ') && !p.contains('=') { s.titled.push(p.to_string()); } }
        let mut first = true;
        for b in lines.by_ref() {
            let bt = b.trim();
            if bt.starts_with("```") || bt.starts_with("~~~") { break; }
            if first {
                first = false;
                let c = bt.trim_start_matches("//").trim_start_matches('#').trim_start_matches("--").trim_start_matches("<!--").trim_end_matches("-->").trim();
                let c = c.split_whitespace().next().unwrap_or("");
                if c != bt && c.contains('.') && c.contains('/') && c.chars().all(|x| x.is_ascii_alphanumeric() || "/._-".contains(x)) { s.titled.push(c.to_string()); }
            }
            clone_of(bt.trim_start_matches("$ "), s);
        }
    }
    s.titled.retain(|t| !t.is_empty() && !t.contains("..") && !t.starts_with('/'));
    s.titled.dedup();
    s.titled.truncate(40);
}

/// signals() - everything the text of a document says about code. @raw: the file as it is (HTML
/// attributes included, so that links are seen).
pub fn signals(raw: &str) -> Signals {
    let mut s = Signals::default();
    front_matter(raw, &mut s); html_hints(raw, &mut s); links(raw, &mut s); code_blocks(raw, &mut s);
    for (i, _) in raw.match_indices("://").take(2000) {
        let host: String = raw[i + 3..].chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-').take(80).collect::<String>().to_lowercase();
        if host.contains('.') && !s.hosts.contains(&host) && s.hosts.len() < 200 { s.hosts.push(host); }
    }
    s
}

// ------------------------------------------------------------------------------------ candidates and scores

/// Points. The first four are Margin's own (README 7.1); the others were added with connections.
pub const W_INSIDE: f64 = 5.0;        // the document lies inside the repository
pub const W_PATH: f64 = 2.0;          // per named file that exists there (at most 10 files)
pub const W_LINK: f64 = 6.0;          // the text links to the repository (origin; another remote: half)
pub const W_DIRNAME: f64 = 2.0;       // the text names the directory
pub const W_FRONT: f64 = 20.0;        // front matter or <meta> names it: the author said so
pub const W_DEEP: f64 = 3.0;          // per link to a file at lines whose file exists here (at most 5)
pub const W_CLONECMD: f64 = 4.0;      // the text clones it
pub const W_HISTORY: f64 = 4.0;       // the reader chose or cloned it for a document of this directory
pub const W_BRANCH: f64 = 1.0;        // the links point at the branch this checkout has out
/// A candidate needs this many points to be the workspace.
pub const THRESHOLD: f64 = 3.0;
/// A second local codebase with this many points goes into Claude's directories as well.
pub const EXTRA: f64 = 6.0;

/// Cand - one codebase a document may refer to.
#[derive(Clone, Debug, Default)]
pub struct Cand {
    /// The checkout; None for a repository that is not on this machine.
    pub root: Option<PathBuf>,
    /// The forge repository: origin's, else the first remote that names a forge.
    pub key: Option<RemoteKey>,
    pub remotes: Vec<(String, RemoteKey)>,
    pub score: f64,
    pub why: Vec<String>,
    /// Files the text names that exist here: {path, line}. Linked lines come first.
    pub found: Vec<Value>,
    /// A directory named by front matter that is no repository.
    pub folder: bool,
    /// The common git directory: two worktrees of one repository share it.
    pub common: Option<PathBuf>,
    /// The main work tree of its repository, not a linked one.
    pub main: bool,
}

/// Resolution - the result of resolve() for one document.
#[derive(Clone, Debug, Default)]
pub struct Resolution {
    pub cands: Vec<Cand>,
    pub items: Vec<Value>,
    pub deep: Vec<Value>,
    pub front: Vec<(String, String)>,
    pub micros: u64,
    pub repos_seen: usize,
    pub dirs_read: u32,
    /// The kind of document work.rs found (connector defaults go by it).
    pub kind: String,
    pub hosts: Vec<String>,
}

impl Resolution {
    /// local() - the candidate whose checkout is @root.
    pub fn local(&self, root: &Path) -> Option<&Cand> { self.cands.iter().find(|c| c.root.as_deref() == Some(root)) }
}

fn history_file() -> PathBuf { dirs().data.join("connections").join("history.json") }
fn history_lock() -> &'static Mutex<()> { static L: OnceLock<Mutex<()>> = OnceLock::new(); L.get_or_init(Default::default) }

/// remember() - note that the reader chose or cloned @root for a document of @dir.
/// Kept in <data>/connections/history.json as {directory: {root, by, t}}, at most 400 directories.
pub fn remember(dir: &Path, root: &Path, by: &str) {
    let _g = history_lock().lock().unwrap();
    let mut all = match read_json(&history_file()) { Some(Value::Object(m)) => m, _ => Map::new() };
    all.insert(dir.to_string_lossy().into_owned(), json!({ "root": root, "by": by, "t": now_ms() }));
    if all.len() > 400 {
        let mut by_age: Vec<(u64, String)> = all.iter().map(|(k, v)| (v["t"].as_u64().unwrap_or(0), k.clone())).collect();
        by_age.sort();
        for (_, k) in by_age.iter().take(all.len() - 400) { all.remove(k); }
    }
    let _ = write_atomic(&history_file(), Value::Object(all).to_string().as_bytes());
}
fn remembered(dir: &Path) -> Option<PathBuf> {
    let _g = history_lock().lock().unwrap();
    read_json(&history_file()).and_then(|m| m[dir.to_string_lossy().as_ref()]["root"].as_str().map(PathBuf::from))
}

/// front_targets() - what front matter or <meta> names: forge repositories and local directories.
/// A value that starts with `/`, `~` or `.`, or names a directory beside the document, is a path;
/// `owner/name` is a GitHub repository; an address is parsed as a remote.
fn front_targets(front: &[(String, String)], doc_dir: &Path) -> (Vec<RemoteKey>, Vec<PathBuf>) {
    let (mut keys, mut paths) = (Vec::new(), Vec::new());
    for (_, v) in front {
        let local = if v.starts_with('~') { Some(expand(v)) } else if v.starts_with(['/', '.']) || doc_dir.join(v).is_dir() { Some(doc_dir.join(v)) } else { None };
        if let Some(p) = local { if let Ok(p) = fs::canonicalize(p) { if p.is_dir() && !paths.contains(&p) { paths.push(p); } } continue; }
        let k = parse_remote(v).or_else(|| v.split_once('/').filter(|(o, n)| !o.is_empty() && !n.is_empty() && !n.contains('/')).and_then(|(o, n)| parse_remote(&format!("https://github.com/{o}/{n}"))))
            .or_else(|| parse_remote(&format!("https://{v}")));
        if let Some(k) = k { if !keys.contains(&k) { keys.push(k); } }
    }
    (keys, paths)
}

/// clone_dir() - where clones are made: connections.cloneDir, default ~/src.
pub fn clone_dir() -> PathBuf {
    if cfg!(test) { return dirs().data.join("clones"); }          // unit tests never look at the reader's own directories
    expand(config()["connections"]["cloneDir"].as_str().filter(|s| !s.trim().is_empty()).unwrap_or("~/src"))
}

/// clone_dest() - the directory a clone of @k goes to: <cloneDir>/<name>; when that is taken by
/// something else, <cloneDir>/<owner>/<name>.
pub fn clone_dest(k: &RemoteKey) -> PathBuf {
    let base = clone_dir();
    let first = base.join(&k.name);
    let mine = |p: &Path| git_dirs(p).is_some_and(|(_, c)| forge_remotes(&c).iter().any(|(_, r)| r == k));
    if !first.exists() || mine(&first) { first } else { base.join(&k.owner).join(&k.name) }
}

/// resolve() - the codebases a document refers to, scored, with the reasons.
/// @doc: the document.
/// @refs: file paths its text names (work::path_refs() of the plain text).
/// @low: its plain text, lower case: the directory-name signal reads it.
/// @kind: what work.rs takes the document for.
///
/// Candidates are the repository the document lies in, the checkouts under the scanned roots
/// (scan_roots()), the repositories in the document's directory and in its parent, every
/// linked worktree of those, a directory front matter names, and repositories the text links to
/// that have no checkout here (offered for cloning). Points: the W_* constants.
///
/// Return: the candidates, best first, and what the text links to. Kept for the document
/// (latest()) so that a request after the analysis need not read the file again.
pub fn resolve(doc: &Doc, refs: &[(String, u32)], low: &str, kind: &str) -> Arc<Resolution> { resolve_in(doc, refs, low, kind, &scan_roots()) }

/// resolve_in() - resolve() over the given roots, each with its depth.
pub fn resolve_in(doc: &Doc, refs: &[(String, u32)], low: &str, kind: &str, roots: &[(PathBuf, u32)]) -> Arc<Resolution> {
    let t0 = Instant::now();
    let raw = fs::read(&doc.path).map(|b| String::from_utf8_lossy(&b[..b.len().min(1_000_000)]).into_owned()).unwrap_or_default();
    let s = signals(&raw);
    let ix = index(roots);
    let mut near = Index { sig: String::new(), repos: Vec::new(), stamps: Vec::new(), dirs_read: 0 };
    let inside = repo_root(&doc.dir);
    if let Some(r) = &inside { scan(r, 0, &mut near); }
    scan(&doc.dir, 1, &mut near);
    if let Some(p) = doc.dir.parent() { scan(p, 1, &mut near); }
    let mut checkouts: Vec<&Checkout> = ix.repos.iter().chain(near.repos.iter()).collect();
    checkouts.sort_by(|a, b| a.root.cmp(&b.root)); checkouts.dedup_by(|a, b| a.root == b.root);

    let (front_keys, front_paths) = front_targets(&s.front, &doc.dir);
    let hist = remembered(&doc.dir);
    let mut words: HashMap<String, bool> = HashMap::new();
    let named: Vec<(String, u32)> = refs.iter().cloned().chain(s.titled.iter().map(|t| (t.clone(), 0))).fold(Vec::new(), |mut v, (p, l)| { if !v.iter().any(|(q, _): &(String, u32)| *q == p) { v.push((p, l)); } v });
    let mut cands: Vec<Cand> = Vec::new();
    let mut matched: Vec<RemoteKey> = Vec::new();
    for c in &checkouts {
        let mut cand = Cand { root: Some(c.root.clone()), key: c.remotes.first().map(|(_, k)| k.clone()), remotes: c.remotes.clone(), main: c.main, common: Some(c.common.clone()), ..Default::default() };
        let (pts, why) = (&mut cand.score, &mut cand.why);
        if inside.as_ref() == Some(&c.root) { *pts += W_INSIDE; why.push("the document is inside this repository".into()); }
        if front_paths.iter().any(|p| p == &c.root || (p.starts_with(&c.root) && repo_root(p).as_ref() == Some(&c.root))) { *pts += W_FRONT; why.push("the document's header names this directory".into()); }
        let mut seen_keys: Vec<&RemoteKey> = Vec::new();
        for (rname, k) in &c.remotes {
            if seen_keys.contains(&k) { continue; }
            seen_keys.push(k);
            let f = if rname == "origin" || c.remotes.len() == 1 { 1.0 } else { 0.5 };
            let via = if f < 1.0 { format!(" (remote {rname})") } else { String::new() };
            if front_keys.contains(k) { *pts += W_FRONT * f; why.push(format!("the document's header names {}{via}", k.slug())); matched.push(k.clone()); continue; }          // its address in the header is no second signal
            if let Some((_, n)) = s.repos.iter().find(|(r, _)| r == k) { *pts += W_LINK * f; why.push(format!("the text links to {}/{}{} {via}", k.host, k.slug(), if *n > 1 { format!(" {n} times") } else { String::new() }).trim_end().to_string()); matched.push(k.clone()); }
            if s.clones.contains(k) { *pts += W_CLONECMD * f; why.push(format!("the text clones {}{via}", k.slug())); matched.push(k.clone()); }
        }
        // links to files at lines of this repository whose file exists here
        let mut deep_found = 0;
        let (branch, _) = if s.deep.is_empty() { Default::default() } else { head(&c.root) };
        let mut on_branch = false;
        for d in s.deep.iter().filter(|d| c.remotes.iter().any(|(_, k)| d["key"] == k.id().as_str())) {
            let path = d["path"].as_str().unwrap_or("");
            if d["ref"] == branch.as_str() && !branch.is_empty() { on_branch = true; }
            if deep_found < 5 && c.root.join(path).is_file() {
                deep_found += 1;
                if !cand.found.iter().any(|f| f["path"] == path) { cand.found.push(json!({ "path": path, "line": d["start"].as_u64().unwrap_or(0), "end": d["end"], "linked": true })); }
            }
        }
        if deep_found > 0 { cand.score += W_DEEP * deep_found as f64; cand.why.push(format!("{deep_found} linked file{} at lines exist{} here", if deep_found == 1 { "" } else { "s" }, if deep_found == 1 { "s" } else { "" })); }
        if on_branch && deep_found > 0 { cand.score += W_BRANCH; cand.why.push(format!("the links point at branch {branch}, which is checked out here")); }
        // Named files: at most 10 found, 40 looked for; a path whose first directory is not here is not looked for.
        let (mut n_found, mut tried) = (0, 0);
        let mut tops: Vec<(&str, bool)> = Vec::new();
        for (p, line) in &named {
            if n_found >= 10 || tried >= 40 { break; }
            if let Some((top, _)) = p.split_once('/') {
                let here = match tops.iter().find(|(t, _)| *t == top) { Some((_, h)) => *h, None => { let h = c.root.join(top).is_dir(); tops.push((top, h)); h } };
                if !here { continue; }
            }
            tried += 1;
            if c.root.join(p).is_file() { n_found += 1; if !cand.found.iter().any(|f| f["path"] == p.as_str()) { cand.found.push(json!({ "path": p, "line": line })); } }
        }
        if n_found > 0 { cand.score += W_PATH * n_found as f64; cand.why.push(format!("{n_found} file path{} named in the text exist{} here", if n_found == 1 { "" } else { "s" }, if n_found == 1 { "s" } else { "" })); }
        let dn = c.root.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
        if dn.len() >= 4 && *words.entry(dn.clone()).or_insert_with(|| names_word(low, &dn)) { cand.score += W_DIRNAME; cand.why.push(format!("the text names \"{dn}\"")); }
        if hist.as_ref() == Some(&c.root) && cand.score > 0.0 { cand.score += W_HISTORY; cand.why.push("you chose it for a document of this directory before".into()); }
        if cand.score > 0.0 { cands.push(cand); }
    }
    // A directory the header names that is no repository: what the author said.
    for p in &front_paths {
        if cands.iter().any(|c| c.root.as_ref().is_some_and(|r| p.starts_with(r))) || !crate::coach::refused(p).is_empty() { continue; }
        let found = named.iter().filter(|(f, _)| p.join(f).is_file()).take(10).map(|(f, l)| json!({ "path": f, "line": l })).collect();
        cands.push(Cand { root: Some(p.clone()), score: W_FRONT, why: vec!["the document's header names this directory".into()], found, folder: true, ..Default::default() });
    }
    // Repositories the text points at that no checkout here holds: offered for cloning.
    let mut remote_only: Vec<Cand> = Vec::new();
    let add = |k: &RemoteKey, pts: f64, why: String, remote_only: &mut Vec<Cand>| {
        if matched.contains(k) || (front_keys.contains(k) && !why.contains("header")) { return; }
        match remote_only.iter_mut().find(|c| c.key.as_ref() == Some(k)) { Some(c) => { c.score += pts; c.why.push(why); } None => remote_only.push(Cand { key: Some(k.clone()), score: pts, why: vec![why], ..Default::default() }) }
    };
    for (k, n) in &s.repos { add(k, W_LINK + (*n as f64 - 1.0).min(4.0), format!("the text links to {}/{}{}; it is not on this machine", k.host, k.slug(), if *n > 1 { format!(" {n} times") } else { String::new() }), &mut remote_only); }
    for k in &s.clones { add(k, W_CLONECMD, format!("the text clones {}", k.slug()), &mut remote_only); }
    for k in &front_keys { add(k, W_FRONT, format!("the document's header names {}", k.slug()), &mut remote_only); }
    remote_only.retain(|c| c.key.as_ref().is_some_and(|k| FORGES.contains(&k.host.as_str()) || k.gist()));
    remote_only.truncate(8);
    cands.extend(remote_only);
    // Best first. Equal points: a checkout before a repository that is not here, the main work tree before a linked one.
    cands.sort_by(|a, b| b.score.total_cmp(&a.score).then(b.root.is_some().cmp(&a.root.is_some())).then(b.main.cmp(&a.main)));
    cands.truncate(16);
    let r = Arc::new(Resolution { cands, items: s.items, deep: s.deep, front: s.front, micros: t0.elapsed().as_micros() as u64, repos_seen: checkouts.len(), dirs_read: ix.dirs_read + near.dirs_read, kind: kind.to_string(), hosts: s.hosts });
    latest_slot().lock().unwrap().insert(doc.id.clone(), r.clone());
    r
}

/// names_word() - true if @low holds @word (lower case) as a word: no letter, digit, `-` or `_`
/// on either side, and not inside a web address, which is the link signal's. A text without
/// @word anywhere costs one fast search; a hit stops the search.
fn names_word(low: &str, word: &str) -> bool {
    if !low.contains(word) { return false; }
    let b = low.as_bytes();
    let part = |c: u8| c.is_ascii_alphanumeric() || c == b'-' || c == b'_';
    for (i, _) in low.match_indices(word) {
        let j = i + word.len();
        if (i > 0 && part(b[i - 1])) || (j < b.len() && part(b[j])) { continue; }
        let from = b[i.saturating_sub(300)..i].iter().rposition(u8::is_ascii_whitespace).map(|x| i.saturating_sub(300) + x + 1).unwrap_or(i.saturating_sub(300));
        let to = b[j..(j + 300).min(b.len())].iter().position(u8::is_ascii_whitespace).map(|x| j + x).unwrap_or((j + 300).min(b.len()));
        let tok = &b[from..to];
        let has = |n: &[u8]| tok.windows(n.len()).any(|w| w == n);
        if has(b"://") || tok.starts_with(b"git@") || (tok.contains(&b'/') && FORGES.iter().any(|f| has(f.as_bytes()))) { continue; }
        return true;
    }
    false
}

fn latest_slot() -> &'static Mutex<HashMap<String, Arc<Resolution>>> { static S: OnceLock<Mutex<HashMap<String, Arc<Resolution>>>> = OnceLock::new(); S.get_or_init(Default::default) }
/// latest() - the last resolution made for a document, if any.
pub fn latest(doc_id: &str) -> Option<Arc<Resolution>> { latest_slot().lock().unwrap().get(doc_id).cloned() }

/// may_root() - true if @p may become a workspace root by the reader's choice: a checkout the
/// index holds, or one under the clone directory.
pub fn may_root(p: &Path) -> bool {
    let Ok(p) = fs::canonicalize(p) else { return false };
    if !p.join(".git").exists() { return false; }
    p.starts_with(fs::canonicalize(clone_dir()).unwrap_or_else(|_| clone_dir())) || index(&scan_roots()).repos.iter().any(|c| c.root == p)
}

// ------------------------------------------------------------------------------------ per document: connections.json

/// conn_file() - <data>/docs/<id>/connections.json. Its format is described in README 7.11.4.
pub fn conn_file(doc_id: &str) -> PathBuf { store::doc_dir(doc_id).join("connections.json") }
fn conn_lock() -> &'static Mutex<()> { static L: OnceLock<Mutex<()>> = OnceLock::new(); L.get_or_init(Default::default) }

/// stored() - the document's connections.json, or the empty form.
pub fn stored(doc_id: &str) -> Value {
    let mut v = read_json(&conn_file(doc_id)).filter(Value::is_object).unwrap_or_else(|| json!({}));
    v["version"] = json!(1);
    for (k, d) in [("codebase", json!({})), ("connectors", json!({}))] { if !v[k].is_object() { v[k] = d; } }
    for k in ["on", "off"] { if !v["connectors"][k].is_array() { v["connectors"][k] = json!([]); } }
    for k in ["extraOn", "extraOff"] { if !v["codebase"][k].is_array() { v["codebase"][k] = json!([]); } }
    v
}
/// update() - change the document's connections.json under a lock, and write it.
fn update(doc_id: &str, f: impl FnOnce(&mut Value)) -> Value {
    let _g = conn_lock().lock().unwrap();
    let mut v = stored(doc_id);
    f(&mut v);
    v["updated"] = json!(now_ms());
    let _ = write_atomic(&conn_file(doc_id), serde_json::to_string_pretty(&v).unwrap_or_default().as_bytes());
    v
}

fn strs(v: &Value) -> Vec<String> { v.as_array().into_iter().flatten().filter_map(Value::as_str).map(String::from).collect() }

/// extra_of() - the second codebases of a document: local candidates with EXTRA points or more
/// whose repository differs from the workspace's, minus those the reader took out, plus those
/// the reader added. At most 4.
fn extra_of<'a>(res: &'a Resolution, primary: Option<&Path>, conn: &Value) -> Vec<&'a Cand> {
    let off = strs(&conn["codebase"]["extraOff"]);
    let on = strs(&conn["codebase"]["extraOn"]);
    let p = primary.and_then(|p| res.local(p));
    let (pkey, pcommon) = (p.and_then(|c| c.key.clone()), p.and_then(|c| c.common.clone()).or_else(|| primary.and_then(git_dirs).and_then(|(_, g)| fs::canonicalize(g).ok())));
    let mut out: Vec<&Cand> = Vec::new();
    for c in res.cands.iter().filter(|c| c.root.is_some() && c.root.as_deref() != primary) {
        let root = c.root.as_ref().unwrap().to_string_lossy().into_owned();
        // another checkout of the same repository (a worktree, a second clone) adds nothing
        let same = (pkey.is_some() && c.key == pkey) || (pcommon.is_some() && c.common == pcommon);
        if off.contains(&root) || (same && !on.contains(&root)) { continue; }
        if (c.score >= EXTRA || on.contains(&root)) && !out.iter().any(|o| (o.key.is_some() && o.key == c.key) || (o.common.is_some() && o.common == c.common)) { out.push(c); }
        if out.len() >= 4 { break; }
    }
    out
}

/// extra_dirs() - the directories Claude is given beside its working directory for @doc_id
/// (server.rs, session_for()): the document's second codebases.
pub fn extra_dirs(doc_id: &str, cwd: &Path) -> Vec<PathBuf> {
    let Some(res) = latest(doc_id) else { return vec![] };
    let conn = stored(doc_id);
    extra_of(&res, Some(cwd), &conn).into_iter().filter_map(|c| c.root.clone()).collect()
}

// ------------------------------------------------------------------------------------ git status

/// Status - branch, upstream and dirty state of a checkout, from `git status --porcelain=v2 --branch`.
fn status_cache() -> &'static Mutex<HashMap<PathBuf, (Instant, Value)>> { static S: OnceLock<Mutex<HashMap<PathBuf, (Instant, Value)>>> = OnceLock::new(); S.get_or_init(Default::default) }

/// git_status() - {branch, head, upstream, ahead, behind, changed, untracked, ms} of the checkout at
/// @root; kept 3 seconds. `--no-optional-locks`: Margin never takes the index lock from under the
/// reader's own git.
pub fn git_status(root: &Path) -> Value {
    if let Some((t, v)) = status_cache().lock().unwrap().get(root) { if t.elapsed() < Duration::from_secs(3) { return v.clone(); } }
    let t0 = Instant::now();
    let (branch0, head0) = head(root);
    let out = run_git(root, &["status", "--porcelain=v2", "--branch", "--untracked-files=normal"], Duration::from_secs(3));
    let mut v = json!({ "branch": branch0, "head": head0, "upstream": null, "ahead": 0, "behind": 0, "changed": 0, "untracked": 0, "ok": out.is_some() });
    for l in out.as_deref().unwrap_or("").lines() {
        if let Some(b) = l.strip_prefix("# branch.head ") { if b != "(detached)" { v["branch"] = json!(b); } }
        else if let Some(u) = l.strip_prefix("# branch.upstream ") { v["upstream"] = json!(u); }
        else if let Some(ab) = l.strip_prefix("# branch.ab ") { let mut p = ab.split_whitespace(); v["ahead"] = json!(p.next().and_then(|x| x.trim_start_matches('+').parse::<u64>().ok()).unwrap_or(0)); v["behind"] = json!(p.next().and_then(|x| x.trim_start_matches('-').parse::<u64>().ok()).unwrap_or(0)); }
        else if l.starts_with("? ") { v["untracked"] = json!(v["untracked"].as_u64().unwrap_or(0) + 1); }
        else if l.starts_with(['1', '2', 'u']) { v["changed"] = json!(v["changed"].as_u64().unwrap_or(0) + 1); }
    }
    v["ms"] = json!(t0.elapsed().as_millis() as u64);
    status_cache().lock().unwrap().insert(root.to_path_buf(), (Instant::now(), v.clone()));
    v
}

// ------------------------------------------------------------------------------------ what the page is told

fn cand_json(c: &Cand, primary: Option<&Path>, extra: &[&Cand]) -> Value {
    let root = c.root.as_deref();
    let (branch, head) = root.filter(|_| !c.folder).map(head).unwrap_or_default();
    let role = if root.is_some() && root == primary { "primary" } else if extra.iter().any(|e| e.root.as_deref() == root && root.is_some()) { "extra" } else if root.is_none() { "remote" } else { "candidate" };
    let name = root.and_then(Path::file_name).map(|n| n.to_string_lossy().into_owned()).or_else(|| c.key.as_ref().map(|k| k.name.clone())).unwrap_or_default();
    let mut v = json!({ "name": name, "root": root, "role": role, "score": c.score, "why": c.why, "found": c.found.len(), "folder": c.folder,
        "key": c.key.as_ref().map(RemoteKey::id), "repo": c.key.as_ref().map(RemoteKey::slug), "host": c.key.as_ref().map(|k| k.host.clone()), "web": c.key.as_ref().map(RemoteKey::web),
        "remotes": c.remotes.iter().map(|(n, k)| json!({ "name": n, "key": k.id() })).collect::<Vec<_>>(), "branch": branch, "head": head,
        "worktree": root.and_then(git_dirs).map(|(g, c)| g != c).unwrap_or(false) });
    if let (None, Some(k)) = (root, &c.key) {
        let dest = clone_dest(k);
        v["dest"] = json!(dest); v["destShown"] = json!(tilde(&dest)); v["command"] = json!(clone_command(k, &dest, github::signed_in()).join(" ").replace(&dest.to_string_lossy().into_owned(), &tilde(&dest)));
    }
    v
}

/// summary() - what the page shows: the codebases of the document, the workspace's among them,
/// the repository the GitHub tab is about, the links to issues and pull requests.
/// @root: the workspace root work.rs chose, None for a scratch directory.
pub fn summary(doc: &Doc, root: Option<&Path>) -> Value {
    let Some(res) = latest(&doc.id) else { return json!({ "candidates": [], "primary": null }) };
    let conn = stored(&doc.id);
    let extra = extra_of(&res, root, &conn);
    let mut cands: Vec<Value> = res.cands.iter().map(|c| cand_json(c, root, &extra)).collect();
    // The workspace may be a folder work.rs found (lesson files): it is the primary all the same.
    if let Some(r) = root { if !cands.iter().any(|c| c["root"] == json!(r)) {
        let c = Cand { root: Some(r.to_path_buf()), folder: !r.join(".git").exists(), remotes: git_dirs(r).map(|(_, c)| forge_remotes(&c)).unwrap_or_default(), ..Default::default() };
        let c = Cand { key: c.remotes.first().map(|(_, k)| k.clone()), ..c };
        cands.insert(0, cand_json(&c, root, &extra));
    } }
    let primary = cands.iter().find(|c| c["role"] == "primary").cloned();
    // The GitHub tab: the primary's GitHub repository, else the best one the text links to.
    let gh = primary.as_ref().and_then(|p| p["remotes"].as_array().and_then(|r| r.iter().find_map(|x| x["key"].as_str().filter(|k| k.starts_with("github.com/")).map(String::from))))
        .or_else(|| cands.iter().find_map(|c| c["key"].as_str().filter(|k| k.starts_with("github.com/")).map(String::from)));
    let best_remote = cands.iter().find(|c| c["role"] == "remote").cloned();
    let offer = best_remote.filter(|r| r["score"].as_f64().unwrap_or(0.0) >= primary.as_ref().map(|p| p["score"].as_f64().unwrap_or(0.0)).unwrap_or(0.0).max(THRESHOLD) && !strs(&conn["codebase"]["dismissed"]).contains(&r["key"].as_str().unwrap_or("").to_string()));
    json!({ "candidates": cands, "primary": primary, "offer": offer, "github": gh, "items": res.items, "deep": res.deep.len(),
        "front": res.front.iter().map(|(k, v)| json!([k, v])).collect::<Vec<_>>(), "ms": res.micros as f64 / 1000.0, "reposSeen": res.repos_seen, "dirsRead": res.dirs_read,
        "cloneDir": tilde(&clone_dir()), "connectors": mcp::effective(Some(&res), &conn) })
}

/// publish() - write what was resolved into connections.json, for other parts of Margin (and
/// other programs) to read: codebase.primary, codebase.extra, connectors.on.
pub fn publish(doc: &Doc, root: Option<&Path>, by: &str) {
    let Some(res) = latest(&doc.id) else { return };
    let conn = stored(&doc.id);
    let extra: Vec<Value> = extra_of(&res, root, &conn).iter().map(|c| json!({ "root": c.root, "key": c.key.as_ref().map(RemoteKey::id) })).collect();
    // A root the reader chose (or a clone made) stays theirs when the next look finds the same root.
    let by = if by == "guess" && conn["codebase"]["primary"]["root"].as_str().map(Path::new) == root { conn["codebase"]["primary"]["by"].as_str().unwrap_or(by).to_string() } else { by.to_string() };
    let primary = root.map(|r| { let (branch, _) = head(r); json!({ "root": r, "key": res.local(r).and_then(|c| c.key.as_ref().map(RemoteKey::id)).or_else(|| git_dirs(r).and_then(|(_, c)| forge_remotes(&c).first().map(|(_, k)| k.id()))), "branch": branch, "by": by }) });
    let eff = mcp::effective(Some(&res), &conn);
    let same = conn["codebase"]["primary"] == primary.clone().unwrap_or(Value::Null) && conn["codebase"]["extra"] == json!(extra) && conn["connectors"]["effective"] == eff["on"];
    if same && conn_file(&doc.id).is_file() { return; }
    update(&doc.id, |v| { v["codebase"]["primary"] = primary.unwrap_or(Value::Null); v["codebase"]["extra"] = json!(extra); v["connectors"]["effective"] = eff["on"].clone(); });
}

// ------------------------------------------------------------------------------------ clone on demand

/// clone_command() - the command that clones @k into @dest, as words: `gh repo clone` for a GitHub
/// repository when gh is installed and signed in, else `git clone` over HTTPS. Both make a partial
/// clone (--filter=blob:none): all history, file contents fetched when first needed.
/// @gh_ok: gh answered with a token (github::token()); "auto" uses gh only then.
pub fn clone_command(k: &RemoteKey, dest: &Path, gh_ok: bool) -> Vec<String> {
    let how = config()["connections"]["cloneWith"].as_str().unwrap_or("auto").to_string();
    let gh = k.host == "github.com" && crate::shell::which("gh").is_some() && (how == "gh" || (how == "auto" && gh_ok));
    if gh { vec!["gh".into(), "repo".into(), "clone".into(), k.slug(), dest.to_string_lossy().into(), "--".into(), "--filter=blob:none".into(), "--progress".into()] }
    else { vec!["git".into(), "clone".into(), "--filter=blob:none".into(), "--progress".into(), k.clone_url(), dest.to_string_lossy().into()] }
}

fn clones() -> &'static Mutex<HashMap<String, Value>> { static S: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new(); S.get_or_init(Default::default) }

/// progress_of() - the phase and percentage of one line of git's progress output.
/// "Receiving objects:  45% (1076/2391), 1.20 MiB | 2.3 MiB/s" -> ("Receiving objects", 45).
pub fn progress_of(line: &str) -> Option<(String, u32)> {
    let l = line.trim().trim_start_matches("remote: ");
    let (phase, rest) = l.split_once(':')?;
    let pct = rest.trim_start().split('%').next()?.trim().parse::<u32>().ok()?;
    (phase.len() <= 40 && pct <= 100).then(|| (phase.trim().to_string(), pct))
}

/// start_clone() - clone a repository the document refers to, then root the workspace there.
///
/// Only a repository that is a candidate of the document, with no checkout, may be cloned. The
/// command runs with no terminal prompt (a private repository without credentials fails rather
/// than waits), its progress goes to the page as `clone` events, and on success the clone becomes
/// the document's project (work.json), the reader's choice is remembered for the directory, and
/// a `clone_done` event tells the page to set the workspace up again. Nothing of the clone is
/// run: no hook, no .envrc, no .mcp.json (Claude Code starts with --setting-sources "").
fn start_clone(ctx: &Arc<Ctx>, doc: &Doc, key: &str) -> Result<Value, (u16, String)> {
    let res = latest(&doc.id).ok_or((409, "the document was not analysed yet".to_string()))?;
    let k = res.cands.iter().filter(|c| c.root.is_none()).find_map(|c| c.key.clone().filter(|k| k.id() == key)).ok_or((403, "only a repository this document links to, and that is not on this machine, is cloned".to_string()))?;
    let dest = clone_dest(&k);
    if dest.exists() { return Err((409, format!("{} exists already", tilde(&dest)))); }
    {
        let mut running = clones().lock().unwrap();
        if running.get(key).is_some_and(|v| v["running"] == true) { return Ok(json!({ "started": false, "running": true, "dest": dest })); }
        running.insert(key.to_string(), json!({ "running": true }));
    }
    let gh_ok = k.host == "github.com" && github::token().is_ok();
    let argv = clone_command(&k, &dest, gh_ok);
    if let Some(p) = dest.parent() { mkdirs(p); }
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..]).current_dir(dest.parent().unwrap_or(Path::new("/"))).env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "never").env("GH_PROMPT_DISABLED", "1")
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = match cmd.spawn() { Ok(c) => c, Err(e) => { clones().lock().unwrap().remove(key); return Err((500, format!("{}: {e}", argv[0]))); } };
    let shown = argv.join(" ").replace(&dest.to_string_lossy().into_owned(), &tilde(&dest));
    let (ctx2, doc2, key2, dest2, k2) = (ctx.clone(), doc.clone(), key.to_string(), dest.clone(), k.clone());
    let stderr = child.stderr.take();
    let stdout = child.stdout.take();
    std::thread::spawn(move || {
        use std::io::Read;
        let t0 = Instant::now();
        // stdout of gh is drained so that it never blocks; git writes its progress to stderr
        if let Some(mut o) = stdout { std::thread::spawn(move || { let mut sink = Vec::new(); let _ = o.read_to_end(&mut sink); }); }
        let mut tail: Vec<String> = Vec::new();
        let mut last_push = Instant::now() - Duration::from_secs(1);
        if let Some(mut e) = stderr {
            let (mut buf, mut chunk) = (Vec::<u8>::new(), [0u8; 4096]);
            while let Ok(n) = e.read(&mut chunk) {
                if n == 0 { break; }
                buf.extend_from_slice(&chunk[..n]);
                while let Some(i) = buf.iter().position(|b| *b == b'\r' || *b == b'\n') {
                    let line = String::from_utf8_lossy(&buf[..i]).trim().to_string();
                    buf.drain(..=i);
                    if line.is_empty() { continue; }
                    let p = progress_of(&line);
                    if p.is_none() { tail.push(redact_token(&line)); if tail.len() > 8 { tail.remove(0); } }
                    if last_push.elapsed() > Duration::from_millis(120) || p.as_ref().is_some_and(|(_, pct)| *pct == 100) {
                        last_push = Instant::now();
                        let (phase, pct) = p.unwrap_or_else(|| (clip(&redact_token(&line), 80), 0));
                        ctx2.hub.push(&doc2.id, &json!({ "kind": "connections", "type": "clone", "key": key2, "phase": phase, "pct": pct, "ms": t0.elapsed().as_millis() as u64 }));
                    }
                }
            }
        }
        let ok = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st.success(),
                Ok(None) if t0.elapsed() < Duration::from_secs(1200) => std::thread::sleep(Duration::from_millis(20)),
                _ => { let _ = child.kill(); let _ = child.wait(); break false; }
            }
        };
        let ms = t0.elapsed().as_millis() as u64;
        clones().lock().unwrap().remove(&key2);
        if ok && dest2.join(".git").exists() {
            forget_index();
            remember(&doc2.dir, &dest2, "clone");
            // the clone is the reader's choice of project for this document, as if picked in the chip
            let wfile = store::doc_dir(&doc2.id).join("work.json");
            let mut fix = read_json(&wfile).filter(Value::is_object).unwrap_or_else(|| json!({}));
            fix["project"] = json!(dest2);
            let _ = write_atomic(&wfile, fix.to_string().as_bytes());
            ctx2.work.forget(&doc2.id);
            let w = ctx2.work.summary(&ctx2, &doc2);
            let root = (w["mode"] == "project").then(|| PathBuf::from(w["project"]["root"].as_str().unwrap_or("")));
            publish(&doc2, root.as_deref(), "clone");
            ctx2.hub.push(&doc2.id, &json!({ "kind": "connections", "type": "clone_done", "key": key2, "root": dest2, "repo": k2.slug(), "ms": ms, "work": w, "connections": summary(&doc2, root.as_deref()) }));
        } else {
            ctx2.hub.push(&doc2.id, &json!({ "kind": "connections", "type": "clone_failed", "key": key2, "ms": ms, "error": if tail.is_empty() { "the clone did not finish".to_string() } else { tail.join("\n") } }));
        }
    });
    Ok(json!({ "started": true, "dest": dest, "destShown": tilde(&dest), "command": shown }))
}

// ------------------------------------------------------------------------------------ routes

fn ok(v: Value) -> Result<Response, Response> { Ok(Response::json(200, &v)) }
fn fail(status: u16, msg: &str) -> Result<Response, Response> { Err(Response::error(status, msg)) }

/// root_of() - the workspace root of a document, if it is a project.
fn root_of(ctx: &Arc<Ctx>, doc: &Doc) -> Option<PathBuf> { let s = ctx.work.space(doc); (s.mode == "project").then(|| s.root.clone()) }

/// route() - connection requests. Return None for a path that is not one.
///
///   GET  /api/doc/:id/connections            codebases, connectors, the GitHub repository
///   GET  /api/doc/:id/connections/status     git status of the workspace's checkout
///   PUT  /api/doc/:id/connections            {extra: {root, on}} | {connector: {name, on}} | {dismiss: key}
///   POST /api/doc/:id/connections/clone      {key}
///   GET  /api/doc/:id/github[?refresh=1]     the GitHub panel (github.rs)
///   GET  /api/doc/:id/github/item?number=N   one issue or pull request
///   GET  /api/connectors[?refresh=1]         MCP servers and claude.ai connectors (mcp.rs)
pub fn route(ctx: &Arc<Ctx>, req: &Request, segs: &[&str]) -> Option<Result<Response, Response>> {
    let m = req.method.as_str();
    match (m, segs) {
        ("GET", ["api", "connectors"]) => return Some(ok(mcp::list(req.query("refresh").is_some()))),
        (_, ["api", "doc", _, "connections", ..]) | (_, ["api", "doc", _, "github", ..]) => {}
        _ => return None,
    }
    let id = segs[2];
    Some((|| -> Result<Response, Response> {
        let Some(doc) = store::get_doc(id) else { return fail(404, "no such document") };
        let root = root_of(ctx, &doc);
        match (m, &segs[3..]) {
            ("GET", ["connections"]) => { publish(&doc, root.as_deref(), "guess"); ok(summary(&doc, root.as_deref())) }
            ("GET", ["connections", "status"]) => ok(match &root { Some(r) if r.join(".git").exists() => git_status(r), _ => json!({ "ok": false, "branch": "", "changed": 0 }) }),
            ("PUT", ["connections"]) => {
                let q = req.json()?;
                if let Some(e) = q.get("extra") {
                    let r = e["root"].as_str().unwrap_or("");
                    let known = latest(&doc.id).is_some_and(|res| res.cands.iter().any(|c| c.root.as_deref() == Some(Path::new(r))));
                    if !known { return fail(400, "extra.root must be one of the document's codebases"); }
                    let on = e["on"] == true;
                    update(&doc.id, |v| {
                        for (list, add) in [("extraOn", on), ("extraOff", !on)] {
                            let mut l = strs(&v["codebase"][list]); l.retain(|x| x != r); if add { l.push(r.to_string()); } v["codebase"][list] = json!(l);
                        }
                    });
                    // Claude's directories changed: its next question starts a process that has them.
                }
                if let Some(c) = q.get("connector") {
                    let name = c["name"].as_str().unwrap_or("");
                    if name.is_empty() || name.len() > 120 { return fail(400, "connector.name required"); }
                    let on = c["on"].as_bool();
                    update(&doc.id, |v| {
                        for list in ["on", "off"] { let mut l = strs(&v["connectors"][list]); l.retain(|x| x != name); if on == Some(list == "on") { l.push(name.to_string()); } v["connectors"][list] = json!(l); }
                    });
                }
                if let Some(k) = q["dismiss"].as_str() { update(&doc.id, |v| { let mut l = strs(&v["codebase"]["dismissed"]); if !l.iter().any(|x| x == k) { l.push(k.to_string()); } v["codebase"]["dismissed"] = json!(l); }); }
                publish(&doc, root.as_deref(), "reader");
                ok(summary(&doc, root.as_deref()))
            }
            ("POST", ["connections", "clone"]) => {
                let q = req.json()?;
                start_clone(ctx, &doc, q["key"].as_str().unwrap_or("")).map(|v| Response::json(200, &v)).map_err(|(s, e)| Response::error(s, &e))
            }
            ("GET", ["github"]) => {
                let s = summary(&doc, root.as_deref());
                let key = req.query("repo").map(|r| format!("github.com/{}", r.to_lowercase())).filter(|k| s["candidates"].as_array().is_some_and(|c| c.iter().any(|c| c["key"] == k.as_str() || c["remotes"].as_array().is_some_and(|r| r.iter().any(|r| r["key"] == k.as_str())))))
                    .or_else(|| s["github"].as_str().map(String::from));
                let Some(key) = key else { return fail(404, "this document has no GitHub repository") };
                let k = parse_remote(&format!("https://{key}")).ok_or_else(|| Response::error(400, "bad repository"))?;
                let local = s["candidates"].as_array().and_then(|c| c.iter().find(|c| c["key"] == key.as_str() && c["root"].is_string())).and_then(|c| c["root"].as_str().map(PathBuf::from));
                let branch = local.as_deref().map(|r| head(r).0).unwrap_or_default();
                ok(github::panel(&k, &branch, local.as_deref(), req.query("refresh").is_some(), &s["items"]))
            }
            ("GET", ["github", "item"]) => {
                let s = summary(&doc, root.as_deref());
                let Some(key) = req.query("repo").map(|r| format!("github.com/{}", r.to_lowercase())).or_else(|| s["github"].as_str().map(String::from)) else { return fail(404, "this document has no GitHub repository") };
                let allowed = s["github"] == key.as_str() || s["items"].as_array().is_some_and(|i| i.iter().any(|i| i["key"] == key.as_str()));
                if !allowed { return fail(403, "only the document's own repository, or an item it links to, is fetched"); }
                let k = parse_remote(&format!("https://{key}")).ok_or_else(|| Response::error(400, "bad repository"))?;
                let n = req.query("number").and_then(|n| n.parse::<u64>().ok()).ok_or_else(|| Response::error(400, "number required"))?;
                github::item(&k, n).map(|v| Response::json(200, &v)).map_err(|e| Response::error(502, &e))
            }
            _ => fail(404, "no such route"),
        }
    })())
}

// ------------------------------------------------------------------------------------ margin codebase FILE

/// cli() - `margin codebase FILE [--json]`: what resolve() finds for a document, and how long it
/// took (three runs: the first scans the roots, the next two use the index). Nothing is written.
pub fn cli(args: &[String]) -> Result<bool, String> {
    let as_json = args.iter().any(|a| a == "--json");
    let files: Vec<&String> = args.iter().filter(|a| !a.starts_with("--")).collect();
    if files.is_empty() { return Err("usage: margin codebase FILE [--json]".into()); }
    for f in files {
        let path = fs::canonicalize(f).map_err(|e| format!("{f}: {e}"))?;
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let kind = match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase().as_str() { "html" | "htm" => "html", "md" | "markdown" => "md", _ => "text" };
        let doc = Doc { id: short_id(&path.to_string_lossy()), dir: path.parent().unwrap_or(Path::new("/")).to_path_buf(), name: name.clone(), kind, title: name, path: path.clone() };
        let text = store::doc_text(&doc, 300_000);
        let (low, refs) = (text.to_lowercase(), crate::work::path_refs(&text));
        let runs: Vec<Arc<Resolution>> = (0..3).map(|_| resolve(&doc, &refs, &low, "")).collect();
        let r = &runs[2];
        let times: Vec<String> = runs.iter().map(|r| format!("{:.2}", r.micros as f64 / 1000.0)).collect();
        let best = r.cands.iter().find(|c| c.root.is_some() && c.score >= THRESHOLD).and_then(|c| c.root.clone());
        let extra = extra_of(r, best.as_deref(), &json!({}));
        use std::io::Write;
        let mut out = std::io::stdout().lock();          // a reader that went away (| head) ends the output, not the program
        if as_json {
            let _ = writeln!(out, "{}", serde_json::to_string_pretty(&json!({ "file": path, "ms": times, "reposSeen": r.repos_seen, "dirsRead": r.dirs_read, "candidates": r.cands.iter().map(|c| cand_json(c, best.as_deref(), &extra)).collect::<Vec<_>>(), "items": r.items, "deep": r.deep })).unwrap_or_default());
            continue;
        }
        let _ = writeln!(out, "{}", tilde(&path));
        let _ = writeln!(out, "  resolved in {} ms (first run, then the index); {} checkouts seen, {} directories read", times.join(", "), r.repos_seen, r.dirs_read);
        if r.cands.is_empty() { let _ = writeln!(out, "  no codebase: the workspace is a scratch directory"); }
        for c in r.cands.iter() {
            let place = c.root.as_deref().map(tilde).unwrap_or_else(|| format!("not on this machine: {}", c.key.as_ref().map(RemoteKey::web).unwrap_or_default()));
            let mark = if c.root.is_some() && c.root == best { "workspace" } else if extra.iter().any(|e| e.root == c.root) { "extra" } else if c.root.is_none() && c.score >= THRESHOLD { "clone?" } else { "" };
            if writeln!(out, "  {:>5.1}  {:<9}  {}", c.score, mark, place).is_err() { return Ok(true); }
            for w in &c.why { let _ = writeln!(out, "                    {w}"); }
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests;
