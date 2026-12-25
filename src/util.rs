//! util.rs - paths, configuration and small helpers.
//!
//! Nothing Margin stores is inside the repository: data, state, cache and configuration live
//! under the XDG directories, so the repository never holds a user's notes, keys or tokens.
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

/// exe_dir() - the directory this program was started from, links resolved.
///
/// Read once, by main() at the start. Later it can be wrong: when the file is replaced by a new
/// build, Linux reports the running program as "PATH (deleted)", and nothing is found beside that.
pub fn exe_dir() -> Option<&'static Path> {
    static D: OnceLock<Option<PathBuf>> = OnceLock::new();
    D.get_or_init(|| std::env::current_exe().and_then(fs::canonicalize).ok()?.parent().map(Path::to_path_buf)).as_deref()
}

/// build() - names the file this process runs: device, inode, size and time of change.
///
/// The server records it, so a launcher from another build can tell. The link in /proc leads to
/// the file itself, also after its name was given to another one.
pub fn build() -> String {
    use std::os::unix::fs::MetadataExt;
    fs::metadata("/proc/self/exe").map(|m| format!("{:x}-{:x}-{:x}-{:x}", m.dev(), m.ino(), m.size(), m.mtime_nsec() + m.mtime() * 1_000_000_000)).unwrap_or_default()
}

pub struct Dirs {
    pub data: PathBuf,
    pub state: PathBuf,
    pub cache: PathBuf,
    pub config: PathBuf,
}

pub fn home() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| "/".into()))
}

/// dirs() - the four directories, created with mode 0700 on first use.
pub fn dirs() -> &'static Dirs {
    static D: OnceLock<Dirs> = OnceLock::new();
    D.get_or_init(|| {
        let pick = |own: &str, xdg: &str, fallback: &str| -> PathBuf {
            // Unit tests never touch the reader's own directories.
            if cfg!(test) { return std::env::temp_dir().join(format!("margin-unit-{}", std::process::id())).join(fallback.replace('/', "-")); }
            if let Some(v) = std::env::var_os(own).filter(|v| !v.is_empty()) { return PathBuf::from(v); }
            match std::env::var_os(xdg).filter(|v| !v.is_empty()) {
                Some(v) => PathBuf::from(v).join("margin"),
                None => home().join(fallback).join("margin"),
            }
        };
        if cfg!(test) { sweep_unit_dirs(); }
        let d = Dirs {
            data: pick("MARGIN_DATA_DIR", "XDG_DATA_HOME", ".local/share"),
            state: pick("MARGIN_STATE_DIR", "XDG_STATE_HOME", ".local/state"),
            cache: pick("MARGIN_CACHE_DIR", "XDG_CACHE_HOME", ".cache"),
            config: pick("MARGIN_CONFIG_DIR", "XDG_CONFIG_HOME", ".config"),
        };
        for p in [&d.data, &d.state, &d.cache, &d.config] { mkdirs(p); }
        d
    })
}

/// sweep_unit_dirs() - remove the margin-unit-<pid> directories of unit test runs that have
/// ended (no process with that id is left): a test process cannot remove its own at exit.
fn sweep_unit_dirs() {
    let Ok(list) = fs::read_dir(std::env::temp_dir()) else { return };
    for e in list.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some(pid) = name.strip_prefix("margin-unit-").and_then(|p| p.parse::<u32>().ok()) else { continue };
        if pid != std::process::id() && !Path::new(&format!("/proc/{pid}")).exists() && e.file_type().is_ok_and(|t| t.is_dir()) { let _ = fs::remove_dir_all(e.path()); }
    }
}

pub fn mkdirs(p: &Path) {
    let _ = fs::DirBuilder::new().recursive(true).mode(0o700).create(p);
}

/// expand() - replace a leading "~/" with the home directory.
pub fn expand(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => home().join(rest),
        None => PathBuf::from(p),
    }
}

/// normalise_path() - the path a reader typed or pasted, as an absolute path.
/// @raw: text of the path box: a plain path, a quoted path, a file:// address, or a path that
///       starts with "~" or "$HOME".
///
/// Surrounding blanks and one pair of quotes are dropped, a file:// address is percent-decoded,
/// "~" and "$HOME" become the home directory. A relative path is taken from the home directory:
/// the server's own working directory is whatever shell started it first, which the reader
/// cannot see.
///
/// Return: the absolute path. Nothing is read from disk.
pub fn normalise_path(raw: &str) -> PathBuf {
    let mut s = raw.trim();
    for q in ['"', '\''] {
        if s.len() >= 2 && s.starts_with(q) && s.ends_with(q) { s = s[1..s.len() - 1].trim(); break; }
    }
    let decoded;
    if let Some(rest) = s.strip_prefix("file://") {
        let rest = rest.strip_prefix("localhost").unwrap_or(rest);
        decoded = crate::http::percent_decode(rest, false);
        s = &decoded;
    }
    let h = home();
    if s == "~" { return h; }
    if let Some(rest) = s.strip_prefix("~/") { return h.join(rest); }
    for var in ["$HOME", "${HOME}"] {
        match s.strip_prefix(var) {
            Some("") => return h,
            Some(rest) if rest.starts_with('/') => return h.join(rest.trim_start_matches('/')),
            _ => {}
        }
    }
    if Path::new(s).is_absolute() { PathBuf::from(s) } else { h.join(s) }
}

/// tilde() - @p for display: the home directory written as "~".
pub fn tilde(p: &Path) -> String {
    match p.strip_prefix(home()) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".into(),
        Ok(rest) => format!("~/{}", rest.to_string_lossy()),
        Err(_) => p.to_string_lossy().into_owned(),
    }
}

/// What Margin opens, as said in every refusal.
pub const OPENS: &str = "Margin opens .html, .md and text files";

/// Extensions offered by the path box: documents, then the source and settings files that
/// open as plain text (the same set the workspace index reads).
const LISTED_EXT: &[&str] = &[
    "html", "htm", "xhtml", "md", "markdown", "mdx", "txt", "text", "rst", "org", "tex", "log", "csv",
    "rs", "py", "js", "mjs", "ts", "tsx", "jsx", "go", "c", "h", "cc", "cpp", "hpp", "java", "kt", "rb", "sh", "lua", "swift", "zig", "cs", "php",
    "toml", "json", "yaml", "yml", "css", "sql", "ini", "cfg", "conf", "proto", "mk",
];

/// binary_kind() - what a file is, when its first bytes say it is not text.
/// @head: the first bytes of the file (8 are enough).
///
/// Return: a name for the reader ("PDF", "an image", ...), or None.
pub fn binary_kind(head: &[u8]) -> Option<&'static str> {
    const MAGIC: &[(&[u8], &str)] = &[
        (b"%PDF-", "PDF"), (b"PK\x03\x04", "a zip archive or office document"), (b"\x89PNG", "an image"), (b"\xFF\xD8\xFF", "an image"),
        (b"GIF8", "an image"), (b"\x7FELF", "a program"), (b"\x1F\x8B", "a compressed file"),
    ];
    MAGIC.iter().find(|(m, _)| head.starts_with(m)).map(|(_, name)| *name)
}

/// utf8_text() - true if @bytes is UTF-8 text.
/// @cut: @bytes is the start of a longer file, so its last character may be cut in two.
pub fn utf8_text(bytes: &[u8], cut: bool) -> bool {
    match std::str::from_utf8(bytes) {
        Ok(_) => true,
        Err(e) => cut && e.error_len().is_none(),
    }
}

/// check_openable() - refuse what cannot be shown as a document, in words the reader can act on.
/// @file: absolute path.
///
/// A PDF without a NUL byte in its first 4096 bytes used to open as a page of object syntax.
/// The first bytes decide, not the name. Text that is not UTF-8 is refused too, except HTML,
/// which may declare its own encoding.
///
/// Return: Ok, or the reason.
pub fn check_openable(file: &Path) -> Result<(), String> {
    let meta = fs::metadata(file).map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { "no such file".to_string() } else { e.to_string() })?;
    if meta.is_dir() { return Err("it is a directory".into()); }
    if meta.len() == 0 { return Err("the file is empty".into()); }
    const SAMPLE: u64 = 256 * 1024;
    let mut head = Vec::new();
    fs::File::open(file).and_then(|f| f.take(SAMPLE).read_to_end(&mut head)).map_err(|e| e.to_string())?;
    if let Some(kind) = binary_kind(&head) {
        return Err(if kind == "PDF" { format!("PDF is not supported. {OPENS}. Convert it first: pdftohtml -s -i -noframes FILE") } else { format!("it is {kind}. {OPENS}") });
    }
    let ext = file.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !matches!(ext.as_str(), "html" | "htm" | "xhtml") && !utf8_text(&head, head.len() as u64 == SAMPLE) { return Err(format!("it is not UTF-8 text. {OPENS}")); }
    Ok(())
}

/// list_dir() - what the path box offers for the text typed so far.
/// @prefix: the typed text, in any form normalise_path() takes. Everything up to the last "/"
///          names the directory; the rest is the start of a name.
///
/// Listed: sub-directories, and files Margin opens (LISTED_EXT, or a name equal to the typed
/// one). Names that start with "." are listed only when the typed name starts with ".". When a
/// directory holds more than 500 such entries, those whose names hold the typed letters in
/// order are kept first, so typing still finds a file in a large directory.
///
/// Return: {home, dir, leaf, entries: [{name, dir}], more}. @dir ends with "/" and writes the
/// home directory as "~"; @leaf is the typed start of a name; @more is true when entries were
/// left out. An unreadable or missing directory gives no entries and an "error" text.
pub fn list_dir(prefix: &str) -> Value {
    let typed = prefix.trim();
    let bare = typed.trim_matches(|c| c == '"' || c == '\'');
    let whole = bare.ends_with('/') || matches!(bare, "" | "~" | "$HOME" | "${HOME}");
    let full = normalise_path(typed);
    // Split the text, not the Path: Path drops a last "." component, and "." is how dot files are asked for.
    let text = full.to_string_lossy().into_owned();
    let (dir, leaf) = match text.rsplit_once('/') {
        Some((d, l)) if !whole => (PathBuf::from(if d.is_empty() { "/" } else { d }), l.to_string()),
        _ => (full, String::new()),
    };
    let mut shown = tilde(&dir);
    if !shown.ends_with('/') { shown.push('/'); }
    let mut out = json!({ "home": home(), "dir": shown, "leaf": leaf, "entries": [], "more": false });
    let rd = match fs::read_dir(&dir) { Ok(rd) => rd, Err(e) => { out["error"] = json!(if e.kind() == std::io::ErrorKind::NotFound { "no such directory".to_string() } else { e.to_string() }); return out; } };
    let hidden = leaf.starts_with('.');
    let low = leaf.to_lowercase();
    let fits = |name: &str| { let mut it = name.chars().flat_map(char::to_lowercase); low.chars().all(|c| it.any(|n| n == c)) };
    let mut all: Vec<(bool, bool, String)> = Vec::new();                 // (does not fit the typed letters, is a file, name)
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') && !hidden { continue; }
        let is_dir = fs::metadata(e.path()).map(|m| m.is_dir()).unwrap_or(false);       // follows symbolic links
        if !is_dir {
            let ext = Path::new(&name).extension().and_then(|x| x.to_str()).unwrap_or("").to_ascii_lowercase();
            if !LISTED_EXT.contains(&ext.as_str()) && name != leaf { continue; }
        }
        all.push((!fits(&name), !is_dir, name));
    }
    all.sort_by(|a, b| (a.0, a.1, a.2.to_lowercase()).cmp(&(b.0, b.1, b.2.to_lowercase())));
    out["more"] = json!(all.len() > 500);
    all.truncate(500);
    all.sort_by(|a, b| (a.1, a.2.to_lowercase()).cmp(&(b.1, b.2.to_lowercase())));      // directories first, each group by name
    out["entries"] = all.into_iter().map(|(_, file, name)| json!({ "name": name, "dir": !file })).collect();
    out
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// fnv64() - FNV-1a, 64 bit. Used for identifiers and cache keys, not for security.
pub fn fnv64(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in data { h ^= *b as u64; h = h.wrapping_mul(0x100000001b3); }
    h
}

/// short_id() - 12 hex digits identifying a string.
pub fn short_id(s: &str) -> String {
    format!("{:012x}", fnv64(s.as_bytes()) & 0xffff_ffff_ffff)
}

/// random_hex() - @n random bytes from the kernel, as hex.
pub fn random_hex(n: usize) -> String {
    let mut buf = vec![0u8; n];
    if fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)).is_err() {
        let seed = now_ms() ^ (std::process::id() as u64) << 32;       // last resort; /dev/urandom exists on every Linux
        for (i, b) in buf.iter_mut().enumerate() { *b = (fnv64(&(seed + i as u64).to_le_bytes()) >> 24) as u8; }
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// write_atomic() - write through a temporary name so readers never see half a file. Mode 0600.
pub fn write_atomic(file: &Path, data: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = file.parent() { mkdirs(dir); }
    let tmp = file.with_extension(format!("{}.{}.tmp", std::process::id(), random_hex(4)));
    {
        let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
        f.write_all(data)?;
    }
    fs::rename(&tmp, file).inspect_err(|_| { let _ = fs::remove_file(&tmp); })
}

pub fn read_json(file: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(file).ok()?).ok()
}

fn default_config() -> Value {
    json!({
        // Claude Code CLI. model "" means the CLI's own default model.
        // settingSources is passed as --setting-sources: "" loads no settings file, hook or CLAUDE.md; null leaves the flag out.
        // tools: built-in tools of the note-writing session (Margin's own tools come with it). deeperModel: the model of a
        // Deeper turn, switched with set_model in the same process ("" asks for high effort in a new process instead).
        // maxLive: Claude processes kept at once (each holds about 100 MB). plugin: pass share/margin-plugin with --plugin-dir.
        "claude": { "command": "claude", "model": "", "effort": "low", "idleMinutes": 10, "prewarm": false, "settingSources": "", "tools": "Read,Grep,Glob,Task,Skill", "deeperModel": "opus", "maxLive": 3, "plugin": true },
        // Permissions: ask the reader before an action that cannot be undone (send, delete outside the document, pay, credentials).
        "agent": { "confirm": true, "confirmSeconds": 120 },
        // Usage governor: background work pauses at this percent of a plan window, or at this estimated cost today (null: none).
        "usage": { "ceilingPercent": 70, "dailyUsd": null, "readClaudeMeter": true },
        // claude.ai connectors, in a separate session with the user settings source. Off until switched on.
        "connectors": { "enabled": false, "model": "haiku", "tools": "ToolSearch", "settingSources": "user", "timeoutSeconds": 90 },
        // Speech. envFiles are searched for MISTRAL_API_KEY when the variable is not in the environment.
        "voice": { "envFiles": ["~/.config/margin/env"], "ttsModel": "voxtral-mini-tts-2603", "sttModel": "voxtral-mini-latest", "voice": "Paul - Neutral", "language": "en" },
        // Directories searched for git repositories when a document is matched to a project.
        "projectRoots": [],
        // "builtin" uses the editor pane; any other value is a command, e.g. "alacritty -e nvim +{line} {file}".
        "editor": "builtin",
        // Browser command for the reader window. "" picks the first Chromium-based browser found.
        "browser": "",
        // Code following: look up the code a passage refers to while the reader dwells on it.
        "follow": { "enabled": true, "maxPerHour": 40 },
        // Coach: short Claude calls nobody asked for, while the reader types code. The page decides when; these are the ceilings.
        "coach": { "enabled": true, "model": "haiku", "maxPerHour": 20, "minGapSeconds": 15, "timeoutSeconds": 20 },
        // Remote hosts: whether ssh host aliases may be named in what Claude is told.
        "remote": { "shareHosts": false },
        // Screen capture command for the opt-in "look at my screen" plugin. Must write a PNG to stdout.
        "screen": { "command": "grim -s 1 -" }
    })
}

/// config() - the user's config.json merged over the defaults, one level deep.
pub fn config() -> Value {
    let mut out = default_config();
    if let Some(Value::Object(user)) = read_json(&dirs().config.join("config.json")) {
        let o = out.as_object_mut().unwrap();
        for (k, v) in user {
            match (o.get_mut(&k), v) {
                (Some(Value::Object(base)), Value::Object(over)) => { for (k2, v2) in over { base.insert(k2, v2); } }
                (_, v) => { o.insert(k, v); }
            }
        }
    }
    out
}

/// cfg_str() - a string setting such as cfg_str("claude", "model").
pub fn cfg_str(section: &str, key: &str) -> String {
    config()[section][key].as_str().unwrap_or("").to_string()
}

/// inside() - true if @file is @root or lies under it, after resolving symlinks.
pub fn inside(root: &Path, file: &Path) -> bool {
    let (Ok(r), Ok(f)) = (fs::canonicalize(root), fs::canonicalize(file)) else { return false };
    f.starts_with(&r)
}

pub fn html_escape(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c { '&' => o.push_str("&amp;"), '<' => o.push_str("&lt;"), '>' => o.push_str("&gt;"), '"' => o.push_str("&quot;"), _ => o.push(c) }
    }
    o
}

/// squash() - collapse runs of whitespace to one space and trim.
pub fn squash(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    let mut space = false;
    for c in s.chars() {
        if c.is_whitespace() { space = true; } else { if space && !o.is_empty() { o.push(' '); } space = false; o.push(c); }
    }
    o
}

/// clip() - squash() and cut to @n characters, marking the cut with an ellipsis.
pub fn clip(s: &str, n: usize) -> String {
    let s = squash(s);
    if s.chars().count() <= n { return s; }
    let mut o: String = s.chars().take(n).collect();
    o.push_str(" …");
    o
}

/// tail_chars() - the last @n characters of a string.
pub fn tail_chars(s: &str, n: usize) -> &str {
    let count = s.chars().count();
    if count <= n { return s; }
    let (idx, _) = s.char_indices().nth(count - n).unwrap();
    &s[idx..]
}

/// ct_eq() - compare two strings in time that does not depend on where they differ.
pub fn ct_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() { return false; }
    a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn helpers() {
        assert_eq!(squash("  a \n b\t\tc "), "a b c");
        assert_eq!(clip("one two three", 7), "one two …");
        assert_eq!(tail_chars("héllo", 3), "llo");
        assert_eq!(html_escape("<a b=\"c\">&"), "&lt;a b=&quot;c&quot;&gt;&amp;");
        assert!(ct_eq("abc", "abc") && !ct_eq("abc", "abd") && !ct_eq("abc", "ab"));
        assert_eq!(short_id("x").len(), 12);
        assert_eq!(fnv64(b""), 0xcbf29ce484222325);
        assert_eq!(fnv64(b"a"), 0xaf63dc4c8601ec8c);            // published FNV-1a test vector
        assert_eq!(random_hex(8).len(), 16);
        assert_ne!(random_hex(8), random_hex(8));
    }

    #[test]
    fn typed_paths() {
        let h = home();
        let n = |s: &str| normalise_path(s);
        assert_eq!(n("  /a/b.md \n"), PathBuf::from("/a/b.md"));
        assert_eq!(n("'/a/My Notes/b.md'"), PathBuf::from("/a/My Notes/b.md"));
        assert_eq!(n("\"/a/b.md\""), PathBuf::from("/a/b.md"));
        assert_eq!(n("file:///a/My%20Notes/%C3%BC.html"), PathBuf::from("/a/My Notes/ü.html"));
        assert_eq!(n("file://localhost/a/b.md"), PathBuf::from("/a/b.md"));
        assert_eq!(n("~"), h);
        assert_eq!(n("~/notes/a.md"), h.join("notes/a.md"));
        assert_eq!(n("$HOME/notes/a.md"), h.join("notes/a.md"));
        assert_eq!(n("${HOME}/a.md"), h.join("a.md"));
        assert_eq!(n("$HOME"), h);
        assert_eq!(n("notes/a.md"), h.join("notes/a.md"), "a relative path starts at the home directory");
        assert_eq!(n("$HOMER/a.md"), h.join("$HOMER/a.md"), "another variable is not expanded");
        assert_eq!(tilde(&h.join("notes/a.md")), "~/notes/a.md");
        assert_eq!(tilde(&h), "~");
        assert_eq!(tilde(Path::new("/etc/hosts")), "/etc/hosts");
    }

    #[test]
    fn refusals() {
        for (head, kind) in [(&b"%PDF-1.4 1 0 obj"[..], "PDF"), (b"PK\x03\x04\x14", "a zip archive or office document"), (b"\x89PNG\r\n", "an image"), (b"\xFF\xD8\xFF\xE0", "an image"), (b"GIF89a", "an image"), (b"\x7FELF\x02", "a program"), (b"\x1F\x8B\x08", "a compressed file")] {
            assert_eq!(binary_kind(head), Some(kind));
        }
        assert_eq!(binary_kind(b"# A heading"), None);
        assert_eq!(binary_kind(b"PK"), None);
        assert!(utf8_text("naïve text".as_bytes(), false));
        assert!(utf8_text(&"naïve".as_bytes()[..3], true), "a character cut at the end of the sample is not an error");
        assert!(!utf8_text(&"naïve".as_bytes()[..3], false), "the same bytes as a whole file are");
        assert!(!utf8_text(b"caf\xE9 au lait", true), "Latin-1 is refused");

        let d = std::env::temp_dir().join(format!("margin-util-{}", random_hex(4)));
        mkdirs(&d);
        let w = |name: &str, data: &[u8]| { let f = d.join(name); fs::write(&f, data).unwrap(); f };
        assert!(check_openable(&w("a.md", b"# Title\n")).is_ok());
        assert!(check_openable(&w("legacy.html", b"<p>caf\xE9</p>")).is_ok(), "HTML may declare its own encoding");
        let pdf = check_openable(&w("paper.pdf", b"%PDF-1.4\n1 0 obj<</Type/Catalog>>")).unwrap_err();
        assert!(pdf.starts_with("PDF is not supported. Margin opens .html, .md and text files"), "{pdf}");
        assert_eq!(check_openable(&w("renamed.txt", b"\x89PNG\r\n\x1a\n")).unwrap_err(), "it is an image. Margin opens .html, .md and text files");
        assert_eq!(check_openable(&w("latin.txt", b"caf\xE9")).unwrap_err(), "it is not UTF-8 text. Margin opens .html, .md and text files");
        assert_eq!(check_openable(&w("empty.md", b"")).unwrap_err(), "the file is empty");
        assert_eq!(check_openable(&d).unwrap_err(), "it is a directory");
        assert_eq!(check_openable(&d.join("missing.md")).unwrap_err(), "no such file");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn listing() {
        let d = std::env::temp_dir().join(format!("margin-ls-{}", random_hex(4)));
        for sub in ["notes", "Archive", ".config"] { mkdirs(&d.join(sub)); }
        for f in ["b.md", "a.html", "photo.png", "main.rs", ".hidden.md", "README", "data.bin"] { fs::write(d.join(f), b"x").unwrap(); }
        let names = |v: &Value| v["entries"].as_array().unwrap().iter().map(|e| format!("{}{}", e["name"].as_str().unwrap(), if e["dir"] == true { "/" } else { "" })).collect::<Vec<_>>();
        let at = |rest: &str| list_dir(&format!("{}/{rest}", d.display()));
        let v = at("");
        assert_eq!(names(&v), ["Archive/", "notes/", "a.html", "b.md", "main.rs"], "directories first; images, binaries and dot files are left out");
        assert_eq!(v["dir"], format!("{}/", tilde(&d)));
        assert_eq!(v["more"], false);
        assert_eq!((at("no")["leaf"].as_str(), at("notes/")["leaf"].as_str()), (Some("no"), Some("")), "the typed start of a name comes back");
        assert_eq!(names(&at("no")), ["Archive/", "notes/", "a.html", "b.md", "main.rs"], "the page ranks; the server narrows only a large directory");
        assert_eq!(names(&at(".")), [".config/", "Archive/", "notes/", ".hidden.md", "a.html", "b.md", "main.rs"], "a typed dot shows dot files");
        assert!(names(&at("README")).contains(&"README".to_string()), "a file named in full is offered whatever its extension");
        assert_eq!(names(&list_dir(&format!("'{}/notes/'", d.display()))), Vec::<String>::new());
        let missing = at("nope/");
        assert_eq!(missing["error"], "no such directory");
        assert_eq!(names(&missing), Vec::<String>::new());
        // more than 500 entries: the ones that hold the typed letters are kept
        for i in 0..600 { fs::write(d.join("notes").join(format!("file{i:03}.md")), b"x").unwrap(); }
        fs::write(d.join("notes/zz-target.md"), b"x").unwrap();
        let big = at("notes/");
        assert_eq!(big["entries"].as_array().unwrap().len(), 500);
        assert_eq!(big["more"], true);
        assert!(!names(&big).contains(&"zz-target.md".to_string()));
        assert!(names(&at("notes/zzt")).contains(&"zz-target.md".to_string()));
        let _ = fs::remove_dir_all(&d);
    }
}
