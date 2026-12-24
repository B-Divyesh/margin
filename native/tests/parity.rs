//! parity.rs - margin-native gives every block of the test fixtures the id the web reader gives.
//!
//! The expected ids in tests/parity/web/ were written by tests/parity/web-ids.mjs from
//! Margin's web reader in a headless browser.
use std::path::Path;
use std::process::Command;

fn ids_of(lines: &str, key: &str) -> Vec<String> {
    lines
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let v: serde_json::Value = serde_json::from_str(l).expect("a JSON line");
            v[key].as_str().expect("an id").to_string()
        })
        .collect()
}

#[test]
fn block_ids_match_the_web_reader() {
    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    let fixtures = here.join("../test/fixtures");
    for name in ["sample.html", "dark.html", "nocolor.html", "stack.html", "lesson.md", "prd.md"] {
        let stem = name.rsplit_once('.').unwrap().0;
        let want = ids_of(&std::fs::read_to_string(here.join(format!("tests/parity/web/{stem}.jsonl"))).unwrap(), "id");
        let out = Command::new(env!("CARGO_BIN_EXE_margin-native")).arg("blocks").arg(fixtures.join(name)).output().expect("margin-native runs");
        assert!(out.status.success(), "{name}: {}", String::from_utf8_lossy(&out.stderr));
        let got = ids_of(&String::from_utf8_lossy(&out.stdout), "id");
        assert_eq!(got, want, "{name}");
    }
}

#[test]
fn edits_are_placed_and_sanitised() {
    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    let out = Command::new(env!("CARGO_BIN_EXE_margin-native"))
        .args(["png", "../test/fixtures/sample.html"])
        .arg(std::env::temp_dir().join("margin-native-edits-test.png"))
        .args(["--w", "800", "--h", "600", "--scale", "1", "--edits", "tests/edits/sample.edits.json"])
        .current_dir(here)
        .output()
        .expect("margin-native runs");
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{err}");
    // 8 edits in the file, one of them removed: 7 shown, the one whose block is gone by its neighbour
    assert!(err.contains("edits placed 7 of 7"), "{err}");
}
