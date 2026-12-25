//! parity.rs - margin-native gives every block of the test fixtures the id the web reader gives,
//! and shows Claude's edits as the web reader does.
//!
//! The expected ids in tests/parity/web/ were written by tests/parity/web-ids.mjs from
//! Margin's web reader in a headless browser.
//!
//! The commands (blocks, png, edits) run in this process, as the margin-doc library
//! (cmd.rs), one at a time: no test here starts margin-native, and none links gpui.
use margin_doc::cmd::{self, Args};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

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

/// here() - the native/ directory: the paths in these tests are relative to it.
fn here() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Status, Output - what a command gave, as std::process::Output gave it from margin-native.
struct Status(bool);

impl Status {
    fn success(&self) -> bool {
        self.0
    }
}

struct Output {
    status: Status,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// run() - margin-native @args, in this process, with paths under native/ found from here().
fn run(args: &[&str]) -> Output {
    run_in(args, None)
}

/// run_in() - run() with Margin's data directory at @data (MARGIN_DATA_DIR of the command).
fn run_in(args: &[&str], data: Option<&Path>) -> Output {
    // the engine of one document at a time, as in margin-native's process
    static ONE: Mutex<()> = Mutex::new(());
    static INIT: std::sync::Once = std::sync::Once::new();
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    INIT.call_once(margin_doc::init);
    let words = args.iter().map(|a| if !a.starts_with('-') && here().join(a).exists() { here().join(a).to_string_lossy().into_owned() } else { a.to_string() });
    let mut a = Args::parse(words);
    a.opts.data_dir = data.map(Path::to_path_buf);
    let r = cmd::deep(move || {
        let (mut out, mut err) = (vec![], vec![]);
        let r = match a.pos.first().map(String::as_str) {
            Some("blocks") => cmd::blocks(&a, &mut out),
            Some("png") => cmd::png(&a, &mut err),
            Some("edits") => cmd::edits(&a, &mut out),
            c => Err(format!("not a command: {c:?}")),
        };
        if let Err(e) = r {
            err.extend(format!("margin-native: {e}\n").bytes());
            return Ok(Output { status: Status(false), stdout: out, stderr: err });
        }
        Ok(Output { status: Status(true), stdout: out, stderr: err })
    });
    r.unwrap_or_else(|e| Output { status: Status(false), stdout: vec![], stderr: e.into_bytes() })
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

/// render() - paint sample.html with @edits by the engine alone, 800 x 2400 CSS px at scale 1.
/// @tmp: where the edits file and the picture go
/// @name: a name for both
/// @edits: the edits, a JSON array
///
/// Return: the pixels (RGBA, 800 x 2400) and the document's height in CSS px.
fn render(tmp: &Scratch, name: &str, edits: &serde_json::Value) -> (Vec<u8>, f32) {
    let file = tmp.0.join(format!("{name}.json"));
    let png_path = tmp.0.join(format!("{name}.png"));
    std::fs::write(&file, edits.to_string()).unwrap();
    let out = run(&["png", "../test/fixtures/sample.html", png_path.to_str().unwrap(), "--w", "800", "--h", "2400", "--scale", "1", "--edits", file.to_str().unwrap()]);
    let err = String::from_utf8_lossy(&out.stderr).into_owned();
    assert!(out.status.success(), "{err}");
    let height: f32 = err.split("height=").nth(1).and_then(|r| r.split_whitespace().next()).and_then(|v| v.parse().ok()).unwrap_or_else(|| panic!("no height in: {err}"));
    let mut dec = png::Decoder::new(std::fs::File::open(&png_path).unwrap()).read_info().unwrap();
    let mut buf = vec![0; dec.output_buffer_size()];
    let info = dec.next_frame(&mut buf).unwrap();
    assert_eq!((info.width, info.height, info.color_type), (800, 2400, png::ColorType::Rgba));
    (buf, height)
}

/// The rules of mg_style.css that only margin-native has (NATIVE in tests/tools/mg-style.mjs),
/// checked in what the engine paints: a gloss is underlined in Claude's colour, and a run shows
/// all of its text, wrapped, the output on a line of its own.
#[test]
fn edits_are_drawn_by_the_engine() {
    let tmp = Scratch::new("drawn");
    let tokens: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(here().join("../design/tokens.json")).unwrap()).unwrap();
    let hex = tokens["color"]["light"]["accent"].as_str().unwrap();
    let accent: Vec<u8> = (0..3).map(|i| u8::from_str_radix(&hex[1 + 2 * i..3 + 2 * i], 16).unwrap()).collect();
    let run_edit = |content: &str| serde_json::json!({"id":"r1","t":1766570640000u64,"turn":3,"tag":"run","anchor":{"block":"bxj3uer","section":"1. Neuron"},"attrs":{},"content":content});
    let gloss = serde_json::json!({"id":"g1","t":1766570460000u64,"turn":1,"tag":"gloss","anchor":{"block":"bemibfq","section":"2. Activation"},"attrs":{"phrase":"activation function"},"content":"a fixed non-linear function applied to each neuron's sum"});
    let short = run_edit("$ ok");
    let long = run_edit("$ python train.py --model small --epochs 40 --batch-size 128 --learning-rate 0.001 --warmup-steps 500 --seed 7 --out runs/small\nepoch 40: loss 0.231");

    let (base, h_base) = render(&tmp, "base", &serde_json::json!([short]));
    let (glossed, h_gloss) = render(&tmp, "gloss", &serde_json::json!([short, gloss]));
    let (_, h_long) = render(&tmp, "long", &serde_json::json!([long]));

    // 1. the gloss changes no layout; the pixels it changes are its underline: a few rows, dots of the accent
    assert_eq!(h_base, h_gloss);
    let changed: Vec<(usize, &[u8])> = base.chunks(4).zip(glossed.chunks(4)).enumerate().filter(|(_, (a, b))| a != b).map(|(i, (_, b))| (i / 800, b)).collect();
    let rows: std::collections::BTreeSet<usize> = changed.iter().map(|(y, _)| *y).collect();
    let dots = changed.iter().filter(|(_, p)| p[..3].iter().zip(&accent).all(|(c, a)| c.abs_diff(*a) <= 12)).count();
    assert!(!rows.is_empty(), "the gloss is not marked at all (Blitz draws no border on an inline box)");
    assert!(rows.len() <= 4 && rows.last().unwrap() - rows.first().unwrap() < 4, "the gloss changes more than an underline: rows {rows:?}");
    assert!(dots >= 20, "the gloss underline is not in Claude's colour {hex}: {dots} of {} changed pixels are", changed.len());

    // 2. a long run wraps and keeps its output line: at least two more code lines than a short one
    // (a code line is 17 px x .96 x .86 x 1.6 = 22.5 CSS px on this page; 40 px is nearly two of them)
    assert!(h_long - h_base >= 40.0, "a long run is cut to one line: the page grows by {} px only", h_long - h_base);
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
    let out = run_in(&["png", doc.to_str().unwrap(), png.to_str().unwrap(), "--w", "800", "--h", "600", "--scale", "1", "--auto-edits"], Some(&tmp.0));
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
