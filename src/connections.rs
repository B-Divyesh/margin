//! connections.rs - what a document is connected to: the codebases it refers to, the forge they
//! live on, and the MCP servers and claude.ai connectors of the reader's Claude Code.
//!
//! ```text
//!   open document
//!        │ resolve(): local signals only, budget 10 ms
//!        ▼
//!   candidates ── local checkouts (scored, with reasons) ──▶ work.rs roots the workspace at the best
//!        │                                                   (editor, terminal, Claude's directory)
//!        ├─ extra local codebases (cited, 6 or more) ─────────▶ Claude's --add-dir list
//!        ├─ a directory only the header names, not trusted ───▶ offered; the reader's choice
//!        └─ repositories with no checkout ────────────────────▶ clone offer (gh repo clone / git clone)
//!
//!   github.rs  issues, pull requests, CI, README of the codebase's GitHub repository
//!   mcp.rs     MCP servers and claude.ai connectors; per-document on/off in connections.json
//! ```
//!
//! Git is read from its files: `.git` directory or file (linked worktree, submodule), `commondir`,
//! every remote of the config, loose refs, then `packed-refs`. A reftable repository (git 3's
//! default) is read through `git rev-parse`. `git status` runs only in a checkout the reader
//! stands behind (status_trust()), with fsmonitor, hooks, lazy fetch and every filter driver
//! off (run_git(), no_filters()). Nothing here asks the network.
mod github;
mod mcp;

use crate::http::{Request, Response};
use crate::server::Ctx;
use crate::store::{self, Doc};
use crate::util::*;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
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

/// Settings every git that Margin runs is given, after the repository's own: a repository's
/// config must not make Margin run a command. core.fsmonitor names a program git status starts;
/// core.hooksPath would name hooks (status writes no index here, so none should run, but none can).
const GIT_SAFE: &[&str] = &["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
/// Variables of the environment that would point git at another repository or other settings.
const GIT_ENV_OUT: &[&str] = &["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_EXTERNAL_DIFF", "GIT_ASKPASS", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_PAGER"];

/// run_git() - run git in @root with a time limit. Every call gets GIT_SAFE, no terminal prompt,
/// none of GIT_ENV_OUT, and GIT_NO_LAZY_FETCH=1: a repository that calls itself a partial clone
/// (extensions.partialClone, remote.<name>.promisor) and lacks an object git needs would
/// otherwise start `git fetch`, which runs what its config names for the remote
/// (remote.<name>.uploadpack through the shell, core.sshCommand, a credential helper). git
/// older than 2.45 ignores the variable; no_filters() refuses such a repository there.
/// @env: more settings, as GIT_CONFIG_COUNT pairs (key, value).
///
/// Return: its standard output, or None (git failed, or ran out of time and was stopped).
fn run_git(root: &Path, args: &[&str], limit: Duration) -> Option<String> { run_git_with(root, args, &[], limit) }
fn run_git_with(root: &Path, args: &[&str], env: &[(String, String)], limit: Duration) -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(root).args(["--no-optional-locks"]).args(GIT_SAFE).args(args);
    for v in GIT_ENV_OUT { cmd.env_remove(v); }
    cmd.env("GIT_NO_LAZY_FETCH", "1");
    if !env.is_empty() {
        cmd.env("GIT_CONFIG_COUNT", env.len().to_string());
        for (i, (k, v)) in env.iter().enumerate() { cmd.env(format!("GIT_CONFIG_KEY_{i}"), k).env(format!("GIT_CONFIG_VALUE_{i}"), v); }
    }
    let mut child = cmd.env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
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
        // git is asked once per change of the tables (every ref update rewrites tables.list)
        let stamp = (mtime_ns(&common.join("reftable/tables.list")), mtime_ns(&gd.join("reftable/tables.list")));
        if let Some((st, v)) = reftable_heads().lock().unwrap().get(root) { if *st == stamp { return v.clone(); } }
        let out = run_git(root, &["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], Duration::from_secs(2)).unwrap_or_default();
        let mut l = out.lines();
        let (sha, name) = (l.next().unwrap_or(""), l.next().unwrap_or(""));
        let branch = name.strip_prefix("refs/heads/").unwrap_or("").to_string();
        let v = if sha.len() >= 12 { (branch, sha[..12].to_string()) } else {
            let sym = run_git(root, &["symbolic-ref", "-q", "HEAD"], Duration::from_secs(2)).unwrap_or_default();
            (sym.trim().strip_prefix("refs/heads/").unwrap_or("").to_string(), String::new())
        };
        let mut c = reftable_heads().lock().unwrap();
        if c.len() >= 500 { c.clear(); }
        c.insert(root.to_path_buf(), (stamp, v.clone()));
        return v;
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

type Head = (String, String);
fn reftable_heads() -> &'static Mutex<HashMap<PathBuf, ((u128, u128), Head)>> { static S: OnceLock<Mutex<HashMap<PathBuf, ((u128, u128), Head)>>> = OnceLock::new(); S.get_or_init(Default::default) }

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
/// @leaves: a directory at the depth limit is stamped too, so that a repository made in it is seen
/// at once (the index of the document's own neighbourhood; the big one would stat too much).
struct Index { sig: String, repos: Vec<Checkout>, stamps: Vec<(PathBuf, u128)>, dirs_read: u32, leaves: bool }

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
    if depth == 0 { if ix.leaves { ix.stamps.push((dir.to_path_buf(), mtime_ns(dir))); } return; }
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
/// (connections.scanDepth, default 3). The clone directory is not searched: of it, only the
/// clones Margin made are indexed (made_clones()).
pub fn scan_roots() -> Vec<(PathBuf, u32)> {
    let c = config();
    let depth = c["connections"]["scanDepth"].as_u64().unwrap_or(3).min(6) as u32;
    c["projectRoots"].as_array().into_iter().flatten().filter_map(Value::as_str).filter_map(|r| fs::canonicalize(if r == "~" { home() } else { expand(r) }).ok()).filter(|p| p.is_dir()).map(|p| (p, depth)).collect()
}

/// made_clones() - the checkouts Margin cloned (history.json, by "clone") that are still there.
fn made_clones() -> Vec<PathBuf> {
    let _g = history_lock().lock().unwrap();
    let mut v: Vec<PathBuf> = read_json(&history_file()).and_then(|m| m.as_object().map(|o| o.values().filter(|e| e["by"] == "clone").filter_map(|e| e["root"].as_str().map(PathBuf::from)).collect())).unwrap_or_default();
    v.sort(); v.dedup();
    v.retain(|p| p.join(".git").exists());
    v
}

fn index_slot() -> &'static Mutex<HashMap<String, Arc<Index>>> { static S: OnceLock<Mutex<HashMap<String, Arc<Index>>>> = OnceLock::new(); S.get_or_init(Default::default) }

/// index() - the checkouts under the scanned roots. Rebuilt only when a directory read for it,
/// or a repository's config, changed since; that check is one stat per entry.
fn index(roots: &[(PathBuf, u32)]) -> Arc<Index> { index_with(roots, false) }
fn index_with(roots: &[(PathBuf, u32)], leaves: bool) -> Arc<Index> {
    let sig = format!("{leaves} {roots:?}");
    let kept = index_slot().lock().unwrap().get(&sig).cloned();
    if let Some(ix) = kept { if ix.stamps.iter().all(|(p, t)| mtime_ns(p) == *t) { return ix; } }
    let mut ix = Index { sig, repos: Vec::new(), stamps: Vec::new(), dirs_read: 0, leaves };
    for (r, d) in roots { scan(r, *d, &mut ix); }
    // the clones Margin made, wherever the clone directory is (a new clone drops the indexes: forget_index())
    for c in made_clones() { if !ix.repos.iter().any(|x| x.root == c) { scan(&c, 0, &mut ix); } }
    let ix = Arc::new(ix);
    let mut slot = index_slot().lock().unwrap();
    if slot.len() >= 64 { slot.clear(); }
    slot.insert(ix.sig.clone(), ix.clone());
    ix
}
/// forget_index() - drop the indexes: the next resolve() scans again (after a clone).
fn forget_index() { index_slot().lock().unwrap().clear(); }

/// Top - the names directly in a checkout, split into directories and files, and the
/// modification time of the checkout's directory when they were read.
struct Top { mtime: u128, dirs: HashSet<String>, files: HashSet<String> }
fn top_slot() -> &'static Mutex<HashMap<PathBuf, Arc<Top>>> { static S: OnceLock<Mutex<HashMap<PathBuf, Arc<Top>>>> = OnceLock::new(); S.get_or_init(Default::default) }

/// top() - the names directly in @root: read once, and again only when the directory changed
/// (one stat). A file name the text gives without a directory is looked up here, not on disk; a
/// path is looked for on disk only where its first directory exists.
fn top(root: &Path) -> Arc<Top> {
    let m = mtime_ns(root);
    if let Some(t) = top_slot().lock().unwrap().get(root) { if t.mtime == m { return t.clone(); } }
    let mut t = Top { mtime: m, dirs: HashSet::new(), files: HashSet::new() };
    if let Ok(rd) = fs::read_dir(root) {
        for e in rd.flatten().take(5000) {
            let n = e.file_name().to_string_lossy().into_owned();
            let (d, f) = match e.file_type() { Ok(ft) if ft.is_symlink() => { let p = e.path(); (p.is_dir(), p.is_file()) } Ok(ft) => (ft.is_dir(), ft.is_file()), Err(_) => (false, false) };
            if d { t.dirs.insert(n); } else if f { t.files.insert(n); }
        }
    }
    let t = Arc::new(t);
    let mut slot = top_slot().lock().unwrap();
    if slot.len() >= 2000 { slot.clear(); }
    slot.insert(root.to_path_buf(), t.clone());
    t
}

/// words_present() - which of @names (lower case, each made only of ASCII letters, digits, `-`
/// and `_`, shorter than 64 bytes) @low names as names_word() means it. One pass over the text,
/// whatever the number of names: a word is compared only with the names of its length and first
/// letter, and checked for a web address around it only when it is one of them.
fn words_present<'a>(low: &str, names: &[&'a str]) -> HashSet<&'a str> {
    let mut out = HashSet::new();
    let mut by_len: Vec<Vec<&'a str>> = vec![Vec::new(); 64];
    let mut first = [false; 256];
    for n in names.iter().filter(|n| !n.is_empty() && n.len() < 64) { by_len[n.len()].push(n); first[n.as_bytes()[0] as usize] = true; }
    let mut part = [false; 256];
    for c in 0..=255u8 { part[c as usize] = c.is_ascii_alphanumeric() || c == b'-' || c == b'_'; }
    let b = low.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if !part[b[i] as usize] { i += 1; continue; }
        let s = i;
        while i < b.len() && part[b[i] as usize] { i += 1; }
        if i - s >= 64 || !first[b[s] as usize] { continue; }
        if let Some(n) = by_len[i - s].iter().find(|n| n.as_bytes() == &b[s..i]) { if !out.contains(n) && !in_address(b, s, i) { out.insert(*n); } }
    }
    out
}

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
///
/// The tags are found in an ASCII-lower-cased copy, whose byte offsets are those of @text: full
/// Unicode lower-casing changes the length of some letters (İ, the Kelvin sign), and an offset
/// found in it would cut @text inside a character.
fn html_hints(text: &str, s: &mut Signals) {
    let mut end = text.len().min(65_536);
    while !text.is_char_boundary(end) { end -= 1; }
    let text = &text[..end];
    let low = text.to_ascii_lowercase();
    if !low.contains("<meta") && !low.contains("<link") { return; }
    for (needle, attr) in [("name=\"codebase\"", "content=\""), ("name=\"repository\"", "content=\""), ("rel=\"vcs-git\"", "href=\""),
                           ("name='codebase'", "content='"), ("name='repository'", "content='"), ("rel='vcs-git'", "href='")] {
        let mut from = 0;
        while let Some(i) = low[from..].find(needle).map(|i| i + from) {
            from = i + needle.len();
            let start = low[..i].rfind('<').unwrap_or(i);
            let end = low[i..].find('>').map(|j| i + j).unwrap_or(low.len());
            let q = attr.chars().last().unwrap_or('"');
            // the attribute is found in the lower-cased tag; its value is read from the original
            if let Some(a) = low[start..end].find(attr) {
                let v = text[start + a + attr.len()..end].split(q).next().unwrap_or("");
                let key = if needle.contains("codebase") { "codebase" } else { "repository" };
                if !v.trim().is_empty() { s.front.push((key.to_string(), html_unescape(v.trim()))); }
            }
            if s.front.len() > 20 { return; }
        }
    }
}
fn html_unescape(s: &str) -> String { s.replace("&amp;", "&").replace("&quot;", "\"").replace("&#39;", "'").replace("&lt;", "<").replace("&gt;", ">") }

/// At most this many distinct repositories are counted in one document. The resolver keeps 16
/// candidates and offers 8 clones; a list of thousands of repositories adds time, not codebases.
pub const MAX_REPOS: usize = 256;

/// Tally - the repositories links() has counted: the count of each, in the order first seen, and
/// where each is in it.
#[derive(Default)]
struct Tally { counts: Vec<(RemoteKey, u32)>, at: HashMap<RemoteKey, usize> }
impl Tally {
    /// add() - one more link to @k. Return: its place, or None past MAX_REPOS distinct ones.
    fn add(&mut self, k: RemoteKey) -> Option<usize> {
        if let Some(&i) = self.at.get(&k) { self.counts[i].1 += 1; return Some(i); }
        if self.counts.len() >= MAX_REPOS { return None; }
        self.at.insert(k.clone(), self.counts.len());
        self.counts.push((k, 1));
        Some(self.counts.len() - 1)
    }
}

/// Quick - a hasher for the link tables, looked up once per link: SipHash (HashMap's default)
/// costs more than the rest of the work on a link. A multiply-rotate hash of 8 bytes at a time,
/// seeded per process; a table holds at most 4 x MAX_REPOS addresses, so even keys made to
/// collide cost a bounded search.
#[derive(Clone, Copy)]
struct Quick(u64);
impl std::hash::Hasher for Quick {
    fn finish(&self) -> u64 { self.0 }
    fn write(&mut self, bytes: &[u8]) {
        let mut h = self.0;
        let mut c = bytes.chunks_exact(8);
        for w in &mut c { h = (h.rotate_left(5) ^ u64::from_le_bytes(w.try_into().unwrap_or([0; 8]))).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95); }
        for &x in c.remainder() { h = (h.rotate_left(5) ^ x as u64).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95); }
        self.0 = h;
    }
    fn write_usize(&mut self, n: usize) { self.0 = (self.0.rotate_left(5) ^ n as u64).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95); }
}
#[derive(Clone, Copy)]
struct QuickState(u64);
impl Default for QuickState {
    fn default() -> Self {
        static SEED: OnceLock<u64> = OnceLock::new();
        QuickState(*SEED.get_or_init(|| { use std::hash::{BuildHasher, Hasher}; std::collections::hash_map::RandomState::new().build_hasher().finish() | 1 }))
    }
}
impl std::hash::BuildHasher for QuickState { type Hasher = Quick; fn build_hasher(&self) -> Quick { Quick(self.0) } }
type QuickMap<K, V> = HashMap<K, V, QuickState>;

/// cut() - @s split at its first @c (an ASCII byte): before and after it; (@s, "") without one.
#[inline(always)]
fn cut(s: &str, c: u8) -> (&str, &str) { match s.bytes().position(|x| x == c) { Some(i) => (&s[..i], &s[i + 1..]), None => (s, "") } }

/// url_end() - where the address that starts @rest ends: at white space, a quote, a bracket, a
/// comma, `|` or `\`, and after at most 400 characters. Read byte by byte; a letter outside
/// ASCII is decoded only to see whether it is white space.
fn url_end(rest: &str) -> usize {
    let b = rest.as_bytes();
    let (mut j, mut n) = (0, 0);
    while j < b.len() && n < 400 {
        let c = b[j];
        if c < 0x80 {
            if matches!(c, 9..=13 | b' ' | b'"' | b'\'' | b'<' | b'>' | b'(' | b')' | b'[' | b']' | b'{' | b'}' | b'`' | b',' | b'|' | b'\\') { return j; }
            j += 1;
        } else {
            let ch = rest[j..].chars().next().unwrap_or(' ');
            if ch.is_whitespace() { return j; }
            j += ch.len_utf8();
        }
        n += 1;
    }
    j
}

/// links() - forge addresses in the text: repositories, files at lines, issues and pull requests.
///
/// Linear in the length of the text. Host names are found in one pass over its dots, each host
/// keeping its hits in text order; a host name inside the address before it is part of that
/// address. An address as written (host, owner, name) is parsed once: a repeated one is a table
/// lookup. Past MAX_REPOS distinct repositories (or 4 x MAX_REPOS addresses that are none) a new
/// one is not parsed at all. Links to files and to issues are kept up to 60 each; the path of an
/// address is split only while there is room for them.
fn links(text: &str, s: &mut Signals) {
    const HOSTS: [&str; 7] = ["github.com", "gitlab.com", "codeberg.org", "bitbucket.org", "git.sr.ht", "raw.githubusercontent.com", "gist.github.com"];
    let dots = HOSTS.map(|h| h.find('.').unwrap_or(0));
    let after = HOSTS.map(|h| h.as_bytes()[h.find('.').unwrap_or(0) + 1]);          // the letter after the dot: one byte tells most hosts apart
    let b = text.as_bytes();
    let mut hits: [Vec<usize>; 7] = Default::default();
    // a plain loop over the bytes: a search per dot costs more than the byte itself in a text of dots
    for i in 0..b.len().saturating_sub(1) {
        if b[i] != b'.' || !matches!(b[i + 1], b'c' | b'o' | b's' | b'g') { continue; }
        for h in 0..HOSTS.len() {
            if after[h] == b[i + 1] && i >= dots[h] && b[i - dots[h]..].starts_with(HOSTS[h].as_bytes()) { hits[h].push(i - dots[h]); }
        }
    }
    let mut tally = Tally::default();
    // (host, owner, name) as written -> its place in the tally; None: not a repository
    let mut written: QuickMap<(usize, &str, &str), Option<usize>> = QuickMap::default();
    let full = |tally: &Tally, written: &QuickMap<(usize, &str, &str), Option<usize>>| tally.counts.len() >= MAX_REPOS || written.len() >= 4 * MAX_REPOS;
    let mut items_seen: HashSet<(usize, u64)> = HashSet::new();
    for (h, starts) in hits.iter().enumerate() {
        let host = HOSTS[h];
        let (raw, gist) = (host == "raw.githubusercontent.com", host == "gist.github.com");
        let hn = if raw { "github.com" } else { host };
        let mut covered = 0;
        for &start in starts {
            if start < covered { continue; }
            if start > 0 {
                let p = b[start - 1];
                if (p.is_ascii_alphanumeric() || p == b'-' || p == b'.') && !text[..start].ends_with("www.") { continue; }      // api.github.com, or gist.github.com for github.com
                if p == b'@' { continue; }                                                                                       // git@host:o/n, below
            }
            let at = start + host.len();
            let end = at + url_end(&text[at..]);
            covered = end;
            // byte by byte from here: every byte looked for is ASCII, so every cut falls between letters
            let tb = &b[at..end];
            if tb.first() != Some(&b'/') { continue; }
            let (mut x, mut z) = (0, tb.len());
            while x < z && tb[x] == b'/' { x += 1; }
            while z > x && matches!(tb[z - 1], b'.' | b';' | b'!' | b'?' | b':') { z -= 1; }
            let tail = &text[at + x..at + z];
            let (s0, r1) = cut(tail, b'/');
            let (s1, more) = cut(r1, b'/');
            if gist {
                let (a, b2) = (cut(s0, b'#').0, cut(s1, b'#').0);
                match written.get(&(h, a, b2)) {
                    Some(Some(i)) => tally.counts[*i].1 += 1,
                    Some(None) => {}
                    None if full(&tally, &written) => {}
                    None => { let p = parse_remote(&format!("https://gist.github.com/{a}{}{b2}", if b2.is_empty() { "" } else { "/" })).and_then(|k| tally.add(k)); written.insert((h, a, b2), p); }
                }
                continue;
            }
            if s0.is_empty() || s1.is_empty() { continue; }
            let (name, frag) = match s1.bytes().position(|c| c == b'#') { Some(i) => (&s1[..i], Some(&s1[i + 1..])), None => (s1, None) };
            let mut name = cut(name, b'?').0;
            while let Some(n) = name.strip_suffix(".git") { name = n; }
            let place = match written.get(&(h, s0, name)) {
                Some(Some(i)) => { tally.counts[*i].1 += 1; *i }
                Some(None) => continue,
                None if full(&tally, &written) => continue,
                None => {
                    // github.com/orgs/x is no repository; nor is github.com/a.b/x (a GitHub account name has no dot)
                    let reserved = hn == "github.com" && (s0.contains('.') || GH_RESERVED.iter().any(|r| r.eq_ignore_ascii_case(s0)));
                    let p = if reserved { None } else { parse_remote(&format!("https://{hn}/{s0}/{name}")).and_then(|k| tally.add(k)) };
                    written.insert((h, s0, name), p);
                    match p { Some(i) => i, None => continue }
                }
            };
            if more.is_empty() || (s.deep.len() >= 60 && s.items.len() >= 60) { continue; }
            // the path after owner/name: /blob/REF/PATH#L3-L9, /tree/REF/PATH, /raw/REF/PATH; raw host: /REF/PATH; GitLab: /-/blob/REF/PATH
            let seg: Vec<&str> = more.splitn(62, '/').collect();
            let base = if seg[0] == "-" { 1 } else { 0 };
            let (kind, rest): (&str, &[&str]) = if raw { ("blob", &seg[..]) } else if seg.len() > base + 1 && ["blob", "tree", "raw"].contains(&seg[base]) { (seg[base], &seg[base + 1..]) } else { ("", &[]) };
            if rest.len() >= 2 {
                if s.deep.len() >= 60 { continue; }
                let key = &tally.counts[place].0;
                let last = rest[rest.len() - 1];
                let (file_last, lines) = last.split_once('#').map(|(a, b)| (a, Some(b))).unwrap_or((last, frag));
                let path = rest[1..rest.len() - 1].iter().copied().chain(std::iter::once(file_last.split('?').next().unwrap_or(file_last))).collect::<Vec<_>>().join("/");
                let (a, b) = lines.and_then(|l| l.strip_prefix('L')).map(|l| { let mut p = l.split("-L"); (p.next().and_then(|x| x.parse::<u32>().ok()), p.next().and_then(|x| x.parse::<u32>().ok())) }).unwrap_or((None, None));
                if !path.is_empty() && !path.contains("..") { s.deep.push(json!({ "key": key.id(), "repo": key.slug(), "host": key.host, "kind": kind, "ref": rest[0], "path": path, "start": a, "end": b.or(a) })); }
            } else if seg.len() > base + 1 && matches!(seg[base], "issues" | "pull" | "pulls" | "merge_requests") {
                if s.items.len() >= 60 { continue; }
                if let Ok(n) = seg[base + 1].split(['#', '?']).next().unwrap_or("").parse::<u64>() {
                    let key = &tally.counts[place].0;
                    let kind = if seg[base] == "issues" { "issue" } else { "pr" };
                    if items_seen.insert((place, n)) { s.items.push(json!({ "key": key.id(), "repo": key.slug(), "host": key.host, "kind": kind, "number": n })); }
                }
            }
        }
    }
    // the ssh form: git@github.com:o/n.git, as a word of its own (words do not overlap: each starts after white space)
    let mut ssh: HashMap<&str, Option<usize>> = HashMap::new();
    for (i, _) in text.match_indices("git@") {
        if i > 0 && !text[..i].ends_with(char::is_whitespace) { continue; }
        let w = text[i..].split(char::is_whitespace).next().unwrap_or("").trim_end_matches(['`', '.', ',', ')']);
        match ssh.get(w) {
            Some(Some(p)) => tally.counts[*p].1 += 1,
            Some(None) => {}
            None if tally.counts.len() >= MAX_REPOS || ssh.len() >= 4 * MAX_REPOS => {}
            None => { let p = parse_remote(w).and_then(|k| tally.add(k)); ssh.insert(w, p); }
        }
    }
    let mut counts = tally.counts;
    counts.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    s.repos = counts;
}

/// code_blocks() - file names fenced code blocks carry (```rust title="src/a.rs", ```py:app/x.py,
/// or a first line that is a comment holding only a path), and `git clone URL` / `gh repo clone o/n`.
fn code_blocks(text: &str, s: &mut Signals) {
    let mut lines = text.lines();
    let clone_of = |bt: &str, s: &mut Signals| {
        if !bt.contains("clone") || s.clones.len() >= 64 { return; }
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
    let mut seen: HashSet<&str> = HashSet::new();
    for (i, _) in raw.match_indices("://").take(2000) {
        let r = &raw[i + 3..];
        let n = r.bytes().take(80).take_while(|c| c.is_ascii_alphanumeric() || *c == b'.' || *c == b'-').count();
        let host = &r[..n];
        if host.contains('.') && seen.insert(host) && s.hosts.len() < 200 { let h = host.to_ascii_lowercase(); if !s.hosts.contains(&h) { s.hosts.push(h); } }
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
/// A second local codebase the text cites (Cand::cited) with this many points goes into
/// Claude's directories as well.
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
    /// The text refers to this repository by name: a link, the header, a clone command or a link
    /// to one of its files, matched to its remotes. Only such a candidate becomes a second
    /// codebase by itself (extra_of()); named file paths and the directory's name never do.
    pub cited: bool,
    /// The header names this directory, but it may not become the workspace by itself
    /// (header_trust()): it is offered, and used only when the reader chooses it.
    pub ask: bool,
    /// The document lies inside this checkout.
    pub inside: bool,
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
    drop(_g);
    if by == "reader" || by == "clone" { trust(root, by); }
}
fn remembered(dir: &Path) -> Option<PathBuf> {
    let _g = history_lock().lock().unwrap();
    read_json(&history_file()).and_then(|m| m[dir.to_string_lossy().as_ref()]["root"].as_str().map(PathBuf::from))
}

fn trusted_file() -> PathBuf { dirs().data.join("connections").join("trusted.json") }

/// trust() - note that the reader lets Margin run `git status` in @root: they chose it as a
/// workspace ("reader"), Margin cloned it ("clone"), or they asked for its changes ("asked").
/// Kept in <data>/connections/trusted.json as {root: {by, t}}, at most 400 checkouts.
pub fn trust(root: &Path, by: &str) {
    let root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let _g = history_lock().lock().unwrap();
    let mut all = match read_json(&trusted_file()) { Some(Value::Object(m)) => m, _ => Map::new() };
    all.insert(root.to_string_lossy().into_owned(), json!({ "by": by, "t": now_ms() }));
    if all.len() > 400 {
        let mut by_age: Vec<(u64, String)> = all.iter().map(|(k, v)| (v["t"].as_u64().unwrap_or(0), k.clone())).collect();
        by_age.sort();
        for (_, k) in by_age.iter().take(all.len() - 400) { all.remove(k); }
    }
    let _ = write_atomic(&trusted_file(), Value::Object(all).to_string().as_bytes());
}

/// status_trust() - whether Margin may run `git status` in the checkout at @root.
///
/// git status runs programs a repository's own .git/config names (core.fsmonitor, filter
/// drivers, and the fetch of a partial clone that lacks an object). Margin switches those off
/// (git_status()), and runs status at all only in a checkout
/// the reader stands behind: one under projectRoots, one Margin cloned, or one the reader chose
/// or asked about (trust(); history.json from before trust.json). A repository a document merely
/// lies in, or one beside it, may come from an archive or a download.
///
/// Return: Ok(how it is trusted), or Err(why its status is not read, for the chip's tooltip).
pub fn status_trust(root: &Path) -> Result<&'static str, String> {
    let root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    if scan_roots().iter().any(|(r, _)| root.starts_with(r)) { return Ok("under projectRoots"); }
    let _g = history_lock().lock().unwrap();
    let key = root.to_string_lossy();
    if read_json(&trusted_file()).is_some_and(|m| m[key.as_ref()].is_object()) { return Ok("chosen"); }
    let hist = read_json(&history_file()).and_then(|m| m.as_object().cloned()).unwrap_or_default();
    if hist.values().any(|e| e["root"].as_str() == Some(key.as_ref()) && (e["by"] == "reader" || e["by"] == "clone")) { return Ok("chosen"); }
    Err("Changes are not shown: this folder is outside your project roots, and git status can run programs a repository's own .git/config names. Add it to projectRoots, or choose it in the codebase list, to see them.".into())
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

/// Trust - what a directory named by a document's header may become without the reader's say.
#[derive(Debug, PartialEq)]
pub enum Trust {
    /// The workspace, with the header's points.
    Root,
    /// A candidate the reader may choose; no points. The text says why.
    Ask(String),
    /// Nothing: not listed, not chosen. The text says why.
    Never(String),
}

/// hidden_below_home() - true if a directory of @p's path below the home directory (or below /
/// for a path outside it) starts with a dot: ~/.ssh, ~/.config, ~/.local/share/margin.
fn hidden_below_home(p: &Path) -> bool {
    let h = home();
    let h = fs::canonicalize(&h).unwrap_or(h);
    p.strip_prefix(&h).unwrap_or(p).components().any(|c| matches!(c, std::path::Component::Normal(n) if n.to_string_lossy().starts_with('.')))
}

/// header_trust() - whether @root, a directory a document's header names (front matter, <meta
/// name="codebase">, <link rel="vcs-git">), may become the workspace by the header alone.
/// @roots: the scanned roots (projectRoots).  @inside: the repository the document lies in.
///
/// A document is text from anywhere; its header must not steer Claude, the editor or the
/// terminal into a directory the reader keeps secrets in. So a header counts only for a git work
/// tree under projectRoots, the clone directory or the document's own repository, with no hidden
/// directory in its path and nothing coach::refused() objects to (the home directory, system and
/// shared temporary directories, another user's).
///
/// Return: Root; Ask for a folder that is no repository or a repository elsewhere (the reader
/// may choose it in the popover); Never for a hidden or refused directory.
pub fn header_trust(root: &Path, roots: &[(PathBuf, u32)], inside: Option<&Path>) -> Trust {
    if hidden_below_home(root) { return Trust::Never("it is a hidden directory".into()); }
    let why = crate::coach::refused(root);
    if !why.is_empty() { return Trust::Never(why.into()); }
    if !root.join(".git").exists() { return Trust::Ask("it is no git repository, so it is used only when you choose it".into()); }
    let cd = fs::canonicalize(clone_dir()).unwrap_or_else(|_| clone_dir());
    if roots.iter().any(|(r, _)| root.starts_with(r)) || root.starts_with(&cd) || inside.is_some_and(|i| root.starts_with(i)) { return Trust::Root; }
    Trust::Ask("it lies outside your project roots, so it is used only when you choose it".into())
}

/// mock() - true under the tests' stand-in for Claude (MARGIN_CLAUDE_CMD).
fn mock() -> bool { std::env::var("MARGIN_CLAUDE_CMD").is_ok_and(|c| !c.trim().is_empty()) }

/// clone_dir() - where clones are made: connections.cloneDir, default ~/src. Under the tests'
/// stand-in for Claude with no cloneDir set, <data>/clones: a test never touches the reader's ~/src.
pub fn clone_dir() -> PathBuf {
    if cfg!(test) { return dirs().data.join("clones"); }          // unit tests never look at the reader's own directories
    match config()["connections"]["cloneDir"].as_str().filter(|s| !s.trim().is_empty()) {
        Some(d) => expand(d),
        None if mock() => dirs().data.join("clones"),
        None => expand("~/src"),
    }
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

/// How much of a document the resolver reads for links, code blocks and words: the first 256 kB.
/// Front matter and <meta> lie at the start; a longer text adds time, not codebases.
pub const SCAN_BYTES: usize = 262_144;

/// resolve_in() - resolve() over the given roots, each with its depth.
pub fn resolve_in(doc: &Doc, refs: &[(String, u32)], low: &str, kind: &str, roots: &[(PathBuf, u32)]) -> Arc<Resolution> {
    let t0 = Instant::now();
    let raw = {
        use std::io::Read;
        let mut b = Vec::new();
        if let Ok(f) = fs::File::open(&doc.path) { let _ = f.take(SCAN_BYTES as u64).read_to_end(&mut b); }
        String::from_utf8_lossy(&b).into_owned()
    };
    let low = { let mut e = low.len().min(SCAN_BYTES); while !low.is_char_boundary(e) { e -= 1; } &low[..e] };
    let s = signals(&raw);
    let ix = index(roots);
    // the repository the document is in, and those beside it: an index of their own, kept as the big one is
    let inside = repo_root(&doc.dir);
    let near_roots: Vec<(PathBuf, u32)> = inside.iter().map(|r| (r.clone(), 0)).chain(std::iter::once((doc.dir.clone(), 1))).chain(doc.dir.parent().map(|p| (p.to_path_buf(), 1))).collect();
    let near = index_with(&near_roots, true);
    let mut checkouts: Vec<&Checkout> = ix.repos.iter().chain(near.repos.iter()).collect();
    checkouts.sort_by(|a, b| a.root.cmp(&b.root)); checkouts.dedup_by(|a, b| a.root == b.root);

    let (front_keys, front_paths) = front_targets(&s.front, &doc.dir);
    let hist = remembered(&doc.dir);
    // The header's word for a directory counts only where header_trust() allows, or where the reader chose it before.
    let trust_of = |p: &Path, root: &Path| -> Trust {
        let t = if hidden_below_home(p) { Trust::Never("it is a hidden directory".into()) } else { header_trust(root, roots, inside.as_deref()) };
        if matches!(t, Trust::Ask(_)) && hist.as_deref() == Some(root) { Trust::Root } else { t }
    };
    let names_dir = |p: &Path, root: &Path| p == root || (p.starts_with(root) && repo_root(p).as_deref() == Some(root));
    // The directory-name signal: which checkouts' names the text holds as a word, found in one pass.
    let dir_names: Vec<String> = checkouts.iter().map(|c| c.root.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default()).collect();
    let mut simple: Vec<&str> = dir_names.iter().map(String::as_str).filter(|n| n.len() >= 4 && n.len() < 64 && n.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')).collect();
    simple.sort_unstable(); simple.dedup();
    let present = words_present(low, &simple);
    let mut words: HashMap<String, bool> = HashMap::new();
    let named: Vec<(String, u32)> = refs.iter().cloned().chain(s.titled.iter().map(|t| (t.clone(), 0))).fold(Vec::new(), |mut v, (p, l)| { if !v.iter().any(|(q, _): &(String, u32)| *q == p) { v.push((p, l)); } v });
    let mut cands: Vec<Cand> = Vec::new();
    let mut matched: Vec<RemoteKey> = Vec::new();
    for c in &checkouts {
        let mut cand = Cand { root: Some(c.root.clone()), key: c.remotes.first().map(|(_, k)| k.clone()), remotes: c.remotes.clone(), main: c.main, common: Some(c.common.clone()), ..Default::default() };
        let (pts, why) = (&mut cand.score, &mut cand.why);
        if inside.as_ref() == Some(&c.root) { *pts += W_INSIDE; why.push("the document is inside this repository".into()); cand.inside = true; }
        let mut header_asks = false;
        if let Some(p) = front_paths.iter().find(|p| names_dir(p, &c.root)) {
            match trust_of(p, &c.root) {
                Trust::Root => { *pts += W_FRONT; why.push("the document's header names this directory".into()); cand.cited = true; }
                Trust::Ask(w) => { why.push(format!("the document's header names this directory; {w}")); header_asks = true; }
                Trust::Never(w) => why.push(format!("the document's header names this directory; it is not used: {w}")),
            }
        }
        let mut seen_keys: Vec<&RemoteKey> = Vec::new();
        for (rname, k) in &c.remotes {
            if seen_keys.contains(&k) { continue; }
            seen_keys.push(k);
            let f = if rname == "origin" || c.remotes.len() == 1 { 1.0 } else { 0.5 };
            let via = if f < 1.0 { format!(" (remote {rname})") } else { String::new() };
            if front_keys.contains(k) { *pts += W_FRONT * f; why.push(format!("the document's header names {}{via}", k.slug())); matched.push(k.clone()); cand.cited = true; continue; }          // its address in the header is no second signal
            if let Some((_, n)) = s.repos.iter().find(|(r, _)| r == k) { *pts += W_LINK * f; why.push(format!("the text links to {}/{}{}{via}", k.host, k.slug(), if *n > 1 { format!(" {n} times") } else { String::new() })); matched.push(k.clone()); cand.cited = true; }
            if s.clones.contains(k) { *pts += W_CLONECMD * f; why.push(format!("the text clones {}{via}", k.slug())); matched.push(k.clone()); cand.cited = true; }
        }
        // links to files at lines of this repository whose file exists here; the branch is read only for a repository linked so
        let mine: Vec<&Value> = s.deep.iter().filter(|d| c.remotes.iter().any(|(_, k)| d["key"] == k.id().as_str())).collect();
        let branch = if mine.is_empty() { String::new() } else { head(&c.root).0 };
        let (mut deep_found, mut on_branch) = (0, false);
        for d in mine {
            let path = d["path"].as_str().unwrap_or("");
            if d["ref"] == branch.as_str() && !branch.is_empty() { on_branch = true; }
            if deep_found < 5 && c.root.join(path).is_file() {
                deep_found += 1;
                if !cand.found.iter().any(|f| f["path"] == path) { cand.found.push(json!({ "path": path, "line": d["start"].as_u64().unwrap_or(0), "end": d["end"], "linked": true })); }
            }
        }
        if deep_found > 0 { cand.score += W_DEEP * deep_found as f64; cand.cited = true; cand.why.push(format!("{deep_found} linked file{} at lines exist{} here", if deep_found == 1 { "" } else { "s" }, if deep_found == 1 { "s" } else { "" })); }
        if on_branch && deep_found > 0 { cand.score += W_BRANCH; cand.why.push(format!("the links point at branch {branch}, which is checked out here")); }
        // Named files: at most 10 found, 40 looked for; a path whose first directory is not here is not looked for.
        let (mut n_found, mut tried) = (0, 0);
        let listing = (!named.is_empty()).then(|| top(&c.root));
        for (p, line) in &named {
            if n_found >= 10 || tried >= 40 { break; }
            let Some(l) = &listing else { break };
            let here = match p.split_once('/') {
                Some((first, _)) => { if !l.dirs.contains(first) { continue; } tried += 1; c.root.join(p).is_file() }
                None => l.files.contains(p.as_str()),
            };
            if here { n_found += 1; if !cand.found.iter().any(|f| f["path"] == p.as_str()) { cand.found.push(json!({ "path": p, "line": line })); } }
        }
        if n_found > 0 { cand.score += W_PATH * n_found as f64; cand.why.push(format!("{n_found} file path{} named in the text exist{} here", if n_found == 1 { "" } else { "s" }, if n_found == 1 { "s" } else { "" })); }
        let dn = c.root.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
        // a simple name was looked for in the one pass; any other (with a dot, say) is searched for here
        let named_here = if simple.binary_search(&dn.as_str()).is_ok() { present.contains(dn.as_str()) } else { *words.entry(dn.clone()).or_insert_with(|| names_word(low, &dn)) };
        if dn.len() >= 4 && named_here { cand.score += W_DIRNAME; cand.why.push(format!("the text names \"{dn}\"")); }
        if hist.as_ref() == Some(&c.root) && cand.score > 0.0 { cand.score += W_HISTORY; cand.why.push("you chose it for a document of this directory before".into()); }
        // A checkout only the header names, and may not root by itself: offered, never chosen.
        if cand.score == 0.0 && header_asks { cand.ask = true; }
        if cand.score > 0.0 || cand.ask { cands.push(cand); }
    }
    // A directory the header names that no checkout above holds: a repository elsewhere, or a folder.
    for p in &front_paths {
        if checkouts.iter().any(|c| names_dir(p, &c.root)) { continue; }
        let (root, folder) = match repo_root(p) { Some(r) => (r, false), None => (p.clone(), true) };
        if cands.iter().any(|c| c.root.as_ref() == Some(&root)) { continue; }
        let found: Vec<Value> = named.iter().filter(|(f, _)| root.join(f).is_file()).take(10).map(|(f, l)| json!({ "path": f, "line": l })).collect();
        let (remotes, common, main) = match git_dirs(&root) { Some((gd, c)) if !folder => (forge_remotes(&c), fs::canonicalize(&c).ok(), gd == c), _ => (Vec::new(), None, false) };
        let base = Cand { root: Some(root.clone()), key: remotes.first().map(|(_, k)| k.clone()), remotes, common, main, found, folder, ..Default::default() };
        match trust_of(p, &root) {
            Trust::Root => cands.push(Cand { score: W_FRONT, why: vec!["the document's header names this directory".into()], cited: true, ..base }),
            Trust::Ask(w) => cands.push(Cand { why: vec![format!("the document's header names this directory; {w}")], ask: true, ..base }),
            Trust::Never(_) => {}
        }
    }
    // Repositories the text points at that no checkout here holds: offered for cloning.
    let mut remote_only: Vec<Cand> = Vec::new();
    let matched: HashSet<RemoteKey> = matched.into_iter().collect();
    let mut place: HashMap<RemoteKey, usize> = HashMap::new();
    let mut add = |k: &RemoteKey, pts: f64, why: String, remote_only: &mut Vec<Cand>| {
        if matched.contains(k) || (front_keys.contains(k) && !why.contains("header")) || !(FORGES.contains(&k.host.as_str()) || k.gist()) { return; }
        match place.get(k) {
            Some(&i) => { remote_only[i].score += pts; remote_only[i].why.push(why); }
            None => { place.insert(k.clone(), remote_only.len()); remote_only.push(Cand { key: Some(k.clone()), score: pts, why: vec![why], cited: true, ..Default::default() }) }
        }
    };
    for (k, n) in &s.repos { add(k, W_LINK + (*n as f64 - 1.0).min(4.0), format!("the text links to {}/{}{}; it is not on this machine", k.host, k.slug(), if *n > 1 { format!(" {n} times") } else { String::new() }), &mut remote_only); }
    for k in &s.clones { add(k, W_CLONECMD, format!("the text clones {}", k.slug()), &mut remote_only); }
    for k in &front_keys { add(k, W_FRONT, format!("the document's header names {}", k.slug()), &mut remote_only); }
    // the best 8 (a repository the header names may come last in the list, with the most points)
    remote_only.sort_by(|a, b| b.score.total_cmp(&a.score));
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
        if in_address(b, i, j) { continue; }
        return true;
    }
    false
}

/// in_address() - true if bytes @i..@j of @b lie in a web address or a forge path: the
/// whitespace-separated word around them holds `://`, starts with `git@`, or names a forge host
/// with a `/`. That word belongs to the link signal.
fn in_address(b: &[u8], i: usize, j: usize) -> bool {
    let from = b[i.saturating_sub(300)..i].iter().rposition(u8::is_ascii_whitespace).map(|x| i.saturating_sub(300) + x + 1).unwrap_or(i.saturating_sub(300));
    let to = b[j..(j + 300).min(b.len())].iter().position(u8::is_ascii_whitespace).map(|x| j + x).unwrap_or((j + 300).min(b.len()));
    let tok = &b[from..to];
    let has = |n: &[u8]| tok.windows(n.len()).any(|w| w == n);
    has(b"://") || tok.starts_with(b"git@") || (tok.contains(&b'/') && FORGES.iter().any(|f| has(f.as_bytes())))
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

/// extra_of() - the second codebases of a document: local candidates the text cites (a link, the
/// header, a clone command, a link to a file: Cand::cited) with EXTRA points or more, whose
/// repository differs from the workspace's, minus those the reader took out, plus those the
/// reader added. Named file paths and a directory's name alone never make a second codebase:
/// such a candidate is offered unticked. At most 4.
/// @primary: the workspace's root; None when the workspace is no project (a scratch directory,
///           or the reader chose "none"): then only the reader's own additions count.
fn extra_of<'a>(res: &'a Resolution, primary: Option<&Path>, conn: &Value) -> Vec<&'a Cand> {
    let off = strs(&conn["codebase"]["extraOff"]);
    let on = strs(&conn["codebase"]["extraOn"]);
    let p = primary.and_then(|p| res.local(p));
    let (pkey, pcommon) = (p.and_then(|c| c.key.clone()), p.and_then(|c| c.common.clone()).or_else(|| primary.and_then(git_dirs).and_then(|(_, g)| fs::canonicalize(g).ok())));
    let mut out: Vec<&Cand> = Vec::new();
    for c in res.cands.iter().filter(|c| c.root.is_some() && !c.folder && c.root.as_deref() != primary) {
        let root = c.root.as_ref().unwrap().to_string_lossy().into_owned();
        // another checkout of the same repository (a worktree, a second clone) adds nothing
        let same = (pkey.is_some() && c.key == pkey) || (pcommon.is_some() && c.common == pcommon);
        if off.contains(&root) || (same && !on.contains(&root)) { continue; }
        let auto = primary.is_some() && c.cited && !c.ask && c.score >= EXTRA;
        if (auto || on.contains(&root)) && !out.iter().any(|o| (o.key.is_some() && o.key == c.key) || (o.common.is_some() && o.common == c.common)) { out.push(c); }
        if out.len() >= 4 { break; }
    }
    out
}

/// extra_dirs() - the directories Claude is given beside its working directory @cwd for @doc_id
/// (server.rs, session_for()): the document's second codebases. When @cwd is not the project
/// connections.json names (the workspace is a scratch directory, or the reader chose none),
/// only the codebases the reader switched on.
pub fn extra_dirs(doc_id: &str, cwd: &Path) -> Vec<PathBuf> {
    let Some(res) = latest(doc_id) else { return vec![] };
    let conn = stored(doc_id);
    let project = conn["codebase"]["primary"]["root"].as_str().is_some_and(|r| Path::new(r) == cwd);
    extra_of(&res, project.then_some(cwd), &conn).into_iter().filter_map(|c| c.root.clone()).collect()
}

// ------------------------------------------------------------------------------------ git status

/// Status - branch, upstream and dirty state of a checkout, from `git status --porcelain=v2 --branch`.
fn status_cache() -> &'static Mutex<HashMap<PathBuf, (Instant, Value)>> { static S: OnceLock<Mutex<HashMap<PathBuf, (Instant, Value)>>> = OnceLock::new(); S.get_or_init(Default::default) }

/// At most this many filter drivers are switched off; a repository that defines more gets no status.
const MAX_FILTERS: usize = 64;

/// git_version() - (major, minor) of the git on PATH, asked once per process; (0, 0) when its
/// answer cannot be read.
fn git_version() -> (u32, u32) {
    static V: OnceLock<(u32, u32)> = OnceLock::new();
    *V.get_or_init(|| {
        let out = Command::new("git").arg("--version").env_clear().env("PATH", std::env::var_os("PATH").unwrap_or_default()).current_dir("/")
            .stdin(Stdio::null()).stderr(Stdio::null()).output().ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        version_of(&out)
    })
}

/// version_of() - "git version 2.39.3 (Apple Git-146)" -> (2, 39); (0, 0) when it is no such line.
fn version_of(line: &str) -> (u32, u32) {
    let v = line.trim().strip_prefix("git version ").unwrap_or("");
    let mut p = v.split(|c: char| !c.is_ascii_digit()).map(|x| x.parse::<u32>().ok());
    match (p.next().flatten(), p.next().flatten()) { (Some(a), Some(b)) => (a, b), _ => (0, 0) }
}

/// lazy_fetch_off() - whether a git of version @v honours GIT_NO_LAZY_FETCH (2.45 and later).
fn lazy_fetch_off(v: (u32, u32)) -> bool { v >= (2, 45) }

/// no_filters() - settings that switch off every filter driver git's config defines for @root
/// (filter.<name>.clean, .smudge and .process empty, .required false), read with `git config
/// --list`, which runs nothing. git status hashes a file whose stat data changed, and that runs
/// its clean filter: the command of a `[filter "x"]` section that the repository's .git/config,
/// or a file it includes, can name. The .gitattributes that assign drivers cannot be switched
/// off from the command line; the commands can.
///
/// A partial clone (extensions.partialclone, or remote.<name>.promisor true) is refused when git
/// is older than 2.45: such a git cannot be kept from fetching (run_git()).
///
/// Return: the (key, value) pairs, or why git status is not run: the config cannot be read,
/// names more than MAX_FILTERS drivers, or is a partial clone for an old git.
fn no_filters(root: &Path) -> Result<Vec<(String, String)>, String> { filters_off(root, git_version()) }
/// filters_off() - no_filters() for a git of version @git.
fn filters_off(root: &Path, git: (u32, u32)) -> Result<Vec<(String, String)>, String> {
    let out = run_git(root, &["config", "--list", "--null"], Duration::from_secs(2)).ok_or("Changes are not shown: git could not read this repository's config.")?;
    let mut names: Vec<&str> = Vec::new();
    for entry in out.split('\0') {
        let (key, val) = entry.split_once('\n').unwrap_or((entry, "true"));
        let partial = key == "extensions.partialclone" || (key.starts_with("remote.") && key.ends_with(".promisor") && !matches!(val.to_ascii_lowercase().as_str(), "false" | "no" | "off" | "0" | ""));
        if partial && !lazy_fetch_off(git) {
            let (a, b) = git;
            return Err(format!("Changes are not shown: this is a partial clone, and git {a}.{b} cannot be kept from fetching what it lacks, which runs programs its .git/config names. git 2.45 or later can."));
        }
        let Some(rest) = key.strip_prefix("filter.") else { continue };
        let Some((name, _)) = rest.rsplit_once('.') else { continue };
        if !names.contains(&name) { names.push(name); }
        if names.len() > MAX_FILTERS { return Err(format!("Changes are not shown: this repository defines more than {MAX_FILTERS} filter drivers.")); }
    }
    Ok(names.iter().flat_map(|n| [("clean", ""), ("smudge", ""), ("process", ""), ("required", "false")].map(|(k, v)| (format!("filter.{n}.{k}"), v.to_string()))).collect())
}

/// git_status() - {branch, head, upstream, ahead, behind, changed, untracked, ok, why, ms} of the
/// checkout at @root; kept 3 seconds. Run only for a checkout status_trust() allows (route()),
/// and even then with GIT_SAFE, no lazy fetch (run_git()), every filter driver off
/// (no_filters()) and submodules not entered (each has a config of its own).
/// `--no-optional-locks`: Margin never takes the index lock from under the reader's own git.
///
/// Note: with filters off, a Git LFS file whose stat data changed is counted as changed. A
/// partial clone that lacks an object status needs gets no status (ok false), rather than a fetch.
pub fn git_status(root: &Path) -> Value {
    if let Some((t, v)) = status_cache().lock().unwrap().get(root) { if t.elapsed() < Duration::from_secs(3) { return v.clone(); } }
    let t0 = Instant::now();
    let (branch0, head0) = head(root);
    let env = no_filters(root);
    let out = env.as_ref().ok().and_then(|env| run_git_with(root, &["status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=all"], env, Duration::from_secs(3)));
    let mut v = json!({ "branch": branch0, "head": head0, "upstream": null, "ahead": 0, "behind": 0, "changed": 0, "untracked": 0, "ok": out.is_some(), "trusted": true });
    match (&env, &out) {
        (Err(why), _) => v["why"] = json!(why),
        (Ok(_), None) => v["why"] = json!("Changes are not shown: git status failed here, or took more than 3 s (a partial clone that lacks an object is not fetched from)."),
        _ => {}
    }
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
    let mut v = json!({ "name": name, "root": root, "role": role, "score": c.score, "why": c.why, "found": c.found.len(), "folder": c.folder, "ask": c.ask, "cited": c.cited, "inside": c.inside,
        "key": c.key.as_ref().map(RemoteKey::id), "repo": c.key.as_ref().map(RemoteKey::slug), "host": c.key.as_ref().map(|k| k.host.clone()), "web": c.key.as_ref().map(RemoteKey::web),
        "remotes": c.remotes.iter().map(|(n, k)| json!({ "name": n, "key": k.id() })).collect::<Vec<_>>(), "branch": branch, "head": head,
        "worktree": root.and_then(git_dirs).map(|(g, c)| g != c).unwrap_or(false) });
    if let (None, Some(k)) = (root, &c.key) {
        let dest = clone_dest(k);
        // gh is not asked for a token here: only the GitHub tab or a clone does (a locked keyring may prompt)
        let known = github::signed_in_known();
        v["dest"] = json!(dest); v["destShown"] = json!(tilde(&dest)); v["command"] = json!(clone_command(k, &dest, known == Some(true)).join(" ").replace(&dest.to_string_lossy().into_owned(), &tilde(&dest)));
        v["ghMaybe"] = json!(known.is_none() && clone_command(k, &dest, true)[0] == "gh");
    }
    v
}

/// How far ahead of the second the first must be to lead (leader()): a repository linked four
/// times (9 points) leads others linked once (6); one linked once among many does not.
pub const LEAD: f64 = 1.5;

/// leader() - the candidate the text is clearly about among those of @cands (best first) that
/// @want: the first, when at most three are wanted, or when it has at least LEAD times the
/// points of the second. A list of many repositories, each linked once, has none.
pub fn leader(cands: &[Value], want: impl Fn(&Value) -> bool) -> Option<&Value> {
    let wanted: Vec<&Value> = cands.iter().filter(|c| want(c)).take(4).collect();
    let pts = |c: &Value| c["score"].as_f64().unwrap_or(0.0);
    let first = wanted.first()?;
    leads(pts(first), wanted.get(1).map(|c| pts(c)), wanted.len()).then_some(*first)
}
/// leads() - leader()'s rule: @n wanted (counted up to 4), the first with @first points, the second with @second.
fn leads(first: f64, second: Option<f64>, n: usize) -> bool { n <= 3 || second.is_none_or(|s| first >= LEAD * s) }

/// connectors() - the connectors the agent's connectors session (connect.rs) may use for @doc_id,
/// and those it must not: connections.json connectors.effective (README 7.11.4), and every other
/// name the last `claude mcp list` gave (<cache>/connectors.json servers[].name). A document whose
/// file has no effective list yet gets it computed as publish() would.
/// Return: (allowed, denied), names as `claude mcp list` prints them.
pub fn connectors(doc_id: &str) -> (Vec<String>, Vec<String>) {
    let conn = stored(doc_id);
    let allow = match conn["connectors"]["effective"].as_array() {
        Some(_) => strs(&conn["connectors"]["effective"]),
        None => strs(&mcp::effective(latest(doc_id).as_deref(), &conn)["on"]),
    };
    let deny = mcp::known().into_iter().filter(|n| !allow.contains(n)).collect();
    (allow, deny)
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
    // The GitHub tab: the primary's GitHub repository, else that of the checkout the document lies
    // in (a scratch workspace chosen by the reader), else the GitHub repository the text clearly cites.
    let on_gh = |c: &Value| c["key"].as_str().is_some_and(|k| k.starts_with("github.com/"));
    let gh_of = |c: &Value| c["remotes"].as_array().and_then(|r| r.iter().find_map(|x| x["key"].as_str().filter(|k| k.starts_with("github.com/")).map(String::from)))
        .or_else(|| c["key"].as_str().filter(|k| k.starts_with("github.com/")).map(String::from));
    let gh = primary.as_ref().and_then(gh_of)
        .or_else(|| cands.iter().find(|c| c["inside"] == true).and_then(gh_of))
        .or_else(|| leader(&cands, |c| c["cited"] == true && c["ask"] != true && on_gh(c)).and_then(|c| c["key"].as_str().map(String::from)));
    // A clone is offered for a repository that is not here only when the text is clearly about it.
    let best_remote = leader(&cands, |c| c["role"] == "remote").cloned();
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
///
/// The destination is made here with create_dir(), which fails if it exists, so it is Margin's
/// own. git writes into a hidden staging directory beside it (stage_of()), which is renamed onto
/// the empty destination at the end: a directory that someone fills meanwhile (the reader running
/// the shown command, say) is never written to or removed. A failure removes the staging
/// directory and the destination only while it is still empty.
fn start_clone(ctx: &Arc<Ctx>, doc: &Doc, key: &str) -> Result<Value, (u16, String)> {
    let res = latest(&doc.id).ok_or((409, "the document was not analysed yet".to_string()))?;
    let k = res.cands.iter().filter(|c| c.root.is_none()).find_map(|c| c.key.clone().filter(|k| k.id() == key)).ok_or((403, "only a repository this document links to, and that is not on this machine, is cloned".to_string()))?;
    let (dest, stage) = {
        let mut running = clones().lock().unwrap();
        if let Some(v) = running.get(key).filter(|v| v["running"] == true) { return Ok(json!({ "started": false, "running": true, "dest": v["dest"] })); }
        let dest = clone_dest(&k);
        if let Some(p) = dest.parent() { mkdirs(p); }
        match fs::create_dir(&dest) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Err((409, format!("{} exists already", tilde(&dest)))),
            Err(e) => return Err((500, format!("{}: {e}", tilde(&dest)))),
        }
        let stage = stage_of(&dest);
        if let Err(e) = fs::create_dir(&stage) { let _ = fs::remove_dir(&dest); return Err((500, format!("{}: {e}", tilde(&stage)))); }
        running.insert(key.to_string(), json!({ "running": true, "dest": dest }));
        running_clones().lock().unwrap().insert(stage.clone(), (None, dest.clone()));
        (dest, stage)
    };
    // The answer goes back at once with the command as it looks now; the thread asks for the token
    // (which may wait for gh) and runs the command it decides on.
    let guess = clone_command(&k, &dest, k.host == "github.com" && github::signed_in_known() == Some(true)).join(" ").replace(&dest.to_string_lossy().into_owned(), &tilde(&dest));
    let (ctx2, doc2, key2, dest2, k2) = (ctx.clone(), doc.clone(), key.to_string(), dest.clone(), k.clone());
    std::thread::spawn(move || {
        let t0 = Instant::now();
        // a clone that did not finish leaves no directory behind: the staging directory is Margin's, and so is the destination while it is empty
        let failed = |error: String| {
            if running_clones().lock().unwrap().remove(&stage).is_some() { unstage(&stage, &dest2); }
            clones().lock().unwrap().remove(&key2);
            ctx2.hub.push(&doc2.id, &json!({ "kind": "connections", "type": "clone_failed", "key": key2, "ms": t0.elapsed().as_millis() as u64, "error": error }));
        };
        let gh_ok = k2.host == "github.com" && github::token().is_ok();
        let argv = clone_command(&k2, &stage, gh_ok);
        let shown = argv.join(" ").replace(&stage.to_string_lossy().into_owned(), &tilde(&dest2));
        let mut cmd = Command::new(&argv[0]);
        {
            use std::os::unix::process::CommandExt;
            // its own process group: at the time limit gh and the git it started are stopped together
            cmd.process_group(0);
        }
        cmd.args(&argv[1..]).current_dir(dest2.parent().unwrap_or(Path::new("/"))).env("GIT_TERMINAL_PROMPT", "0").env("GCM_INTERACTIVE", "never").env("GH_PROMPT_DISABLED", "1")
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = {
            // shutdown() may have come while the token was asked for: then nothing is started
            let mut run = running_clones().lock().unwrap();
            let Some(slot) = run.get_mut(&stage) else { return };
            match cmd.spawn() { Ok(c) => { slot.0 = Some(c.id() as i32); c } Err(e) => { drop(run); return failed(format!("{}: {e}", argv[0])); } }
        };
        ctx2.hub.push(&doc2.id, &json!({ "kind": "connections", "type": "clone", "key": key2, "phase": "Starting", "pct": 0, "ms": 0, "command": shown }));
        // stdout of gh is drained so that it never blocks; git writes its progress to stderr, read
        // line by line (\r or \n) in a thread of its own, so that the time limit holds while it is quiet
        if let Some(mut o) = child.stdout.take() { std::thread::spawn(move || { use std::io::Read; let mut sink = Vec::new(); let _ = o.read_to_end(&mut sink); }); }
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        if let Some(mut e) = child.stderr.take() {
            std::thread::spawn(move || {
                use std::io::Read;
                let (mut buf, mut chunk) = (Vec::<u8>::new(), [0u8; 4096]);
                while let Ok(n) = e.read(&mut chunk) {
                    if n == 0 { break; }
                    buf.extend_from_slice(&chunk[..n]);
                    while let Some(i) = buf.iter().position(|b| *b == b'\r' || *b == b'\n') {
                        let line = String::from_utf8_lossy(&buf[..i]).trim().to_string();
                        buf.drain(..=i);
                        if !line.is_empty() && tx.send(line).is_err() { return; }
                    }
                }
            });
        }
        let mut tail: Vec<String> = Vec::new();
        let (stage_shown, dest_shown) = (stage.to_string_lossy().into_owned(), tilde(&dest2));          // git names the directory it writes to
        let mut last_push = Instant::now() - Duration::from_secs(1);
        let mut on_line = |line: String, tail: &mut Vec<String>| {
            let p = progress_of(&line);
            let line = line.replace(stage_shown.as_str(), &dest_shown);
            if p.is_none() { tail.push(redact_token(&line)); if tail.len() > 8 { tail.remove(0); } }
            if last_push.elapsed() > Duration::from_millis(120) || p.as_ref().is_some_and(|(_, pct)| *pct == 100) {
                last_push = Instant::now();
                let (phase, pct) = p.unwrap_or_else(|| (clip(&redact_token(&line), 80), 0));
                ctx2.hub.push(&doc2.id, &json!({ "kind": "connections", "type": "clone", "key": key2, "phase": phase, "pct": pct, "ms": t0.elapsed().as_millis() as u64 }));
            }
        };
        let ok = loop {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(line) => { on_line(line, &mut tail); continue; }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => std::thread::sleep(Duration::from_millis(20)),
            }
            match child.try_wait() {
                Ok(Some(st)) => { while let Ok(line) = rx.recv_timeout(Duration::from_millis(100)) { on_line(line, &mut tail); } break st.success(); }
                Ok(None) if t0.elapsed() < CLONE_LIMIT => {}
                _ => {
                    unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL); }
                    let _ = child.kill(); let _ = child.wait();
                    tail.push(format!("stopped after {} s", CLONE_LIMIT.as_secs()));
                    break false;
                }
            }
        };
        let ms = t0.elapsed().as_millis() as u64;
        match running_clones().lock().unwrap().get_mut(&stage) { Some(slot) => slot.0 = None, None => return }          // None: shutdown() stopped it and cleared up
        // rename() replaces only an empty directory: a destination that was filled meanwhile stays as it is
        let moved = ok && stage.join(".git").exists() && match fs::rename(&stage, &dest2) {
            Ok(()) => true,
            Err(e) => { tail = vec![format!("{} was filled while Margin cloned, and is left as it is ({e}).", tilde(&dest2))]; false }
        };
        if moved {
            running_clones().lock().unwrap().remove(&stage);
            clones().lock().unwrap().remove(&key2);
            remember(&doc2.dir, &dest2, "clone");
            forget_index();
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
            failed(if tail.is_empty() { "the clone did not finish".to_string() } else { tail.join("\n") });
        }
    });
    Ok(json!({ "started": true, "dest": dest, "destShown": tilde(&dest), "command": guess }))
}

/// How long a clone may take before it is stopped.
const CLONE_LIMIT: Duration = Duration::from_secs(1200);

/// The clones under way, by staging directory: the process group of each (gh and the git it
/// starts; None while the token is asked for) and its destination.
type Running = HashMap<PathBuf, (Option<i32>, PathBuf)>;
fn running_clones() -> &'static Mutex<Running> { static S: OnceLock<Mutex<Running>> = OnceLock::new(); S.get_or_init(Default::default) }

/// stage_of() - the hidden directory beside @dest that a clone is written to:
/// `<parent>/.<name>.margin-clone-<10 hex digits>`.
fn stage_of(dest: &Path) -> PathBuf {
    let name = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    dest.with_file_name(format!(".{name}.margin-clone-{}", random_hex(5)))
}

/// unstage() - remove the staging directory @stage of a clone that did not finish, and its
/// destination @dest if it is still empty (remove_dir() removes nothing else).
fn unstage(stage: &Path, dest: &Path) {
    if stage.file_name().is_some_and(|n| n.to_string_lossy().contains(".margin-clone-")) { let _ = fs::remove_dir_all(stage); }
    let _ = fs::remove_dir(dest);
}

/// shutdown() - stop the clones under way and remove what they had written (server.rs, on
/// SIGINT, SIGTERM, `margin stop` and the idle exit). A clone runs in a process group of its
/// own, which a signal to Margin does not reach.
pub fn shutdown() {
    let all: Vec<(PathBuf, (Option<i32>, PathBuf))> = running_clones().lock().unwrap().drain().collect();
    if all.is_empty() { return; }
    for (_, (g, _)) in &all { if let Some(g) = g { unsafe { libc::kill(-g, libc::SIGKILL); } } }
    std::thread::sleep(Duration::from_millis(100));          // the killed processes are gone before their directory is
    for (stage, (_, dest)) in &all { unstage(stage, dest); }
}

// ------------------------------------------------------------------------------------ routes

fn ok(v: Value) -> Result<Response, Response> { Ok(Response::json(200, &v)) }
fn fail(status: u16, msg: &str) -> Result<Response, Response> { Err(Response::error(status, msg)) }

/// root_of() - the workspace root of a document, if it is a project.
fn root_of(ctx: &Arc<Ctx>, doc: &Doc) -> Option<PathBuf> { let s = ctx.work.space(doc); (s.mode == "project").then(|| s.root.clone()) }

/// route() - connection requests. Return None for a path that is not one.
///
///   GET  /api/doc/:id/connections            codebases, connectors, the GitHub repository
///   GET  /api/doc/:id/connections/status     git status of the workspace's checkout, if status_trust() allows
///   PUT  /api/doc/:id/connections            {extra: {root, on}} | {connector: {name, on}} | {dismiss: key} | {trust: root}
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
            // git status only where status_trust() allows; elsewhere the branch, read from git's files
            ("GET", ["connections", "status"]) => ok(match &root {
                Some(r) if r.join(".git").exists() => match status_trust(r) {
                    Ok(_) => git_status(r),
                    Err(why) => { let (branch, head) = head(r); json!({ "ok": false, "trusted": false, "why": why, "branch": branch, "head": head, "changed": 0, "untracked": 0 }) }
                },
                _ => json!({ "ok": false, "branch": "", "changed": 0 }),
            }),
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
                // the reader asks for the changes of a checkout of this document: git status may run there
                if let Some(t) = q["trust"].as_str() {
                    let known = root.as_deref() == Some(Path::new(t)) || latest(&doc.id).is_some_and(|res| res.cands.iter().any(|c| c.root.as_deref() == Some(Path::new(t)) && !c.folder));
                    if !known || !Path::new(t).join(".git").exists() { return fail(400, "trust must name a checkout of this document"); }
                    trust(Path::new(t), "asked");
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
        // the repository a clone would be offered for: the one the text is clearly about (leader())
        let remote: Vec<&Cand> = r.cands.iter().filter(|c| c.root.is_none()).collect();
        let lead = remote.first().filter(|f| leads(f.score, remote.get(1).map(|c| c.score), remote.len().min(4))).and_then(|c| c.key.clone());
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
            let mark = if c.root.is_some() && c.root == best { "workspace" } else if extra.iter().any(|e| e.root == c.root) { "extra" } else if c.root.is_none() && c.score >= THRESHOLD && c.key == lead { "clone?" } else if c.ask { "choose?" } else { "" };
            if writeln!(out, "  {:>5.1}  {:<9}  {}", c.score, mark, place).is_err() { return Ok(true); }
            for w in &c.why { let _ = writeln!(out, "                    {w}"); }
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests;
