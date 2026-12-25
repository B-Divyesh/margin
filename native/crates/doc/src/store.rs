//! store.rs - where Margin keeps the edits of a document (read-only here).
//!
//! Margin's server stores a document's edits in <data>/docs/<id>/edits.json, where <id> is
//! short_id() of the document's real path and <data> is $MARGIN_DATA_DIR, else
//! $XDG_DATA_HOME/margin, else ~/.local/share/margin (src/util.rs dirs(), src/store.rs).
//! margin-native reads that file and never writes it.
use std::path::{Path, PathBuf};

/// fnv64() - FNV-1a 64 over bytes (src/util.rs fnv64()).
fn fnv64(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in data {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// short_id() - 12 hex digits identifying a string (src/util.rs short_id()).
pub fn short_id(s: &str) -> String {
    format!("{:012x}", fnv64(s.as_bytes()) & 0xffff_ffff_ffff)
}

fn data_dir() -> Option<PathBuf> {
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    var("MARGIN_DATA_DIR").or_else(|| var("XDG_DATA_HOME").map(|d| d.join("margin"))).or_else(|| var("HOME").map(|h| h.join(".local/share/margin")))
}

/// edits_path() - Margin's edits file for the document at @real (a canonical path), if
/// there is one.
pub fn edits_path(real: &Path) -> Option<PathBuf> {
    edits_path_in(None, real)
}

/// edits_path_in() - edits_path() in the data directory @data, or in data_dir() when None.
pub fn edits_path_in(data: Option<PathBuf>, real: &Path) -> Option<PathBuf> {
    let p = data.or_else(data_dir)?.join("docs").join(short_id(&real.to_string_lossy())).join("edits.json");
    p.is_file().then_some(p)
}

/// recent() - the document read most recently, by Margin or by this reader, if it still exists.
///
/// The same rule as the server's GET /api/recent (src/store.rs recent_docs()), read from the files
/// directly so that a window opened without a FILE does not wait for a server to start.
pub fn recent() -> Option<PathBuf> {
    recent_in(&data_dir()?.join("docs"))
}

/// recent_in() - recent() over the document folders in @docs: each <id>/meta.json holds the
/// document's "path" and "last" (seconds since the epoch). Return: the existing file with the
/// largest "last", or None.
fn recent_in(docs: &Path) -> Option<PathBuf> {
    let mut best: Option<(u64, PathBuf)> = None;
    for e in std::fs::read_dir(docs).ok()?.flatten() {
        let Ok(raw) = std::fs::read(e.path().join("meta.json")) else { continue };
        let Ok(m) = serde_json::from_slice::<serde_json::Value>(&raw) else { continue };
        let Some(path) = m["path"].as_str().map(PathBuf::from) else { continue };
        let last = m["last"].as_u64().unwrap_or(0);
        if path.is_file() && best.as_ref().is_none_or(|(b, _)| last > *b) {
            best = Some((last, path));
        }
    }
    best.map(|(_, p)| p)
}

#[cfg(test)]
mod tests {
    #[test]
    fn short_id_matches_margin() {
        // src/util.rs: fnv64 of the empty string is the offset basis
        assert_eq!(super::short_id(""), format!("{:012x}", 0xcbf29ce484222325u64 & 0xffff_ffff_ffff));
        // FNV-1a 64 of "/tmp/a.html", low 48 bits, computed in Python
        assert_eq!(super::short_id("/tmp/a.html"), "511cb35dd606");
    }

    #[test]
    fn recent_is_the_latest_document_that_still_exists() {
        let root = std::env::temp_dir().join(format!("mn-recent-{}", std::process::id()));
        let docs = root.join("docs");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let doc = |name: &str, last: u64, exists: bool| {
            let f = root.join(format!("{name}.md"));
            if exists { std::fs::write(&f, "# t").unwrap(); }
            let d = docs.join(super::short_id(&f.to_string_lossy()));
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("meta.json"), format!(r#"{{"path":{:?},"last":{last}}}"#, f.to_string_lossy())).unwrap();
            f
        };
        assert_eq!(super::recent_in(&docs), None, "no folder yet");
        let old = doc("old", 100, true);
        let new = doc("new", 300, true);
        doc("gone", 900, false); // the latest, but its file was deleted
        std::fs::create_dir_all(docs.join("broken")).unwrap();
        std::fs::write(docs.join("broken").join("meta.json"), "{").unwrap();
        assert_eq!(super::recent_in(&docs), Some(new.clone()));
        std::fs::remove_file(&new).unwrap();
        assert_eq!(super::recent_in(&docs), Some(old));
        let _ = std::fs::remove_dir_all(&root);
    }
}
