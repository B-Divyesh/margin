//! coach.rs - the workspace as something Claude can open, drive and coach in.
//!
//! Four parts, all on the server side:
//!
//! ```text
//!   a question (POST /ask)                     the reader types code (page: pause, save, failure, Hint)
//!        │ state_line(): one line about the          │ POST /coach
//!        │   workspace goes with every question      ▼
//!        ▼                                      start(): switch, settings file, one at a time, gap, hour
//!   Claude's reply                                   │ passage(): which passage is this code about (local)
//!        │ Guard: <open>, <propose> with a path      │ prompt::build_coach_turn(): at most 3,000 characters
//!        │   outside the workspace are dropped       ▼
//!        ▼                                      claude -p, no tools, small model, 20 s   (claude::once)
//!   events {kind:"claude"}                           │ filter_reply(): none, hint, goto, note; hint cut at 140
//!                                                    ▼
//!                                               events {kind:"coach"}  +  one line in coach.log
//! ```
//!
//! The page decides when a coach turn is worth asking for. This file only guarantees the
//! ceilings: the switch, one process per document, a gap between turns, a number per hour.
//!
//! The last part is the rule for the workspace root of a document that is in no repository
//! (folder_points(), refused(), inherited_root()), called from work::analyse().
use crate::claude::{self, Kill, OnceOpts};
use crate::http::{Request, Response};
use crate::ops::{Event, OpParser};
use crate::prompt::{self, CoachTurn};
use crate::server::Ctx;
use crate::store::{self, Doc};
use crate::util::{clip, config, dirs, home, inside, mkdirs, now_ms, random_hex, read_json, squash, write_atomic};
use crate::work::{self, Space, Work, SCRATCH};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

/// The tags a coach turn may use. Everything else is dropped before the page sees it.
pub const COACH_TAGS: [&str; 4] = ["none", "hint", "goto", "note"];
/// A hint is one line under the code: longer text is cut here.
pub const HINT_CHARS: usize = 140;
/// A note written without being asked is dropped when it is longer than this many words.
const NOTE_WORDS: usize = 60;
const LOG_BYTES: u64 = 1_000_000;
const EVENTS: [&str; 4] = ["pause", "save", "fail", "asked"];
const OUTCOMES: [&str; 3] = ["accepted", "ignored", "dismissed"];

// ------------------------------------------------------------------------------------ workspace root

/// Files that mark a folder as the top of a project.
const MARKERS: &[&str] = &["pyproject.toml", "requirements.txt", "setup.py", "package.json", "Cargo.toml", "go.mod", "Makefile", ".venv"];
const SYSTEM_DIRS: &[&str] = &["usr", "etc", "var", "bin", "sbin", "lib", "lib32", "lib64", "opt", "proc", "sys", "dev", "boot", "run", "srv", "root", "nix", "snap"];

/// shared_tmp() - the directories every program may write into: /tmp, /var/tmp, /dev/shm and $TMPDIR.
fn shared_tmp() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = ["/tmp", "/var/tmp", "/dev/shm"].iter().map(PathBuf::from).collect();
    v.push(std::env::temp_dir());
    let mut v: Vec<PathBuf> = v.into_iter().filter_map(|p| fs::canonicalize(p).ok()).collect();
    v.sort();
    v.dedup();
    v
}

/// refused() - why a folder is never made the workspace root because a text names files in it.
/// @dir: the candidate folder.
///
/// Refused are: `/`, the home directory and everything above it; a shared temporary directory
/// and the folders directly inside it (two levels down is somebody's own folder: the tests keep
/// their fixtures there); system directories; a folder that another user owns. A repository is
/// not asked: it is found by its `.git`, not by a text match.
///
/// Return: the reason, or "" if the folder may be a root.
pub fn refused(dir: &Path) -> &'static str {
    refused_for(dir, &home())
}

/// refused_for() - refused() for a reader whose home directory is @home.
fn refused_for(dir: &Path, home: &Path) -> &'static str {
    let Ok(d) = fs::canonicalize(dir) else { return "it cannot be read" };
    let home = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    if d.parent().is_none() || home.starts_with(&d) { return "it is the home directory or above it"; }
    let tmp = shared_tmp();
    if tmp.iter().any(|t| d == *t || d.parent() == Some(t.as_path())) { return "it is a shared temporary directory"; }
    let top = d.components().nth(1).map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
    if SYSTEM_DIRS.contains(&top.as_str()) && !d.starts_with(&home) && !tmp.iter().any(|t| d.starts_with(t)) { return "it is a system directory"; }
    match fs::metadata(&d) {
        Ok(m) if m.uid() == unsafe { libc::getuid() } => "",
        Ok(_) => "another user owns it",
        Err(_) => "it cannot be read",
    }
}

/// times_named() - how often @text names the file @path, by the rule of work::path_refs().
fn times_named(text: &str, path: &str) -> usize {
    text.split_whitespace().filter(|w| w.contains(path)).map(|w| work::path_refs(w).iter().filter(|(p, _)| p == path).count()).sum()
}

/// folder_points() - judge a folder that is no repository as the workspace root of a document.
/// @root:     the folder: the document's directory or one of the two above it.
/// @doc_dir:  the document's directory.
/// @refs:     the file paths the text names (work::path_refs()).
/// @text:     the document's text.
/// @found:    the named files that exist at @root/path, as {path, line}; files found beside the
///            document are added to it, with their path from @root.
///
/// The folder qualifies with two named code files at @root/path, or with one that the text
/// names three times or more. A named code file that lies beside the document counts for every
/// folder above the document's directory, so that the folder which holds everything beats the
/// document's own. The caller gives 2 points per entry of @found.
///
/// Return: None if the folder does not qualify; else (extra points: 1 for a marker file such as
/// pyproject.toml or Makefile, the reasons to show).
pub fn folder_points(root: &Path, doc_dir: &Path, refs: &[(String, u32)], text: &str, found: &mut Vec<Value>) -> Option<(f64, Vec<String>)> {
    let code: Vec<&str> = found.iter().filter_map(|f| f["path"].as_str()).filter(|p| work::is_code(p)).collect();
    let mut why = Vec::new();
    match code.as_slice() {
        [] => return None,
        [one] => { let n = times_named(text, one); if n < 3 { return None; } why.push(format!("the text names {one} {n} times")); }
        _ => {}
    }
    if root != doc_dir {
        if let Ok(rel) = doc_dir.strip_prefix(root) {
            let mut beside = 0;
            for (p, line) in refs {
                if found.len() >= 10 { break; }
                if !work::is_code(p) || root.join(p).is_file() || !doc_dir.join(p).is_file() { continue; }
                found.push(json!({ "path": rel.join(p), "line": line }));
                beside += 1;
            }
            if beside > 0 { why.push(format!("{beside} more named file{} lie{} beside the document", if beside == 1 { "" } else { "s" }, if beside == 1 { "s" } else { "" })); }
        }
    }
    let marker = MARKERS.iter().find(|m| root.join(m).exists());
    if let Some(m) = marker { why.push(format!("it holds {m}")); }
    Some((if marker.is_some() { 1.0 } else { 0.0 }, why))
}

fn roots_file() -> PathBuf { dirs().data.join("roots.json") }
fn roots_lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(Default::default)
}

/// remember_root() - note that the documents of @dir work in @root.
///
/// Kept in <data>/roots.json as {directory: {root, t}}, at most 400 directories. Only a root
/// that holds the directory is remembered: a project found elsewhere (through projectRoots)
/// says nothing about the other documents of the directory.
pub fn remember_root(dir: &Path, root: &Path) {
    if !dir.starts_with(root) { return; }
    let _g = roots_lock().lock().unwrap();
    let mut all = match read_json(&roots_file()) { Some(Value::Object(m)) => m, _ => Map::new() };
    let key = dir.to_string_lossy().into_owned();
    if all.get(&key).is_some_and(|e| e["root"].as_str() == root.to_str()) { return; }
    all.insert(key, json!({ "root": root, "t": now_ms() }));
    if all.len() > 400 {
        let mut by_age: Vec<(u64, String)> = all.iter().map(|(k, v)| (v["t"].as_u64().unwrap_or(0), k.clone())).collect();
        by_age.sort();
        for (_, k) in by_age.iter().take(all.len() - 400) { all.remove(k); }
    }
    let _ = write_atomic(&roots_file(), Value::Object(all).to_string().as_bytes());
}

/// folder_candidates() - the document's directory and the two above it, without the refused ones.
fn folder_candidates(doc_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut up = Some(doc_dir);
    for _ in 0..3 {
        let Some(p) = up else { break };
        if refused(p).is_empty() { out.push(p.to_path_buf()); }
        up = p.parent();
    }
    out
}

/// names_code() - true if @raw holds what may be the name of a source file: a dot, the extension
/// of one, and no letter or digit after it. One pass over the dots, before a document is parsed.
fn names_code(raw: &str) -> bool {
    raw.match_indices('.').any(|(i, _)| {
        let n = raw.as_bytes()[i + 1..].iter().take(6).take_while(|b| b.is_ascii_alphanumeric()).count();
        (1..=5).contains(&n) && work::is_code(&raw[i..i + 1 + n])
    })
}

/// code_refs() - the source files a text names: work::path_refs() for the words that hold a dot
/// and the extension of a source file. Same result for those files, without splitting the whole
/// text into words; used for the documents beside the one that is opened.
fn code_refs(text: &str) -> Vec<(String, u32)> {
    let delim = |c: char| c.is_whitespace() || "()[]{}<>\"'`,;|".contains(c);
    let mut out: Vec<(String, u32)> = Vec::new();
    let mut words: HashSet<&str> = HashSet::new();                       // a lesson names the same file many times
    let mut done = 0;                                                    // end of the last word looked at
    for (i, _) in text.match_indices('.') {
        if i < done { continue; }
        let n = text.as_bytes()[i + 1..].iter().take(6).take_while(|b| b.is_ascii_alphanumeric()).count();
        if !(1..=5).contains(&n) || !work::is_code(&text[i..i + 1 + n]) { continue; }
        let a = text[..i].rfind(delim).map(|k| k + text[k..].chars().next().map_or(1, char::len_utf8)).unwrap_or(0);
        let b = text[i..].find(delim).map(|k| i + k).unwrap_or(text.len());
        done = b;
        if !words.insert(&text[a..b]) { continue; }
        for r in work::path_refs(&text[a..b]) { if work::is_code(&r.0) && !out.iter().any(|o| o.0 == r.0) { out.push(r); } }
        if out.len() >= 200 { break; }
    }
    out
}

/// searched() - directories whose documents were searched for a root without a result:
/// directory -> (when it last changed, when it was searched).
fn searched() -> &'static Mutex<HashMap<PathBuf, (u64, Instant)>> {
    static S: OnceLock<Mutex<HashMap<PathBuf, (u64, Instant)>>> = OnceLock::new();
    S.get_or_init(Default::default)
}

/// inherited_root() - the root of a document that names no project of its own.
///
/// First the root remembered for the document's directory, if it still exists, still holds the
/// directory and is not refused. Else the folder that another document of the same directory
/// qualifies for under folder_points(): at most 20 siblings (.html, .htm, .md, .markdown, .txt)
/// of at most 400 kB each are read. A sibling that names no source file is not parsed. A search
/// without a result is not repeated for ten minutes while the directory holds the same files:
/// opening the documents of a large folder one after the other pays for it once.
///
/// Return: (root, the reason to show).
pub fn inherited_root(doc: &Doc) -> Option<(PathBuf, String)> {
    let remembered = { let _g = roots_lock().lock().unwrap(); read_json(&roots_file()).and_then(|m| m[doc.dir.to_string_lossy().as_ref()]["root"].as_str().map(PathBuf::from)) };
    if let Some(root) = remembered {
        if root.is_dir() && doc.dir.starts_with(&root) && (root.join(".git").exists() || refused(&root).is_empty()) { return Some((root, "other documents of this directory work in this folder".to_string())); }
    }
    let cands = folder_candidates(&doc.dir);
    if cands.is_empty() { return None; }
    let stamp = dir_stamp(&doc.dir);
    if searched().lock().unwrap().get(&doc.dir).is_some_and(|(s, t)| *s == stamp && t.elapsed() < Duration::from_secs(600)) { return None; }
    let mut names: Vec<String> = fs::read_dir(&doc.dir).ok()?.flatten().take(2000).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    let mut read = 0;
    for name in names.iter().take(200) {
        let low = name.to_ascii_lowercase();
        let html = low.ends_with(".html") || low.ends_with(".htm");
        if *name == doc.name || !(html || low.ends_with(".md") || low.ends_with(".markdown") || low.ends_with(".txt")) { continue; }
        let path = doc.dir.join(name);
        if !fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= 400_000) { continue; }
        if read >= 20 { break; }
        read += 1;
        let Ok(bytes) = fs::read(&path) else { continue };
        let src = String::from_utf8_lossy(&bytes);
        if !names_code(&src) { continue; }
        let text: String = if html { store::strip_html(&src) } else { src.into_owned() };
        let refs = code_refs(&text);
        if refs.is_empty() { continue; }
        let mut best: Option<(f64, &PathBuf)> = None;
        for root in &cands {
            let mut found: Vec<Value> = refs.iter().filter(|(p, _)| root.join(p).is_file()).take(10).map(|(p, l)| json!({ "path": p, "line": l })).collect();
            let Some((extra, _)) = folder_points(root, &doc.dir, &refs, &text, &mut found) else { continue };
            let pts = extra + 2.0 * found.len() as f64;
            if best.is_none_or(|b| pts > b.0) { best = Some((pts, root)); }
        }
        if let Some((_, root)) = best { return Some((root.clone(), format!("{name}, in the same directory, names files in this folder"))); }
    }
    let mut seen = searched().lock().unwrap();
    if seen.len() > 200 { seen.clear(); }
    seen.insert(doc.dir.clone(), (stamp, Instant::now()));
    None
}

// ------------------------------------------------------------------------------------ paths

/// path_ok() - true if @p names a place inside the workspace of a document.
/// @p: a path relative to the root, or "@scratch/NAME" for the scratch directory.
///
/// The rule of the file routes of work.rs, with two differences. A file that does not exist yet
/// is allowed when the directory it would be made in lies inside: a proposal may be a new file.
/// A path that starts with "/" is refused: the file routes read it as relative to the root, but
/// Claude, writing "/etc/passwd", means that file.
pub fn path_ok(root: &Path, doc_id: &str, p: &str) -> bool {
    let (base, rel) = match p.strip_prefix(SCRATCH) { Some(r) => (work::scratch_dir(doc_id), r), None => (root.to_path_buf(), p) };
    if rel.is_empty() || p.contains('\0') || Path::new(rel).components().any(|c| !matches!(c, Component::Normal(_) | Component::CurDir)) { return false; }
    let path = base.join(rel);
    // the nearest directory that exists decides: a symbolic link out of the workspace is caught there
    let mut at: &Path = &path;
    loop {
        if at.exists() { return inside(&base, at); }
        match at.parent() { Some(up) if up.starts_with(&base) => at = up, _ => return false }
    }
}

/// Guard - drops the ops of a direct reply that name a file outside the workspace.
///
/// Claude writes `<open file="…"/>` and `<propose file="…">`; the page would open or create
/// that file. An op whose path leaves the root (or the scratch directory) never reaches the
/// page: its start is replaced by {type:"dropped"}, its other events are swallowed, and the
/// rest of the reply goes on.
pub struct Guard {
    root: PathBuf,
    doc: String,
    dropped: HashSet<String>,
}

impl Guard {
    pub fn new(work: &Work, doc: &Doc) -> Self {
        Guard { root: work.space(doc).root.clone(), doc: doc.id.clone(), dropped: HashSet::new() }
    }

    /// check() - pass one event of a direct reply.
    ///
    /// Return: the event to send, or None for an event of a dropped op.
    pub fn check(&mut self, ev: Value) -> Option<Value> {
        let id = ev["id"].as_str().unwrap_or("");
        if ev["type"] == "start" && matches!(ev["tag"].as_str(), Some("open" | "propose")) {
            if let Some(file) = ev["attrs"]["file"].as_str().filter(|f| !path_ok(&self.root, &self.doc, f)) {
                eprintln!("margin: dropped <{}> from a reply: \"{}\" is outside the workspace", ev["tag"].as_str().unwrap_or(""), clip(file, 120));
                self.dropped.insert(id.to_string());
                return Some(json!({ "type": "dropped", "id": id, "tag": ev["tag"], "why": "outside the workspace" }));
            }
        }
        if !id.is_empty() && self.dropped.contains(id) { return None; }
        Some(ev)
    }
}

// ------------------------------------------------------------------------------------ what Claude is told with every question

/// state_line() - one line about the workspace: root, pane, tab, file, up to 40 file names.
/// @q: the ask body. q.pane = {open, tab, file} when the page says; else q.work (sent only with
///     the pane open) tells whether the pane is open and which file it shows.
///
/// It goes with every question, also with the pane closed, so that Claude can open the pane, a
/// tab or a file by name. No file is read and no index is built for it.
pub fn state_line(work: &Work, doc: &Doc, q: &Value) -> String {
    let s = work.space(doc);
    let esc = |v: &str| clip(v, 300).replace('"', "'");
    let kind = if s.mode != "project" { "scratch" } else if s.analysis["project"]["git"] == true { "repository" } else { "folder" };
    let open = q["pane"]["open"].as_bool().unwrap_or(!q["work"].is_null());
    let mut out = format!("<workspace-state root=\"{}\" kind=\"{kind}\" pane=\"{}\"", esc(&s.root.to_string_lossy()), if open { "open" } else { "closed" });
    if let Some(tab) = q["pane"]["tab"].as_str().filter(|t| ["code", "term", "sys"].contains(t)) { out.push_str(&format!(" tab=\"{tab}\"")); }
    if let Some(f) = q["pane"]["file"].as_str().or(q["work"]["file"].as_str()).filter(|f| !f.is_empty()) { out.push_str(&format!(" file=\"{}\"", esc(f))); }
    let (names, more) = file_names(work, &s, &doc.id, 40);
    out.push_str(&format!(" files=\"{names}\""));
    if more > 0 { out.push_str(&format!(" more=\"{more}\"")); }
    let scratch = work::scratch_dir(&doc.id);                                 // once it exists Claude may read it (Ctx::session_for())
    if s.root != scratch && scratch.is_dir() { out.push_str(&format!(" scratch=\"{}\"", esc(&scratch.to_string_lossy()))); }
    out.push_str("/>");
    out
}

/// Names - the file names last listed for a document, and what they were listed from.
struct Names {
    /// The index they came from. Held here so that "the same index" can be told by address.
    index: Option<Arc<work::Index>>,
    /// Without an index: when the root directory last changed, in ns; u64::MAX for "list again".
    changed: u64,
    text: String,
    more: usize,
}

/// dir_stamp() - when a directory last changed, in ns since 1970; 0 if it cannot be read.
fn dir_stamp(dir: &Path) -> u64 {
    fs::metadata(dir).ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos() as u64).unwrap_or(0)
}

/// file_names() - up to @max file names of a workspace: the files the document names first, then
/// source files, then the rest; the scratch file last. Names with a space or a quote are left out.
///
/// The listing is kept per document and made again only when the index was rebuilt or, without
/// an index, when the root directory changed: a question then costs one stat() call.
///
/// Return: (names joined by spaces, how many more the listing holds).
fn file_names(work: &Work, s: &Space, doc_id: &str, max: usize) -> (String, usize) {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<Names>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let index = if s.mode == "project" { work.listed(&s.root) } else { None };
    let changed = if index.is_none() { dir_stamp(&s.root) } else { 0 };
    if let Some(n) = cache.lock().unwrap().get(doc_id) {
        let same = match (&n.index, &index) { (Some(a), Some(b)) => Arc::ptr_eq(a, b), (None, None) => n.changed == changed, _ => false };
        if same { return (n.text.clone(), n.more); }
    }
    let scratch = s.analysis["scratch"].as_str().unwrap_or("").to_string();
    let plain = |n: &str| !n.is_empty() && n.len() <= 120 && !n.contains([' ', '"', '\'', '<', '>']);
    let mut all: Vec<String> = Vec::new();
    all.extend(s.analysis["refs"].as_array().into_iter().flatten().filter_map(|r| r["path"].as_str().map(String::from)));
    let listed: Vec<String> = match &index {
        Some(ix) => ix.files.clone(),
        // no index yet: the files directly in the root, which is all a folder of lesson files has
        None => { let mut v: Vec<String> = fs::read_dir(&s.root).map(|rd| rd.flatten().take(2000).filter(|e| e.file_type().is_ok_and(|t| t.is_file())).map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| !n.starts_with('.') && work::is_listed(n)).collect()).unwrap_or_default(); v.sort(); v }
    };
    all.extend(listed.iter().filter(|f| work::is_code(f)).cloned());
    all.extend(listed.iter().filter(|f| !work::is_code(f)).cloned());
    let mut seen = HashSet::new();
    all.retain(|n| plain(n) && *n != scratch && seen.insert(n.clone()));
    let keep = max.saturating_sub(if plain(&scratch) { 1 } else { 0 });
    let more = all.len().saturating_sub(keep);
    all.truncate(keep);
    if plain(&scratch) { all.push(scratch); }
    let text = all.join(" ");
    // A directory that changed a moment ago may change again within the same clock tick, unseen
    // by its time stamp: such a listing is not kept.
    let now = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
    let changed = if index.is_none() && now.saturating_sub(changed) < 50_000_000 { u64::MAX } else { changed };
    let mut c = cache.lock().unwrap();
    if c.len() > 40 { c.clear(); }
    c.insert(doc_id.to_string(), Arc::new(Names { index, changed, text: text.clone(), more }));
    (text, more)
}

// ------------------------------------------------------------------------------------ passage lookup

/// Block - one line of blocks.txt.
pub struct Block {
    pub id: String,
    pub tag: String,
    pub section: String,
    pub text: String,
}

/// blocks_of() - the document's blocks as the page sent them, parsed once per version of blocks.txt.
pub fn blocks_of(doc_id: &str) -> Arc<Vec<Block>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (u64, u64, Arc<Vec<Block>>)>>> = OnceLock::new();
    let file = store::doc_dir(doc_id).join("blocks.txt");
    let stamp = fs::metadata(&file).map(|m| (m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos() as u64).unwrap_or(0), m.len())).unwrap_or((0, 0));
    let cache = CACHE.get_or_init(Default::default);
    if let Some((t, n, b)) = cache.lock().unwrap().get(doc_id) { if (*t, *n) == stamp { return b.clone(); } }
    let mut out = Vec::new();
    let mut section = String::new();
    for l in fs::read_to_string(&file).unwrap_or_default().lines() {
        if let Some(s) = l.strip_prefix("## ") { section = s.to_string(); continue; }
        let Some(rest) = l.strip_prefix('[') else { continue };
        let Some((id, rest)) = rest.split_once("] (") else { continue };
        let Some((tag, text)) = rest.split_once(") ") else { continue };
        out.push(Block { id: id.to_string(), tag: tag.to_string(), section: section.clone(), text: text.to_string() });
    }
    let out = Arc::new(out);
    let mut c = cache.lock().unwrap();
    if c.len() > 40 { c.clear(); }
    c.insert(doc_id.to_string(), (stamp.0, stamp.1, out.clone()));
    out
}

/// Passage - the passage of the document that a place in the code belongs to.
pub struct Passage {
    pub block: String,
    pub section: String,
    /// How it was found, in words the reader can check.
    pub how: String,
    /// Which step found it: 1 the code is in the document, 2 a passage names the definition,
    /// 3 Claude's map links the lines, 4 a passage names the file.
    pub step: u8,
    /// Text for the coach: the passage, or for a code block the prose before it.
    pub text: String,
    /// Other passages the same step found, at most 3.
    pub others: Vec<String>,
}

/// holds_line() - true if the code block text @hay holds the line @needle, bounded by spaces.
/// Both have their white space squeezed: blocks.txt keeps a code block as one line of text.
fn holds_line(hay: &str, needle: &str) -> bool {
    hay.match_indices(needle).any(|(i, _)| (i == 0 || hay.as_bytes()[i - 1] == b' ') && (i + needle.len() == hay.len() || hay.as_bytes()[i + needle.len()] == b' '))
}

/// writes_name() - how often @text writes @name the way code is written in prose: `name(`, or
/// a snake_case or camelCase word. The rule of work::links_for(), turned round.
fn writes_name(text: &str, name: &str) -> usize {
    if name.len() < 4 { return 0; }
    let codey = name.contains('_') || name.chars().zip(name.chars().skip(1)).any(|(a, b)| a.is_lowercase() && b.is_uppercase());
    let word = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || c == '_');
    text.match_indices(name).filter(|(i, _)| {
        let (before, after) = (text[..*i].chars().next_back(), text[i + name.len()..].chars().next());
        !word(before) && !word(after) && (codey || after == Some('('))
    }).count()
}

/// passage() - find the passage that the code under the caret belongs to. Local: no Claude call.
/// @file:   path of the file in the editor, relative to the root.
/// @caret:  line of the caret, 1-based.
/// @from:   line number of lines[0].
/// @lines:  lines of the editor's text around the caret (the text may be unsaved).
///
/// The first step that finds one:
///   1. the caret line, or one of the two lines on each side of it, is in the code of exactly
///      one code block of the document (lines of 8 characters or more; with several blocks the
///      lines vote, the caret line twice);
///   2. the caret lies in a definition whose name a passage writes like code;
///   3. the map Claude made (work.rs map()) links a passage to these lines;
///   4. a passage names the file.
pub fn passage(doc_id: &str, s: &Space, file: &str, caret: usize, from: usize, lines: &[&str]) -> Option<Passage> {
    let blocks = blocks_of(doc_id);
    if blocks.is_empty() { return None; }
    let found = |i: usize, how: String, step: u8, others: Vec<String>| {
        let b = &blocks[i];
        // for a code block the coach already has the code: the prose just before it says more
        let text = if b.tag == "code" { match (0..i).rev().take(3).map(|k| &blocks[k]).find(|p| p.tag != "code" && p.section == b.section) { Some(p) => format!("{} [the code block follows]", p.text), None => b.text.clone() } } else { b.text.clone() };
        Some(Passage { block: b.id.clone(), section: b.section.clone(), how, step, text, others })
    };
    let line_at = |n: usize| (n >= from && n < from + lines.len()).then(|| squash(lines[n - from]));

    // 1. the code is in the document
    let mut votes: HashMap<usize, usize> = HashMap::new();
    let mut own: Vec<usize> = Vec::new();
    for n in caret.saturating_sub(2)..=caret + 2 {
        let Some(l) = line_at(n).filter(|l| l.chars().count() >= 8) else { continue };
        for (i, b) in blocks.iter().enumerate() {
            if b.tag != "code" || !holds_line(&b.text, &l) { continue; }
            *votes.entry(i).or_default() += if n == caret { 2 } else { 1 };
            if n == caret { own.push(i); }
        }
    }
    if !votes.is_empty() {
        let top = *votes.values().max().unwrap();
        let mut best: Vec<usize> = votes.iter().filter(|(_, v)| **v == top).map(|(i, _)| *i).collect();
        best.sort();
        if best.len() == 1 {
            let how = if own == [best[0]] { "this line is in the passage's code" } else if own.contains(&best[0]) { "this line and the lines around it are in the passage's code" } else { "the lines around this one are in the passage's code" };
            return found(best[0], how.to_string(), 1, Vec::new());
        }
    }

    // 2. a passage names the definition the caret is in
    let mut defs = work::definitions_around(lines, from, caret);
    if defs.is_empty() && from > 1 && path_ok(&s.root, doc_id, file) {
        // the window does not reach the start of the definition: look in the file on disk
        let base = match file.strip_prefix(SCRATCH) { Some(r) => work::scratch_dir(doc_id).join(r), None => s.root.join(file) };
        if let Ok(src) = fs::read_to_string(&base) {
            let all: Vec<&str> = src.lines().collect();
            // only when the disk agrees with the editor about the caret line
            if all.get(caret.wrapping_sub(1)).map(|l| squash(l)) == line_at(caret) { defs = work::definitions_around(&all, 1, caret); }
        }
    }
    for (name, _, _) in &defs {
        let mut hits: Vec<(usize, usize)> = blocks.iter().enumerate().filter(|(_, b)| b.tag != "code").map(|(i, b)| (writes_name(&b.text, name), i)).filter(|h| h.0 > 0).collect();
        if hits.is_empty() { continue; }
        hits.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        let others = hits.iter().skip(1).take(3).map(|h| blocks[h.1].id.clone()).collect();
        return found(hits[0].1, format!("names {name}()"), 2, others);
    }

    // 3. a link from Claude's map
    if s.mode == "project" {
        let links: Vec<Value> = work::map_links(doc_id, &s.root).into_iter().filter(|l| l["file"] == file && l["start"].as_u64().is_some_and(|a| a as usize <= caret) && l["end"].as_u64().is_some_and(|b| b as usize >= caret)).collect();
        for l in &links {
            if let Some(i) = blocks.iter().position(|b| l["block"] == b.id.as_str()) {
                let why = l["why"].as_str().filter(|w| !w.is_empty()).map(|w| format!("linked to these lines: {}", clip(w, 60))).unwrap_or_else(|| "linked to these lines".into());
                return found(i, why, 3, Vec::new());
            }
        }
    }

    // 4. a passage names the file
    let base = file.rsplit('/').next().unwrap_or(file);
    let hits: Vec<usize> = blocks.iter().enumerate().filter(|(_, b)| b.text.contains(base) && work::path_refs(&b.text).iter().any(|(p, _)| p == file || p == base || file.ends_with(&format!("/{p}")))).map(|(i, _)| i).collect();
    if let Some(&first) = hits.first() {
        return found(first, format!("names {base}"), 4, hits.iter().skip(1).take(3).map(|i| blocks[*i].id.clone()).collect());
    }
    None
}

/// outline() - up to @max headings nearest the block @near (or the first ones), as (id, title).
fn outline(blocks: &[Block], near: &str, max: usize) -> Vec<(String, String)> {
    let heads: Vec<(usize, &Block)> = blocks.iter().enumerate().filter(|(_, b)| matches!(b.tag.as_str(), "h1" | "h2" | "h3")).collect();
    let at = blocks.iter().position(|b| b.id == near).unwrap_or(0);
    let mut pick: Vec<(usize, usize, &Block)> = heads.iter().map(|(i, b)| (i.abs_diff(at), *i, *b)).collect();
    pick.sort_by_key(|p| p.0);
    pick.truncate(max);
    pick.sort_by_key(|p| p.1);
    pick.into_iter().map(|(_, _, b)| (b.id.clone(), b.text.clone())).collect()
}

fn num(v: &Value) -> Option<usize> {
    v.as_u64().map(|n| n as usize).or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
}
fn caret_of(file: &Value) -> usize {
    num(&file["caret"]["line"]).or_else(|| num(&file["caret"])).unwrap_or(0)
}

/// passage_route() - POST /api/doc/:id/work/passage.
/// Body: {file, caret: line, from, lines: [text]}. Return: {passage: {block, section, how, step, others} | null}.
pub fn passage_route(doc: &Doc, s: &Space, q: &Value) -> Result<Response, Response> {
    let Some(file) = q["file"].as_str().filter(|f| !f.is_empty()) else { return Err(Response::error(400, "file required")) };
    let caret = num(&q["caret"]["line"]).or_else(|| num(&q["caret"])).unwrap_or(0);
    if caret == 0 { return Err(Response::error(400, "caret line required")); }
    let lines: Vec<&str> = q["lines"].as_array().map(|a| a.iter().take(400).map(|l| l.as_str().unwrap_or("")).collect()).unwrap_or_default();
    let from = num(&q["from"]).unwrap_or(1).max(1);
    let p = passage(&doc.id, s, file, caret, from, &lines);
    Ok(Response::json(200, &json!({ "passage": p.map(|p| json!({ "block": p.block, "section": p.section, "how": p.how, "step": p.step, "others": p.others })) })))
}

// ------------------------------------------------------------------------------------ the reply of a coach turn

/// Kept - an op of a coach reply that goes to the page.
#[derive(Debug, PartialEq)]
pub struct Kept {
    pub tag: &'static str,
    pub attrs: Vec<(String, String)>,
    pub content: String,
    /// The hint was longer than HINT_CHARS and was cut.
    pub cut: bool,
}

/// Filtered - a coach reply after the server's checks.
#[derive(Debug, Default, PartialEq)]
pub struct Filtered {
    pub ops: Vec<Kept>,
    /// (tag, why) of every op that was dropped.
    pub dropped: Vec<(String, String)>,
    /// The reply said <none/> and nothing else was kept.
    pub none: bool,
    /// The `why` of <none why="…"/>.
    pub why: String,
    /// Text outside every tag. Never shown.
    pub stray: String,
}

/// Limits - what filter_reply() checks a reply against.
pub struct Limits<'a> {
    /// The file in the editor and the caret line: defaults of a hint.
    pub file: &'a str,
    pub caret: usize,
    /// Number of lines of the file, if known.
    pub lines: Option<usize>,
    /// True for a block id of the document.
    pub block: &'a dyn Fn(&str) -> bool,
    /// True for a path inside the workspace.
    pub path: &'a dyn Fn(&str) -> bool,
}

/// plain() - text without tags, white space squeezed. A tag that ends a line or a paragraph leaves a space.
fn plain(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('<') {
        out.push_str(&rest[..i]);
        let Some(j) = rest[i..].find('>') else { rest = ""; break };
        let name: String = rest[i + 1..i + j].trim_start_matches('/').chars().take_while(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
        if matches!(name.as_str(), "br" | "p" | "li" | "div" | "pre" | "ul" | "ol") { out.push(' '); }
        rest = &rest[i + j + 1..];
    }
    out.push_str(rest);
    squash(&out.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&amp;", "&"))
}

/// filter_reply() - what of a coach reply reaches the page.
///
/// The reply is parsed whole. Kept: the first <hint> (plain text, cut at 140 characters; file
/// and line default to the caret; an unknown block or a path outside the workspace loses the
/// attribute), the first <goto> to a block of the document, the first <note> after a block of
/// the document of at most 60 words. Everything else is dropped with a reason: tags outside the
/// coach set, a second hint, an unknown block, an empty or cut-off op.
pub fn filter_reply(reply: &str, lim: &Limits) -> Filtered {
    let mut ends = Vec::new();
    let mut p = OpParser::new();
    p.feed(reply, &mut |e| if let Event::End { tag, attrs, content, truncated, .. } = e { ends.push((tag, attrs, content, truncated)); });
    let stray = p.end(&mut |e| if let Event::End { tag, attrs, content, truncated, .. } = e { ends.push((tag, attrs, content, truncated)); });
    let mut out = Filtered { stray, ..Default::default() };
    let mut said_none = false;
    for (tag, attrs, content, truncated) in ends {
        let get = |k: &str| attrs.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str()).unwrap_or("");
        let mut drop = |why: &str| out.dropped.push((tag.to_string(), why.to_string()));
        if !COACH_TAGS.contains(&tag) { drop("not a coach tag"); continue; }
        if out.ops.iter().any(|o| o.tag == tag) { drop("one a turn"); continue; }
        match tag {
            "none" => { said_none = true; out.why = clip(get("why"), 200); }
            "hint" => {
                let text = plain(&content);
                if text.is_empty() { drop("empty"); continue; }
                let cut = text.chars().count() > HINT_CHARS;
                let text = if cut { format!("{}…", text.chars().take(HINT_CHARS - 1).collect::<String>().trim_end()) } else { text };
                let mut a: Vec<(String, String)> = Vec::new();
                let file = if get("file").is_empty() { lim.file } else { get("file") };
                if (lim.path)(file) {
                    a.push(("file".into(), file.to_string()));
                    let line = get("line").trim().parse::<usize>().ok().filter(|n| *n >= 1 && (file != lim.file || lim.lines.is_none_or(|max| *n <= max)));
                    if let Some(n) = line.or((file == lim.file && lim.caret > 0).then_some(lim.caret)) { a.push(("line".into(), n.to_string())); }
                }
                a.push(("level".into(), if get("level").trim() == "2" { "2" } else { "1" }.to_string()));
                if !get("block").is_empty() && (lim.block)(get("block")) { a.push(("block".into(), get("block").to_string())); }
                out.ops.push(Kept { tag: "hint", attrs: a, content: text, cut });
            }
            "goto" => {
                if !(lim.block)(get("block")) { drop("unknown block"); continue; }
                let mut a = vec![("block".to_string(), get("block").to_string())];
                if !get("phrase").is_empty() { a.push(("phrase".into(), clip(get("phrase"), 200))); }
                out.ops.push(Kept { tag: "goto", attrs: a, content: String::new(), cut: false });
            }
            _ => {
                if truncated { drop("cut off"); continue; }
                if !(lim.block)(get("after")) { drop("unknown block"); continue; }
                let words = plain(&content).split_whitespace().count();
                if words == 0 { drop("empty"); continue; }
                if words > NOTE_WORDS { drop("longer than 60 words"); continue; }
                out.ops.push(Kept { tag: "note", attrs: vec![("after".to_string(), get("after").to_string())], content: content.trim().to_string(), cut: false });
            }
        }
    }
    out.none = said_none && out.ops.is_empty();
    out
}

// ------------------------------------------------------------------------------------ ceilings and state

/// Cfg - the `coach` section of the configuration.
#[derive(Clone, Debug)]
pub struct Cfg {
    pub enabled: bool,
    pub model: String,
    pub max_per_hour: usize,
    pub min_gap: Duration,
    pub timeout: Duration,
}

impl Cfg {
    pub fn load() -> Self {
        let c = &config()["coach"];
        let model = c["model"].as_str().unwrap_or("haiku");
        let ok = model.len() <= 60 && model.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'[' | b']'));
        Cfg {
            enabled: c["enabled"] != false,
            model: if ok { model.to_string() } else { "haiku".into() },
            max_per_hour: c["maxPerHour"].as_u64().unwrap_or(20).min(600) as usize,
            min_gap: Duration::from_millis((c["minGapSeconds"].as_f64().unwrap_or(15.0).clamp(0.0, 3600.0) * 1000.0) as u64),
            timeout: Duration::from_millis((c["timeoutSeconds"].as_f64().unwrap_or(20.0).clamp(1.0, 120.0) * 1000.0) as u64),
        }
    }
}

struct Run {
    turn: String,
    kill: Kill,
    /// Why the turn was stopped, once it was.
    stopped: Option<&'static str>,
}

#[derive(Default)]
struct DocState {
    run: Option<Run>,
    /// Start of the last coach turn of this document.
    last: Option<Instant>,
    /// The hints sent, newest first: {id, t, line, level, text, outcome}.
    hints: Vec<Value>,
}

#[derive(Default)]
struct State {
    docs: HashMap<String, DocState>,
    /// Starts of the turns nobody asked for, all documents, within the last hour.
    starts: Vec<Instant>,
}

fn state() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(Default::default)
}

/// Refusal - why a coach turn does not start.
#[derive(Debug, PartialEq)]
pub enum Refusal {
    /// coach.enabled is false.
    Off,
    /// A turn of this document is running.
    Busy,
    /// The last turn of this document started less than coach.minGapSeconds ago: seconds to wait.
    Gap(u64),
    /// coach.maxPerHour turns were started in the last hour: seconds to wait.
    Hour(u64),
}

/// admit() - decide whether a coach turn may start now, and book it if so.
/// @asked: the reader pressed Hint. Such a turn is outside the gap and the hourly number, and
///         replaces a running turn instead of waiting for it.
///
/// Return: the turn that was running and has been told to stop, if any.
fn admit(st: &mut State, cfg: &Cfg, doc: &str, turn: &str, kill: &Kill, asked: bool, now: Instant) -> Result<Option<String>, Refusal> {
    if !cfg.enabled { return Err(Refusal::Off); }
    let hour = Duration::from_secs(3600);
    st.starts.retain(|t| now.duration_since(*t) < hour);
    let d = st.docs.entry(doc.to_string()).or_default();
    let mut replaced = None;
    if asked {
        if let Some(r) = d.run.as_mut() { r.kill.kill(); r.stopped.get_or_insert("replaced"); replaced = Some(r.turn.clone()); }
    } else {
        if d.run.is_some() { return Err(Refusal::Busy); }
        if let Some(left) = d.last.and_then(|t| cfg.min_gap.checked_sub(now.duration_since(t))).filter(|l| !l.is_zero()) { return Err(Refusal::Gap(left.as_secs_f64().ceil() as u64)); }
        if st.starts.len() >= cfg.max_per_hour {
            let oldest = st.starts.iter().min().copied().unwrap_or(now);
            return Err(Refusal::Hour((hour.saturating_sub(now.duration_since(oldest))).as_secs_f64().ceil().max(1.0) as u64));
        }
        st.starts.push(now);
    }
    d.last = Some(now);
    d.run = Some(Run { turn: turn.to_string(), kill: kill.clone(), stopped: None });
    Ok(replaced)
}

/// stop() - end the running coach turn of a document, if there is one.
/// @why: "question" (the reader asked Claude something), "stop" (the reader typed, or the page
///       gave the turn up).
///
/// Never waits: the process is told to end and the turn's own thread reports it.
/// Return: true if a turn was running.
pub fn stop(doc: &str, why: &'static str) -> bool {
    let mut st = state().lock().unwrap();
    match st.docs.get_mut(doc).and_then(|d| d.run.as_mut()) {
        Some(r) => { r.kill.kill(); r.stopped.get_or_insert(why); true }
        None => false,
    }
}

// ------------------------------------------------------------------------------------ the log

fn log_file(doc: &str) -> PathBuf { store::doc_dir(doc).join("coach.log") }
fn log_lock() -> &'static Mutex<()> {
    static L: OnceLock<Mutex<()>> = OnceLock::new();
    L.get_or_init(Default::default)
}

/// log_line() - append one JSON line to the document's coach log.
///
/// The log is <data>/docs/<id>/coach.log. Before it passes 1 MB it is renamed to coach.log.1
/// (replacing the one before), so the two together stay under 2 MB.
fn log_line(doc: &str, line: &Value) {
    let _g = log_lock().lock().unwrap();
    let file = log_file(doc);
    let text = format!("{line}\n");
    if fs::metadata(&file).is_ok_and(|m| m.len() + text.len() as u64 > LOG_BYTES) { let _ = fs::rename(&file, file.with_extension("log.1")); }
    if let Some(d) = file.parent() { mkdirs(d); }
    use std::os::unix::fs::OpenOptionsExt;
    if let Ok(mut f) = fs::OpenOptions::new().append(true).create(true).mode(0o600).open(&file) { let _ = f.write_all(text.as_bytes()); }
}

/// log_tail() - the last @n turns of the log, oldest first, each with the outcome reported for it.
pub fn log_tail(doc: &str, n: usize) -> Vec<Value> {
    let _g = log_lock().lock().unwrap();
    let file = log_file(doc);
    let mut text = fs::read_to_string(&file).unwrap_or_default();
    if text.lines().filter(|l| l.contains("\"event\"")).count() < n { text = fs::read_to_string(file.with_extension("log.1")).unwrap_or_default() + &text; }
    let mut turns: Vec<Value> = Vec::new();
    for l in text.lines() {
        let Ok(v) = serde_json::from_str::<Value>(l) else { continue };
        if v["event"].is_string() { turns.push(v); continue; }
        // an outcome line: it belongs to the turn that gave the hint
        if let Some(t) = turns.iter_mut().rev().find(|t| t["turn"] == v["turn"]) { t["outcome"] = v["outcome"].clone(); t["outcomeAt"] = v["t"].clone(); }
    }
    let skip = turns.len().saturating_sub(n);
    turns.split_off(skip)
}

// ------------------------------------------------------------------------------------ a coach turn

/// run() - one coach turn, on its own thread: build the message, ask Claude, filter, report.
fn run(ctx: Arc<Ctx>, doc: Doc, turn: String, q: Value, kill: Kill, cfg: Cfg, used: usize) {
    let t0 = Instant::now();
    let event = q["event"].as_str().unwrap_or("pause").to_string();
    let s = ctx.work.space(&doc);
    let file = q["file"]["path"].as_str().unwrap_or("").to_string();
    let caret = caret_of(&q["file"]);
    let lines: Vec<&str> = q["code"]["lines"].as_array().map(|a| a.iter().take(400).map(|l| l.as_str().unwrap_or("")).collect()).unwrap_or_default();
    let from = num(&q["code"]["from"]).unwrap_or(1).max(1);
    let blocks = blocks_of(&doc.id);
    // the passage: the one the page found (tier 0), else looked up here
    let given = q["passage"]["block"].as_str().and_then(|id| blocks.iter().find(|b| b.id == id)).map(|b| Passage { block: b.id.clone(), section: b.section.clone(), how: clip(q["passage"]["how"].as_str().unwrap_or("found by the page"), 80), step: 0, text: b.text.clone(), others: vec![] });
    let passage = given.or_else(|| passage(&doc.id, &s, &file, caret, from, &lines));
    let outline = if passage.is_none() { outline(&blocks, q["attention"]["reading"].as_str().unwrap_or(""), 12) } else { Vec::new() };
    let own_hints: Vec<Value> = if q["hints"].is_array() { Vec::new() } else {
        let now = now_ms();
        state().lock().unwrap().docs.get(&doc.id).map(|d| d.hints.iter().take(4).map(|h| json!({ "ageMs": now.saturating_sub(h["t"].as_u64().unwrap_or(now)), "line": h["line"], "level": h["level"], "outcome": h["outcome"], "text": h["text"] })).collect()).unwrap_or_default()
    };
    let hints: &[Value] = q["hints"].as_array().map(Vec::as_slice).unwrap_or(&own_hints);
    let term_text = if event == "fail" { q["terminal"]["tail"].as_str().map(String::from).unwrap_or_else(|| s.term_tail(40)) } else { String::new() };
    let (root, scratch, home) = (format!("{}/", s.root.display()), format!("{}/", work::scratch_dir(&doc.id).display()), home().to_string_lossy().into_owned());
    let strip = [(root.as_str(), ""), (scratch.as_str(), ""), (home.as_str(), "~")];
    let (message, left_out) = prompt::build_coach_turn(&CoachTurn {
        event: &event, idle_ms: q["attention"]["idleMs"].as_u64(), turns: (used, cfg.max_per_hour as u64), file: &q["file"], code: &q["code"], change: &q["change"],
        passage: passage.as_ref().map(|p| (p.block.as_str(), p.section.as_str(), p.how.as_str(), p.text.as_str())), outline: &outline,
        terminal: (!term_text.is_empty()).then(|| (q["terminal"]["command"].as_str().unwrap_or(""), term_text.as_str())), hints, strip: &strip,
    });
    let cwd = store::doc_dir(&doc.id);
    mkdirs(&cwd);
    let reply = claude::once(&message, &OnceOpts { cwd: Some(cwd), system_prompt: prompt::COACH_PROMPT, model: &cfg.model, effort: "low", tools: "", timeout: cfg.timeout, env: &[("DISABLE_PROMPT_CACHING", "1")], kill: Some(&kill), kind: "coach", ..Default::default() });

    // Take the slot back first: from here on the page may ask for the next turn.
    let stopped = {
        let mut st = state().lock().unwrap();
        let d = st.docs.entry(doc.id.clone()).or_default();
        match d.run.as_ref().is_some_and(|r| r.turn == turn) { true => d.run.take().and_then(|r| r.stopped), false => Some("replaced") }
    };
    let ms = t0.elapsed().as_millis() as u64;
    let mut end = json!({ "kind": "coach", "type": "turn_end", "turn": turn, "event": event, "ms": ms, "chars": message.chars().count() });
    let mut log = json!({ "t": now_ms(), "turn": turn, "event": event, "file": file, "line": caret, "chars": message.chars().count(), "leftOut": left_out, "ms": ms, "model": cfg.model });
    if let Some(p) = &passage { log["passage"] = json!({ "block": p.block, "step": p.step }); }
    match reply {
        // a reply that arrives after the stop is not shown: the reader has moved on
        Ok((_, text)) if stopped.is_none() => {
            let known = |id: &str| !id.is_empty() && blocks.iter().any(|b| b.id == id);
            let inside = |p: &str| path_ok(&s.root, &doc.id, p);
            let f = filter_reply(&text, &Limits { file: &file, caret, lines: num(&q["file"]["lines"]), block: &known, path: &inside });
            let mut tags = Vec::new();
            for (n, op) in f.ops.iter().enumerate() {
                let id = format!("{turn}-{}", n + 1);
                let attrs: Map<String, Value> = op.attrs.iter().map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect();
                let mut ev = json!({ "kind": "coach", "type": "op", "turn": turn, "event": event, "id": id, "tag": op.tag, "attrs": attrs, "content": op.content });
                if op.cut { ev["cut"] = json!(true); }
                if op.tag == "hint" {
                    let mut st = state().lock().unwrap();
                    let d = st.docs.entry(doc.id.clone()).or_default();
                    d.hints.insert(0, json!({ "id": id, "t": now_ms(), "line": attrs.get("line").and_then(|l| l.as_str()).and_then(|l| l.parse::<u64>().ok()).unwrap_or(0), "level": attrs.get("level").and_then(|l| l.as_str()).and_then(|l| l.parse::<u64>().ok()).unwrap_or(1), "text": op.content, "outcome": "shown" }));
                    d.hints.truncate(12);
                }
                ctx.hub.push(&doc.id, &ev);
                tags.push(op.tag);
            }
            let dropped: Vec<Value> = f.dropped.iter().map(|(tag, why)| json!({ "tag": tag, "why": why })).collect();
            for (tag, why) in &f.dropped { eprintln!("margin: coach turn {turn}: dropped <{tag}> ({why})"); }
            end["ok"] = json!(true); end["ops"] = json!(tags); end["dropped"] = json!(dropped); end["none"] = json!(f.none);
            log["ok"] = json!(true); log["reply"] = json!(text.chars().take(2000).collect::<String>()); log["kept"] = json!(tags); log["dropped"] = json!(dropped); log["none"] = json!(f.none);
            if !f.why.is_empty() { log["why"] = json!(f.why); }
            if !f.stray.is_empty() { log["stray"] = json!(f.stray.chars().count()); }
        }
        other => {
            let error = match (&stopped, &other) { (Some(why), _) => format!("stopped: {why}"), (None, Err(e)) => clip(e, 200), (None, Ok(_)) => unreachable!() };
            end["ok"] = json!(false); end["ops"] = json!([]); end["dropped"] = json!([]); end["none"] = json!(false); end["error"] = json!(error);
            log["ok"] = json!(false); log["error"] = json!(error);
        }
    }
    log_line(&doc.id, &log);
    ctx.hub.push(&doc.id, &end);
}

fn refuse(status: u16, reason: &str, message: &str, wait: Option<u64>) -> Response {
    let mut v = json!({ "error": message, "reason": reason });
    if let Some(w) = wait { v["wait"] = json!(w); }
    let r = Response::json(status, &v);
    match wait { Some(w) => r.header("Retry-After", &w.to_string()), None => r }
}

/// start() - POST /api/doc/:id/coach: ask for one coach turn.
/// Body: {event: "pause" | "save" | "fail" | "asked", turn?, attention: {surface, reading, idleMs},
///        file: {path, caret: {line, col}, unsaved, language, lines}, code: {from, lines: [text]},
///        change: {sinceMs, hunks: [{line, del: [text], add: [text]}]},
///        terminal: {command, tail}, hints: [{ageMs, line, level, outcome, text}], passage: {block, how}}
///
/// Return: 200 {turn, started: true, replaced?}; the ops arrive on the event stream as
/// {kind: "coach"}. 204 with the header X-Margin-Reason when the file holds settings: such a
/// file is never sent without being asked. 403 when the coach is switched off or the file lies
/// outside the workspace. 409 when @turn names the turn that is running. 429 {reason: "busy" |
/// "question" | "gap" | "hour", wait} over a ceiling.
fn start(ctx: &Arc<Ctx>, doc: &Doc, q: Value) -> Response {
    let cfg = Cfg::load();
    if !cfg.enabled { return refuse(403, "off", "The coach is switched off (coach.enabled in config.json).", None); }
    let Some(event) = q["event"].as_str().filter(|e| EVENTS.contains(e)) else { return Response::error(400, "event must be pause, save, fail or asked") };
    let asked = event == "asked";
    let Some(file) = q["file"]["path"].as_str().filter(|f| !f.is_empty()) else { return Response::error(400, "file.path required") };
    if !q["code"]["lines"].as_array().is_some_and(|a| !a.is_empty()) { return Response::error(400, "code.lines required"); }
    let s = ctx.work.space(doc);
    if !path_ok(&s.root, &doc.id, file) { return refuse(403, "outside", "The file is outside the workspace.", None); }
    if work::settings_file(file) { return Response::empty(204).header("X-Margin-Reason", "settings file: never sent without being asked").header("Cache-Control", "no-store"); }
    // an answer is being written: the coach does not talk over it
    if !asked && ctx.sessions.lock().unwrap().get(&doc.id).is_some_and(|s| s.busy()) { return refuse(429, "question", "Claude is answering a question.", Some(2)); }
    // the usage governor: at a ceiling, or while a limit refuses requests, no turn nobody asked for
    if !asked { if let Some(why) = crate::usage::paused() { return refuse(429, "usage", &format!("Background work is paused: {why}."), Some(600)); } }
    let turn = q["turn"].as_str().filter(|t| !t.is_empty() && t.len() <= 40 && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')).map(String::from).unwrap_or_else(|| format!("c{}", random_hex(5)));
    let kill = Kill::default();
    let (replaced, used) = {
        let mut st = state().lock().unwrap();
        // the id tells the two turns apart when one replaces the other
        if st.docs.get(&doc.id).and_then(|d| d.run.as_ref()).is_some_and(|r| r.turn == turn) { return refuse(409, "turn", "A coach turn with this id is running.", None); }
        match admit(&mut st, &cfg, &doc.id, &turn, &kill, asked, Instant::now()) {
            Ok(r) => (r, st.starts.len()),
            Err(Refusal::Off) => return refuse(403, "off", "The coach is switched off (coach.enabled in config.json).", None),
            Err(Refusal::Busy) => return refuse(429, "busy", "A coach turn is running for this document.", Some(1)),
            Err(Refusal::Gap(w)) => return refuse(429, "gap", "The last coach turn started too recently (coach.minGapSeconds).", Some(w)),
            Err(Refusal::Hour(w)) => return refuse(429, "hour", "The coach turns of this hour are used up (coach.maxPerHour).", Some(w)),
        }
    };
    ctx.hub.push(&doc.id, &json!({ "kind": "coach", "type": "turn_start", "turn": turn, "event": event }));
    let (ctx2, doc2, turn2) = (ctx.clone(), doc.clone(), turn.clone());
    std::thread::spawn(move || run(ctx2, doc2, turn2, q, kill, cfg, used));
    let mut v = json!({ "turn": turn, "started": true });
    if let Some(r) = replaced { v["replaced"] = json!(r); }
    Response::json(200, &v)
}

/// route() - the coach requests of a document: /api/doc/:id/coach[/stop|/outcome|/log].
pub fn route(ctx: &Arc<Ctx>, req: &Request, doc: &Doc, rest: &[&str]) -> Result<Response, Response> {
    Ok(match (req.method.as_str(), rest) {
        ("POST", []) => start(ctx, doc, req.json()?),
        // POST /coach/stop: the reader typed, or the page gave the turn up. Return: {stopped}.
        ("POST", ["stop"]) => Response::json(200, &json!({ "stopped": stop(&doc.id, "stop") })),
        // POST /coach/outcome {hint, outcome}: what became of a hint. Logged; told to the next turns.
        ("POST", ["outcome"]) => {
            let q = req.json()?;
            let Some(outcome) = q["outcome"].as_str().filter(|o| OUTCOMES.contains(o)) else { return Err(Response::error(400, "outcome must be accepted, ignored or dismissed")) };
            let Some(hint) = q["hint"].as_str().filter(|h| !h.is_empty() && h.len() <= 60) else { return Err(Response::error(400, "hint required")) };
            let known = { let mut st = state().lock().unwrap(); st.docs.get_mut(&doc.id).and_then(|d| d.hints.iter_mut().find(|h| h["id"] == hint)).map(|h| h["outcome"] = json!(outcome)).is_some() };
            log_line(&doc.id, &json!({ "t": now_ms(), "turn": hint.rsplit_once('-').map(|(t, _)| t).unwrap_or(hint), "hint": hint, "outcome": outcome }));
            Response::json(200, &json!({ "ok": true, "known": known }))
        }
        // GET /coach/log?n=50: the last turns, oldest first, and the state of the ceilings. "policy" passes on
        // coach.policy of config.json as it is: the page's own waits and budgets (web/lib/coach.js), which the server does not use.
        ("GET", ["log"]) => {
            let n = req.query("n").and_then(|n| n.parse::<usize>().ok()).unwrap_or(50).clamp(1, 500);
            let cfg = Cfg::load();
            let (used, running) = { let mut st = state().lock().unwrap(); let now = Instant::now(); st.starts.retain(|t| now.duration_since(*t) < Duration::from_secs(3600)); (st.starts.len(), st.docs.get(&doc.id).and_then(|d| d.run.as_ref()).map(|r| r.turn.clone())) };
            Response::json(200, &json!({ "turns": log_tail(&doc.id, n), "state": { "enabled": cfg.enabled, "model": cfg.model, "maxPerHour": cfg.max_per_hour, "minGapSeconds": cfg.min_gap.as_secs_f64(), "timeoutSeconds": cfg.timeout.as_secs_f64(), "usedThisHour": used, "running": running, "settingSources": if claude::sources_dropped() { Value::Null } else { config()["claude"]["settingSources"].clone() }, "policy": config()["coach"]["policy"].clone() } }))
        }
        _ => Response::error(404, "no such route"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::short_id;

    /// tree() - a fresh directory two levels under the temporary directory, as the reader's own folders are.
    fn tree(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("margin-coach-{}", random_hex(6))).join(name);
        mkdirs(&d);
        d
    }
    fn put(p: &Path, text: &str) { mkdirs(p.parent().unwrap()); fs::write(p, text).unwrap(); }
    fn doc_at(file: &Path) -> Doc {
        let name = file.file_name().unwrap().to_string_lossy().into_owned();
        Doc { id: short_id(&file.to_string_lossy()), path: file.to_path_buf(), dir: file.parent().unwrap().to_path_buf(), name: name.clone(), kind: "md", title: name }
    }
    fn root_of(file: &Path) -> (String, PathBuf) { let s = work::analyse(&doc_at(file)); (s.mode.clone(), s.root.clone()) }
    /// blocks() - write a document's blocks.txt in the format of store::save_blocks().
    fn blocks(id: &str, text: &str) { put(&store::doc_dir(id).join("blocks.txt"), text); }

    const LESSON: &str = "# Lesson\n\nKey points. This tutorial explains the forward pass. Run `01_mlp.py`, then read `02_attn.py`.\n\n```python\nimport numpy as np\n```\n";

    /// The eleven cases of the research (root_check.py), one folder each.
    #[test]
    fn workspace_root_cases() {
        let b = tree("cases");
        let two = |d: &str| { put(&b.join(d).join("01_mlp.py"), "x=1\n"); put(&b.join(d).join("02_attn.py"), "y=2\n"); };
        let folder = |root: &str| ("project".to_string(), b.join(root));
        let scratch = |m: &(String, PathBuf)| m.0 == "learning";

        // 1 two code files in the parent
        put(&b.join("c1/docs/lesson.md"), LESSON); two("c1");
        assert_eq!(root_of(&b.join("c1/docs/lesson.md")), folder("c1"));
        // 2 the files exist nowhere
        put(&b.join("c2/docs/lesson.md"), LESSON);
        assert!(scratch(&root_of(&b.join("c2/docs/lesson.md"))));
        // 3 one common name, named once
        put(&b.join("c3/notes/a.md"), "# Notes\n\nSee main.py for details.\n"); put(&b.join("c3/notes/main.py"), "");
        assert!(scratch(&root_of(&b.join("c3/notes/a.md"))), "one file named once proves nothing");
        // 4 inside a git repository: the repository, as before
        put(&b.join("c4/repo/docs/lesson.md"), LESSON); put(&b.join("c4/repo/.git/HEAD"), "ref: refs/heads/main\n"); two("c4/repo");
        let s = work::analyse(&doc_at(&b.join("c4/repo/docs/lesson.md")));
        assert_eq!((s.root.clone(), s.analysis["project"]["git"].clone()), (b.join("c4/repo"), json!(true)));
        // 5 files split between the document's directory and its parent: the parent holds all three
        put(&b.join("c5/docs/lesson.md"), &format!("{LESSON}\nNumbers come from `worked.py`.\n")); two("c5"); put(&b.join("c5/docs/worked.py"), "");
        let s = work::analyse(&doc_at(&b.join("c5/docs/lesson.md")));
        assert_eq!(s.root, b.join("c5"));
        let named: Vec<&str> = s.analysis["refs"].as_array().unwrap().iter().map(|r| r["path"].as_str().unwrap()).collect();
        assert_eq!(named, ["01_mlp.py", "02_attn.py", "docs/worked.py"], "the file beside the document is listed with its path from the root");
        // 6 files two levels up
        put(&b.join("c6/a/b/lesson.md"), LESSON); two("c6");
        assert_eq!(root_of(&b.join("c6/a/b/lesson.md")), folder("c6"));
        // 7 files three levels up: too far
        put(&b.join("c7/a/b/c/lesson.md"), LESSON); two("c7");
        assert!(scratch(&root_of(&b.join("c7/a/b/c/lesson.md"))));
        // 8 the parent is the home directory: never a root
        put(&b.join("c8/home/docs/lesson.md"), LESSON); two("c8/home");
        assert_eq!(refused_for(&b.join("c8/home"), &b.join("c8/home")), "it is the home directory or above it");
        assert_eq!(refused_for(&b.join("c8"), &b.join("c8/home")), "it is the home directory or above it");
        assert_eq!(refused_for(&b.join("c8/home/docs"), &b.join("c8/home")), "");
        // 9 one code file named three times
        put(&b.join("c9/docs/lesson.md"), "# Lesson\n\nOpen `train.py`. In train.py the loop starts at line 10. Run train.py.\n"); put(&b.join("c9/train.py"), "");
        let s = work::analyse(&doc_at(&b.join("c9/docs/lesson.md")));
        assert_eq!((s.mode.as_str(), s.root.clone()), ("project", b.join("c9")));
        assert!(s.analysis["reasons"].to_string().contains("the text names train.py 3 times"), "{}", s.analysis["reasons"]);
        put(&b.join("c9b/docs/lesson.md"), "# Lesson\n\nOpen `train.py`. Run train.py.\n"); put(&b.join("c9b/train.py"), "");
        assert!(scratch(&root_of(&b.join("c9b/docs/lesson.md"))), "named twice is not enough");
        put(&b.join("c9c/docs/lesson.md"), "# Lesson\n\nRead notes.md, then notes.md, then notes.md and setup.cfg.\n"); put(&b.join("c9c/notes.md"), ""); put(&b.join("c9c/setup.cfg"), "");
        assert!(scratch(&root_of(&b.join("c9c/docs/lesson.md"))), "text files do not make a folder a project");
        // 10 two files beside the document, two in the parent: the parent, which holds all four
        put(&b.join("c10/docs/lesson.md"), &format!("{LESSON}\nNumbers come from `worked.py`, the page from `render.py`.\n")); two("c10"); put(&b.join("c10/docs/worked.py"), ""); put(&b.join("c10/docs/render.py"), "");
        assert_eq!(root_of(&b.join("c10/docs/lesson.md")), folder("c10"));
        // 11 the second document of a course names no lesson file: it takes the folder of the first
        put(&b.join("c11/docs/part2.md"), "# Part 2\n\nKey points. This tutorial continues with attention. For example, we compute the scores.\n"); put(&b.join("c11/docs/part1.md"), LESSON); two("c11");
        let s = work::analyse(&doc_at(&b.join("c11/docs/part2.md")));
        assert_eq!((s.mode.as_str(), s.root.clone()), ("project", b.join("c11")));
        assert!(s.analysis["reasons"].to_string().contains("part1.md, in the same directory, names files in this folder"), "{}", s.analysis["reasons"]);
        // … and once the first was opened, by the root remembered for the directory, without reading a sibling
        assert_eq!(root_of(&b.join("c11/docs/part1.md")), folder("c11"));
        fs::remove_file(b.join("c11/docs/part1.md")).unwrap();
        let s = work::analyse(&doc_at(&b.join("c11/docs/part2.md")));
        assert_eq!(s.root, b.join("c11"));
        assert!(s.analysis["reasons"].to_string().contains("other documents of this directory work in this folder"));
        // a remembered root that is gone is not used
        fs::remove_dir_all(b.join("c11")).unwrap();
        put(&b.join("c11/docs/part2.md"), "# Part 2\n\nNothing named.\n");
        fs::remove_file(b.join("c11/docs/part2.md")).unwrap(); fs::remove_dir(b.join("c11/docs")).unwrap(); fs::remove_dir(b.join("c11")).unwrap();
        put(&b.join("moved/docs/part2.md"), "# Part 2\n\nNothing named.\n");
        assert!(scratch(&root_of(&b.join("moved/docs/part2.md"))));
        // a marker file breaks a tie in favour of the folder that holds it
        put(&b.join("c12/pkg/docs/lesson.md"), LESSON); two("c12/pkg/docs"); put(&b.join("c12/pkg/pyproject.toml"), "");
        let s = work::analyse(&doc_at(&b.join("c12/pkg/docs/lesson.md")));
        assert_eq!(s.root, b.join("c12/pkg/docs"), "a marker does not qualify a folder that holds none of the named files");
        put(&b.join("c13/docs/lesson.md"), LESSON); two("c13"); put(&b.join("c13/Makefile"), "");
        let s = work::analyse(&doc_at(&b.join("c13/docs/lesson.md")));
        assert!(s.analysis["reasons"].to_string().contains("it holds Makefile"), "{}", s.analysis["reasons"]);
        fs::remove_dir_all(b.parent().unwrap()).unwrap();
    }

    #[test]
    fn folders_never_taken_as_a_root() {
        let home = home();
        let tmp = std::env::temp_dir();
        assert_eq!(refused(Path::new("/")), "it is the home directory or above it");
        assert_eq!(refused(&home), "it is the home directory or above it");
        if let Some(up) = home.parent() { assert_eq!(refused(up), "it is the home directory or above it"); }
        assert_eq!(refused(&tmp), "it is a shared temporary directory");
        assert_eq!(refused(Path::new("/tmp")), "it is a shared temporary directory");
        let d = tree("deep");
        assert_eq!(refused(d.parent().unwrap()), "it is a shared temporary directory", "a folder directly in the shared directory may be anybody's");
        assert_eq!(refused(&d), "", "two levels down is the reader's own folder");
        for sys in ["/usr", "/usr/lib", "/etc"] { if Path::new(sys).is_dir() { assert_eq!(refused(Path::new(sys)), "it is a system directory", "{sys}"); } }
        assert_eq!(refused(&d.join("missing")), "it cannot be read");
        // a document in a refused folder still opens: it works in the scratch directory
        put(&d.parent().unwrap().join("lesson.md"), LESSON); put(&d.parent().unwrap().join("01_mlp.py"), ""); put(&d.parent().unwrap().join("02_attn.py"), "");
        assert_eq!(root_of(&d.parent().unwrap().join("lesson.md")).0, "learning");
        fs::remove_dir_all(d.parent().unwrap()).unwrap();
    }

    #[test]
    fn paths_inside_the_workspace() {
        let root = tree("ws");
        put(&root.join("src/a.py"), "x = 1\n");
        let id = short_id(&root.to_string_lossy());
        mkdirs(&work::scratch_dir(&id));
        for ok in ["src/a.py", "src/new.py", "new_dir/deep/new.py", "./src/a.py", "@scratch/scratch.py", "@scratch/sub/x.py"] { assert!(path_ok(&root, &id, ok), "{ok}"); }
        for bad in ["", "/etc/passwd", "../outside.py", "src/../../outside.py", "@scratch/../../x", "@scratch/", "~/x.py", "src/a.py\0"] {
            assert!(!path_ok(&root, &id, bad) || bad == "~/x.py", "{bad}");
        }
        // a name that starts with ~ is a file of that name in the root, not the home directory
        assert!(path_ok(&root, &id, "~/x.py"));
        // a symbolic link that leaves the workspace does not carry a new file out
        std::os::unix::fs::symlink(std::env::temp_dir(), root.join("out")).unwrap();
        assert!(!path_ok(&root, &id, "out/new.py"));
        assert!(!path_ok(&root, &id, "out"));
        fs::remove_dir_all(root.parent().unwrap()).unwrap();
    }

    #[test]
    fn the_guard_drops_ops_that_leave_the_workspace() {
        let root = tree("guard");
        put(&root.join("a.py"), "x = 1\n");
        let mut g = Guard { root: root.clone(), doc: "guarddoc".into(), dropped: HashSet::new() };
        let start = |id: &str, tag: &str, file: &str| json!({ "type": "start", "id": id, "tag": tag, "attrs": { "file": file } });
        // inside: every event passes unchanged
        assert_eq!(g.check(start("o1", "open", "a.py")), Some(start("o1", "open", "a.py")));
        assert_eq!(g.check(json!({ "type": "end", "id": "o1", "tag": "open" })), Some(json!({ "type": "end", "id": "o1", "tag": "open" })));
        // outside: the start becomes a notice, the rest of the op is swallowed
        let d = g.check(start("o2", "propose", "../../etc/cron.d/x")).unwrap();
        assert_eq!(d, json!({ "type": "dropped", "id": "o2", "tag": "propose", "why": "outside the workspace" }));
        assert_eq!(g.check(json!({ "type": "delta", "id": "o2", "text": "* * * * * true" })), None);
        assert_eq!(g.check(json!({ "type": "end", "id": "o2", "tag": "propose", "content": "* * * * * true" })), None);
        assert!(g.check(start("o3", "open", "/etc/passwd")).unwrap()["type"] == "dropped");
        // the reply goes on: other tags, an open without a file, events without an id
        assert!(g.check(start("o4", "note", "/etc/passwd")).unwrap()["type"] == "start", "only open and propose name files to act on");
        assert!(g.check(json!({ "type": "start", "id": "o5", "tag": "open", "attrs": { "tab": "term" } })).unwrap()["type"] == "start");
        assert!(g.check(json!({ "type": "turn_end", "ok": true })).is_some());
        fs::remove_dir_all(root.parent().unwrap()).unwrap();
    }

    fn limits<'a>(file: &'a str, caret: usize, known: &'a dyn Fn(&str) -> bool, path: &'a dyn Fn(&str) -> bool) -> Limits<'a> {
        Limits { file, caret, lines: Some(120), block: known, path }
    }

    /// Replies Haiku gave to the coach message of the research (ops_check/replies), and the cases around them.
    #[test]
    fn what_of_a_coach_reply_is_kept() {
        let known = |id: &str| id == "b3k9f2" || id == "b1";
        let path = |p: &str| !p.starts_with("..") && !p.starts_with('/');
        let lim = limits("01_mlp_backprop.py", 86, &known, &path);
        let attrs = |f: &Filtered, n: usize| f.ops[n].attrs.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join(" ");

        // real replies: five hints, five <none/>
        for reply in [
            r#"<hint file="01_mlp_backprop.py" line="86" level="1" block="b3k9f2">Check the shapes: acts[i] is (N x in) and d is (N x out). Compare with the formula in the comment above.</hint>"#,
            r#"<hint file="01_mlp_backprop.py" line="86" level="1" block="b3k9f2">Check which axis of acts[i] is summed over; the sample axis must line up with d's rows.</hint>"#,
            r#"<hint file="01_mlp_backprop.py" line="86" level="1" block="b3k9f2">Compare the shapes on both sides of @ here with the comment on line 76: input is N by in, d is N by out.</hint>"#,
            r#"<hint file="01_mlp_backprop.py" line="86" level="1" block="b3k9f2">Check the shapes: acts[i] is (N, in), d is (N, out). Compare with the dW line in the comment.</hint>"#,
            r#"<hint file="01_mlp_backprop.py" line="86" level="1" block="b3k9f2">Compare the shapes of acts[i] and d here. Which side of the @ must be transposed for the rows to match?</hint>"#,
        ] {
            let f = filter_reply(reply, &lim);
            assert_eq!((f.ops.len(), f.dropped.len(), f.none, f.ops[0].cut), (1, 0, false, false), "{reply}");
            assert_eq!(attrs(&f, 0), "file=01_mlp_backprop.py line=86 level=1 block=b3k9f2");
            assert!(reply.contains(&f.ops[0].content) && f.ops[0].content.chars().count() <= HINT_CHARS);
        }
        let f = filter_reply("<none/>", &lim);
        assert_eq!((f.ops.len(), f.none, f.why.as_str(), f.stray.as_str()), (0, true, "", ""));
        let f = filter_reply("<none why=\"the code matches the passage\"></none>\n", &lim);
        assert_eq!((f.none, f.why.as_str(), f.stray.as_str()), (true, "the code matches the passage", ""));

        // a hint is one line: longer text is cut at 140 characters, mark-up is taken out
        let long = "Compare the shapes on both sides of the product on this line with the formula in the comment above it: the rows of the first must match the rows of the second, and here they do not.";
        let f = filter_reply(&format!("<hint line=\"86\" level=\"2\">{long}</hint>"), &lim);
        assert!(f.ops[0].cut);
        assert_eq!(f.ops[0].content.chars().count(), HINT_CHARS);
        assert!(f.ops[0].content.ends_with('…') && long.starts_with(f.ops[0].content.trim_end_matches('…')));
        assert_eq!(attrs(&f, 0), "file=01_mlp_backprop.py line=86 level=2", "the file defaults to the one in the editor");
        let f = filter_reply("<hint>Use <code>a.T</code>\n  &amp; check   <b>d</b>.<br>Then run it.</hint>", &lim);
        assert_eq!((f.ops[0].content.as_str(), attrs(&f, 0)), ("Use a.T & check d. Then run it.", "file=01_mlp_backprop.py line=86 level=1".into()), "line and level default to the caret and 1");
        let f = filter_reply(&format!("<hint line=\"86\">{}</hint>", "é".repeat(141)), &lim);
        assert_eq!(f.ops[0].content.chars().count(), HINT_CHARS, "counted in characters, not bytes");
        let f = filter_reply(&format!("<hint line=\"86\">{}</hint>", "x".repeat(140)), &lim);
        assert!(!f.ops[0].cut, "140 characters fit");

        // tags outside the coach set never pass; one hint a turn
        let f = filter_reply("<open tab=\"code\" file=\"a.py\"/>\n<propose file=\"a.py\" at=\"3\" label=\"fix\">x = 2\n</propose>\n<hint line=\"3\">First.</hint>\n<run>rm -rf build</run>\n<step block=\"b1\">A step.</step>\n<hint line=\"4\">Second.</hint>\n<rewrite block=\"b1\"><p>x</p></rewrite>", &lim);
        assert_eq!(f.ops.iter().map(|o| (o.tag, o.content.as_str())).collect::<Vec<_>>(), [("hint", "First.")]);
        let d: Vec<(&str, &str)> = f.dropped.iter().map(|(t, w)| (t.as_str(), w.as_str())).collect();
        assert_eq!(d, [("open", "not a coach tag"), ("propose", "not a coach tag"), ("run", "not a coach tag"), ("step", "not a coach tag"), ("hint", "one a turn"), ("rewrite", "not a coach tag")]);
        assert!(!f.none);

        // ids and paths are checked against the document and the workspace
        let f = filter_reply("<goto block=\"b_nope\"/><note after=\"b_nope\"><p>x</p></note><hint file=\"../x.py\" line=\"3\" block=\"b_nope\">Look here.</hint>", &lim);
        assert_eq!(f.dropped.iter().map(|(t, w)| format!("{t}: {w}")).collect::<Vec<_>>(), ["goto: unknown block", "note: unknown block"]);
        assert_eq!((f.ops.len(), attrs(&f, 0)), (1, "level=1".into()), "a hint for a file outside the workspace keeps its words and loses its place");
        let f = filter_reply("<hint line=\"400\">Past the end.</hint>", &lim);
        assert_eq!(attrs(&f, 0), "file=01_mlp_backprop.py line=86 level=1", "a line the file does not have falls back to the caret");
        let f = filter_reply("<hint file=\"other.py\" line=\"400\">Elsewhere.</hint>", &lim);
        assert_eq!(attrs(&f, 0), "file=other.py line=400 level=1");
        let f = filter_reply("<hint line=\"86\">Compare with the passage.</hint>\n<goto block=\"b3k9f2\" phrase=\"sum over the rows\">\n<note after=\"b1\"><p>Rows, <b>not</b> columns.</p></note>", &lim);
        assert_eq!(f.ops.iter().map(|o| o.tag).collect::<Vec<_>>(), ["hint", "goto", "note"]);
        assert_eq!((attrs(&f, 1), f.ops[2].content.as_str()), ("block=b3k9f2 phrase=sum over the rows".into(), "<p>Rows, <b>not</b> columns.</p>"));
        let f = filter_reply(&format!("<note after=\"b1\"><p>{}</p></note>", "word ".repeat(61)), &lim);
        assert_eq!(f.dropped, [("note".to_string(), "longer than 60 words".to_string())]);
        let f = filter_reply("<note after=\"b1\"><p>cut off in the mid", &lim);
        assert_eq!(f.dropped, [("note".to_string(), "cut off".to_string())]);

        // text without tags, an empty hint, an empty reply: nothing is shown
        let f = filter_reply("You are doing well. Keep going!", &lim);
        assert_eq!((f.ops.len(), f.none, f.stray.as_str()), (0, false, "You are doing well. Keep going!"));
        let f = filter_reply("<hint line=\"3\">  </hint>", &lim);
        assert_eq!((f.ops.len(), f.dropped.len()), (0, 1));
        assert_eq!(filter_reply("", &lim), Filtered::default());
        // <none/> beside a hint: the hint counts
        let f = filter_reply("<none/><hint line=\"3\">Still, look here.</hint>", &lim);
        assert_eq!((f.ops.len(), f.none), (1, false));
    }

    #[test]
    fn ceilings() {
        let cfg = Cfg { enabled: true, model: "haiku".into(), max_per_hour: 3, min_gap: Duration::from_secs(15), timeout: Duration::from_secs(20) };
        let mut st = State::default();
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let done = |st: &mut State, doc: &str| { st.docs.get_mut(doc).unwrap().run = None; };
        let k = Kill::default();

        assert_eq!(admit(&mut st, &cfg, "a", "c1", &k, false, at(0)), Ok(None));
        // one process per document
        assert_eq!(admit(&mut st, &cfg, "a", "c2", &k, false, at(1)), Err(Refusal::Busy));
        // … another document has its own
        assert_eq!(admit(&mut st, &cfg, "b", "c3", &k, false, at(1)), Ok(None));
        done(&mut st, "a");
        // the gap between two turns of a document, counted from the start of the last
        assert_eq!(admit(&mut st, &cfg, "a", "c4", &k, false, at(5)), Err(Refusal::Gap(10)));
        assert_eq!(admit(&mut st, &cfg, "a", "c4", &k, false, at(14)), Err(Refusal::Gap(1)));
        assert_eq!(admit(&mut st, &cfg, "a", "c4", &k, false, at(15)), Ok(None));
        done(&mut st, "a"); done(&mut st, "b");
        // the number per hour, over all documents: three were started at 0 s, 1 s and 15 s
        assert_eq!(admit(&mut st, &cfg, "b", "c5", &k, false, at(100)), Err(Refusal::Hour(3500)));
        assert_eq!(admit(&mut st, &cfg, "c", "c5", &k, false, at(3599)), Err(Refusal::Hour(1)));
        assert_eq!(admit(&mut st, &cfg, "c", "c5", &k, false, at(3600)), Ok(None), "the oldest start is an hour old");
        assert_eq!(st.starts.len(), 3);

        // the reader pressed Hint: outside the gap and the hourly number, and not counted
        let mut st = State::default();
        for (n, doc) in ["a", "b", "c"].iter().enumerate() { assert_eq!(admit(&mut st, &cfg, doc, "c", &k, false, at(n as u64)), Ok(None)); }
        done(&mut st, "a");
        assert_eq!(admit(&mut st, &cfg, "a", "c9", &k, false, at(20)), Err(Refusal::Hour(3580)));
        assert_eq!(admit(&mut st, &cfg, "a", "h1", &k, true, at(3)), Ok(None));
        assert_eq!(st.starts.len(), 3);
        // … and it replaces a turn in flight: that one is told to stop
        let (old, new) = (Kill::default(), Kill::default());
        let mut st = State::default();
        assert_eq!(admit(&mut st, &cfg, "a", "c1", &old, false, at(0)), Ok(None));
        assert_eq!(admit(&mut st, &cfg, "a", "h2", &new, true, at(1)), Ok(Some("c1".to_string())));
        assert!(old.killed() && !new.killed());
        assert_eq!(st.docs["a"].run.as_ref().unwrap().turn, "h2");

        // switched off: nothing starts, asked or not
        let off = Cfg { enabled: false, ..cfg.clone() };
        assert_eq!(admit(&mut State::default(), &off, "a", "c1", &k, true, at(0)), Err(Refusal::Off));
        // no gap, no cap
        let free = Cfg { min_gap: Duration::ZERO, max_per_hour: 0, ..cfg.clone() };
        assert_eq!(admit(&mut State::default(), &free, "a", "c1", &k, false, at(0)), Err(Refusal::Hour(3600)), "maxPerHour 0 leaves only the Hint key");
        assert_eq!(admit(&mut State::default(), &free, "a", "c1", &k, true, at(0)), Ok(None));
    }

    #[test]
    fn stopping_a_turn() {
        let doc = format!("stop{}", random_hex(4));
        assert!(!stop(&doc, "question"), "nothing runs");
        let k = Kill::default();
        let cfg = Cfg { enabled: true, model: "haiku".into(), max_per_hour: 20, min_gap: Duration::ZERO, timeout: Duration::from_secs(20) };
        admit(&mut state().lock().unwrap(), &cfg, &doc, "c1", &k, false, Instant::now()).unwrap();
        assert!(stop(&doc, "question") && k.killed());
        assert!(stop(&doc, "stop"), "still running until its thread reports");
        assert_eq!(state().lock().unwrap().docs[&doc].run.as_ref().unwrap().stopped, Some("question"), "the first reason stays");
        state().lock().unwrap().docs.remove(&doc);
    }

    #[test]
    fn the_passage_of_a_place_in_the_code() {
        let root = tree("passage");
        let file = "01_mlp.py";
        let code = "import numpy as np\n\ndef forward(x, weights):\n    acts = [x]\n    for w in weights:\n        acts.append(np.tanh(acts[-1] @ w))\n    return acts\n\ndef backward(acts, d):\n    grads = []\n    for i in reversed(range(len(acts) - 1)):\n        grads.append(acts[i].T @ d)\n    return grads\n\ndef accuracy(pred, y):\n    return (pred == y).mean()\n\nprint('done')\n";
        put(&root.join(file), code);
        let doc = doc_at(&root.join("lesson.md"));
        put(&root.join("util.py"), "def clip(v):\n    return max(0, v)\n");
        put(&doc.path, "# Lesson\n\nWrite 01_mlp.py; util.py holds the helpers.\n");
        blocks(&doc.id, "\n## 1. Forward\n[b1] (h2) 1. Forward\n[b2] (p) The forward pass multiplies by each weight matrix and applies tanh.\n[b3] (code) for w in weights: acts.append(np.tanh(acts[-1] @ w)) return acts\n\n## 2. Backward\n[b4] (h2) 2. Backward\n[b5] (p) The gradient of a weight is the input transposed times the error; backward() walks the layers in reverse. Later, backward() returns the list.\n[b6] (p) Write backward() yourself in 01_mlp.py before reading on.\n[b7] (code) for w in weights: acts.append(np.tanh(acts[-1] @ w)) print(acts)\n[b8] (p) The file 01_mlp.py ends with a print.\n");
        let s = work::analyse(&doc);
        assert_eq!((s.mode.as_str(), s.root.as_path()), ("project", root.as_path()));
        let lines: Vec<&str> = code.lines().collect();
        let find = |caret: usize| passage(&doc.id, &s, file, caret, 1, &lines).map(|p| (p.block, p.step, p.how, p.others));

        // 1. the code under the caret is in exactly one code block; neighbours decide between two
        let (block, step, how, _) = find(7).unwrap();
        assert_eq!((block.as_str(), step, how.as_str()), ("b3", 1, "this line is in the passage's code"), "\"return acts\" is only in b3");
        let (block, step, how, _) = find(6).unwrap();
        assert_eq!((block.as_str(), step, how.as_str()), ("b3", 1, "this line and the lines around it are in the passage's code"), "line 6 is in b3 and b7; line 7 votes for b3");
        let p = passage(&doc.id, &s, file, 7, 1, &lines).unwrap();
        assert_eq!((p.section.as_str(), p.text.as_str()), ("1. Forward", "The forward pass multiplies by each weight matrix and applies tanh. [the code block follows]"), "for a code block the coach gets the prose before it");
        // 2. a passage names the definition the caret is in, written like code
        let (block, step, how, others) = find(12).unwrap();
        assert_eq!((block.as_str(), step, how.as_str(), others), ("b5", 2, "names backward()", vec!["b6".to_string()]), "b5 writes it twice, b6 once");
        // … "forward" in plain prose is a word, not a name
        // 4. a passage names the file
        let (block, step, how, others) = find(16).unwrap();
        assert_eq!((block.as_str(), step, how.as_str(), others), ("b6", 4, "names 01_mlp.py", vec!["b8".to_string()]));
        // a window that starts below the definition: the file on disk supplies it
        let p = passage(&doc.id, &s, file, 12, 11, &lines[10..13]).unwrap();
        assert_eq!((p.block.as_str(), p.step), ("b5", 2));
        // … not when the editor's text has moved away from the disk
        let p = passage(&doc.id, &s, file, 12, 11, &["    for i in range(3):", "        something_else(i)", "    return grads"]).unwrap();
        assert_eq!(p.step, 4);
        // 3. a link of Claude's map, when nothing in the text names the place
        put(&store::doc_dir(&doc.id).join("map.json"), &json!({ "links": [{ "block": "b2", "file": "util.py", "start": 1, "end": 2, "why": "the activation is clipped here", "anchor": "def clip(v):" }] }).to_string());
        let p = passage(&doc.id, &s, "util.py", 2, 1, &["def clip(v):", "    return max(0, v)"]).unwrap();
        assert_eq!((p.block.as_str(), p.step, p.how.as_str()), ("b2", 3, "linked to these lines: the activation is clipped here"));
        // nothing: no passage
        assert!(passage(&doc.id, &s, "other.py", 1, 1, &["x = 1"]).is_none());
        // the outline, when there is no passage
        assert_eq!(outline(&blocks_of(&doc.id), "b6", 12), [("b1".to_string(), "1. Forward".to_string()), ("b4".to_string(), "2. Backward".to_string())]);
        // a document without a block list
        assert!(passage("nodoc", &s, file, 7, 1, &lines).is_none());
        fs::remove_dir_all(root.parent().unwrap()).unwrap();
    }

    #[test]
    fn code_in_prose() {
        assert_eq!(writes_name("call backward() twice; backward() returns", "backward"), 2);
        assert_eq!(writes_name("moving backward through the layers", "backward"), 0, "a plain word is not a name");
        assert_eq!(writes_name("see cross_entropy and softmax_cross_entropy", "cross_entropy"), 1, "whole words only");
        assert_eq!(writes_name("the forwardPass method", "forwardPass"), 1);
        assert_eq!(writes_name("run()", "run"), 0, "names under four characters are too common");
        assert!(holds_line("for w in weights: acts.append(x) return acts", "return acts"));
        assert!(!holds_line("return actsX", "return acts") && !holds_line("xreturn acts", "return acts"));
    }

    #[test]
    fn the_log() {
        use std::os::unix::fs::PermissionsExt;
        let doc = format!("log{}", random_hex(4));
        assert!(log_tail(&doc, 10).is_empty());
        for n in 0..5 { log_line(&doc, &json!({ "t": n, "turn": format!("c{n}"), "event": "pause", "ok": true, "kept": if n == 3 { json!(["hint"]) } else { json!([]) } })); }
        log_line(&doc, &json!({ "t": 9, "turn": "c3", "hint": "c3-1", "outcome": "accepted" }));
        let tail = log_tail(&doc, 3);
        assert_eq!(tail.iter().map(|t| t["turn"].as_str().unwrap()).collect::<Vec<_>>(), ["c2", "c3", "c4"], "the last three turns, oldest first; an outcome is no turn");
        assert_eq!((tail[1]["outcome"].clone(), tail[1]["outcomeAt"].clone(), tail[2]["outcome"].clone()), (json!("accepted"), json!(9), Value::Null));
        assert_eq!(fs::metadata(log_file(&doc)).unwrap().permissions().mode() & 0o777, 0o600);
        // rotation: the file never passes 1 MB; the one before is kept once
        let pad = "x".repeat(4_900);
        for n in 0..230 { log_line(&doc, &json!({ "t": n, "turn": format!("r{n}"), "event": "save", "reply": pad })); }
        let (now, old) = (fs::metadata(log_file(&doc)).unwrap().len(), fs::metadata(log_file(&doc).with_extension("log.1")).unwrap().len());
        assert!(now <= LOG_BYTES && old <= LOG_BYTES && old > 900_000, "now {now}, before {old}");
        let tail = log_tail(&doc, 200);
        assert_eq!((tail.len(), tail[199]["turn"].as_str()), (200, Some("r229")), "the tail reaches into the file before");
        assert_eq!(tail[0]["turn"], "r30");
        fs::remove_dir_all(store::doc_dir(&doc)).unwrap();
    }

    #[test]
    fn the_line_about_the_workspace() {
        let b = tree("state");
        let root = b.join("course");
        for f in ["01_mlp.py", "02_attn.py", "notes.md", "has space.py", ".hidden.py", "photo.png"] { put(&root.join(f), "x = 1\n"); }
        put(&root.join("docs/lesson.md"), LESSON);
        let doc = doc_at(&root.join("docs/lesson.md"));
        let w = Work::default();
        // pane closed: the page sends neither q.pane nor q.work
        let line = state_line(&w, &doc, &json!({ "question": "open the editor" }));
        assert_eq!(line, format!("<workspace-state root=\"{}\" kind=\"folder\" pane=\"closed\" files=\"01_mlp.py 02_attn.py notes.md @scratch/scratch.py\"/>", root.display()), "named files first, then source files, then the rest, the scratch file last; no hidden file, no name with a space, no picture");
        // the reader has a scratch file: where it is, so that Claude can read it
        put(&work::scratch_dir(&doc.id).join("scratch.py"), "");
        assert!(state_line(&w, &doc, &json!({})).ends_with(&format!(" scratch=\"{}\"/>", work::scratch_dir(&doc.id).display())));
        fs::remove_dir_all(work::scratch_dir(&doc.id)).unwrap();
        // pane open, as the page says it
        let line = state_line(&w, &doc, &json!({ "pane": { "open": true, "tab": "term", "file": "02_attn.py" } }));
        assert!(line.contains(" pane=\"open\" tab=\"term\" file=\"02_attn.py\" files="), "{line}");
        // … or, from a page that does not say it yet, by the workspace part of the question
        let line = state_line(&w, &doc, &json!({ "work": { "file": "01_mlp.py", "line": 3 } }));
        assert!(line.contains(" pane=\"open\" file=\"01_mlp.py\" files="), "{line}");
        let line = state_line(&w, &doc, &json!({ "pane": { "open": false, "tab": "nonsense", "file": "a\"b.py" } }));
        assert!(line.contains(" pane=\"closed\" file=\"a'b.py\" files="), "{line}");
        // more than 40 files: 39 names, the scratch file, and the number left out
        for n in 0..60 { put(&root.join(format!("m{n:02}.py")), ""); }
        let line = state_line(&w, &doc, &json!({}));
        let files = line.split(" files=\"").nth(1).unwrap().split('"').next().unwrap();
        assert_eq!(files.split(' ').count(), 40);
        assert!(files.starts_with("01_mlp.py 02_attn.py m00.py") && files.ends_with("m36.py @scratch/scratch.py") && line.ends_with(" more=\"24\"/>"), "{line}");
        // a document that works in a scratch directory
        put(&b.join("alone/docs/note.md"), "# Note\n\nNothing named.\n");
        let line = state_line(&w, &doc_at(&b.join("alone/docs/note.md")), &json!({}));
        assert!(line.contains(" kind=\"scratch\" pane=\"closed\" files=\"scratch.sh\"/>"), "{line}");
        fs::remove_dir_all(b.parent().unwrap()).unwrap();
    }

    /// What a direct question pays for the workspace line and the path guard. Prints the numbers
    /// README 9 quotes: cargo test what_a_question_pays -- --nocapture
    #[test]
    fn what_a_question_pays() {
        let b = tree("cost");
        let root = b.join("shop");
        put(&root.join(".git/HEAD"), "ref: refs/heads/main\n");
        for d in 0..30 { for f in 0..10 { put(&root.join(format!("pkg{d}/mod{f}.py")), "def f(x):\n    return x\n"); } }
        for f in 0..40 { put(&root.join(format!("top{f}.py")), "x = 1\n"); }
        put(&root.join("docs/prd.md"), "# Checkout\n\nThe total is computed in pkg0/mod0.py and pkg1/mod1.py.\n");
        let doc = doc_at(&root.join("docs/prd.md"));
        let w = Work::default();
        let q = json!({ "question": "why", "pane": { "open": true, "tab": "code", "file": "pkg0/mod0.py" } });
        std::thread::sleep(Duration::from_millis(60));                      // past the moment in which a listing is not kept
        let t = Instant::now();
        let line = state_line(&w, &doc, &q);
        let first_us = t.elapsed().as_secs_f64() * 1e6;
        assert!(line.contains(" kind=\"repository\" ") && line.contains(" more=\""), "{line}");
        let n = 2000;
        let t = Instant::now();
        for _ in 0..n { std::hint::black_box(state_line(&w, &doc, &q)); }
        let state_us = t.elapsed().as_secs_f64() * 1e6 / n as f64;
        // a new file is listed by the next question
        put(&root.join("aaa_new.py"), "x = 1\n");
        assert!(state_line(&w, &doc, &q).contains(" aaa_new.py "));
        let t = Instant::now();
        for i in 0..n {
            let mut g = Guard::new(&w, &doc);
            std::hint::black_box(g.check(json!({ "type": "start", "id": format!("op{i}"), "tag": "open", "attrs": { "file": "pkg0/mod0.py" } })));
            std::hint::black_box(g.check(json!({ "type": "delta", "id": format!("op{i}"), "text": "x" })));
        }
        let guard_us = t.elapsed().as_secs_f64() * 1e6 / n as f64;
        let t = Instant::now();
        for _ in 0..n { std::hint::black_box(stop("no-such-document", "question")); }
        let stop_us = t.elapsed().as_secs_f64() * 1e6 / n as f64;
        println!("workspace line: {first_us:.0} us the first time (analysis and listing), then {state_us:.1} us a question ({} characters, {} files listed of {}); path guard: {guard_us:.1} us for an <open> op; coach::stop(): {stop_us:.2} us; build: {}",
            line.chars().count(), 40, 40 + line.split(" more=\"").nth(1).and_then(|m| m.split('"').next()).and_then(|m| m.parse::<usize>().ok()).unwrap_or(0), if cfg!(debug_assertions) { "debug" } else { "release" });
        assert!(state_us < 1000.0 && guard_us < 1000.0, "the line took {state_us:.0} us, the guard {guard_us:.0} us");
        fs::remove_dir_all(b.parent().unwrap()).unwrap();
    }

    /// The most a document that names no project pays when it opens: 20 siblings of 390 kB, none of
    /// which settles the root. Prints the numbers README 9.5 quotes:
    /// cargo test what_a_sibling_search_costs -- --nocapture
    #[test]
    fn what_a_sibling_search_costs() {
        let b = tree("siblings");
        let build = if cfg!(debug_assertions) { "debug" } else { "release" };
        let again = |dir: &Path| { searched().lock().unwrap().remove(dir); };
        let timed = |doc: &Doc| { let t = Instant::now(); let r = inherited_root(doc); (r, t.elapsed().as_secs_f64() * 1e3) };
        let page = |para: &str| format!("<html><body>{}</body></html>", para.repeat(390_000 / para.len()));

        // prose that names no source file: read, not parsed
        let dir = b.join("prose/docs");
        let prose = page("<p>The forward pass multiplies by each weight matrix, see notes.txt and the figure in img/pass.svg; nothing here names code.</p>\n");
        for n in 0..25 { put(&dir.join(format!("part{n:02}.html")), &prose); }
        put(&dir.join("zz_big.html"), &prose.repeat(2));                        // over 400 kB: not read
        put(&dir.join("last.md"), "# Last\n\nNothing named.\n");
        let doc = doc_at(&dir.join("last.md"));
        let (found, ms) = timed(&doc);
        assert!(found.is_none());
        println!("sibling search, 20 documents of {} kB that name no source file: {ms:.1} ms; build: {build}", prose.len() / 1000);
        // the result is kept while the directory holds the same files
        let (found, ms) = timed(&doc);
        assert!(found.is_none());
        println!("sibling search, the same directory again: {ms:.3} ms");
        assert!(ms < 5.0, "{ms} ms");
        // the 21st sibling is not read: a lesson there does not count …
        put(&dir.join("part20.html"), LESSON); put(&b.join("prose/01_mlp.py"), ""); put(&b.join("prose/02_attn.py"), "");
        again(&dir);
        assert!(inherited_root(&doc).is_none(), "only the first 20 siblings are read");
        // … one among the first 20 does
        put(&dir.join("part03.html"), "<p>Run <code>01_mlp.py</code>, then read <code>02_attn.py</code>.</p>");
        again(&dir);
        assert_eq!(inherited_root(&doc).map(|r| r.0), Some(b.join("prose")));
        // a new file in the directory is a reason to search again without waiting
        let dir2 = b.join("new/docs");
        put(&dir2.join("a.md"), "# A\n\nNothing named.\n"); put(&dir2.join("b.md"), "# B\n\nNothing named.\n");
        let doc2 = doc_at(&dir2.join("b.md"));
        assert!(inherited_root(&doc2).is_none());
        std::thread::sleep(Duration::from_millis(20));
        put(&dir2.join("c.md"), LESSON); put(&b.join("new/01_mlp.py"), ""); put(&b.join("new/02_attn.py"), "");
        assert_eq!(inherited_root(&doc2).map(|r| r.0), Some(b.join("new")));

        // the worst case: every sibling names source files, and none of them exists
        let dir = b.join("code/docs");
        let code = page("<p>The forward pass is in <code>model/forward.py</code> and the loop in train.py; see also <code>kernels/matmul.c</code>.</p>\n");
        for n in 0..25 { put(&dir.join(format!("part{n:02}.html")), &code); }
        put(&dir.join("last.md"), "# Last\n\nNothing named.\n");
        let (found, ms) = timed(&doc_at(&dir.join("last.md")));
        assert!(found.is_none());
        println!("sibling search, 20 documents of {} kB that name source files, none of which exists: {ms:.0} ms; build: {build}", code.len() / 1000);
        assert!(ms < 10_000.0, "{ms:.0} ms");
        // for scale: what opening one such document costs by itself
        let t = Instant::now(); let text = store::strip_html(&code); let strip = t.elapsed().as_secs_f64() * 1e3;
        let t = Instant::now(); let refs = work::path_refs(&text); let words = t.elapsed().as_secs_f64() * 1e3;
        println!("for scale, one such document parsed as when it is opened: HTML to text {strip:.0} ms, text to file names {words:.0} ms ({} names)", refs.len());

        // code_refs() finds what path_refs() finds, for source files
        let text = "Run `01_mlp.py`, then (kernels/matmul.c:12). See notes.md, v1.2, https://example.org/a.py and train.py. Again 01_mlp.py; ünïcode»x.rs.";
        let want: Vec<(String, u32)> = work::path_refs(text).into_iter().filter(|r| work::is_code(&r.0)).collect();
        assert_eq!(code_refs(text), want);
        assert_eq!(want.iter().map(|r| r.0.as_str()).collect::<Vec<_>>(), ["01_mlp.py", "kernels/matmul.c", "train.py"]);
        assert!(names_code("run train.py now") && names_code("see a.rs") && names_code("x.py"));
        assert!(!names_code("see notes.txt. Then img/pass.svg, v1.2 and e.g. this") && !names_code("a.python b.c0mpiled") && !names_code("ends with a dot."));
        fs::remove_dir_all(b.parent().unwrap()).unwrap();
    }

    #[test]
    fn config_of_the_coach() {
        let c = Cfg::load();
        assert_eq!((c.enabled, c.model.as_str(), c.max_per_hour, c.min_gap, c.timeout), (true, "haiku", 20, Duration::from_secs(15), Duration::from_secs(20)));
        assert_eq!(config()["claude"]["settingSources"], "", "no settings file, hook or CLAUDE.md is loaded by default");
    }
}
