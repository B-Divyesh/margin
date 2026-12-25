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
    let p = data_dir()?.join("docs").join(short_id(&real.to_string_lossy())).join("edits.json");
    p.is_file().then_some(p)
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
}
