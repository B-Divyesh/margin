//! bench.rs - the Phase 0 gates measured on the document thread (README 7).
//!
//!     margin-shots bench FILE [options]   open-to-first-paint, load, tile and edit costs,
//!                                         memory, idle CPU
use futures::StreamExt;
use margin_doc::cmd::Args;
use margin_doc::engine::{Engine, ms};
use margin_doc::mem::{cpu_ticks, mem, rollup, smaps_anon, smaps_top, vmhwm_kb};
use margin_doc::tiles::TILE_CSS;
use margin_doc::worker::{self, Cmd, Ev};
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn file(args: &Args, i: usize) -> Result<PathBuf, String> {
    args.pos.get(i).map(PathBuf::from).ok_or_else(|| "missing FILE".to_string())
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
    let mut whole = false;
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
                    whole |= loaded;
                }
                Ev::Error(e) => return Err(e),
                _ => {}
            }
            // the layout of the whole page arrives after the "loaded" mark
            if loaded_at.is_some() && first_screen.is_some() && whole {
                // wait for the prefetch to settle
                let quiet = Instant::now();
                while quiet.elapsed() < Duration::from_millis(400) {
                    match rx.try_recv() {
                        Ok(Ev::Tile(t)) => {
                            tiles.insert(t.key, t);
                        }
                        Ok(Ev::Mark(n, v)) if n == "tile" => tile_ms.push(v),
                        Ok(Ev::Layout { height, boxes: b, .. }) => {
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
    println!("                               {}", rollup());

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
            while let Ok(ev) = rx.try_recv() {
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
            let need = margin_doc::tiles::tiles_in(y, y + o.height_css, doc_height);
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
        println!("{}", smaps_anon());
    }
    Ok(())
}

