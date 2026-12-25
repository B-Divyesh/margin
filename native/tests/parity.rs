//! parity.rs - margin-native gives every block of the test fixtures the id the web reader gives,
//! and shows Claude's edits as the web reader does.
//!
//! The expected ids in tests/parity/web/ were written by tests/parity/web-ids.mjs from
//! Margin's web reader in a headless browser.
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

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

fn here() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_margin-native")).args(args).current_dir(here()).output().expect("margin-native runs")
}

/// A directory of its own under the system's temporary directory, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Scratch {
        let p = std::env::temp_dir().join(format!("margin-native-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        Scratch(p)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn block_ids_match_the_web_reader() {
    let files = [
        "../test/fixtures/sample.html",
        "../test/fixtures/dark.html",
        "../test/fixtures/nocolor.html",
        "../test/fixtures/stack.html",
        "../test/fixtures/lesson.md",
        "../test/fixtures/prd.md",
        // innerText edge cases: UTF-16 lengths, capitalize, textarea, select, noscript, svg
        "tests/parity/fixtures/edge.html",
        // a fragment with no <body>, Greek after '<', implied end tags
        "tests/parity/fixtures/fragment.html",
        // fallback content of canvas, video, audio, iframe and object; MathML; Turkish case
        "tests/parity/fixtures/edge2.html",
        "tests/parity/fixtures/edge3.html",
    ];
    for f in files {
        let stem = Path::new(f).file_stem().unwrap().to_string_lossy().into_owned();
        let want = ids_of(&std::fs::read_to_string(here().join(format!("tests/parity/web/{stem}.jsonl"))).unwrap(), "id");
        let out = run(&["blocks", f]);
        assert!(out.status.success(), "{f}: {}", String::from_utf8_lossy(&out.stderr));
        let got = ids_of(&String::from_utf8_lossy(&out.stdout), "id");
        assert_eq!(got, want, "{f}");
    }
}

#[test]
fn edits_are_placed_and_sanitised() {
    let tmp = Scratch::new("edits");
    let png = tmp.0.join("edits.png");
    let out = run(&["png", "../test/fixtures/sample.html", png.to_str().unwrap(), "--w", "800", "--h", "600", "--scale", "1", "--edits", "tests/edits/sample.edits.json"]);
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{err}");
    // 8 edits in the file, one of them removed: 7 shown, the one whose block is gone by its neighbour
    assert!(err.contains("edits placed 7 of 7"), "{err}");
}

#[test]
fn rewrite_versions_follow_pick_and_undone() {
    let out = run(&["edits", "../test/fixtures/sample.html", "--edits", "tests/edits/versions.edits.json"]);
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let mut shown = std::collections::HashMap::new();
    for l in text.lines() {
        let v: serde_json::Value = serde_json::from_str(l).unwrap();
        let key = match v["gloss"].as_str() {
            Some(g) => format!("gloss:{g}"),
            None => v["id"].as_str().or(v["block"].as_str()).unwrap().to_string(),
        };
        shown.insert(key, v);
    }
    let is = |k: &str| shown[k]["shown"].as_bool().unwrap();
    // two rewrites: the newer one shows, the author's text is hidden
    assert!(!is("a1") && is("a2") && !is("ba2623h"), "{text}");
    // the reader picked the older one
    assert!(is("b1") && !is("b2") && !is("b1pnqzzr"), "{text}");
    // the reader went back to the author's text after both
    assert!(!is("c1") && !is("c2") && is("bzhvagv"), "{text}");
    // a rewrite written after the reader went back shows again
    assert!(!is("d1") && is("d2") && !is("b4kxhlk"), "{text}");
    // picked, then undone later: the author's text
    assert!(!is("e1") && is("bemibfq"), "{text}");
    // a gloss found without regard to case; a click opens its meaning, a second closes it
    assert!(is("f1"), "{text}");
    let g = &shown["gloss:f1"];
    assert_eq!(g["opens"], true, "{text}");
    assert_eq!(g["closes"], true, "{text}");
}

#[test]
fn a_bad_edits_file_does_not_stop_the_document() {
    let tmp = Scratch::new("bad-edits");
    let bad = tmp.0.join("edits.json");
    std::fs::write(&bad, "{not json").unwrap();
    let png = tmp.0.join("page.png");
    for edits in [bad.to_str().unwrap(), "/nonexistent/edits.json"] {
        let out = run(&["png", "../test/fixtures/sample.html", png.to_str().unwrap(), "--w", "800", "--h", "600", "--scale", "1", "--edits", edits]);
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{err}");
        assert!(err.contains("edits not shown") && err.contains("edits placed 0 of 0"), "{err}");
    }
}

#[test]
fn margin_stored_edits_are_found_by_path() {
    // Margin keeps a document's edits in <data>/docs/<short_id(real path)>/edits.json
    let tmp = Scratch::new("store");
    let doc = std::fs::canonicalize(here().join("../test/fixtures/sample.html")).unwrap();
    let id = {
        let mut h: u64 = 0xcbf29ce484222325;
        for b in doc.to_string_lossy().as_bytes() {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        format!("{:012x}", h & 0xffff_ffff_ffff)
    };
    let dir = tmp.0.join("docs").join(id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::copy(here().join("tests/edits/sample.edits.json"), dir.join("edits.json")).unwrap();
    let png = tmp.0.join("page.png");
    let out = Command::new(env!("CARGO_BIN_EXE_margin-native"))
        .args(["png", doc.to_str().unwrap(), png.to_str().unwrap(), "--w", "800", "--h", "600", "--scale", "1", "--auto-edits"])
        .env("MARGIN_DATA_DIR", &tmp.0)
        .output()
        .expect("margin-native runs");
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success() && err.contains("edits placed 7 of 7"), "{err}");
}

/// placed() - the edits command's lines for @edits on the sample page, by edit id.
fn placed(edits: &str) -> std::collections::HashMap<String, serde_json::Value> {
    let out = run(&["edits", "../test/fixtures/sample.html", "--edits", edits]);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).lines().map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()).filter_map(|v| Some((v["id"].as_str()?.to_string(), v))).collect()
}

#[test]
fn edits_on_a_rewritten_passage_go_where_it_shows() {
    // web/doc.js: a gloss on a rewritten passage goes into the rewrite; a note on a rewritten
    // list item goes into the rewrite (#rehome); an edit whose passage is gone goes at the end
    let p = placed("tests/edits/tricky.edits.json");
    assert_eq!(p["g1"]["inside"], "r2", "{:?}", p["g1"]);
    assert_eq!(p["n1"]["inside"], "r1", "{:?}", p["n1"]);
    for id in ["g1", "n1", "n2", "n3", "n4", "r1", "r2"] {
        assert_eq!(p[id]["shown"], true, "{id}: {:?}", p[id]);
    }
    assert_eq!(p["r1"]["class"], "mg mg-rewrite");
    // text with a '<' that starts no tag stays text
    assert!(p["n2"]["text"].as_str().unwrap().ends_with("for i<n, compute the sum of all terms, then stop"), "{:?}", p["n2"]);
    // "x<y holds": /<\w+[\s>]/ takes it for markup, as the web reader does, and DOMPurify
    // keeps the text before the unknown <y> element
    assert!(p["n3"]["text"].as_str().unwrap().ends_with('x'), "{:?}", p["n3"]);
}

#[test]
fn a_table_rewrite_in_words_becomes_a_note() {
    // a rewrite of a table without a <table> in it: the table stays, the words are a note
    let p = placed("tests/edits/table.edits.json");
    assert_eq!(p["t1"]["class"], "mg mg-note", "{:?}", p["t1"]);
    // a link in a note keeps its words (DOMPurify keeps the content of what it removes)
    assert!(p["l1"]["text"].as_str().unwrap().ends_with("See the paper for details."), "{:?}", p["l1"]);
}

#[test]
fn a_page_nested_1000_deep_opens() {
    // 600 nested elements overflowed the document thread's 2 MB stack (worker.rs DOC_STACK)
    let tmp = Scratch::new("deep");
    let page = tmp.0.join("deep.html");
    let n = 1000;
    std::fs::write(&page, format!("<html><body>{}<p>deep text</p>{}<p>after</p></body></html>", "<div>".repeat(n), "</div>".repeat(n))).unwrap();
    let out = run(&["blocks", page.to_str().unwrap()]);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("deep text") && text.contains("after"), "{text}");
    let png = tmp.0.join("deep.png");
    let out = run(&["png", page.to_str().unwrap(), png.to_str().unwrap(), "--w", "800", "--h", "600", "--scale", "1"]);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}
