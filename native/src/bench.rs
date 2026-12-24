//! bench.rs - the Phase 0 gates measured on the document thread, and engine-only outputs.
//!
//!     blocks FILE      every block as a JSON line {id, tag, text}: the parity fixture's input
//!     png FILE OUT     one viewport at --y, painted by the engine alone
//!     bench FILE       open-to-first-paint, load, tile and edit costs, memory, idle CPU
use crate::Args;
use crate::engine::{Engine, ms};
use crate::tiles::TILE_CSS;
use crate::worker::{self, Cmd, Ev};
use futures::StreamExt;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn file(args: &Args, i: usize) -> Result<PathBuf, String> {
    args.pos.get(i).map(PathBuf::from).ok_or_else(|| "missing FILE".to_string())
}

/// pss_kb() - Pss of this process from /proc/self/smaps_rollup (README 12.2 method).
pub fn pss_kb(pid: Option<u32>) -> u64 {
    let p = pid.map(|p| format!("/proc/{p}/smaps_rollup")).unwrap_or_else(|| "/proc/self/smaps_rollup".into());
    let s = std::fs::read_to_string(p).unwrap_or_default();
    s.lines().find(|l| l.starts_with("Pss:")).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse().ok()).unwrap_or(0)
}

/// swap_pss_kb() - SwapPss of this process: its share of pages the kernel moved to swap.
/// Under memory pressure Pss alone shrinks as pages leave; Pss + SwapPss does not.
pub fn swap_pss_kb() -> u64 {
    let s = std::fs::read_to_string("/proc/self/smaps_rollup").unwrap_or_default();
    s.lines().find(|l| l.starts_with("SwapPss:")).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse().ok()).unwrap_or(0)
}

/// mem() - "Pss X MB (+ SwapPss Y MB)" for reports.
pub fn mem() -> String {
    format!("{:.1} MB (+ SwapPss {:.1} MB)", pss_kb(None) as f64 / 1024.0, swap_pss_kb() as f64 / 1024.0)
}

/// cpu_ticks() - user + system clock ticks of this process (all threads).
pub fn cpu_ticks() -> u64 {
    let s = std::fs::read_to_string("/proc/self/stat").unwrap_or_default();
    let rest = s.rsplit(')').next().unwrap_or("");
    let f: Vec<&str> = rest.split_whitespace().collect();
    f.get(11).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) + f.get(12).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0)
}

pub fn blocks(args: &Args) -> Result<(), String> {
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
        println!("{}", serde_json::json!({ "id": b.id, "tag": b.tag, "text": text }));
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

pub fn png(args: &Args) -> Result<(), String> {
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
    eprintln!("{} {}x{} y={} height={:.0} edits placed {} of {}", out.display(), w, h, args.y, e.height(), e.edits.placed_count(), e.edits.total);
    if std::env::var_os("MARGIN_NATIVE_SMAPS").is_some() {
        eprintln!("PSS with the whole page laid out: {:.1} MB; after one viewport painted: {:.1} MB", laid as f64 / 1024.0, pss_kb(None) as f64 / 1024.0);
        eprintln!("{}", smaps_top(6));
    }
    Ok(())
}

fn pct(v: &mut [f64], p: f64) -> f64 {
    if v.is_empty() {
        return f64::NAN;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() - 1) as f64 * p).round() as usize]
}

pub fn bench(args: &Args) -> Result<(), String> {
    let t_proc = Instant::now();
    let path = file(args, 1)?;
    let o = &args.opts;
    println!("document:   {}", path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    println!("window:     {}x{} CSS px at scale {} = {}x{} px, {}", o.width_css, o.height_css, o.scale, o.width_css * o.scale, o.height_css * o.scale, if o.dark { "dark" } else { "light" });
    println!("threads:    {} available", std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1));

    // 1. open through the document thread, as the window does
    let (tx, mut rx) = futures::channel::mpsc::unbounded();
    let h = worker::spawn(path.clone(), o.clone(), tx);
    let mut tiles = std::collections::HashMap::new();
    let mut tile_ms = vec![];
    let mut part_ms = vec![];
    let mut first_screen = None;
    let mut loaded_at = None;
    let mut doc_height = 0.0;
    let mut boxes = vec![];
    let mut marks = vec![];
    futures::executor::block_on(async {
        while let Some(ev) = rx.next().await {
            match ev {
                Ev::Mark(n, v) => match n.as_str() {
                    "tile" => tile_ms.push(v),
                    "part" => part_ms.push(v),
                    "first-screen-painted" => first_screen = Some(ms(t_proc)),
                    "loaded" => loaded_at = Some(ms(t_proc)),
                    _ => marks.push((n, v)),
                },
                Ev::Tile(t) => {
                    tiles.insert(t.key, t);
                }
                Ev::Evict(k) => {
                    for k in k {
                        tiles.remove(&k);
                    }
                }
                Ev::Layout { height, boxes: b, loaded, .. } => {
                    doc_height = height;
                    boxes = b;
                    if loaded && first_screen.is_some() {
                        break;
                    }
                }
                Ev::Error(e) => return Err(e),
                _ => {}
            }
            if loaded_at.is_some() && first_screen.is_some() {
                // wait for the prefetch to settle
                let quiet = Instant::now();
                while quiet.elapsed() < Duration::from_millis(400) {
                    match rx.try_next() {
                        Ok(Some(Ev::Tile(t))) => {
                            tiles.insert(t.key, t);
                        }
                        Ok(Some(Ev::Mark(n, v))) if n == "tile" => tile_ms.push(v),
                        Ok(Some(Ev::Layout { height, boxes: b, .. })) => {
                            doc_height = height;
                            boxes = b;
                        }
                        _ => std::thread::sleep(Duration::from_millis(5)),
                    }
                }
                break;
            }
        }
        Ok(())
    })?;
    for (n, v) in &marks {
        println!("  {n:<28} {v:>8.1} ms");
    }
    println!("open to first screen painted:  {:>8.1} ms   (gate <= 300 ms)", first_screen.unwrap_or(f64::NAN));
    println!("open to whole page laid out:   {:>8.1} ms   ({} parts after the first, median {:.1} ms, max {:.1} ms)", loaded_at.unwrap_or(f64::NAN), part_ms.len(), pct(&mut part_ms.clone(), 0.5), pct(&mut part_ms.clone(), 1.0));
    println!("page:                          {doc_height:.0} CSS px, {} blocks", boxes.len());
    println!("strip paint ({}x{} px):      median {:.1} ms, p90 {:.1} ms, n={}", (o.width_css * o.scale) as u32, (TILE_CSS * o.scale) as u32, pct(&mut tile_ms.clone(), 0.5), pct(&mut tile_ms.clone(), 0.9), tile_ms.len());
    println!("strips held:                   {} ({:.1} MB of pixels)", tiles.len(), tiles.values().map(|t| t.bytes() as f64).sum::<f64>() / 1e6);
    println!("memory after open (PSS):       {}", mem());

    // 2. idle: nothing to paint, nothing to load
    let c0 = cpu_ticks();
    let t = Instant::now();
    std::thread::sleep(Duration::from_secs(5));
    let tick = unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as f64;
    let idle = (cpu_ticks() - c0) as f64 / tick / t.elapsed().as_secs_f64() * 100.0;
    println!("idle CPU over 5 s:             {idle:>8.2} %    (gate < 1 %)");

    // 3. scrolling at 60 Hz: does the strip under the window exist when the frame is drawn?
    for &(speed, label) in &[(1200.0f32, "reading scroll, 1200 CSS px/s"), (4000.0, "fast scroll, 4000 CSS px/s")] {
        let mut y = 0.0f32;
        let frames = 240;
        let mut missing = 0;
        let mut stale_px = vec![];
        let start = Instant::now();
        for f in 0..frames {
            let due = start + Duration::from_micros(16_667 * f as u64);
            if let Some(d) = due.checked_duration_since(Instant::now()) {
                std::thread::sleep(d);
            }
            y = (y + speed / 60.0).min((doc_height - o.height_css).max(0.0));
            let _ = h.tx.send(Cmd::Scroll(y as f64));
            while let Ok(Some(ev)) = rx.try_next() {
                match ev {
                    Ev::Tile(t) => {
                        tiles.insert(t.key, t);
                    }
                    Ev::Evict(k) => {
                        for k in k {
                            tiles.remove(&k);
                        }
                    }
                    Ev::Mark(n, v) if n == "tile" => tile_ms.push(v),
                    _ => {}
                }
            }
            let need = crate::tiles::tiles_in(y, y + o.height_css, doc_height);
            let gap: f32 = need.clone().filter(|k| !tiles.contains_key(k)).count() as f32 * TILE_CSS;
            if gap > 0.0 {
                missing += 1;
                stale_px.push(gap as f64);
            }
        }
        println!("{label}: {missing}/{frames} frames with a strip not yet painted (blank rows), PSS {}", mem());
    }
    drop(h);

    // 4. an edit: a note inserted after a block on screen, laid out and the screen repainted
    let mut e = Engine::open(&path, o.clone())?;
    while e.step().is_some() {}
    let target = e.boxes().into_iter().find(|b| b.tag == "p" && b.y > 2000.0).ok_or("no paragraph")?;
    e.ui_scroll = (target.y - 200.0).max(0.0) as f64;
    let mut buf = vec![];
    let t = Instant::now();
    let changed = e.insert_note(&target.id, "<p>Claude's note: the derivative of the loss with respect to each weight is the product of the upstream gradient and the input that weight multiplies.</p>");
    let t_mut = ms(t);
    e.resolve();
    let t_layout = ms(t);
    let first = (e.ui_scroll as f32 / TILE_CSS).floor() as u32;
    let n = (o.height_css / TILE_CSS).ceil() as u32 + 1;
    for k in first..first + n {
        e.render(k as f64 * TILE_CSS as f64, (TILE_CSS * o.scale) as u32, &mut buf);
    }
    println!("edit (note after a paragraph): inserted={changed}, DOM {t_mut:.2} ms, layout {:.1} ms, repaint of {n} strips {:.1} ms, total {:>6.1} ms   (gate <= 50 ms)", t_layout - t_mut, ms(t) - t_layout, ms(t));
    let t = Instant::now();
    e.set_edits_shown(false);
    println!("hide edits (h):                {:>8.1} ms layout", ms(t));
    println!("peak memory (VmHWM):           {:>8.1} MB", vmhwm_kb() as f64 / 1024.0);
    if std::env::var_os("MARGIN_NATIVE_SMAPS").is_some() {
        println!("{}", smaps_top(14));
    }
    Ok(())
}

/// gpu_kb() - memory the GPU driver holds for this process (DRM fdinfo, all regions), or 0.
pub fn gpu_kb() -> u64 {
    let mut total = 0;
    let mut seen = std::collections::HashSet::new();
    for e in std::fs::read_dir("/proc/self/fdinfo").into_iter().flatten().flatten() {
        let s = std::fs::read_to_string(e.path()).unwrap_or_default();
        let Some(client) = s.lines().find(|l| l.starts_with("drm-client-id:")).map(str::to_string) else { continue };
        if !seen.insert(client) {
            continue;
        }
        for l in s.lines().filter(|l| l.starts_with("drm-total-") || l.starts_with("drm-memory-")) {
            let f: Vec<&str> = l.split_whitespace().collect();
            let v: u64 = f.get(1).and_then(|v| v.parse().ok()).unwrap_or(0);
            total += match f.get(2) { Some(&"MiB") => v * 1024, Some(&"KiB") => v, _ => v / 1024 };
        }
    }
    total
}

/// smaps_top() - the @n mappings of this process with the most Pss, as "kB name" lines.
pub fn smaps_top(n: usize) -> String {
    let s = std::fs::read_to_string("/proc/self/smaps").unwrap_or_default();
    let mut by: std::collections::HashMap<String, u64> = Default::default();
    let mut name = String::new();
    for l in s.lines() {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.first().is_some_and(|a| a.contains('-') && a.chars().next().is_some_and(|c| c.is_ascii_hexdigit())) && !l.starts_with("Pss") {
            name = f.get(5).map(|s| s.rsplit('/').next().unwrap_or(s).to_string()).unwrap_or_else(|| "[anon]".into());
        } else if f.first() == Some(&"Pss:") {
            *by.entry(name.clone()).or_default() += f.get(1).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        }
    }
    let mut v: Vec<(String, u64)> = by.into_iter().collect();
    v.sort_by(|a, b| b.1.cmp(&a.1));
    v.iter().take(n).map(|(k, kb)| format!("  {:>8.1} MB  {k}", *kb as f64 / 1024.0)).collect::<Vec<_>>().join("\n")
}

pub fn vmhwm_kb() -> u64 {
    let s = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    s.lines().find(|l| l.starts_with("VmHWM:")).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse().ok()).unwrap_or(0)
}
