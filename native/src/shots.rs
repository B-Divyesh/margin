//! shots.rs - the real window drawn offscreen by gpui's headless GPU renderer.
//!
//!     margin-native shots FILE OUTDIR [--dark] [--w 1920 --h 1080] [--edits E.json]
//!
//! Opens the Reader view in a gpui test window backed by WgpuHeadlessRenderer (Vulkan),
//! so no window appears on any display. Writes OUTDIR/{light,dark}-top.png and one PNG per
//! figure-heavy place, then scrolls 240 frames and reports the time gpui spends per frame
//! building the scene (window.draw) and the time to render it on the GPU with read-back.
use crate::Args;
use crate::bench::pss_kb;
use crate::ui::Reader;
use crate::worker::Ev;
use futures::channel::mpsc::UnboundedReceiver;
use gpui::{AppContext, HeadlessAppContext, WindowHandle, px, size};
use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn pump(cx: &mut HeadlessAppContext, win: WindowHandle<Reader>, rx: &mut UnboundedReceiver<Ev>) -> usize {
    let mut n = 0;
    while let Ok(ev) = rx.try_recv() {
        n += 1;
        let _ = win.update(cx, |r, _w, cx| r.on_event(ev, cx));
    }
    cx.run_until_parked();
    n
}

/// covered() - every strip under the window has arrived (or the document failed).
fn covered(r: &Reader, vh: f32) -> bool {
    if r.failed() {
        return true;
    }
    if r.height <= 0.0 {
        return false;
    }
    if r.kind == crate::source::Kind::Pdf {
        // pages are keyed by page number; one page on screen is enough here
        return r.tiles.values().any(|t| t.y < r.scroll + vh && t.y + t.h > r.scroll);
    }
    let need = crate::tiles::tiles_in(r.scroll, r.scroll + vh, r.height);
    need.clone().all(|k| r.tiles.contains_key(&k)) && !need.is_empty()
}

fn settle(cx: &mut HeadlessAppContext, win: WindowHandle<Reader>, rx: &mut UnboundedReceiver<Ev>, vh: f32, need_loaded: bool) {
    let t = Instant::now();
    let mut quiet = Instant::now();
    while t.elapsed() < Duration::from_secs(20) {
        if pump(cx, win, rx) > 0 {
            quiet = Instant::now();
        }
        let ok = win.read_with(cx, |r, _| covered(r, vh) && (!need_loaded || r.loaded || r.failed())).unwrap_or(false);
        if ok && quiet.elapsed() > Duration::from_millis(150) {
            return;
        }
        std::thread::sleep(Duration::from_millis(3));
    }
}

fn save(img: &image::RgbaImage, path: &std::path::Path) -> Result<(), String> {
    let f = std::fs::File::create(path).map_err(|e| e.to_string())?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(f), img.width(), img.height());
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header().and_then(|mut w| w.write_image_data(img.as_raw())).map_err(|e| e.to_string())
}

fn frame(cx: &mut HeadlessAppContext, win: WindowHandle<Reader>) -> f64 {
    let t = Instant::now();
    let _ = cx.update_window(win.into(), |_, window, cx| {
        window.refresh();
        window.draw(cx).clear(cx);
    });
    t.elapsed().as_secs_f64() * 1000.0
}

fn pct(v: &mut [f64], p: f64) -> f64 {
    if v.is_empty() {
        return f64::NAN;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() - 1) as f64 * p).round() as usize]
}

fn key(cx: &mut HeadlessAppContext, win: WindowHandle<Reader>, rx: &mut UnboundedReceiver<Ev>, k: &'static str) {
    frame(cx, win);
    let _ = cx.update_window(win.into(), |_, window, cx| {
        window.dispatch_keystroke(gpui::Keystroke::parse(k).expect("keystroke"), cx);
    });
    pump(cx, win, rx);
}

fn input(cx: &mut HeadlessAppContext, win: WindowHandle<Reader>, ev: gpui::PlatformInput) {
    frame(cx, win);
    let _ = cx.update_window(win.into(), |_, window, cx| {
        window.dispatch_event(ev, cx);
    });
}

/// selection_pixels() - pixels of Blitz's selection colour (180, 213, 255) in rows
/// [@y0, @y1) of a capture (physical px).
fn selection_pixels(img: &image::RgbaImage, y0: u32, y1: u32) -> usize {
    let (y0, y1) = (y0.min(img.height()), y1.min(img.height()));
    (y0..y1).map(|y| (0..img.width()).filter(|&x| { let [r, g, b, _] = img.get_pixel(x, y).0; r.abs_diff(180) < 6 && g.abs_diff(213) < 6 && b.abs_diff(255) < 6 }).count()).sum()
}

fn pct_or(v: &[f64], p: f64) -> f64 {
    pct(&mut v.to_vec(), p)
}

/// accent_pixels() - pixels of Claude's colour (light #6d28a8, dark #c9a0f7) in a capture.
fn accent_pixels(img: &image::RgbaImage) -> usize {
    img.pixels().filter(|p| { let [r, g, b, _] = p.0; (r.abs_diff(0x6d) < 12 && g.abs_diff(0x28) < 12 && b.abs_diff(0xa8) < 12) || (r.abs_diff(0xc9) < 10 && g.abs_diff(0xa0) < 10 && b.abs_diff(0xf7) < 10) }).count()
}

fn check(ok: bool, what: &str, fails: &mut usize) {
    println!("  {} {what}", if ok { "ok  " } else { "FAIL" });
    if !ok {
        *fails += 1;
    }
}

/// interact() - use the window as a person would: keys, wheel, mouse drag, clipboard.
fn interact(cx: &mut HeadlessAppContext, win: WindowHandle<Reader>, rx: &mut UnboundedReceiver<Ev>, out: &std::path::Path, h: f32, tag: &str) -> Result<usize, String> {
    use gpui::{Modifiers, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, PlatformInput, ScrollDelta, ScrollEvent, point};
    let mut fails = 0;
    let read = |cx: &HeadlessAppContext, f: &dyn Fn(&Reader) -> String| win.read_with(cx, |r, _| f(r)).unwrap_or_default();
    println!("interaction ({tag}):");
    let _ = win.update(cx, |r, _, _| r.set_scroll(0.0));
    settle(cx, win, rx, h, true);
    // j j: the second passage is marked
    key(cx, win, rx, "j");
    key(cx, win, rx, "j");
    check(read(cx, &|r| format!("{:?}", r.mark)) == "Some(1)", "j j marks the second passage", &mut fails);
    // k back to the first
    key(cx, win, rx, "k");
    check(read(cx, &|r| format!("{:?}", r.mark)) == "Some(0)", "k marks the first passage again", &mut fails);
    // space: a window down, b back up
    key(cx, win, rx, "space");
    for _ in 0..30 { frame(cx, win); pump(cx, win, rx); }
    let y1: f32 = read(cx, &|r| r.scroll.to_string()).parse().unwrap_or(0.0);
    check(y1 > h * 0.8, &format!("space scrolls a window down (to {y1:.0} px)"), &mut fails);
    key(cx, win, rx, "b");
    for _ in 0..30 { frame(cx, win); pump(cx, win, rx); }
    let y2: f32 = read(cx, &|r| r.scroll.to_string()).parse().unwrap_or(-1.0);
    check(y2 < 2.0, &format!("b scrolls back up (to {y2:.0} px)"), &mut fails);
    // the wheel
    input(cx, win, PlatformInput::Scroll(ScrollEvent { position: point(px(600.0), px(400.0)), delta: ScrollDelta::Pixels(point(px(0.0), px(-300.0))), ..Default::default() }));
    let y3: f32 = read(cx, &|r| r.scroll.to_string()).parse().unwrap_or(0.0);
    check((y3 - 300.0).abs() < 1.0, &format!("the wheel scrolls 300 px (to {y3:.0} px)"), &mut fails);
    let _ = win.update(cx, |r, _, _| r.set_scroll(0.0));
    settle(cx, win, rx, h, true);
    // g: the outline
    key(cx, win, rx, "g");
    let n_out: usize = read(cx, &|r| r.outline.len().to_string()).parse().unwrap_or(0);
    check(read(cx, &|r| r.outline_open.to_string()) == "true" && n_out > 0, &format!("g opens the outline ({n_out} headings)"), &mut fails);
    frame(cx, win);
    save(&cx.capture_screenshot(win.into()).map_err(|e| e.to_string())?, &out.join(format!("{tag}-outline.png")))?;
    key(cx, win, rx, "j");
    key(cx, win, rx, "j");
    key(cx, win, rx, "enter");
    for _ in 0..30 { frame(cx, win); pump(cx, win, rx); }
    let y4: f32 = read(cx, &|r| r.scroll.to_string()).parse().unwrap_or(0.0);
    check(read(cx, &|r| r.outline_open.to_string()) == "false" && y4 > 0.0, &format!("j j Enter in the outline goes to the third heading (scroll {y4:.0} px)"), &mut fails);
    let _ = win.update(cx, |r, _, _| r.set_scroll(0.0));
    settle(cx, win, rx, h, true);
    // ctrl-f, type, enter
    key(cx, win, rx, "ctrl-f");
    for k in ["l", "a", "y", "e", "r"] {
        key(cx, win, rx, k);
    }
    std::thread::sleep(Duration::from_millis(200));
    pump(cx, win, rx);
    key(cx, win, rx, "enter");
    std::thread::sleep(Duration::from_millis(200));
    pump(cx, win, rx);
    for _ in 0..30 { frame(cx, win); pump(cx, win, rx); }
    settle(cx, win, rx, h, true);
    let found = read(cx, &|r| r.find.as_ref().map(|f| format!("{} {} {}", f.query, f.count, f.index)).unwrap_or_default());
    check(found.starts_with("layer ") && found.split(' ').nth(1).and_then(|c| c.parse::<usize>().ok()).unwrap_or(0) > 0, &format!("ctrl-f finds \"layer\" (query, count, index: {found})"), &mut fails);
    frame(cx, win);
    let shot = cx.capture_screenshot(win.into()).map_err(|e| e.to_string())?;
    save(&shot, &out.join(format!("{tag}-find.png")))?;
    // the current match is painted as selected, on screen, where the worker said it is
    let (my, scroll) = win.read_with(cx, |r, _| (r.found_y, r.scroll)).unwrap_or((None, 0.0));
    let sel = my.map(|y| {
        let top = ((y - scroll) * 2.0).max(0.0) as u32;
        selection_pixels(&shot, top, top + 64)
    });
    check(sel.unwrap_or(0) > 150, &format!("the match is highlighted on screen (selection-coloured pixels on its line: {}; line at {:?} px, scroll {scroll:.0} px)", sel.unwrap_or(0), my), &mut fails);
    // the next match, then back: the index moves and the highlight follows
    key(cx, win, rx, "enter");
    std::thread::sleep(Duration::from_millis(150));
    pump(cx, win, rx);
    key(cx, win, rx, "shift-enter");
    std::thread::sleep(Duration::from_millis(150));
    pump(cx, win, rx);
    let back = read(cx, &|r| r.find.as_ref().map(|f| f.index.to_string()).unwrap_or_default());
    check(back == found.split(' ').nth(2).unwrap_or("x"), &format!("enter then shift-enter comes back to the same match (index {back})"), &mut fails);
    key(cx, win, rx, "escape");
    // h hides Claude's edits and shows them again
    let _ = win.update(cx, |r, _, _| r.set_scroll(0.0));
    settle(cx, win, rx, h, true);
    frame(cx, win);
    let before = accent_pixels(&cx.capture_screenshot(win.into()).map_err(|e| e.to_string())?);
    key(cx, win, rx, "h");
    std::thread::sleep(Duration::from_millis(300));
    settle(cx, win, rx, h, true);
    frame(cx, win);
    let hidden = cx.capture_screenshot(win.into()).map_err(|e| e.to_string())?;
    save(&hidden, &out.join(format!("{tag}-edits-hidden.png")))?;
    let after = accent_pixels(&hidden);
    if before == 0 {
        println!("  --   h: no edits on screen to hide (no --edits file)");
    }
    check(before == 0 || after < before / 20, &format!("h hides Claude's edits (accent pixels {before} -> {after})"), &mut fails);
    key(cx, win, rx, "h");
    std::thread::sleep(Duration::from_millis(300));
    settle(cx, win, rx, h, true);
    frame(cx, win);
    let again = accent_pixels(&cx.capture_screenshot(win.into()).map_err(|e| e.to_string())?);
    check(again.abs_diff(before) < before / 20 + 1, &format!("h shows them again (accent pixels {again})"), &mut fails);
    // drag over the first paragraph, ctrl-c
    let para = win.read_with(cx, |r, _| r.boxes.iter().find(|b| b.tag == "p").map(|b| (b.x, b.y, b.w))).ok().flatten();
    if let Some((x, y, w)) = para {
        let a = point(px(x + 2.0), px(y + 8.0));
        let b = point(px(x + w * 0.6), px(y + 8.0));
        input(cx, win, PlatformInput::MouseDown(MouseDownEvent { button: MouseButton::Left, position: a, click_count: 1, ..Default::default() }));
        input(cx, win, PlatformInput::MouseMove(MouseMoveEvent { position: b, pressed_button: Some(MouseButton::Left), modifiers: Modifiers::default() }));
        input(cx, win, PlatformInput::MouseUp(MouseUpEvent { button: MouseButton::Left, position: b, click_count: 1, ..Default::default() }));
        std::thread::sleep(Duration::from_millis(150));
        pump(cx, win, rx);
        key(cx, win, rx, "ctrl-c");
        std::thread::sleep(Duration::from_millis(150));
        pump(cx, win, rx);
        let clip = cx.update(|app| app.read_from_clipboard().and_then(|c| c.text())).unwrap_or_default();
        check(clip.len() > 10, &format!("drag and ctrl-c copy the text: {:?}", clip.chars().take(60).collect::<String>()), &mut fails);
        settle(cx, win, rx, h, true);
        frame(cx, win);
        save(&cx.capture_screenshot(win.into()).map_err(|e| e.to_string())?, &out.join(format!("{tag}-selection.png")))?;
    } else {
        check(false, "a paragraph to select", &mut fails);
    }
    Ok(fails)
}

pub fn shots(args: &Args) -> Result<(), String> {
    let path = PathBuf::from(args.pos.get(1).ok_or("missing FILE")?);
    let out = PathBuf::from(args.pos.get(2).ok_or("missing OUTDIR")?);
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let opts = args.opts.clone();
    let (w, h) = (opts.width_css, opts.height_css);
    // --pre-dark, --pre-light, --pre-w W: start the document thread with another scheme or
    // width than the window has, as a real start does when the guess is wrong
    let mut pre_opts = opts.clone();
    for f in &args.flags {
        match f.as_str() {
            "--pre-dark" => pre_opts.dark = true,
            "--pre-light" => pre_opts.dark = false,
            _ => {
                if let Some(v) = f.strip_prefix("--pre-w=").and_then(|v| v.parse().ok()) {
                    pre_opts.width_css = v;
                }
            }
        }
    }
    let tag = if opts.dark { "dark" } else { "light" };
    let t0 = Instant::now();
    let mb = || pss_kb(None) as f64 / 1024.0;
    println!("PSS at start: {:.1} MB", mb());
    let t = Instant::now();
    let ts = gpui_platform::current_platform(true).text_system();
    let t_text = t.elapsed().as_secs_f64() * 1000.0;
    let t = Instant::now();
    let mut cx = HeadlessAppContext::with_platform(ts, Arc::new(()), gpui_platform::current_headless_renderer);
    let t_app = t.elapsed().as_secs_f64() * 1000.0;
    cx.allow_parking();
    cx.update(|app| {
        let _ = app.text_system().add_fonts(crate::fonts::ui_fonts());
    });
    println!("PSS with gpui and the GPU renderer up: {:.1} MB", mb());
    // as in the real window: the page is laid out while the GPU comes up
    let pre = crate::ui::prespawn(path.clone(), pre_opts.clone());
    if (pre_opts.dark, pre_opts.width_css) != (opts.dark, opts.width_css) {
        println!("document thread started at {} CSS px, {}; the window is {w} CSS px, {}", pre_opts.width_css, if pre_opts.dark { "dark" } else { "light" }, if opts.dark { "dark" } else { "light" });
    }
    let slot: Rc<RefCell<Option<UnboundedReceiver<Ev>>>> = Rc::default();
    let s2 = slot.clone();
    let win = cx
        .open_window(size(px(w), px(h)), move |window, app| {
            app.new(|cx| {
                let (r, rx) = Reader::new(path, opts, Some(pre), window, cx, false);
                *s2.borrow_mut() = rx;
                r
            })
        })
        .map_err(|e| format!("headless window: {e}"))?;
    println!("gpui start-up: platform and text system {t_text:.0} ms, app {t_app:.0} ms, window with GPU renderer {:.0} ms", t0.elapsed().as_secs_f64() * 1000.0 - t_text - t_app);
    let mut rx = slot.borrow_mut().take().ok_or("no event channel")?;
    println!("headless window {w}x{h} CSS px, scale 2, renderer ready after {:.0} ms", t0.elapsed().as_secs_f64() * 1000.0);

    // first screen
    let t = Instant::now();
    loop {
        pump(&mut cx, win, &mut rx);
        if win.read_with(&cx, |r, _| covered(r, h)).unwrap_or(false) || t.elapsed() > Duration::from_secs(20) {
            break;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    let ft = frame(&mut cx, win);
    let since = crate::START.get().map(|s| s.elapsed().as_secs_f64() * 1000.0).unwrap_or(0.0);
    let generation = win.read_with(&cx, |r, _| r.generation).unwrap_or(0);
    println!("first frame with the whole first screen (layout generation {generation}): {since:.0} ms after the process started ({:.0} ms after the window opened; scene {ft:.2} ms)", t.elapsed().as_secs_f64() * 1000.0);
    if let Some(e) = win.read_with(&cx, |r, _| r.error.clone()).ok().flatten() {
        println!("the document failed: {e}");
        frame(&mut cx, win);
        save(&cx.capture_screenshot(win.into()).map_err(|e| e.to_string())?, &out.join(format!("{tag}-error.png")))?;
        return Err(e);
    }
    settle(&mut cx, win, &mut rx, h, true);
    frame(&mut cx, win);
    // as a real window: drawn, nothing read back to the CPU yet
    std::thread::sleep(Duration::from_millis(300));
    pump(&mut cx, win, &mut rx);
    println!("PSS with the page loaded and the first screen drawn (no read-back yet): {}", crate::bench::mem());
    println!("  {}", crate::bench::rollup());
    let img = cx.capture_screenshot(win.into()).map_err(|e| e.to_string())?;
    save(&img, &out.join(format!("{tag}-top.png")))?;
    // the shot's read-back image (3840 x 2160 x 4 bytes) is the harness's, not the window's
    println!("  with the harness's read-back image of that shot still held: {}", crate::bench::mem());
    drop(img);
    let others = crate::bench::others_running();
    if others > 0 {
        println!("  WARNING: {others} other margin-native process(es) running: Pss splits shared pages with them and reads low");
    }

    // figure-heavy places: five figures spread over the page
    let figs: Vec<f32> = win.read_with(&cx, |r, _| r.figure_tops()).unwrap_or_default();
    let pick: Vec<f32> = if figs.len() >= 5 { (0..5).map(|i| figs[(i * (figs.len() - 1)) / 4]).collect() } else { figs.clone() };
    for (i, y) in pick.iter().enumerate() {
        let _ = win.update(&mut cx, |r, _, _| r.set_scroll((y - 60.0).max(0.0)));
        settle(&mut cx, win, &mut rx, h, true);
        frame(&mut cx, win);
        let img = cx.capture_screenshot(win.into()).map_err(|e| e.to_string())?;
        save(&img, &out.join(format!("{tag}-fig{}.png", i + 1)))?;
    }
    println!("wrote {} shots to {}", pick.len() + 1, out.display());

    // scrolling: 240 frames at 20 CSS px a frame (1200 px/s at 60 Hz) from the top
    let _ = win.update(&mut cx, |r, _, _| r.set_scroll(0.0));
    settle(&mut cx, win, &mut rx, h, true);
    let mut draw_ms = vec![];
    let mut gpu_ms = vec![];
    let mut blank = 0;
    let start = Instant::now();
    for f in 0..240u64 {
        let due = start + Duration::from_micros(16_667 * f);
        if let Some(d) = due.checked_duration_since(Instant::now()) {
            std::thread::sleep(d);
        }
        let _ = win.update(&mut cx, |r, _, _| {
            let s = r.scroll + 20.0;
            r.set_scroll(s)
        });
        pump(&mut cx, win, &mut rx);
        if !win.read_with(&cx, |r, _| covered(r, h)).unwrap_or(true) {
            blank += 1;
        }
        draw_ms.push(frame(&mut cx, win));
        if f % 8 == 0 {
            let t = Instant::now();
            let _ = cx.capture_screenshot(win.into());
            gpu_ms.push(t.elapsed().as_secs_f64() * 1000.0);
        }
    }
    println!(
        "scroll, 240 frames at 1200 CSS px/s: scene build (window.draw) median {:.2} ms, p90 {:.2} ms, p99 {:.2} ms, max {:.2} ms; GPU render + read-back of 3840x2160 median {:.1} ms (n={}); frames with a strip missing: {blank}",
        pct_or(&draw_ms, 0.5),
        pct_or(&draw_ms, 0.9),
        pct_or(&draw_ms, 0.99),
        pct_or(&draw_ms, 1.0),
        pct_or(&gpu_ms, 0.5),
        gpu_ms.len()
    );
    let unpack = win.read_with(&cx, |r, _| r.unpack_ms.clone()).unwrap_or_default();
    println!("  of which unpacking strips in render(): {} frames unpacked, median {:.2} ms, p90 {:.2} ms, max {:.2} ms", unpack.len(), pct_or(&unpack, 0.5), pct_or(&unpack, 0.9), pct_or(&unpack, 1.0));
    let held = win.read_with(&cx, |r, _| (r.tiles.len(), r.tiles.values().map(|t| t.bytes()).sum::<usize>())).unwrap_or_default();
    // the GPU's share of a frame: render + read-back with and without the strips
    let timed = |cx: &mut HeadlessAppContext, hide: bool| -> f64 {
        let _ = win.update(cx, |r, _, _| r.hide_tiles = hide);
        let mut v = vec![];
        for _ in 0..12 {
            frame(cx, win);
            let t = Instant::now();
            let _ = cx.capture_screenshot(win.into());
            v.push(t.elapsed().as_secs_f64() * 1000.0);
        }
        pct(&mut v, 0.5)
    };
    let with = timed(&mut cx, false);
    let without = timed(&mut cx, true);
    let _ = timed(&mut cx, false);
    println!("GPU render + read-back at 3840x2160: {with:.1} ms with the strips, {without:.1} ms without: drawing the strips costs {:.1} ms a frame", with - without);
    if args.flags.iter().any(|f| f == "--interact") {
        let fails = interact(&mut cx, win, &mut rx, &out, h, tag)?;
        println!("interaction: {fails} failed");
        // the read-back images are gone; the outline, find and the selection have been used
        std::thread::sleep(Duration::from_millis(300));
        pump(&mut cx, win, &mut rx);
        frame(&mut cx, win);
        println!("PSS after the interaction checks (outline, find, selection used): {}", crate::bench::mem());
        println!("  {}", crate::bench::rollup());
        if fails > 0 {
            return Err(format!("{fails} interaction checks failed"));
        }
    }
    std::thread::sleep(Duration::from_millis(300));
    pump(&mut cx, win, &mut rx);
    println!("PSS after scrolling: {}; strips held by the window: {} ({:.1} MB); GPU driver memory (DRM fdinfo, not in PSS): {:.1} MB", crate::bench::mem(), held.0, held.1 as f64 / 1048576.0, crate::bench::gpu_kb() as f64 / 1024.0);
    println!("  {}", crate::bench::rollup());
    if std::env::var_os("MARGIN_NATIVE_SMAPS").is_some() {
        println!("{}", crate::bench::smaps_top(14));
        println!("{}", crate::bench::smaps_anon());
    }
    Ok(())
}
