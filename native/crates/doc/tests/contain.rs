//! contain.rs - a document reads files from its own folder only (native-plan 2.8, M1).
//!
//! One page asks for every resource the containment rules refuse (/dev/zero, a FIFO, ../,
//! an absolute path outside, a link out of the folder, a 40 MiB file, a style sheet and an
//! @import outside) beside one image inside its folder. The page must open and lay out, the
//! image inside must load, and every other resource must be refused and counted.
use margin_doc::engine::{Engine, Opts};
use std::path::{Path, PathBuf};

/// png() - a valid 4 x 4 PNG.
fn png() -> Vec<u8> {
    let mut out = vec![];
    {
        let mut e = png::Encoder::new(&mut out, 4, 4);
        e.set_color(png::ColorType::Rgba);
        e.set_depth(png::BitDepth::Eight);
        let mut w = e.write_header().unwrap();
        w.write_image_data(&[200u8; 64]).unwrap();
    }
    out
}

fn tree() -> PathBuf {
    let t = std::env::temp_dir().join(format!("margin-contain-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&t);
    std::fs::create_dir_all(t.join("doc/img")).unwrap();
    std::fs::create_dir_all(t.join("sibling")).unwrap();
    let t = std::fs::canonicalize(t).unwrap();
    std::fs::write(t.join("doc/img/inside.png"), png()).unwrap();
    std::fs::write(t.join("sibling/secret.png"), png()).unwrap();
    std::fs::write(t.join("sibling/evil.css"), "p { color: red }").unwrap();
    std::os::unix::fs::symlink(t.join("sibling/secret.png"), t.join("doc/link-out.png")).unwrap();
    std::fs::File::create(t.join("doc/big.png")).unwrap().set_len(40 << 20).unwrap();
    let fifo = std::ffi::CString::new(t.join("doc/fifo.png").to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    t
}

fn page(t: &Path) -> String {
    let abs = t.join("sibling/secret.png");
    format!(
        r#"<!doctype html><html><head><title>Containment</title>
<link rel="stylesheet" href="../sibling/evil.css">
<style>@import url("file://{evil}");</style></head><body>
<h1>Containment</h1>
<p>An image inside the folder: <img src="img/inside.png" width="4" height="4"></p>
<p><img src="file:///dev/zero"> <img src="fifo.png"> <img src="../sibling/secret.png">
<img src="file://{abs}"> <img src="link-out.png"> <img src="big.png"></p>
<p>The text after the images.</p>
</body></html>"#,
        evil = t.join("sibling/evil.css").display(),
        abs = abs.display()
    )
}

#[test]
fn the_page_opens_and_only_the_image_inside_loads() {
    margin_doc::init();
    let t = tree();
    let doc = t.join("doc/page.html");
    std::fs::write(&doc, page(&t)).unwrap();
    let opts = Opts { width_css: 800.0, height_css: 600.0, chunked: false, ..Opts::default() };
    let (height, refused, served, bytes) = margin_doc::cmd::deep(move || {
        let e = Engine::open(&doc, opts)?;
        let refused = e.net.refused.lock().unwrap().clone();
        Ok((e.height(), refused, e.net.served.load(std::sync::atomic::Ordering::Relaxed), e.net.read_bytes.load(std::sync::atomic::Ordering::Relaxed)))
    })
    .expect("the page opens");
    for r in &refused {
        eprintln!("refused {r}");
    }
    assert!(height > 100.0, "the page is laid out: {height} px");
    // the image inside the folder, and nothing else, was read from disk
    assert_eq!(bytes, png().len() as u64, "bytes read from files");
    assert!(served >= 1);
    assert!(!refused.iter().any(|r| r.contains("inside.png")), "the image inside is not refused");
    let want = [
        ("/dev/zero", "outside the document's folder"),
        ("fifo.png", "not a regular file"),
        ("sibling/secret.png", "outside the document's folder"),
        ("link-out.png", "outside the document's folder"),
        ("big.png", "larger than 32 MiB"),
        ("sibling/evil.css", "outside the document's folder"),
    ];
    for (what, why) in want {
        assert!(refused.iter().any(|r| r.contains(what) && r.ends_with(why)), "{what} refused: {why}");
    }
    // ../sibling/secret.png and the absolute path are one URL, which the document fetches
    // once; the style sheet is asked for by <link> and by @import: 7 refusals
    assert!(refused.len() >= 7, "every resource outside is refused and counted: {}", refused.len());
    std::fs::remove_dir_all(t).unwrap();
}
