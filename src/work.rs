//! work.rs - the workspace beside the document: what the document is, which project it refers
//! to, the code it talks about, a terminal, and the state of the machine.
//!
//! ```text
//!   open document
//!        │ analyse(): local signals only, a few milliseconds
//!        ▼
//!   kind (learning | spec | reference | ops)  +  project root  +  files the text names
//!        │                                         │
//!        │ learning, no project                    │ project found
//!        ▼                                         ▼
//!   scratch directory                      index of files and definitions
//!   <data>/work/<doc>/                      links_for(block) -> file:lines   (instant, local)
//!                                           map()            -> links, flow, commands (one Claude call, cached)
//! ```
use crate::claude::{self, OnceOpts};
use crate::http::{Request, Response};
use crate::pty::Term;
use crate::server::Ctx;
use crate::store::{self, Doc};
use crate::util::*;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const CODE_EXT: &[&str] = &["rs", "py", "js", "mjs", "ts", "tsx", "jsx", "go", "c", "h", "cc", "cpp", "hpp", "java", "kt", "rb", "sh", "lua", "swift", "zig", "cs", "php"];
const TEXT_EXT: &[&str] = &["toml", "json", "yaml", "yml", "md", "txt", "html", "css", "sql", "ini", "cfg", "conf", "proto", "mk"];
const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", "dist", "build", ".venv", "venv", "__pycache__", "vendor", ".next", ".cache", ".idea", ".vscode"];
const BUILD_FILES: &[&str] = &["Makefile", "makefile", "GNUmakefile", "justfile", "Justfile", "Dockerfile"];          // listed though they have no extension
const MAX_FILES: usize = 4000;

/// Space - what is known about one open document's workspace.
pub struct Space {
    pub kind: Mutex<String>,
    pub mode: String,                      // "project" or "learning"
    pub root: PathBuf,
    pub analysis: Value,
    term: Mutex<Option<Arc<Term>>>,
    mapping: AtomicBool,
}

/// Index - the files of a project and where its functions, classes and types are defined.
pub struct Index {
    pub files: Vec<String>,
    mtimes: Vec<u64>,
    per_file: Vec<Vec<(String, u32)>>,               // definitions of each file: (name, line)
    defs: HashMap<String, Vec<(u32, u32)>>,          // name -> (file number, line)
    built: std::time::Instant,
}

#[derive(Default)]
pub struct Work {
    spaces: Mutex<HashMap<String, Arc<Space>>>,
    indexes: Mutex<HashMap<PathBuf, Arc<Index>>>,
    cpu: Mutex<(u64, u64)>,
    auto_maps: Mutex<Vec<u64>>,                      // times of the map calls made without being asked
}

// ------------------------------------------------------------------------------------ analysis

fn count(hay: &str, needle: &str) -> usize { hay.matches(needle).count() }
/// SCRATCH - prefix of file names that live in the document's scratch directory instead of the project.
pub const SCRATCH: &str = "@scratch/";
pub fn scratch_dir(doc_id: &str) -> PathBuf { dirs().data.join("work").join(doc_id) }
fn ext_of(p: &str) -> &str { p.rsplit_once('.').map(|(_, e)| e).filter(|e| !e.contains('/')).unwrap_or("") }

/// path_refs() - file paths the text names, with an optional line: `src/a.rs`, `shop/cart.py:12`.
pub fn path_refs(text: &str) -> Vec<(String, u32)> {
    let mut out: Vec<(String, u32)> = Vec::new();
    for raw in text.split(|c: char| c.is_whitespace() || "()[]{}<>\"'`,;|".contains(c)) {
        let tok = raw.trim_end_matches(['.', ':', '!', '?']).trim_start_matches("./");
        if tok.len() < 3 || tok.len() > 140 || tok.contains("://") || tok.starts_with('/') || tok.contains("..") { continue; }
        let (path, line) = match tok.rsplit_once(':') { Some((p, l)) if !l.is_empty() && l.chars().all(|c| c.is_ascii_digit()) => (p, l.parse().unwrap_or(0)), _ => (tok, 0) };
        let ext = ext_of(path);
        if !(CODE_EXT.contains(&ext) || TEXT_EXT.contains(&ext)) { continue; }
        if !path.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+@".contains(c)) { continue; }
        if !out.iter().any(|(p, _)| p == path) { out.push((path.to_string(), line)); }
        if out.len() >= 200 { break; }
    }
    out
}

fn git_root(start: &Path) -> Option<PathBuf> {
    let mut d = Some(start);
    for _ in 0..10 { let p = d?; if p.join(".git").exists() { return Some(p.to_path_buf()); } d = p.parent(); }
    None
}
/// repos_under() - @dir if it is a repository, else the repositories directly inside it.
fn repos_under(dir: &Path) -> Vec<PathBuf> {
    if dir.join(".git").exists() { return vec![dir.to_path_buf()]; }
    let Ok(rd) = fs::read_dir(dir) else { return vec![] };
    rd.flatten().take(300).map(|e| e.path()).filter(|p| p.join(".git").exists()).collect()
}
/// remote_of() - "owner/name" of the origin remote, read from .git/config.
fn remote_of(root: &Path) -> String {
    let cfg = fs::read_to_string(root.join(".git/config")).unwrap_or_default();
    let mut in_origin = false;
    for l in cfg.lines() {
        let l = l.trim();
        if l.starts_with('[') { in_origin = l.starts_with("[remote \"origin\""); continue; }
        if in_origin { if let Some(url) = l.strip_prefix("url").map(|r| r.trim_start_matches([' ', '='])) {
            let tail = url.rsplit_once("github.com").map(|(_, t)| t).unwrap_or(url).trim_start_matches([':', '/']).trim_end_matches('/').trim_end_matches(".git");
            let mut parts = tail.rsplit('/');
            let (name, owner) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
            return if owner.is_empty() { name.to_string() } else { format!("{owner}/{name}") };
        } }
    }
    String::new()
}
fn head_of(root: &Path) -> (String, String) {
    let head = fs::read_to_string(root.join(".git/HEAD")).unwrap_or_default();
    let Some(r) = head.trim().strip_prefix("ref: ") else { return (String::new(), head.trim().chars().take(12).collect()) };
    let commit = fs::read_to_string(root.join(".git").join(r)).unwrap_or_default();
    (r.rsplit('/').next().unwrap_or("").to_string(), commit.trim().chars().take(12).collect())
}

const KINDS: &[(&str, &[(&str, f64)])] = &[
    ("spec", &[("requirements", 3.0), ("acceptance criteria", 4.0), ("user story", 3.0), ("user stories", 3.0), ("non-goals", 4.0), ("out of scope", 3.0), ("milestone", 2.0), ("stakeholder", 2.0), ("prd", 3.0), ("success metric", 3.0), ("deliverable", 2.0), ("design doc", 3.0), ("proposal", 1.5), ("open questions", 2.5), (" must ", 0.4), (" shall ", 1.0), ("implementation notes", 2.5), ("owner:", 2.0), ("status: draft", 3.0)]),
    ("learning", &[("key points", 3.0), ("worked example", 3.0), ("glossary", 2.5), ("exercise", 2.0), ("chapter", 1.5), ("tutorial", 3.0), ("this document describes", 2.0), ("in this section", 1.5), ("intuition", 2.0), ("recall that", 2.0), ("for example", 0.7), ("lesson", 2.0), ("definition", 1.0), ("from scratch", 2.0), ("explains", 1.0), ("we compute", 2.0), (" where ", 0.2)]),
    ("ops", &[("runbook", 4.0), ("incident", 2.5), ("rollback", 3.0), ("on-call", 3.0), ("postmortem", 4.0), ("playbook", 3.0), ("troubleshooting", 2.5), ("deploy", 1.5), ("alert", 1.0), ("mitigation", 2.5)]),
    ("reference", &[("api reference", 4.0), ("synopsis", 3.0), ("return value", 2.0), ("returns:", 1.5), ("configuration reference", 4.0), ("man page", 3.0), ("usage:", 1.5), ("installation", 1.5), ("getting started", 1.5), ("changelog", 2.0)]),
];

/// analyse() - decide what a document is and which project it refers to, from local signals only.
///
/// Kind: weighted keyword counts per kind (each word counted at most 6 times), plus 6 for a telling
/// file name. A kind is stated only with a score of 6 or more that is at least 1.5 times the
/// runner-up; otherwise the kind is "other" and nothing is assumed. A later reading by Claude
/// (see map()) replaces this guess.
/// Project: every candidate repository gets points; the best with 3 or more wins.
///   +5  the document lies inside the repository
///   +2  per file path named in the text that exists there (at most 10 files)
///   +6  the text holds a github.com URL of its origin remote
///   +2  the text names the repository directory
/// A folder that is no repository is a candidate too when it is the document's directory or one
/// of the two above it (never the home directory): the lesson files beside a course document.
/// It scores by the files named and needs two code files, or one named three times; see
/// coach::folder_points() and coach::refused(). A document that names no project takes the
/// folder of its directory (coach::inherited_root()).
pub fn analyse(doc: &Doc) -> Space { analyse_with(doc, &read_json(&store::doc_dir(&doc.id).join("work.json")).unwrap_or(Value::Null)) }

/// analyse_with() - analyse(), with the reader's own correction applied on top of the guess.
/// @fix: {kind, project} as stored by PUT /api/doc/:id/work. `kind` replaces the kind found.
///       `project` is the root of the project to use, or "none" for the scratch directory.
pub fn analyse_with(doc: &Doc, fix: &Value) -> Space {
    let text = store::doc_text(doc, 300_000);
    let low = text.to_lowercase();
    let name_low = doc.name.to_lowercase();
    let mut scores: Vec<(&str, f64)> = KINDS.iter().map(|(k, words)| (*k, words.iter().map(|(w, wt)| wt * count(&low, w).min(6) as f64).sum())).collect();
    for (k, hints) in [("spec", &["prd", "spec", "rfc", "design", "requirements", "proposal"][..]), ("learning", &["tutorial", "guide", "course", "lesson", "learn", "intro", "notes"][..]), ("ops", &["runbook", "playbook", "postmortem"][..]), ("reference", &["readme", "reference", "manual", "changelog", "api"][..])] {
        if hints.iter().any(|h| name_low.contains(h)) { if let Some(s) = scores.iter_mut().find(|s| s.0 == k) { s.1 += 6.0; } }
    }
    scores.sort_by(|a, b| b.1.total_cmp(&a.1));
    let total: f64 = scores.iter().map(|s| s.1).sum();
    let (kind, confidence) = if scores[0].1 < 6.0 || scores[0].1 < 1.5 * scores[1].1 { ("other", 0.0) } else { (scores[0].0, scores[0].1 / total.max(1e-9)) };
    let kind_fix = fix["kind"].as_str().filter(|k| ["spec", "learning", "reference", "ops", "other"].contains(k));
    let kind = kind_fix.unwrap_or(kind);

    let refs = path_refs(&text);
    let mut cands: Vec<PathBuf> = Vec::new();
    let inside_repo = git_root(&doc.dir);
    if let Some(r) = &inside_repo { cands.push(r.clone()); }
    if let Some(roots) = config()["projectRoots"].as_array() { for r in roots.iter().filter_map(Value::as_str) { cands.extend(repos_under(&expand(r))); } }
    if let Some(parent) = doc.dir.parent() { cands.extend(repos_under(&doc.dir)); cands.extend(repos_under(parent)); }
    cands.sort(); cands.dedup();
    let repos = cands.len();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut up = Some(doc.dir.as_path());
    for _ in 0..3 {
        let Some(p) = up else { break };
        if p.parent().is_none() || home.as_deref().is_some_and(|h| h.starts_with(p)) { break; }
        if !cands.iter().any(|c| c == p) && crate::coach::refused(p).is_empty() { cands.push(p.to_path_buf()); }
        up = p.parent();
    }
    let mut best: Option<(f64, PathBuf, Vec<String>, Vec<Value>)> = None;
    let mut seen: Vec<Value> = Vec::new();          // every candidate that scored: the reader may pick another one
    for (i, root) in cands.into_iter().enumerate() {
        let folder = i >= repos;
        let (mut pts, mut why, mut found) = (0.0, Vec::new(), Vec::new());
        if inside_repo.as_deref() == Some(&root) { pts += 5.0; why.push("the document is inside this repository".to_string()); }
        for (p, line) in &refs { if found.len() < 10 && root.join(p).is_file() { found.push(json!({ "path": p, "line": line })); } }
        if folder { match crate::coach::folder_points(&root, &doc.dir, &refs, &text, &mut found) { Some((extra, reasons)) => { pts += extra; why.extend(reasons); } None => continue } }
        if !found.is_empty() { pts += 2.0 * found.len() as f64; why.push(format!("{} file path{} named in the text exist{} {}", found.len(), if found.len() == 1 { "" } else { "s" }, if found.len() == 1 { "s" } else { "" }, if folder { "in this folder" } else { "here" })); }
        let remote = remote_of(&root);
        if remote.contains('/') && low.contains(&format!("github.com/{}", remote.to_lowercase())) { pts += 6.0; why.push(format!("the text links to github.com/{remote}")); }
        let dir_name = root.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
        if dir_name.len() >= 4 && low.split(|c: char| !c.is_alphanumeric() && c != '-' && c != '_').any(|w| w == dir_name) { pts += 2.0; why.push(format!("the text names \"{dir_name}\"")); }
        if pts > 0.0 && seen.len() < 8 { seen.push(json!({ "root": root, "name": root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), "score": pts })); }
        if (pts >= 3.0 || folder) && best.as_ref().is_none_or(|b| pts > b.0) { best = Some((pts, root, why, found)); }
    }
    let mut best = best.or_else(|| crate::coach::inherited_root(doc).map(|(root, why)| (0.0, root, vec![why], Vec::new())));
    match fix["project"].as_str() {
        Some("none") => best = None,
        Some(p) if Path::new(p).is_dir() => {
            let root = PathBuf::from(p);
            let found: Vec<Value> = refs.iter().filter(|(f, _)| root.join(f).is_file()).take(10).map(|(f, line)| json!({ "path": f, "line": line })).collect();
            if !seen.iter().any(|c| c["root"] == p) { seen.push(json!({ "root": root, "name": root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), "score": 0 })); }
            best = Some((0.0, root, vec!["you chose this project".to_string()], found));
        }
        _ => {}
    }

    let score_list: Vec<Value> = scores.iter().map(|(k, v)| json!([k, (v * 10.0).round() / 10.0])).collect();
    // A scratch file in the language the document's code is written in, and the command that runs it.
    let lang = [("python", ["import ", "def ", "numpy", "torch"]), ("javascript", ["const ", "function ", "=> ", "console.log"]), ("rust", ["fn ", "let mut ", "impl ", "cargo "])].iter()
        .map(|(l, ws)| (*l, ws.iter().map(|w| count(&low, w)).sum::<usize>())).filter(|x| x.1 >= 3).max_by_key(|x| x.1).map(|x| x.0).unwrap_or("shell");
    let scratch_of = |lang: &str| match lang { "python" => ("scratch.py", "python"), "javascript" => ("scratch.js", "node"), "rust" => ("scratch.rs", "rustc"), _ => ("scratch.sh", "sh") };
    let mut reasons = vec![if kind_fix.is_some() { format!("you set the kind to {}", if kind == "other" { "document" } else { kind }) } else if kind == "other" { "no kind stands out".to_string() } else { format!("reads as {kind} ({:.0} % of keyword weight)", confidence * 100.0) }];
    let kind_by = if kind_fix.is_some() { "reader" } else { "words" };
    match best {
        Some((pts, root, why, found)) => {
            crate::coach::remember_root(&doc.dir, &root);
            reasons.extend(why);
            let (branch, head) = head_of(&root);
            // The files the text names say more about the language than its words do.
            let by_ext = |exts: &[&str]| found.iter().filter(|f| exts.contains(&ext_of(f["path"].as_str().unwrap_or("")))).count();
            let named = [("python", by_ext(&["py"])), ("javascript", by_ext(&["js", "mjs", "ts", "tsx", "jsx"])), ("rust", by_ext(&["rs"]))];
            let lang = named.iter().filter(|x| x.1 > 0).max_by_key(|x| x.1).map(|x| x.0).unwrap_or(lang);
            let (file, run) = scratch_of(lang);
            // The scratch file of a project lives outside it, under the name "@scratch/…": trying something must not litter the project.
            let outside = scratch_dir(&doc.id).join(file);
            let cmd = if lang == "rust" { format!("rustc {0} -o {1} && {1}", outside.display(), outside.with_extension("").display()) } else { format!("{run} {}", outside.display()) };
            // "show" is the short form a chip displays: the scratch directory written as in the editor's path box.
            let show = if lang == "rust" { format!("rustc {SCRATCH}{file} && run") } else { format!("{run} {SCRATCH}{file}") };
            let analysis = json!({ "kind": kind, "kindBy": kind_by, "confidence": confidence, "scores": score_list, "mode": "project", "reasons": reasons, "score": pts, "refs": found, "candidates": seen,
                "lang": lang, "scratch": format!("{SCRATCH}{file}"), "commands": [{ "label": "run the scratch file", "cmd": cmd, "show": show, "scratch": true }],
                "project": { "name": root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), "root": root, "remote": remote_of(&root), "branch": branch, "head": head, "git": root.join(".git").exists() } });
            Space { kind: Mutex::new(kind.into()), mode: "project".into(), root, analysis, term: Mutex::new(None), mapping: AtomicBool::new(false) }
        }
        None => {
            let root = scratch_dir(&doc.id);
            let (file, run) = scratch_of(lang);
            reasons.push(if fix["project"] == "none" { "you chose no project: a scratch directory is used".to_string() } else { "no project matches: a scratch directory is used".to_string() });
            let run = if lang == "rust" { "rustc scratch.rs && ./scratch".to_string() } else { format!("{run} {file}") };
            let analysis = json!({ "kind": kind, "kindBy": kind_by, "confidence": confidence, "scores": score_list, "mode": "learning", "reasons": reasons, "refs": [], "candidates": seen, "lang": lang, "scratch": file, "commands": [{ "label": "run the scratch file", "cmd": run, "scratch": true }], "project": Value::Null });
            Space { kind: Mutex::new(kind.into()), mode: "learning".into(), root, analysis, term: Mutex::new(None), mapping: AtomicBool::new(false) }
        }
    }
}

// ------------------------------------------------------------------------------------ index and links

fn is_ident_start(c: char) -> bool { c.is_ascii_alphabetic() || c == '_' }
fn ident_at(s: &str) -> &str { let end = s.char_indices().find(|(_, c)| !(c.is_ascii_alphanumeric() || *c == '_')).map(|(i, _)| i).unwrap_or(s.len()); &s[..end] }

const DEF_WORDS: &[&str] = &["fn", "def", "class", "function", "struct", "enum", "trait", "impl", "func", "type", "interface", "const", "static", "module", "mod"];
const DEF_SKIP: &[&str] = &["pub", "pub(crate)", "pub(super)", "async", "export", "default", "unsafe", "extern", "static", "abstract", "final", "public", "private", "protected", "inline"];

/// def_name() - the name a line defines, if it starts a definition: `pub async fn run(` -> "run".
pub fn def_name(line: &str) -> Option<&str> {
    let mut rest = line.trim_start();
    for _ in 0..4 {
        let word = rest.split([' ', '\t']).next()?;
        if DEF_WORDS.contains(&word) {
            let after = rest[word.len()..].trim_start();
            let name = ident_at(after);
            return (name.len() >= 3 && after.starts_with(is_ident_start)).then_some(name);
        }
        if !DEF_SKIP.contains(&word) { return None; }
        rest = rest[word.len()..].trim_start();
    }
    None
}

/// build_index() - list the project's files and the definitions in its code.
/// @old: an earlier index of the same root; files whose modification time is unchanged are not read again.
pub fn build_index(root: &Path, old: Option<&Index>) -> Index {
    let known: HashMap<&str, usize> = old.map(|o| o.files.iter().enumerate().map(|(i, f)| (f.as_str(), i)).collect()).unwrap_or_default();
    let mut found: Vec<(String, u64, PathBuf, bool)> = Vec::new();          // relative path, mtime, full path, is code
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() { if !SKIP_DIRS.contains(&name.as_str()) && !name.starts_with('.') { stack.push(e.path()); } continue; }
            if !ft.is_file() || name.starts_with('.') || found.len() >= MAX_FILES { continue; }
            let ext = ext_of(&name);
            if !(CODE_EXT.contains(&ext) || TEXT_EXT.contains(&ext) || BUILD_FILES.contains(&name.as_str())) { continue; }
            let Ok(meta) = e.metadata() else { continue };
            let rel = e.path().strip_prefix(root).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| name.clone());
            found.push((rel, mtime_of(&meta), e.path(), CODE_EXT.contains(&ext) && meta.len() <= 300_000));
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0));
    let mut ix = Index { files: Vec::with_capacity(found.len()), mtimes: Vec::with_capacity(found.len()), per_file: Vec::with_capacity(found.len()), defs: HashMap::new(), built: std::time::Instant::now() };
    for (n, (rel, mtime, path, code)) in found.into_iter().enumerate() {
        let list = match (old, known.get(rel.as_str())) {
            (Some(o), Some(&i)) if o.mtimes[i] == mtime => o.per_file[i].clone(),
            _ if code => fs::read_to_string(&path).map(|src| src.lines().enumerate().filter_map(|(i, l)| def_name(l).map(|d| (d.to_string(), i as u32 + 1))).collect()).unwrap_or_default(),
            _ => Vec::new(),
        };
        for (name, line) in &list { ix.defs.entry(name.clone()).or_default().push((n as u32, *line)); }
        ix.files.push(rel); ix.mtimes.push(mtime); ix.per_file.push(list);
    }
    ix
}
fn mtime_of(m: &fs::Metadata) -> u64 { m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0) }

/// relocate() - keep a stored line range right after the file changed.
///
/// A link made by Claude records the text of its first line (@anchor). If that line has moved, the
/// range moves with it to the nearest line with the same text. Return None when the line is gone.
pub fn relocate(lines: &[&str], start: usize, end: usize, anchor: &str) -> Option<(usize, usize)> {
    let len = end.saturating_sub(start);
    if anchor.is_empty() { return (start >= 1 && start <= lines.len()).then(|| (start, (start + len).min(lines.len()))); }
    if lines.get(start.wrapping_sub(1)).is_some_and(|l| l.trim() == anchor) { return Some((start, (start + len).min(lines.len()))); }
    let at = lines.iter().enumerate().filter(|(_, l)| l.trim() == anchor).map(|(i, _)| i + 1).min_by_key(|i| i.abs_diff(start))?;
    Some((at, (at + len).min(lines.len())))
}

/// def_end() - the last line of the definition that starts at @start (1-based), by indentation.
fn def_end(lines: &[&str], start: usize) -> usize {
    let indent = |l: &str| l.len() - l.trim_start().len();
    let base = indent(lines[start - 1]);
    let mut end = start;
    for (j, l) in lines.iter().enumerate().skip(start).take(120) {
        if l.trim().is_empty() { continue; }
        if indent(l) <= base { if l.trim_start().starts_with(['}', ')', ']']) { end = j + 1; } break; }
        end = j + 1;
    }
    end
}

/// links_for() - the code a passage probably refers to: files it names and definitions of the identifiers it uses.
pub fn links_for(text: &str, root: &Path, ix: &Index) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let push = |file: &str, start: usize, why: String, out: &mut Vec<Value>| {
        if out.iter().any(|l| l["file"] == file && l["start"] == start) || out.len() >= 6 { return; }
        let src = fs::read_to_string(root.join(file)).unwrap_or_default();
        let lines: Vec<&str> = src.lines().collect();
        let start = start.clamp(1, lines.len().max(1));
        let end = if lines.is_empty() { start } else if def_name(lines[start - 1]).is_some() { def_end(&lines, start) } else { (start + 11).min(lines.len()) };
        out.push(json!({ "file": file, "start": start, "end": end, "why": why, "source": "local" }));
    };
    // identifiers written like code: name( , snake_case, camelCase
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if !is_ident_start(chars[i]) || (i > 0 && (chars[i - 1].is_alphanumeric() || chars[i - 1] == '_')) { i += 1; continue; }
        let mut j = i; while j < chars.len() && (chars[j].is_ascii_alphanumeric() || chars[j] == '_') { j += 1; }
        let name: String = chars[i..j].iter().collect();
        let call = chars.get(j) == Some(&'(');
        let codey = call || name.contains('_') || name.chars().zip(name.chars().skip(1)).any(|(a, b)| a.is_lowercase() && b.is_uppercase());
        if codey && name.len() >= 4 { if let Some(places) = ix.defs.get(&name) { for (f, line) in places.iter().take(2) { push(&ix.files[*f as usize], *line as usize, format!("defines {name}"), &mut out); } } }
        i = j;
    }
    for (p, line) in path_refs(text) {
        let hit = if ix.files.iter().any(|f| *f == p) { Some(p.clone()) } else { let suffix = format!("/{p}"); let m: Vec<&String> = ix.files.iter().filter(|f| f.ends_with(&suffix)).collect(); (m.len() == 1).then(|| m[0].clone()) };
        // A file whose definition is already linked is not offered a second time from its first line.
        if let Some(f) = hit { if line > 0 || !out.iter().any(|l| l["file"] == f.as_str()) { push(&f, line.max(1) as usize, "named in the text".to_string(), &mut out); } }
    }
    out
}

// ------------------------------------------------------------------------------------ the machine

/// sys() - processor, memory and graphics state. CPU use is measured since the previous call.
fn sys(work: &Work) -> Value {
    let read = || -> (u64, u64, usize) {
        let s = fs::read_to_string("/proc/stat").unwrap_or_default();
        let cores = s.lines().filter(|l| l.starts_with("cpu") && l.as_bytes().get(3).is_some_and(u8::is_ascii_digit)).count();
        let v: Vec<u64> = s.lines().next().unwrap_or("").split_whitespace().skip(1).filter_map(|x| x.parse().ok()).collect();
        (v.iter().take(8).sum(), v.get(3).copied().unwrap_or(0) + v.get(4).copied().unwrap_or(0), cores.max(1))
    };
    let mut prev = work.cpu.lock().unwrap();
    if prev.0 == 0 { let (t, i, _) = read(); *prev = (t, i); std::thread::sleep(Duration::from_millis(120)); }
    let (total, idle, cores) = read();
    let (dt, di) = (total.saturating_sub(prev.0).max(1), idle.saturating_sub(prev.1));
    *prev = (total, idle);
    let mem = fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let kb = |key: &str| mem.lines().find(|l| l.starts_with(key)).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
    let load = fs::read_to_string("/proc/loadavg").ok().and_then(|l| l.split_whitespace().next().and_then(|v| v.parse::<f64>().ok())).unwrap_or(0.0);
    json!({ "cpu": ((1.0 - di as f64 / dt as f64) * 1000.0).round() / 10.0, "cores": cores, "load": load,
        "memUsedMB": (kb("MemTotal:") - kb("MemAvailable:").min(kb("MemTotal:"))) / 1024, "memTotalMB": kb("MemTotal:") / 1024, "gpu": gpus() })
}

/// gpus() - graphics processors that can report their load: NVIDIA through nvidia-smi, AMD through sysfs.
fn gpus() -> Vec<Value> {
    let mut out = Vec::new();
    let smi = std::env::var("PATH").unwrap_or_default().split(':').map(|d| Path::new(d).join("nvidia-smi")).find(|p| p.is_file());
    if let Some(smi) = smi {
        if let Ok(o) = std::process::Command::new(smi).args(["--query-gpu=name,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]).output() {
            for l in String::from_utf8_lossy(&o.stdout).lines() {
                let f: Vec<&str> = l.split(',').map(str::trim).collect();
                if f.len() >= 4 { out.push(json!({ "name": f[0], "util": f[1].parse::<f64>().unwrap_or(0.0), "memUsedMB": f[2].parse::<u64>().unwrap_or(0), "memTotalMB": f[3].parse::<u64>().unwrap_or(0) })); }
            }
        }
    }
    if let Ok(rd) = fs::read_dir("/sys/class/drm") {
        for e in rd.flatten() {
            let dev = e.path().join("device");
            if let Ok(busy) = fs::read_to_string(dev.join("gpu_busy_percent")) {
                let mb = |f: &str| fs::read_to_string(dev.join(f)).ok().and_then(|v| v.trim().parse::<u64>().ok()).unwrap_or(0) / (1 << 20);
                out.push(json!({ "name": e.file_name().to_string_lossy(), "util": busy.trim().parse::<f64>().unwrap_or(0.0), "memUsedMB": mb("mem_info_vram_used"), "memTotalMB": mb("mem_info_vram_total") }));
            }
        }
    }
    out
}

/// ssh_hosts() - host aliases from ~/.ssh/config, patterns left out.
fn ssh_hosts() -> Vec<String> {
    let cfg = fs::read_to_string(std::env::var("MARGIN_SSH_CONFIG").map(PathBuf::from).unwrap_or_else(|_| home().join(".ssh/config"))).unwrap_or_default();
    let mut out: Vec<String> = Vec::new();
    for l in cfg.lines() {
        let l = l.trim();
        if l.len() > 5 && l[..5].eq_ignore_ascii_case("host ") { for h in l[5..].split_whitespace() { if !h.contains(['*', '?', '!']) && !out.iter().any(|o| o == h) { out.push(h.to_string()); } } }
    }
    out.truncate(40);
    out
}

/// redact() - hide what looks like a credential in text that is about to be sent to Claude.
/// @names: also hide the value after a key name ("token", "password", "API_KEY", ...) that is
///         directly followed by `=` or `:`. Used for terminal output and for files that hold
///         settings; not for source code, where `token = next()` is ordinary.
///
/// Always hidden: a word with a well-known credential prefix and 12 or more key characters, the
/// word after "Bearer", and the password in scheme://user:password@host.
pub fn redact(text: &str, names: bool) -> String {
    const NAMES: &[&str] = &["_key", "apikey", "api-key", "token", "secret", "password", "passwd", "authorization"];
    const PREFIXES: &[&str] = &["sk-", "ghp_", "gho_", "ghs_", "github_pat_", "xoxb-", "xoxp-", "AKIA", "glpat-"];
    fn hide_word(word: &str) -> String {
        let mut w = word.to_string();
        for p in PREFIXES {
            if let Some(i) = w.find(p) {
                let run = w[i + p.len()..].bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-').count();
                if run >= 12 { w.replace_range(i..i + p.len() + run, "[hidden]"); }
            }
        }
        if let (Some(a), Some(at)) = (w.find("://"), w.find('@')) {
            if at > a + 3 { if let Some(c) = w[a + 3..at].find(':') { w.replace_range(a + 3 + c + 1..at, "[hidden]"); } }
        }
        w
    }
    // value_start() - where the value begins on a line like `API_KEY = "..."`, if the line is one.
    fn value_start(body: &str) -> Option<usize> {
        let low = body.to_ascii_lowercase();
        let mut best: Option<usize> = None;
        for n in NAMES {
            for (i, _) in low.match_indices(n) {
                let after = i + n.len();
                let skip = low[after..].bytes().take_while(|b| matches!(b, b'"' | b'\'' | b' ')).count();
                if matches!(low.as_bytes().get(after + skip), Some(b'=') | Some(b':')) { best = Some(best.map_or(after + skip + 1, |b| b.min(after + skip + 1))); }
            }
        }
        best
    }
    let mut out = String::with_capacity(text.len());
    for line in text.split_inclusive('\n') {
        let (body, nl) = match line.strip_suffix('\n') { Some(b) => (b, "\n"), None => (line, "") };
        match value_start(body).filter(|c| names && !body[*c..].trim().is_empty()) {
            Some(c) => { out.push_str(&body[..c]); out.push_str(" [hidden]"); }
            None => {
                let mut hide_next = false;
                for (k, word) in body.split(' ').enumerate() {
                    if k > 0 { out.push(' '); }
                    if hide_next && !word.is_empty() { out.push_str("[hidden]"); } else { out.push_str(&hide_word(word)); }
                    hide_next = word == "Bearer";
                }
            }
        }
        out.push_str(nl);
    }
    out
}
/// holds_settings() - true for a file whose name says it holds settings or credentials.
fn holds_settings(file: &str) -> bool {
    let name = file.rsplit('/').next().unwrap_or(file).to_ascii_lowercase();
    name.contains("env") || name.contains("secret") || name.contains("credential") || ["pem", "key", "ini", "cfg", "conf", "toml", "yaml", "yml", "json"].contains(&ext_of(&name))
}

/// screenshot() - run the configured capture command (default `grim -`) and return its PNG output.
pub fn screenshot() -> Option<(String, String)> {
    let cmd = cfg_str("screen", "command");
    let mut parts = cmd.split_whitespace();
    let out = std::process::Command::new(parts.next()?).args(parts).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output().ok()?;
    (out.status.success() && out.stdout.len() > 100 && out.stdout.len() < 12_000_000 && out.stdout.starts_with(b"\x89PNG"))
        .then(|| ("image/png".to_string(), base64::engine::general_purpose::STANDARD.encode(&out.stdout)))
}

// ------------------------------------------------------------------------------------ Work

const MAP_SCHEMA: &str = r#"{"type":"object","properties":{"kind":{"type":"string","enum":["learning","spec","reference","ops","other"]},"summary":{"type":"string"},"links":{"type":"array","items":{"type":"object","properties":{"block":{"type":"string"},"file":{"type":"string"},"start":{"type":"integer"},"end":{"type":"integer"},"why":{"type":"string"}},"required":["block","file","start","end"]}},"flow":{"type":"object","properties":{"title":{"type":"string"},"steps":{"type":"array","items":{"type":"object","properties":{"label":{"type":"string"},"file":{"type":"string"},"start":{"type":"integer"},"end":{"type":"integer"}},"required":["label"]}}},"required":["title","steps"]},"commands":{"type":"array","items":{"type":"object","properties":{"label":{"type":"string"},"cmd":{"type":"string"}},"required":["label","cmd"]}}},"required":["kind","summary","links","flow","commands"]}"#;

const MAP_PROMPT: &str = "You connect a document to the code of the project it refers to. You are given the document's blocks (id, text) and the project's file list. Use Read, Grep and Glob in the project to find, for each block that talks about specific code, the file and the line range it most probably refers to. Give at most 30 links, only where you checked the lines. Then describe the main flow the document is about (the hot path) as 3 to 7 steps in order, each with the file and lines that carry it out. Then list at most 5 shell commands a developer of this project runs often (build, test, run), taken from the project's own files. Write plainly. Answer with the JSON object only.";

fn editor_cmd() -> String { config()["editor"].as_str().unwrap_or("builtin").to_string() }
/// local_commands() - the commands a project's own files declare: build, test, run. No guessing beyond them.
pub fn local_commands(root: &Path) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut add = |label: &str, cmd: String| { if out.len() < 5 && !out.iter().any(|c| c["cmd"] == cmd.as_str()) { out.push(json!({ "label": label, "cmd": cmd })); } };
    if root.join("Cargo.toml").is_file() { add("build", "cargo build".into()); add("test", "cargo test".into()); }
    if let Some(pkg) = read_json(&root.join("package.json")) {
        for name in ["test", "build", "dev", "start"] { if pkg["scripts"][name].is_string() { add(name, if name == "test" { "npm test".into() } else { format!("npm run {name}") }); } }
    }
    if let Ok(mk) = fs::read_to_string(root.join("Makefile")) {
        for name in ["build", "test", "check", "run"] { if mk.lines().any(|l| l.strip_prefix(name).is_some_and(|r| r.starts_with(':') && !r.starts_with(":="))) { add(name, format!("make {name}")); } }
    }
    if root.join("go.mod").is_file() { add("build", "go build ./...".into()); add("test", "go test ./...".into()); }
    if root.join("pytest.ini").is_file() || root.join("tests").is_dir() && (root.join("pyproject.toml").is_file() || root.join("setup.py").is_file()) { add("test", "python -m pytest -q".into()); }
    out
}
/// merged_commands() - Claude's commands for the project first, then the declared ones not already listed.
fn merged_commands(root: &Path, from_bundle: &Value) -> Vec<Value> {
    let mut out: Vec<Value> = from_bundle.as_array().cloned().unwrap_or_default();
    for c in local_commands(root) { if out.len() < 6 && !out.iter().any(|o| o["cmd"] == c["cmd"]) { out.push(c); } }
    out
}

/// all_commands() - what the Terminal tab offers: the project's commands, then the command that runs the scratch file.
/// The analysis carries the scratch command; a folder project declares nothing else, and must not come back empty.
fn all_commands(s: &Space, from_bundle: &Value) -> Vec<Value> {
    let mut out = if s.mode == "project" { merged_commands(&s.root, from_bundle) } else { Vec::new() };
    for c in s.analysis["commands"].as_array().into_iter().flatten() { if !out.iter().any(|o| o["cmd"] == c["cmd"]) { out.push(c.clone()); } }
    out
}

/// program_exists() - true if @name is an executable file, looked up in PATH unless it holds a slash.
fn program_exists(name: &str) -> bool {
    if name.is_empty() { return false; }
    if name.contains('/') { return Path::new(name).is_file(); }
    std::env::var("PATH").unwrap_or_default().split(':').any(|d| !d.is_empty() && Path::new(d).join(name).is_file())
}

/// within() - whether a path lies under a directory, also when the file does not exist (yet, or any more).
/// @base: the project root or the scratch directory.
/// @path: the file asked for.
///
/// inside() resolves both paths and so refuses a file that is not there: a file removed by another
/// program could then neither be reported as gone nor written again. Here the nearest directory that
/// exists is resolved instead, and what follows it may not climb ("..") or be a link to nowhere.
///
/// Return: true when reading or writing @path stays under @base.
fn within(base: &Path, path: &Path) -> bool {
    if inside(base, path) { return true; }
    if fs::symlink_metadata(path).is_ok() { return false; }          // it exists and resolves elsewhere, or is a link to nowhere
    let mut at = path;
    loop {
        if at.file_name().is_none() { return false; }                // ends in "..", or the root was reached
        let Some(parent) = at.parent() else { return false };
        if fs::symlink_metadata(parent).is_ok() { return inside(base, parent); }
        at = parent;
    }
}

/// editor_excerpt() - the lines the editor shows, as Claude is told them.
/// @work: q.work of the ask body: {file, top, bottom, caret, unsaved, text, total}. With `text` the lines
///        come from the editor's buffer (unsaved text included): at most 80 lines of 200 characters,
///        the first of them being line `top` of `total`. Without it the file is read from disk.
/// Credentials are hidden in both cases (redact()).
pub fn editor_excerpt(root: &Path, file: &str, work: &Value) -> String {
    let mut out = String::new();
    let names = holds_settings(file);
    let put = |n: usize, l: &str, out: &mut String| out.push_str(&format!("{:>5}  {}\n", n, redact(&l.chars().take(200).collect::<String>(), names).trim_end()));          // indentation is kept: it is part of the code
    let caret = work["caret"].as_u64().filter(|c| *c >= 1);
    if let Some(text) = work["text"].as_str() {
        let lines: Vec<&str> = text.split('\n').take(80).collect();
        let top = work["top"].as_u64().unwrap_or(1).clamp(1, 1_000_000) as usize;
        let total = (work["total"].as_u64().unwrap_or(0) as usize).max(top + lines.len() - 1);
        out.push_str(&format!("the editor shows {file}{}, lines {top}-{} of {total}:\n", if work["unsaved"] == true { " (unsaved changes)" } else { "" }, top + lines.len() - 1));
        for (i, l) in lines.iter().enumerate() { put(top + i, l, &mut out); }
        if let Some(c) = caret.filter(|c| *c as usize <= total) { out.push_str(&format!("the caret is on line {c}\n")); }
        return out;
    }
    let path = root.join(file);
    if !inside(root, &path) { return out; }
    let Ok(src) = fs::read_to_string(&path) else { return out };
    let lines: Vec<&str> = src.lines().collect();
    let top = (work["top"].as_u64().unwrap_or(1).max(1) as usize).min(lines.len().max(1));
    let bottom = (work["bottom"].as_u64().unwrap_or(top as u64 + 40) as usize).clamp(top, (top + 80).min(lines.len().max(top)));
    out.push_str(&format!("the editor shows {file}, lines {top}-{bottom} of {}:\n", lines.len()));
    for (i, l) in lines.iter().enumerate().skip(top - 1).take(bottom + 1 - top) { put(i + 1, l, &mut out); }
    if let Some(c) = caret.filter(|c| *c as usize <= lines.len()) { out.push_str(&format!("the caret is on line {c}\n")); }
    out
}

const PLUGIN_TIME: Duration = Duration::from_secs(2);
const PLUGIN_OUT: usize = 64 * 1024;

/// listed_command() - the command the reader wrote for a plugin: config.json, plugins.<plugin>.commands.<name>.
/// It is a string (split at white space) or a list of strings (program and arguments as they are).
/// Return: None when no such command is listed. Nothing from the page takes part in it.
pub fn listed_command(cfg: &Value, plugin: &str, name: &str) -> Option<Vec<String>> {
    let ok = |s: &str| !s.is_empty() && s.len() <= 40 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !ok(plugin) || !ok(name) { return None; }
    let argv: Vec<String> = match &cfg["plugins"][plugin]["commands"][name] {
        Value::String(s) => s.split_whitespace().map(String::from).collect(),
        Value::Array(a) => a.iter().map(|x| x.as_str().map(String::from)).collect::<Option<Vec<_>>>()?,
        _ => return None,
    };
    (!argv.is_empty() && !argv[0].is_empty()).then_some(argv)
}

/// run_listed() - run a listed plugin command: no input, 2 seconds, the first 64 kB of its output.
/// The command runs in the home directory, in a process group of its own, which is killed when the time is up.
/// Return: {ok, code, stdout, truncated, timedOut}.
pub fn run_listed(argv: &[String]) -> Result<Value, String> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    let mut child = std::process::Command::new(&argv[0]).args(&argv[1..]).current_dir(home()).process_group(0)
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn().map_err(|e| format!("{}: {e}", argv[0]))?;
    let mut pipe = child.stdout.take().ok_or("no output pipe")?;
    let kept = Arc::new(Mutex::new((Vec::<u8>::new(), false)));
    let (kept2, (tx, rx)) = (kept.clone(), std::sync::mpsc::channel::<()>());
    // Read to the end even past the limit, so that a command that writes more is not left blocked on a full pipe.
    std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        while let Ok(n) = pipe.read(&mut chunk) {
            if n == 0 { break; }
            let mut k = kept2.lock().unwrap();
            let room = PLUGIN_OUT.saturating_sub(k.0.len());
            k.0.extend_from_slice(&chunk[..n.min(room)]);
            if n > room { k.1 = true; }
        }
        let _ = tx.send(());
    });
    let start = Instant::now();
    let (code, timed_out) = loop {
        match child.try_wait() {
            Ok(Some(st)) => break (st.code().unwrap_or(-1), false),
            Ok(None) if start.elapsed() < PLUGIN_TIME => std::thread::sleep(Duration::from_millis(10)),
            _ => { unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL); } let _ = child.wait(); break (-1, true); }
        }
    };
    let _ = rx.recv_timeout(Duration::from_millis(300));          // a grandchild may still hold the pipe: do not wait for it
    let k = kept.lock().unwrap();
    Ok(json!({ "ok": code == 0 && !timed_out, "code": code, "stdout": String::from_utf8_lossy(&k.0), "truncated": k.1, "timedOut": timed_out }))
}

/// fresh() - bring a stored link's line range up to date with the file; false if its lines are gone.
fn fresh(root: &Path, l: &mut Value) -> bool {
    let (Some(file), Some(start)) = (l["file"].as_str(), l["start"].as_u64()) else { return true };          // a step without code
    let Ok(src) = fs::read_to_string(root.join(file)) else { return false };
    let lines: Vec<&str> = src.lines().collect();
    match relocate(&lines, start as usize, l["end"].as_u64().unwrap_or(start) as usize, l["anchor"].as_str().unwrap_or("")) {
        Some((a, b)) => { l["start"] = json!(a); l["end"] = json!(b); true }
        None => { if let Some(o) = l.as_object_mut() { o.remove("file"); o.remove("start"); o.remove("end"); } false }
    }
}
fn bundle_file(root: &Path) -> PathBuf { dirs().data.join("bundles").join(format!("{}.json", short_id(&root.to_string_lossy()))) }

impl Work {
    /// space() - the workspace of a document, analysed on first use.
    pub fn space(&self, doc: &Doc) -> Arc<Space> {
        if let Some(s) = self.spaces.lock().unwrap().get(&doc.id) { return s.clone(); }
        let s = Arc::new(analyse(doc));
        // Claude's reading of the document, if one was made earlier, replaces the keyword guess.
        if s.analysis["kindBy"] != "reader" { if let Some(k) = read_json(&store::doc_dir(&doc.id).join("map.json")).and_then(|m| m["kind"].as_str().filter(|k| *k != "other").map(String::from)) { *s.kind.lock().unwrap() = k; } }
        self.spaces.lock().unwrap().entry(doc.id.clone()).or_insert(s).clone()
    }
    fn known(&self, id: &str) -> Option<Arc<Space>> { self.spaces.lock().unwrap().get(id).cloned() }
    /// index() - the project's index, brought up to date when it is more than 3 seconds old.
    fn index(&self, root: &Path) -> Arc<Index> {
        let old = self.indexes.lock().unwrap().get(root).cloned();
        if let Some(ix) = &old { if ix.built.elapsed() < Duration::from_secs(3) { return ix.clone(); } }
        let ix = Arc::new(build_index(root, old.as_deref()));
        self.indexes.lock().unwrap().insert(root.to_path_buf(), ix.clone());
        ix
    }
    /// links() - the code a passage refers to: the links of Claude's map that still hold, then
    /// the files and definitions the passage names (links_for()). Local: no Claude call.
    pub fn links(&self, doc: &Doc, block: &str) -> Vec<Value> {
        let s = self.space(doc);
        let mut links: Vec<Value> = read_json(&store::doc_dir(&doc.id).join("map.json")).and_then(|m| m["links"].as_array().cloned()).unwrap_or_default().into_iter().filter(|l| l["block"] == block).filter_map(|mut l| fresh(&s.root, &mut l).then_some(l)).collect();
        if s.mode == "project" {
            let blocks = fs::read_to_string(store::doc_dir(&doc.id).join("blocks.txt")).unwrap_or_default();
            let prefix = format!("[{block}] ");
            if let Some(line) = blocks.lines().find(|l| l.starts_with(&prefix)) {
                for l in links_for(&line[prefix.len()..], &s.root, &self.index(&s.root)) { if !links.iter().any(|k| k["file"] == l["file"] && k["start"] == l["start"]) { links.push(l); } }
            }
        }
        links
    }
    pub fn root_of(&self, doc: &str) -> Option<PathBuf> { self.known(doc).filter(|s| s.mode == "project").map(|s| s.root.clone()) }
    pub fn kind_of(&self, doc: &str) -> String { self.known(doc).map(|s| s.kind.lock().unwrap().clone()).unwrap_or_default() }

    /// summary() - what the page shows in the toolbar chip and uses to set the workspace up.
    pub fn summary(&self, _ctx: &Arc<Ctx>, doc: &Doc) -> Value {
        let s = self.space(doc);
        let mut v = s.analysis.clone();
        let kind = s.kind.lock().unwrap().clone();
        if v["kind"] != kind.as_str() { v["reasons"][0] = json!(format!("Claude read it as {kind}")); v["kind"] = json!(kind); }
        if s.mode == "project" {
            let mut b = read_json(&bundle_file(&s.root)).unwrap_or(Value::Null);
            if let Some(steps) = b["flow"]["steps"].as_array_mut() { for st in steps.iter_mut() { fresh(&s.root, st); } }
            v["commands"] = json!(all_commands(&s, &b["commands"]));
            v["bundle"] = b;
        }
        v["screen"] = json!(program_exists(cfg_str("screen", "command").split_whitespace().next().unwrap_or("")));          // whether the page offers screen sharing at all
        v["map"] = read_json(&store::doc_dir(&doc.id).join("map.json")).map(|m| json!({ "links": m["links"].as_array().map(Vec::len).unwrap_or(0), "head": m["head"] })).unwrap_or(Value::Null);
        v["editor"] = json!(editor_cmd());
        v
    }

    /// context() - what Claude is told about the workspace with a question.
    /// @q: the ask body; q.work = {file, top, bottom, caret, unsaved, text, total, term} names what the editor
    ///     shows (see editor_excerpt()). `term: false` leaves the terminal out; no `file` leaves the editor out.
    pub fn context(&self, _ctx: &Arc<Ctx>, doc: &Doc, q: &Value) -> String {
        let mut out = String::new();
        // the workspace pane is closed (q.work is absent): say nothing about it
        if let Some(s) = self.known(&doc.id).filter(|_| !q["work"].is_null()) {
            let kind = s.kind.lock().unwrap().clone();
            if s.mode == "project" { out.push_str(&format!("project: {} at {} (document kind: {kind})\n", s.analysis["project"]["name"].as_str().unwrap_or(""), s.root.display())); }
            else { out.push_str(&format!("no project: scratch directory {} (document kind: {kind})\n", s.root.display())); }
            if let Some(file) = q["work"]["file"].as_str().filter(|f| !f.is_empty()) {
                let (root, rel) = match file.strip_prefix(SCRATCH) { Some(r) => (scratch_dir(&doc.id), r), None => (s.root.clone(), file) };
                out.push_str(&editor_excerpt(&root, rel, &q["work"]).replacen(rel, file, 1));
            }
            if let Some(t) = s.term.lock().unwrap().as_ref().filter(|_| q["work"]["term"] != false) { let tail = redact(&t.text_tail(40), true); if !tail.is_empty() { out.push_str(&format!("the terminal shows (last lines):\n{}\n", tail.chars().take(4000).collect::<String>())); } }
            let m = sys(self);
            let gpu = m["gpu"].as_array().filter(|g| !g.is_empty()).map(|g| g.iter().map(|x| format!("{} {}% {} of {} MB", x["name"].as_str().unwrap_or(""), x["util"], x["memUsedMB"], x["memTotalMB"])).collect::<Vec<_>>().join("; ")).unwrap_or_else(|| "none that reports load".into());
            out.push_str(&format!("machine: cpu {}% of {} cores; memory {} of {} MB; gpu: {}\n", m["cpu"], m["cores"], m["memUsedMB"], m["memTotalMB"], gpu));
            if config()["remote"]["shareHosts"] == true { let h = ssh_hosts(); if !h.is_empty() { out.push_str(&format!("ssh hosts the reader has configured: {}\n", h.join(", "))); } }
        }
        // what plugins add: {name, text} pairs, capped so that no plugin can crowd the question out
        for x in q["extra"].as_array().into_iter().flatten().take(6) {
            if let (Some(name), Some(text)) = (x["name"].as_str(), x["text"].as_str()) { if !text.trim().is_empty() { out.push_str(&format!("{} (from a plugin):\n{}\n", clip(name, 40), text.chars().take(3000).collect::<String>().trim_end())); } }
        }
        out.truncate(out.trim_end().len());
        out
    }

    pub fn shutdown(&self) {
        for s in self.spaces.lock().unwrap().values() { if let Some(t) = s.term.lock().unwrap().take() { t.close(); } }
    }
    /// busy() - true while some terminal runs a command in the foreground; the server does not stop under it.
    pub fn busy(&self) -> bool { self.spaces.lock().unwrap().values().any(|s| s.term.lock().unwrap().as_ref().is_some_and(|t| t.alive() && t.busy())) }

    /// map() - ask Claude once which code each passage refers to, the flow, and the usual commands.
    /// The answer is checked against the project (files must exist, lines are clamped), stored
    /// for the document, and its project-wide part is stored as the project's bundle.
    fn map(&self, ctx: &Arc<Ctx>, doc: &Doc, s: &Arc<Space>) -> Result<Value, String> {
        let ix = self.index(&s.root);
        let blocks = fs::read_to_string(store::doc_dir(&doc.id).join("blocks.txt")).unwrap_or_default();
        let blocks: String = blocks.lines().filter(|l| l.starts_with('[')).take(160).map(|l| clip(l, 260)).collect::<Vec<_>>().join("\n");
        if blocks.is_empty() { return Err("the document has not been read yet".into()); }
        let files: Vec<&str> = ix.files.iter().take(400).map(String::as_str).collect();
        let prompt = format!("<document title=\"{}\" kind=\"{}\">\n{}\n</document>\n<project root=\"{}\">\n{}\n</project>", html_escape(&doc.title), s.kind.lock().unwrap(), blocks, s.root.display(), files.join("\n"));
        let schema: Value = serde_json::from_str(MAP_SCHEMA).unwrap();
        let (v, _) = claude::once(&prompt, &OnceOpts { cwd: Some(s.root.clone()), add_dirs: vec![], system_prompt: MAP_PROMPT, schema: Some(&schema), model: "", effort: "low", tools: "Read,Grep,Glob", timeout: Duration::from_secs(240), kind: "map", ..Default::default() })?;
        let check = |l: &Value| -> Option<Value> {
            let file = l["file"].as_str()?.trim_start_matches("./");
            let path = s.root.join(file);
            if !inside(&s.root, &path) || !path.is_file() { return None; }
            let src = fs::read_to_string(&path).ok()?;
            let lines: Vec<&str> = src.lines().collect();
            let n = lines.len().max(1) as u64;
            let start = l["start"].as_u64().unwrap_or(1).clamp(1, n);
            let anchor = lines.get(start as usize - 1).map(|l| l.trim()).unwrap_or("");
            Some(json!({ "file": file, "start": start, "end": l["end"].as_u64().unwrap_or(start).clamp(start, n), "anchor": anchor, "why": clip(l["why"].as_str().unwrap_or(""), 160), "block": l["block"], "label": clip(l["label"].as_str().unwrap_or(""), 80), "source": "claude" }))
        };
        let links: Vec<Value> = v["links"].as_array().map(|a| a.iter().filter(|l| l["block"].is_string()).filter_map(check).take(40).collect()).unwrap_or_default();
        let steps: Vec<Value> = v["flow"]["steps"].as_array().map(|a| a.iter().filter(|x| x["label"].is_string()).take(8).map(|x| check(x).unwrap_or_else(|| json!({ "label": clip(x["label"].as_str().unwrap_or(""), 80) }))).collect()).unwrap_or_default();
        // one line each: a command with a line break would run its first part as soon as it is typed
        let commands: Vec<Value> = v["commands"].as_array().map(|a| a.iter().filter_map(|c| { let cmd = c["cmd"].as_str()?.trim(); (!cmd.is_empty() && cmd.len() <= 200 && !cmd.contains(['\n', '\r'])).then(|| json!({ "label": clip(c["label"].as_str().unwrap_or(cmd), 40), "cmd": cmd })) }).take(5).collect()).unwrap_or_default();
        let (_, head) = head_of(&s.root);
        let flow = json!({ "title": clip(v["flow"]["title"].as_str().unwrap_or(""), 80), "steps": steps });
        let kind = v["kind"].as_str().filter(|k| ["learning", "spec", "reference", "ops"].contains(k)).unwrap_or("other");
        if kind != "other" && s.analysis["kindBy"] != "reader" { *s.kind.lock().unwrap() = kind.to_string(); }
        let map = json!({ "links": links, "flow": flow, "summary": clip(v["summary"].as_str().unwrap_or(""), 400), "kind": kind, "head": head, "made": now_ms() });
        write_atomic(&store::doc_dir(&doc.id).join("map.json"), map.to_string().as_bytes()).map_err(|e| e.to_string())?;
        let bundle = json!({ "name": s.analysis["project"]["name"], "root": s.root, "head": head, "summary": map["summary"], "flow": flow, "commands": commands, "updated": now_ms() });
        mkdirs(&dirs().data.join("bundles"));
        write_atomic(&bundle_file(&s.root), bundle.to_string().as_bytes()).map_err(|e| e.to_string())?;
        let _ = ctx;
        Ok(json!({ "map": map, "bundle": bundle, "commands": all_commands(s, &bundle["commands"]) }))
    }
}

// ------------------------------------------------------------------------------------ routes

fn lang_of(path: &str) -> &'static str {
    match ext_of(path) { "rs" => "rust", "py" => "python", "js" | "mjs" | "jsx" | "ts" | "tsx" => "javascript", "go" => "go", "c" | "h" | "cc" | "cpp" | "hpp" => "c", "sh" => "shell", "json" => "json", "md" => "markdown", "toml" | "yaml" | "yml" | "ini" => "config", "html" | "css" => "web", _ => "text" }
}
fn mtime_ms(p: &Path) -> u64 { fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0) }
fn fail(status: u16, msg: &str) -> Result<Response, Response> { Err(Response::error(status, msg)) }
fn ok(v: Value) -> Result<Response, Response> { Ok(Response::json(200, &v)) }

/// route() - workspace requests. Return None for a path that is not one.
pub fn route(ctx: &Arc<Ctx>, req: &Request, segs: &[&str]) -> Option<Result<Response, Response>> {
    let m = req.method.as_str();
    Some((|| -> Result<Response, Response> {
        match (m, segs) {
            ("GET", ["api", "sys"]) => return ok(sys(&ctx.work)),
            ("GET", ["api", "sys", "hosts"]) => return ok(json!({ "hosts": ssh_hosts() })),
            // Plugins: JavaScript modules in <config>/plugins/, loaded by the page after its own modules.
            ("GET", ["api", "plugins"]) => {
                let mut names: Vec<String> = fs::read_dir(dirs().config.join("plugins")).map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".js") && !n.starts_with('.')).collect()).unwrap_or_default();
                names.sort();
                return ok(json!({ "plugins": names }));
            }
            // A plugin's channel to another program: only a command the reader listed in config.json, with nothing from the page in it.
            ("POST", ["api", "plugin", plugin, "run", name]) => {
                let Some(argv) = listed_command(&config(), plugin, name) else { return fail(403, "this command is not listed in config.json under plugins.<plugin>.commands") };
                return run_listed(&argv).map(|v| Response::json(200, &v)).map_err(|e| Response::error(500, &e));
            }
            ("GET", ["plugins", name]) if name.ends_with(".js") && !name.contains(['/', '\\']) && !name.starts_with('.') => {
                let dir = dirs().config.join("plugins");
                let path = dir.join(name);
                if !inside(&dir, &path) { return fail(403, "outside the plugin directory"); }
                let body = fs::read(&path).map_err(|_| Response::error(404, "no such plugin"))?;
                return Ok(Response::new(200, "text/javascript; charset=utf-8", crate::http::Body::Bytes(body)).header("Cache-Control", "no-store"));
            }
            _ => {}
        }
        let (id, rest) = match segs { ["api", "doc", id, rest @ ..] if matches!(rest.first(), Some(&"work") | Some(&"term")) => (*id, rest), _ => return fail(404, "no such route") };
        let Some(doc) = store::get_doc(id) else { return fail(404, "no such document") };
        let s = ctx.work.space(&doc);
        let file_arg = |p: &str| -> Result<PathBuf, Response> {
            let (base, rel) = match p.strip_prefix(SCRATCH) { Some(r) => (scratch_dir(&doc.id), r), None => (s.root.clone(), p) };
            let path = base.join(rel.trim_start_matches('/'));
            if rel.is_empty() || !within(&base, &path) { return Err(Response::error(403, "outside the workspace")); }
            Ok(path)
        };
        // The scratch file exists from the first look at the workspace.
        let scratch = || { let name = s.analysis["scratch"].as_str().unwrap_or("scratch.sh"); let d = scratch_dir(&doc.id); mkdirs(&d); let f = d.join(name.strip_prefix(SCRATCH).unwrap_or(name)); if !f.exists() { let _ = fs::write(&f, ""); } name.to_string() };
        match (m, rest) {
            ("GET", ["work"]) => ok(ctx.work.summary(ctx, &doc)),
            // The reader corrects what Margin assumed: {kind} and/or {project: root | "none"}; null takes a correction back.
            ("PUT", ["work"]) => {
                let q = req.json()?;
                let file = store::doc_dir(&doc.id).join("work.json");
                let mut fix = read_json(&file).filter(Value::is_object).unwrap_or_else(|| json!({}));
                if let Some(k) = q.get("kind") { match k.as_str() { Some(k) if ["spec", "learning", "reference", "ops", "other"].contains(&k) => fix["kind"] = json!(k), None if k.is_null() => { fix.as_object_mut().unwrap().remove("kind"); } _ => return fail(400, "kind must be spec, learning, reference, ops or other") } }
                if let Some(p) = q.get("project") { match p.as_str() {
                    Some("none") => fix["project"] = json!("none"),
                    // only a project Margin itself found for this document, or a directory under a configured root
                    Some(p) if s.analysis["candidates"].as_array().is_some_and(|c| c.iter().any(|c| c["root"] == p)) || config()["projectRoots"].as_array().is_some_and(|r| r.iter().filter_map(Value::as_str).any(|r| inside(&expand(r), Path::new(p)))) => fix["project"] = json!(p),
                    None if p.is_null() => { fix.as_object_mut().unwrap().remove("project"); }
                    _ => return fail(400, "project must be one of the candidates, a directory under projectRoots, or \"none\""),
                } }
                write_atomic(&file, fix.to_string().as_bytes()).map_err(|e| Response::error(500, &e.to_string()))?;
                // The workspace is analysed again; its shell belonged to the old directory.
                if let Some(old) = ctx.work.spaces.lock().unwrap().remove(&doc.id) { if let Some(t) = old.term.lock().unwrap().take() { t.close(); } }
                ok(ctx.work.summary(ctx, &doc))
            }
            ("GET", ["work", "tree"]) => {
                let name = scratch();
                let mut files = ctx.work.index(&s.root).files.clone(); files.truncate(2000);
                if !files.contains(&name) { files.insert(0, name); }
                ok(json!({ "root": s.root, "files": files }))
            }
            ("GET", ["work", "file"]) => {
                let rel = req.query("path").unwrap_or("");
                let path = file_arg(rel)?;
                // stat=1: only whether the file is there and when it changed (asked every 2 s while the Code tab shows it)
                if req.query("stat").is_some() { let t = mtime_ms(&path); return if t == 0 { fail(404, "no such file") } else { ok(json!({ "path": rel, "mtime": t })) }; }
                if s.analysis["scratch"] == rel { scratch(); }
                let meta = fs::metadata(&path).map_err(|_| Response::error(404, "no such file"))?;
                if !meta.is_file() || meta.len() > 1_500_000 { return fail(413, "not a text file of reasonable size"); }
                let text = String::from_utf8(fs::read(&path).map_err(|e| Response::error(500, &e.to_string()))?).map_err(|_| Response::error(415, "not a text file"))?;
                ok(json!({ "path": rel, "text": text, "mtime": mtime_ms(&path), "lang": lang_of(rel) }))
            }
            ("PUT", ["work", "file"]) => {
                let q = req.json()?;
                let rel = q["path"].as_str().unwrap_or("");
                let path = file_arg(rel)?;
                let Some(text) = q["text"].as_str() else { return fail(400, "text required") };
                // force: the reader chose "Keep mine" after being told the file changed
                if q["force"] != true && path.exists() && q["mtime"].as_u64().is_some_and(|t| t != mtime_ms(&path)) { return fail(409, "the file changed on disk since it was opened"); }
                if let Some(d) = path.parent() { mkdirs(d); }
                fs::write(&path, text).map_err(|e| Response::error(500, &e.to_string()))?;
                ok(json!({ "ok": true, "mtime": mtime_ms(&path) }))
            }
            ("GET", ["work", "links"]) => ok(json!({ "links": ctx.work.links(&doc, req.query("block").unwrap_or("")) })),
            ("POST", ["work", "passage"]) => crate::coach::passage_route(&doc, &s, &req.json()?),
            ("POST", ["work", "map"]) => {
                if s.mode != "project" { return fail(409, "no project is connected to this document"); }
                if req.json().map(|q| q["auto"] == true).unwrap_or(false) {
                    // A call nobody asked for: allowed by the "follow" setting, and only so many an hour.
                    let (on, max) = (config()["follow"]["enabled"] != false, config()["follow"]["maxPerHour"].as_u64().unwrap_or(40) as usize);
                    let mut made = ctx.work.auto_maps.lock().unwrap();
                    made.retain(|t| now_ms() - t < 3_600_000);
                    if !on || made.len() >= max { return ok(json!({ "started": false, "reason": if on { "limit" } else { "off" } })); }
                    if let Some(why) = crate::usage::paused() { return ok(json!({ "started": false, "reason": "usage", "why": why })); }          // the usage governor holds work nobody asked for
                    made.push(now_ms());
                }
                if s.mapping.swap(true, Ordering::SeqCst) { return ok(json!({ "started": false, "running": true })); }
                let (ctx2, s2, doc2) = (ctx.clone(), s.clone(), doc.clone());
                std::thread::spawn(move || {
                    let ev = match ctx2.work.map(&ctx2, &doc2, &s2) { Ok(mut v) => { v["kind"] = json!("work"); v["type"] = json!("map"); v } Err(e) => json!({ "kind": "work", "type": "map_error", "error": e }) };
                    s2.mapping.store(false, Ordering::SeqCst);
                    ctx2.hub.push(&doc2.id, &ev);
                });
                ok(json!({ "started": true }))
            }
            ("POST", ["work", "external"]) => {
                let q = req.json()?;
                let path = file_arg(q["path"].as_str().unwrap_or(""))?;
                let tpl = editor_cmd();
                if tpl.is_empty() || tpl == "builtin" { return fail(409, "no external editor is configured (config key \"editor\")"); }
                let line = q["line"].as_u64().unwrap_or(1).to_string();
                let args: Vec<String> = tpl.split_whitespace().map(|a| a.replace("{file}", &path.to_string_lossy()).replace("{line}", &line)).collect();
                std::process::Command::new(&args[0]).args(&args[1..]).current_dir(&s.root).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
                    .spawn().map(|mut c| { std::thread::spawn(move || { let _ = c.wait(); }); }).map_err(|e| Response::error(500, &format!("{}: {e}", args[0])))?;
                ok(json!({ "ok": true }))
            }
            ("POST", ["term"]) => {
                let q = req.json()?;
                let (cols, rows) = (q["cols"].as_u64().unwrap_or(80).min(400) as u16, q["rows"].as_u64().unwrap_or(24).min(200) as u16);
                let mut slot = s.term.lock().unwrap();
                if slot.as_ref().is_some_and(|t| !t.alive()) { *slot = None; }
                if slot.is_none() {
                    mkdirs(&s.root);
                    let shell = std::env::var("SHELL").ok().filter(|s| Path::new(s).is_file()).unwrap_or_else(|| "/bin/sh".into());
                    let (hub, id2) = (ctx.clone(), doc.id.clone());
                    let t = Term::spawn(&shell, &s.root, cols, rows, move |d, at| {
                        hub.hub.push(&id2, &if d.is_empty() { json!({ "kind": "work", "type": "term_end" }) } else { json!({ "kind": "work", "type": "term", "at": at, "data": base64::engine::general_purpose::STANDARD.encode(d) }) });
                    }).map_err(|e| Response::error(500, &e.to_string()))?;
                    *slot = Some(t);
                } else { slot.as_ref().unwrap().resize(cols, rows); }
                // The page writes this, then only output that starts at or after @end: nothing is lost or shown twice.
                let (tail, end) = slot.as_ref().unwrap().raw_tail();
                ok(json!({ "ok": true, "cwd": s.root, "end": end, "replay": base64::engine::general_purpose::STANDARD.encode(tail) }))
            }
            ("POST", ["term", op]) => {
                let q = req.json()?;
                let slot = s.term.lock().unwrap();
                let Some(t) = slot.as_ref() else { return fail(409, "no terminal is open") };
                match *op {
                    "in" => t.write(q["data"].as_str().unwrap_or("").as_bytes()).map_err(|e| Response::error(500, &e.to_string()))?,
                    "size" => t.resize(q["cols"].as_u64().unwrap_or(80).min(400) as u16, q["rows"].as_u64().unwrap_or(24).min(200) as u16),
                    "close" => { t.close(); }
                    _ => return fail(404, "no such route"),
                }
                ok(json!({ "ok": true }))
            }
            _ => fail(404, "no such route"),
        }
    })())
}

// ------------------------------------------------------------------------------------ for coach.rs

/// is_code() - true for a path with the extension of a source file.
pub(crate) fn is_code(path: &str) -> bool { CODE_EXT.contains(&ext_of(path)) }
/// is_listed() - true for a path the index would list: source, text or build file.
pub(crate) fn is_listed(path: &str) -> bool { let e = ext_of(path); CODE_EXT.contains(&e) || TEXT_EXT.contains(&e) || BUILD_FILES.contains(&path.rsplit('/').next().unwrap_or(path)) }
/// settings_file() - holds_settings(), for the coach: such a file never starts a coach turn.
pub(crate) fn settings_file(file: &str) -> bool { holds_settings(file) }
/// definitions_around() - the definitions that enclose line @at (1-based), innermost first.
/// @lines: the file or a part of it; @first: the line number of lines[0].
///
/// Return: [(name, first line, last line)]. A definition counts when it starts at @at or is
/// indented less than @at and, by indentation, has not ended before it.
pub(crate) fn definitions_around(lines: &[&str], first: usize, at: usize) -> Vec<(String, usize, usize)> {
    let indent = |l: &str| l.len() - l.trim_start().len();
    let mut out = Vec::new();
    if at < first || at >= first + lines.len() { return out; }
    let here = at - first;
    // a blank line takes the indentation of the code above it
    let mut level = (0..=here).rev().map(|i| lines[i]).find(|l| !l.trim().is_empty()).map(indent).unwrap_or(0) + 1;
    for i in (0..=here).rev() {
        let l = lines[i];
        if l.trim().is_empty() || indent(l) >= level { continue; }
        level = indent(l);
        if let Some(name) = def_name(l) { let end = def_end(lines, i + 1); if end > here || i == here { out.push((name.to_string(), first + i, first + end - 1)); } }
        if level == 0 { break; }
    }
    out
}
/// map_links() - the links Claude's map stored for a document, each brought up to date with its file.
pub(crate) fn map_links(doc_id: &str, root: &Path) -> Vec<Value> {
    read_json(&store::doc_dir(doc_id).join("map.json")).and_then(|m| m["links"].as_array().cloned()).unwrap_or_default().into_iter().filter_map(|mut l| fresh(root, &mut l).then_some(l)).collect()
}
impl Space {
    /// term_tail() - the last @lines lines the terminal shows, or "" with no terminal.
    pub(crate) fn term_tail(&self, lines: usize) -> String { self.term.lock().unwrap().as_ref().map(|t| t.text_tail(lines)).unwrap_or_default() }
}
impl Work {
    /// listed() - the files of an index built earlier for @root; None if none was built. Never reads the disk.
    pub(crate) fn listed(&self, root: &Path) -> Option<Arc<Index>> { self.indexes.lock().unwrap().get(root).cloned() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_in_text() {
        let r = path_refs("The total is computed by cart_total() in `shop/cart.py`. See src/main.rs:42, ./web/app.js and (lib/a_b.go). Not http://x.io/a.py, not /etc/passwd.conf, not ../up.rs, version 1.2.3.");
        assert_eq!(r, vec![("shop/cart.py".to_string(), 0), ("src/main.rs".to_string(), 42), ("web/app.js".to_string(), 0), ("lib/a_b.go".to_string(), 0)]);
    }

    #[test]
    fn definitions() {
        assert_eq!(def_name("pub async fn run_server(port: u16) {"), Some("run_server"));
        assert_eq!(def_name("    def cart_total(items):"), Some("cart_total"));
        assert_eq!(def_name("export default function Reader() {"), Some("Reader"));
        assert_eq!(def_name("class OpParser:"), Some("OpParser"));
        assert_eq!(def_name("pub(crate) struct Space {"), Some("Space"));
        assert_eq!(def_name("func (s *Server) Handle(w io.Writer) {"), None);
        assert_eq!(def_name("let total = cart_total(items)"), None);
        assert_eq!(def_name("return fn_ptr"), None);
        assert_eq!(def_name("fn x() {}"), None, "names shorter than 3 letters are too ambiguous to link");
        let lines: Vec<&str> = "def a_function(x):\n    y = x\n\n    return y\n\ndef next_one():\n    pass".lines().collect();
        assert_eq!(def_end(&lines, 1), 4);
        let lines: Vec<&str> = "fn first_fn() {\n    body();\n}\n\nfn second_fn() {}".lines().collect();
        assert_eq!(def_end(&lines, 1), 3);
    }

    #[test]
    fn remotes() {
        let d = std::env::temp_dir().join(format!("margin-work-{}", random_hex(6)));
        for (i, url) in ["https://github.com/acme/shop.git", "git@github.com:acme/shop.git", "https://github.com/acme/shop"].iter().enumerate() {
            let r = d.join(i.to_string()); mkdirs(&r.join(".git"));
            fs::write(r.join(".git/config"), format!("[core]\n\tbare = false\n[remote \"origin\"]\n\turl = {url}\n\tfetch = +refs\n[branch \"main\"]\n\tremote = origin\n")).unwrap();
            assert_eq!(remote_of(&r), "acme/shop", "{url}");
        }
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn index_and_links() {
        let d = std::env::temp_dir().join(format!("margin-ix-{}", random_hex(6)));
        mkdirs(&d.join("shop")); mkdirs(&d.join("node_modules/x")); mkdirs(&d.join(".git"));
        fs::write(d.join("shop/cart.py"), "import math\n\ndef cart_total(items):\n    return sum(i.price * i.qty for i in items)\n\ndef other_thing():\n    pass\n").unwrap();
        fs::write(d.join("shop/address.py"), "def validate_address(a):\n    return bool(a)\n").unwrap();
        fs::write(d.join("node_modules/x/index.js"), "function cart_total() {}\n").unwrap();
        fs::write(d.join("Makefile"), "test:\n\ttrue\n").unwrap(); fs::write(d.join("notes"), "no extension, not a build file\n").unwrap();
        let ix = build_index(&d, None);
        assert_eq!(ix.files, vec!["Makefile", "shop/address.py", "shop/cart.py"], "dependency and hidden directories are skipped; build files are listed");
        let links = links_for("The total is computed by cart_total() in shop/cart.py. Validation is validate_address.", &d, &ix);
        let got: Vec<String> = links.iter().map(|l| format!("{}:{}-{} {}", l["file"].as_str().unwrap(), l["start"], l["end"], l["why"].as_str().unwrap())).collect();
        assert_eq!(got, vec!["shop/cart.py:3-4 defines cart_total", "shop/address.py:1-2 defines validate_address"], "the file is named too, but its definition is the better target");
        let got: Vec<String> = links_for("See shop/address.py and shop/cart.py:6.", &d, &ix).iter().map(|l| format!("{}:{}-{} {}", l["file"].as_str().unwrap(), l["start"], l["end"], l["why"].as_str().unwrap())).collect();
        assert_eq!(got, vec!["shop/address.py:1-2 defines validate_address", "shop/cart.py:6-7 defines other_thing"].iter().map(|s| s.replace("defines validate_address", "named in the text").replace("defines other_thing", "named in the text")).collect::<Vec<_>>(), "a named file opens at its start, or at the line given");
        assert!(links_for("Ordinary words total nothing here.", &d, &ix).is_empty());
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn index_is_kept_up_to_date() {
        let d = std::env::temp_dir().join(format!("margin-ix2-{}", random_hex(6)));
        mkdirs(&d);
        fs::write(d.join("a.py"), "def first_one():\n    pass\n").unwrap();
        fs::write(d.join("b.py"), "def second_one():\n    pass\n").unwrap();
        let ix = build_index(&d, None);
        assert_eq!(ix.defs["first_one"], vec![(0, 1)]);
        // a.py gains two lines at the top and a new function; b.py is removed; c.py appears
        fs::write(d.join("a.py"), "import os\n\ndef first_one():\n    pass\n\ndef added_later():\n    pass\n").unwrap();
        let t = std::time::SystemTime::now() + Duration::from_secs(3);
        fs::File::options().write(true).open(d.join("a.py")).unwrap().set_modified(t).unwrap();
        fs::remove_file(d.join("b.py")).unwrap();
        fs::write(d.join("c.py"), "def third_one():\n    pass\n").unwrap();
        let ix2 = build_index(&d, Some(&ix));
        assert_eq!(ix2.files, vec!["a.py", "c.py"]);
        assert_eq!(ix2.defs["first_one"], vec![(0, 3)]);
        assert_eq!(ix2.defs["added_later"], vec![(0, 6)]);
        assert_eq!(ix2.defs["third_one"], vec![(1, 1)]);
        assert!(!ix2.defs.contains_key("second_one"));
        // an unchanged file is not read again: its definitions are carried over
        fs::write(d.join("c.py"), "def renamed_fn():\n    pass\n").unwrap();
        fs::File::options().write(true).open(d.join("c.py")).unwrap().set_modified(std::time::UNIX_EPOCH + Duration::from_millis(ix2.mtimes[1])).unwrap();
        let ix3 = build_index(&d, Some(&ix2));
        assert!(ix3.defs.contains_key("third_one") && !ix3.defs.contains_key("renamed_fn"), "same modification time: carried over");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn credentials_are_hidden() {
        let t = |x: &str| redact(x, true);
        assert_eq!(t("$ cat .env\nMISTRAL_API_KEY=abc123def456\nPORT=8080\n"), "$ cat .env\nMISTRAL_API_KEY= [hidden]\nPORT=8080\n");
        assert_eq!(t("password: hunter2"), "password: [hidden]");
        assert_eq!(t("SECRET_KEY = 'abc'"), "SECRET_KEY = [hidden]");
        assert_eq!(t("  \"token\": \"eyJhbGciOi\","), "  \"token\": [hidden]");
        assert_eq!(t("curl -H 'X: 1' https://x.io sk-abcdefghijklmnopqrstuv done"), "curl -H 'X: 1' https://x.io [hidden] done");
        assert_eq!(t("git push https://ghp_0123456789abcdefghij@github.com/a/b"), "git push https://[hidden]@github.com/a/b", "a key inside an address");
        assert_eq!(t("psql postgres://app:s3cr3t@db.local:5432/shop"), "psql postgres://app:[hidden]@db.local:5432/shop");
        assert_eq!(t("header Bearer abc.def.ghi sent"), "header Bearer [hidden] sent");
        // ordinary text and output stay as they are
        for same in ["the token bucket fills at 5 per second", "step 40  tokens: 512  loss: 2.31  tokens/s: 1200", "see https://example.com/a:b and mail me@x.io, sk-short", "def cart_total(items):\n    return 1\n", "secret:", "monkey: 3"] { assert_eq!(t(same), same); }
        // source code: names are not treated as settings, well-known key shapes still are
        assert_eq!(redact("token = lexer.next()  # sk-abcdefghijklmnopqrstuv", false), "token = lexer.next()  # [hidden]");
        assert!(holds_settings("deploy/.env.local") && holds_settings("config.yaml") && !holds_settings("src/tokenizer.py"));
    }

    #[test]
    fn declared_commands() {
        let d = std::env::temp_dir().join(format!("margin-cmd-{}", random_hex(6)));
        mkdirs(&d);
        assert!(local_commands(&d).is_empty(), "nothing declared, nothing offered");
        fs::write(d.join("Makefile"), "CC := gcc\nbuild: main.o\n\tcc -o app main.o\ntest:\n\t./run-tests\ntestdata:\n\ttrue\nrun := 1\n").unwrap();
        fs::write(d.join("package.json"), r#"{"scripts":{"test":"node --test","dev":"vite","lint":"eslint ."}}"#).unwrap();
        let got: Vec<String> = local_commands(&d).iter().map(|c| c["cmd"].as_str().unwrap().to_string()).collect();
        assert_eq!(got, vec!["npm test", "npm run dev", "make build", "make test"], "only the targets and scripts that exist; 'testdata' and 'run :=' are not targets named test or run");
        let merged: Vec<String> = merged_commands(&d, &json!([{ "label": "test", "cmd": "make test" }, { "label": "e2e", "cmd": "npm run e2e" }])).iter().map(|c| c["cmd"].as_str().unwrap().to_string()).collect();
        assert_eq!(merged, vec!["make test", "npm run e2e", "npm test", "npm run dev", "make build"]);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn moved_lines_are_followed() {
        let before: Vec<&str> = "import a\n\ndef total(x):\n    return x\n".lines().collect();
        assert_eq!(relocate(&before, 3, 4, "def total(x):"), Some((3, 4)), "unchanged");
        let after: Vec<&str> = "import a\nimport b\nimport c\n\ndef total(x):\n    return x\n\ndef total(x):\n    pass".lines().collect();
        assert_eq!(relocate(&after, 3, 4, "def total(x):"), Some((5, 6)), "two lines were added above: the nearest match wins");
        assert_eq!(relocate(&after, 8, 30, "def total(x):"), Some((8, 9)), "the range ends with the file");
        assert_eq!(relocate(&after, 3, 4, "def gone():"), None, "the line no longer exists");
        assert_eq!(relocate(&after, 3, 4, ""), Some((3, 4)), "no anchor recorded: lines are taken as they are");
        assert_eq!(relocate(&after, 40, 44, ""), None);
    }

    #[test]
    fn a_folder_of_lesson_files_is_the_project() {
        let d = std::env::temp_dir().join(format!("margin-folder-{}", random_hex(6)));
        mkdirs(&d.join("course/docs")); mkdirs(&d.join("course/kernels"));
        for f in ["01_mlp.py", "02_gpt.py", "kernels/matmul.c"] { fs::write(d.join("course").join(f), "x = 1\n").unwrap(); }
        let at = |name: &str, text: &str| { let dir = d.join("course/docs"); fs::write(dir.join(name), text).unwrap(); analyse(&Doc { id: short_id(name), path: dir.join(name), dir, name: name.to_string(), kind: "md", title: name.to_string() }) };
        let s = at("lesson.md", "# Lessons\n\nRun `python 01_mlp.py`, then 02_gpt.py. The C version is kernels/matmul.c.\n");
        assert_eq!(s.mode, "project");
        assert_eq!(s.root, d.join("course"), "the folder that holds the named files, one above the document");
        assert_eq!(s.analysis["project"]["git"], false);
        assert_eq!(s.analysis["refs"].as_array().unwrap().len(), 3);
        assert_eq!(s.analysis["scratch"], "@scratch/scratch.py", "trying code does not write into the lesson folder");
        assert!(s.analysis["reasons"].to_string().contains("3 file paths named in the text exist in this folder"));
        let s = at("one.md", "# Note\n\nSee 01_mlp.py.\n");
        assert_eq!((s.mode.as_str(), s.root.as_path()), ("project", d.join("course").as_path()), "one named file is not enough by itself, but the document shares its directory with the lesson and takes its folder");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn kinds() {
        let d = std::env::temp_dir().join(format!("margin-kind-{}", random_hex(6)));
        mkdirs(&d);
        let doc = |name: &str, text: &str| { fs::write(d.join(name), text).unwrap(); let dd = Doc { id: short_id(name), path: d.join(name), dir: d.clone(), name: name.to_string(), kind: "md", title: name.to_string() }; let s = analyse(&dd); let k = s.kind.lock().unwrap().clone(); (k, s.mode.clone(), s.analysis.clone()) };
        let (k, mode, a) = doc("notes.md", "# Attention\n\nKey points\n\nThis document describes attention. A worked example follows. For example, we compute the scores.\n\n```python\nimport numpy as np\ndef attend(q):\n    import math\n    return q\n```\n\n## Glossary\n");
        assert_eq!((k.as_str(), mode.as_str()), ("learning", "learning"));
        assert_eq!(a["scratch"], "scratch.py"); assert_eq!(a["commands"][0]["cmd"], "python scratch.py");
        let (k, _, _) = doc("plan.md", "# Checkout\n\n## Requirements\n\nAcceptance criteria: the total must be shown.\n\n## Non-goals\n\nOut of scope: refunds.\n");
        assert_eq!(k, "spec");
        let (k, _, a) = doc("letter.md", "# Hello\n\nA short note about the weather. Parameters and options are words that prove nothing.\n");
        assert_eq!(k, "other", "weak evidence states no kind: {}", a["scores"]);
        let (k, _, _) = doc("README.md", "# tool\n\n## Installation\n\nRun make. Usage: tool [file].\n");
        assert_eq!(k, "reference");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn the_editor_buffer_is_what_claude_is_told() {
        let d = std::env::temp_dir().join(format!("margin-buf-{}", random_hex(6)));
        mkdirs(&d.join("shop"));
        fs::write(d.join("shop/a.py"), "on disk 1\non disk 2\non disk 3\n").unwrap();
        // saved: the file is read from disk, the caret line is named
        assert_eq!(editor_excerpt(&d, "shop/a.py", &json!({ "file": "shop/a.py", "top": 2, "bottom": 3, "caret": 3 })), "the editor shows shop/a.py, lines 2-3 of 3:\n    2  on disk 2\n    3  on disk 3\nthe caret is on line 3\n");
        // unsaved: the buffer's lines are used and said to be unsaved; the disk is not read
        let got = editor_excerpt(&d, "shop/a.py", &json!({ "file": "shop/a.py", "top": 4, "bottom": 6, "caret": 5, "unsaved": true, "total": 9, "text": "    typed = 1\nkey = 'sk-abcdefghijklmnopqrstuv'\n\tlast" }));
        assert_eq!(got, "the editor shows shop/a.py (unsaved changes), lines 4-6 of 9:\n    4      typed = 1\n    5  key = '[hidden]'\n    6  \tlast\nthe caret is on line 5\n", "numbered from `top`, indentation kept, a key hidden");
        // limits: 80 lines of 200 characters
        let long = (0..200).map(|i| format!("{i} {}", "x".repeat(400))).collect::<Vec<_>>().join("\n");
        let got = editor_excerpt(&d, "shop/a.py", &json!({ "top": 1, "unsaved": true, "text": long }));
        assert_eq!(got.lines().count(), 81, "a heading and 80 lines");
        assert!(got.lines().all(|l| l.chars().count() <= 207), "each line is cut at 200 characters");
        // a settings file: values after key names are hidden in buffer text too
        assert!(editor_excerpt(&d, ".env", &json!({ "top": 1, "unsaved": true, "text": "API_KEY=abc123" })).contains("API_KEY= [hidden]"));
        assert_eq!(editor_excerpt(&d, "../outside.py", &json!({ "top": 1 })), "", "a file outside the root is not read");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_missing_file_is_judged_by_the_directory_it_would_be_in() {
        let d = std::env::temp_dir().join(format!("margin-within-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("proj/src")).unwrap(); fs::create_dir_all(d.join("other")).unwrap();
        fs::write(d.join("proj/src/a.py"), "x").unwrap();
        let base = d.join("proj");
        assert!(within(&base, &base.join("src/a.py")), "a file that exists");
        assert!(within(&base, &base.join("src/gone.py")), "a file removed by another program");
        assert!(within(&base, &base.join("new/dir/b.py")), "a file in a directory still to be made");
        assert!(!within(&base, &base.join("../other/b.py")), "climbing out");
        assert!(!within(&base, &base.join("src/../../other/new.py")), "climbing out through a directory that exists");
        assert!(!within(&base, &base.join("nowhere/../../other/new.py")), "climbing out through one that does not");
        std::os::unix::fs::symlink(d.join("other/target.txt"), base.join("dangling")).unwrap();
        assert!(!within(&base, &base.join("dangling")), "a link to a file outside that does not exist yet");
        std::os::unix::fs::symlink(d.join("other"), base.join("out")).unwrap();
        assert!(!within(&base, &base.join("out/new.py")), "a new file behind a link that leaves the project");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_plugin_runs_only_what_the_reader_listed() {
        let cfg = json!({ "plugins": { "blender": { "commands": { "state": "printf scene:%s Cube", "argv": ["printf", "%s", "a b"], "slow": "sleep 5", "big": ["sh", "-c", "head -c 200000 /dev/zero | tr '\\0' x"], "bad": 7 } } } });
        assert_eq!(listed_command(&cfg, "blender", "state"), Some(vec!["printf".to_string(), "scene:%s".to_string(), "Cube".to_string()]));
        for (plugin, name) in [("blender", "nope"), ("other", "state"), ("blender", "bad"), ("blender", "state; rm -rf x"), ("../blender", "state"), ("", "state")] { assert_eq!(listed_command(&cfg, plugin, name), None, "{plugin}/{name}"); }
        let r = run_listed(&listed_command(&cfg, "blender", "state").unwrap()).unwrap();
        assert_eq!((r["ok"].as_bool(), r["stdout"].as_str(), r["timedOut"].as_bool()), (Some(true), Some("scene:Cube"), Some(false)));
        assert_eq!(run_listed(&listed_command(&cfg, "blender", "argv").unwrap()).unwrap()["stdout"], "a b", "a list is passed as it is: no shell, no splitting");
        let t = Instant::now();
        let r = run_listed(&listed_command(&cfg, "blender", "slow").unwrap()).unwrap();
        assert_eq!((r["ok"].as_bool(), r["timedOut"].as_bool()), (Some(false), Some(true)));
        assert!(t.elapsed() >= Duration::from_millis(1900) && t.elapsed() < Duration::from_millis(3500), "stopped after 2 s, took {:?}", t.elapsed());
        let r = run_listed(&listed_command(&cfg, "blender", "big").unwrap()).unwrap();
        assert_eq!((r["stdout"].as_str().unwrap().len(), r["truncated"].as_bool()), (PLUGIN_OUT, Some(true)), "output is cut at 64 kB");
        assert!(run_listed(&["/no/such/program".to_string()]).is_err());
    }

    #[test]
    fn the_readers_correction_replaces_the_guess() {
        let d = std::env::temp_dir().join(format!("margin-fix-{}", random_hex(6)));
        mkdirs(&d.join("course/docs")); mkdirs(&d.join("other"));
        for f in ["01_mlp.py", "02_gpt.py"] { fs::write(d.join("course").join(f), "x = 1\n").unwrap(); }
        let dir = d.join("course/docs");
        fs::write(dir.join("lesson.md"), "# Lessons\n\nRun `python 01_mlp.py`, then 02_gpt.py.\n").unwrap();
        let doc = Doc { id: short_id("fix-lesson"), path: dir.join("lesson.md"), dir, name: "lesson.md".to_string(), kind: "md", title: "lesson".to_string() };
        let s = analyse_with(&doc, &Value::Null);
        assert_eq!((s.mode.as_str(), s.analysis["kindBy"].as_str()), ("project", Some("words")));
        assert_eq!(s.analysis["candidates"][0]["name"], "course");
        let cmds = all_commands(&s, &Value::Null);
        assert_eq!(cmds.len(), 1, "a folder project declares no commands: the scratch command is still offered");
        assert_eq!(cmds[0]["show"], "python @scratch/scratch.py"); assert!(cmds[0]["cmd"].as_str().unwrap().ends_with("/scratch.py"));
        let s = analyse_with(&doc, &json!({ "kind": "spec", "project": "none" }));
        assert_eq!((s.kind.lock().unwrap().as_str(), s.mode.as_str(), s.analysis["kindBy"].as_str()), ("spec", "learning", Some("reader")));
        assert!(s.analysis["reasons"].to_string().contains("you set the kind to spec") && s.analysis["reasons"].to_string().contains("you chose no project"));
        let s = analyse_with(&doc, &json!({ "project": d.join("other") }));
        assert_eq!((s.mode.as_str(), s.root.clone()), ("project", d.join("other")));
        assert!(s.analysis["reasons"].to_string().contains("you chose this project"));
        let s = analyse_with(&doc, &json!({ "kind": "nonsense", "project": "/no/such/dir" }));
        assert_eq!((s.mode.as_str(), s.root.clone()), ("project", d.join("course")), "a correction that makes no sense is ignored");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn machine() {
        let w = Work::default();
        let m = sys(&w);
        assert!(m["cores"].as_u64().unwrap() >= 1 && m["memTotalMB"].as_u64().unwrap() > 100);
        let cpu = m["cpu"].as_f64().unwrap();
        assert!((0.0..=100.0).contains(&cpu), "cpu {cpu}");
        assert!(m["memUsedMB"].as_u64().unwrap() <= m["memTotalMB"].as_u64().unwrap());
    }
}
