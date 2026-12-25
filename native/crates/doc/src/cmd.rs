//! cmd.rs - the commands that need no window: block ids, placed edits, one painted viewport.
//!
//!     blocks FILE                    every block as a JSON line {id, tag, text}
//!     edits FILE --edits E.json      every placed edit {id, placed, shown, class, inside, text},
//!                                    every gloss {gloss, opens, closes}, every rewritten block
//!     png FILE OUT [--y CSS_PX]      one viewport painted by the engine alone
//!
//! margin-native runs them for a person; the parity tests (tests/parity.rs) call them as a
//! library, so that no test binary links gpui. Each writes to the streams it is given.
use crate::engine::{Engine, Opts};
use crate::mem::{pss_kb, smaps_top};
use std::io::Write;
use std::path::PathBuf;

/// Args - a command line of margin-native or margin-shots.
pub struct Args {
    /// the words that are not options: the command, FILE, OUT
    pub pos: Vec<String>,
    pub opts: Opts,
    /// --y: the top of the png command's viewport, CSS px
    pub y: f64,
    /// the other options, as given ("--pre-w" as "--pre-w=W")
    pub flags: Vec<String>,
    /// --auto-edits / --no-edits: read Margin's stored edits of the document (store.rs).
    /// The window does unless --no-edits; the other commands do only with --auto-edits.
    pub auto_edits: Option<bool>,
}

impl Args {
    /// parse() - @args without the program's name.
    pub fn parse<I: IntoIterator<Item = String>>(args: I) -> Args {
        let mut a = args.into_iter();
        let mut pos = vec![];
        let mut opts = Opts::default();
        let mut y = 0.0;
        let mut flags = vec![];
        let mut dark = None;
        let mut auto_edits = None;
        while let Some(x) = a.next() {
            match x.as_str() {
                "--edits" => opts.edits = a.next().map(PathBuf::from),
                "--no-edits" => auto_edits = Some(false),
                "--auto-edits" => auto_edits = Some(true),
                "--dark" => dark = Some(true),
                "--light" => dark = Some(false),
                "--w" => opts.width_css = a.next().and_then(|v| v.parse().ok()).unwrap_or(opts.width_css),
                "--h" => opts.height_css = a.next().and_then(|v| v.parse().ok()).unwrap_or(opts.height_css),
                "--scale" => opts.scale = a.next().and_then(|v| v.parse().ok()).unwrap_or(opts.scale),
                "--y" => y = a.next().and_then(|v| v.parse().ok()).unwrap_or(0.0),
                "--whole" => opts.chunked = false,
                "--pre-w" => flags.push(format!("--pre-w={}", a.next().unwrap_or_default())),
                f if f.starts_with("--") => flags.push(f.to_string()),
                _ => pos.push(x),
            }
        }
        if let Some(d) = dark {
            opts.dark = d;
            opts.fixed_scheme = true;
        }
        opts.auto_edits = opts.edits.is_none() && auto_edits == Some(true);
        Args { pos, opts, y, flags, auto_edits }
    }
}

/// deep() - run @f on a thread with the document thread's stack (worker::DOC_STACK): Blitz
/// styles and lays out recursively, and a deeply nested page overflows a smaller one.
pub fn deep<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    std::thread::Builder::new().name("margin-cmd".into()).stack_size(crate::worker::DOC_STACK).spawn(f).map_err(|e| e.to_string())?.join().unwrap_or_else(|_| Err("the command panicked".into()))
}

fn file(args: &Args, i: usize) -> Result<PathBuf, String> {
    args.pos.get(i).map(PathBuf::from).ok_or_else(|| "missing FILE".to_string())
}

/// blocks() - every block of FILE as a JSON line {id, tag, text} on @out: the parity
/// fixture's input.
pub fn blocks(args: &Args, out: &mut dyn Write) -> Result<(), String> {
    let path = file(args, 1)?;
    let mut opts = args.opts.clone();
    // ids do not depend on the window; lay out at the web reader's usual width
    if !args.flags.iter().any(|f| f == "--keep-size") {
        opts.width_css = 1280.0;
        opts.height_css = 900.0;
        opts.scale = 1.0;
    }
    let mut e = Engine::open(&path, opts)?;
    while e.step().is_some() {}
    for b in &e.tagger.blocks {
        let text: String = b.text.chars().take(300).collect();
        writeln!(out, "{}", serde_json::json!({ "id": b.id, "tag": b.tag, "text": text })).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// edits() - every edit of --edits as a JSON line {id, placed, shown}, then every block
/// with a rewrite as {block, shown}: what the reader sees, from the computed style.
pub fn edits(args: &Args, out: &mut dyn Write) -> Result<(), String> {
    let path = file(args, 1)?;
    let mut opts = args.opts.clone();
    opts.width_css = 1280.0;
    opts.height_css = 900.0;
    opts.scale = 1.0;
    let mut e = Engine::open(&path, opts)?;
    while e.step().is_some() {}
    if let Some(err) = &e.edits_error {
        return Err(err.clone());
    }
    e.resolve();
    let mut ids = e.edits.placed();
    ids.sort();
    for (id, el) in ids.iter().cloned() {
        let text: String = e.doc.get_node(el).map(|n| crate::blocks::norm(&n.text_content())).unwrap_or_default().chars().take(80).collect();
        let class = e.doc.get_node(el).and_then(|n| n.attr(blitz_dom::local_name!("class"))).unwrap_or("").to_string();
        // the edit it was placed in (a note or a gloss in a rewrite that shows), if any
        let mut up = e.doc.get_node(el).and_then(|n| n.parent);
        let mut inside = None;
        while let Some(p) = up {
            let n = e.doc.get_node(p);
            if let Some(x) = n.and_then(|n| n.attr("data-edit".into())).filter(|x| *x != id) {
                inside = Some(x.to_string());
                break;
            }
            up = n.and_then(|n| n.parent);
        }
        writeln!(out, "{}", serde_json::json!({ "id": id, "placed": true, "shown": e.displayed(el), "class": class, "inside": inside, "text": text })).map_err(|e| e.to_string())?;
    }
    // a click on a gloss opens its meaning in the text; a second click closes it
    let glosses: Vec<(String, blitz_dom::NodeId)> = e.edits.placed().into_iter().filter(|&(_, el)| e.doc.get_node(el).and_then(|n| n.attr(blitz_dom::local_name!("class"))).is_some_and(|c| c.contains("mg-gloss"))).collect();
    for (id, el) in glosses {
        let def = e.doc.get_node(el).and_then(|n| n.parent).and_then(|p| e.doc.get_node(p)).and_then(|p| {
            let i = p.children.iter().position(|&c| c == el)?;
            p.children.get(i + 1).copied()
        });
        // the gloss is inline text: find where its words are laid out, and click there
        let words = e.doc.get_node(el).map(|n| n.text_content()).unwrap_or_default();
        let root = e.doc.get_node(el).and_then(|n| n.inline_root_ancestor()).map(|n| n.id);
        let at = e.find(&words).into_iter().find(|m| Some(m.root) == root || crate::engine::is_descendant(&e.doc, el, m.root)).and_then(|m| e.match_rect(&m));
        let Some(((x, y, h), def)) = at.zip(def) else { continue };
        e.ui_scroll = (y as f64 - 100.0).max(0.0);
        let before = e.displayed(def);
        let opened = e.toggle_gloss_at(x + 3.0, y + h / 2.0) && e.displayed(def);
        let closed = e.toggle_gloss_at(x + 3.0, y + h / 2.0) && !e.displayed(def);
        writeln!(out, "{}", serde_json::json!({ "gloss": id, "meaning_shown_before": before, "opens": opened, "closes": closed })).map_err(|e| e.to_string())?;
    }
    for b in e.edits.version_blocks() {
        let id = e.tagger.blocks.iter().find(|x| x.node == b).map(|x| x.id.clone()).unwrap_or_default();
        writeln!(out, "{}", serde_json::json!({ "block": id, "shown": e.displayed(b) })).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn write_png(path: &std::path::Path, rgba: &[u8], w: u32, h: u32) -> Result<(), String> {
    let f = std::fs::File::create(path).map_err(|e| e.to_string())?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(f), w, h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    let mut wr = enc.write_header().map_err(|e| e.to_string())?;
    wr.write_image_data(rgba).map_err(|e| e.to_string())
}

/// png() - one viewport of FILE at --y, painted by the engine alone, written to OUT; what was
/// placed goes to @err, as the command printed it on standard error.
pub fn png(args: &Args, err: &mut dyn Write) -> Result<(), String> {
    let path = file(args, 1)?;
    let out = file(args, 2)?;
    let mut e = Engine::open(&path, args.opts.clone())?;
    while e.step().is_some() {}
    let laid = pss_kb(None);
    let h = (e.opts.height_css * e.opts.scale) as u32;
    let w = (e.opts.width_css * e.opts.scale) as u32;
    let mut buf = vec![];
    e.render(args.y, h, &mut buf);
    write_png(&out, &buf, w, h)?;
    if let Some(why) = &e.edits_error {
        writeln!(err, "{why}").map_err(|e| e.to_string())?;
    }
    writeln!(err, "{} {}x{} y={} height={:.0} edits placed {} of {}", out.display(), w, h, args.y, e.height(), e.edits.placed_count(), e.edits.total()).map_err(|e| e.to_string())?;
    if std::env::var_os("MARGIN_NATIVE_SMAPS").is_some() {
        writeln!(err, "PSS with the whole page laid out: {:.1} MB; after one viewport painted: {:.1} MB", laid as f64 / 1024.0, pss_kb(None) as f64 / 1024.0).map_err(|e| e.to_string())?;
        writeln!(err, "{}", smaps_top(6)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

