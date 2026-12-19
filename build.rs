//! build.rs - embed the reader's web files in the binary.
//!
//! Every file under web/ except the eye-tracking model directory is compressed with gzip and
//! included in the executable, so one file is the whole program. The table is written to
//! $OUT_DIR/assets.rs and read by src/assets.rs.
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::{env, fs};

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for p in entries {
        if p.is_dir() {
            if p.ends_with("vendor/mediapipe") { continue; }      // 17 MB, loaded from disk when eye tracking is on
            walk(&p, out);
        } else {
            out.push(p);
        }
    }
}

fn main() {
    let root = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let web = root.join("web");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    println!("cargo:rerun-if-changed=web");
    println!("cargo:rerun-if-changed=build.rs");

    let mut files = Vec::new();
    walk(&web, &mut files);
    let mut table = String::from("pub static ASSETS: &[(&str, &[u8], bool)] = &[\n");
    let mut hash: u64 = 0xcbf29ce484222325;
    for (i, f) in files.iter().enumerate() {
        let rel = f.strip_prefix(&web).unwrap().to_string_lossy().replace('\\', "/");
        let data = fs::read(f).unwrap();
        for b in rel.bytes().chain(data.iter().copied()) { hash ^= b as u64; hash = hash.wrapping_mul(0x100000001b3); }
        let ext = f.extension().and_then(|e| e.to_str()).unwrap_or("");
        let compressible = matches!(ext, "js" | "mjs" | "css" | "html" | "svg" | "json" | "txt" | "map");
        let mut src = f.clone();
        let mut gz = false;
        if compressible {
            let dst = out.join(format!("a{i}.gz"));
            let ok = Command::new("gzip").args(["-9", "-n", "-c"]).arg(f).output().ok().filter(|o| o.status.success() && !o.stdout.is_empty());
            if let Some(o) = ok {
                fs::write(&dst, &o.stdout).unwrap();
                src = dst;
                gz = true;
            }
        }
        writeln!(table, "    (\"/{}\", include_bytes!(r\"{}\"), {}),", rel, src.display(), gz).unwrap();
    }
    table.push_str("];\n");
    writeln!(table, "pub const BUILD_ID: &str = \"{:016x}\";", hash).unwrap();
    fs::write(out.join("assets.rs"), table).unwrap();
}
