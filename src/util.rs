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
        "claude": { "command": "claude", "model": "", "effort": "low", "idleMinutes": 10, "prewarm": false, "settingSources": "" },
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
        "screen": { "command": "grim -" }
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
}
