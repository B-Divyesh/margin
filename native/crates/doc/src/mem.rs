//! mem.rs - this process's memory and CPU time, from /proc (README 7.1 method).
//!
//! Used by the png command, the bench and the shots harness (margin-shots).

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

/// smaps_anon() - every anonymous mapping of this process with at least 1 MB of Pss, as
/// "Pss  of  Size" lines: a glibc arena is 64 MB of address space, a large allocation is a
/// mapping of its own size, a thread stack is 8 MB.
pub fn smaps_anon() -> String {
    let s = std::fs::read_to_string("/proc/self/smaps").unwrap_or_default();
    let mut out = vec![];
    let (mut anon, mut size) = (false, 0u64);
    for l in s.lines() {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.first().is_some_and(|a| a.contains('-') && a.chars().next().is_some_and(|c| c.is_ascii_hexdigit())) && !l.starts_with("Pss") {
            anon = f.len() < 6;
            size = 0;
        } else if f.first() == Some(&"Size:") {
            size = f.get(1).and_then(|v| v.parse().ok()).unwrap_or(0);
        } else if f.first() == Some(&"Pss:") && anon {
            let pss: u64 = f.get(1).and_then(|v| v.parse().ok()).unwrap_or(0);
            if pss >= 1024 {
                out.push((pss, size));
            }
        }
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out.iter().map(|(p, z)| format!("  {:>8.1} MB of {:>8.1} MB anonymous", *p as f64 / 1024.0, *z as f64 / 1024.0)).collect::<Vec<_>>().join("\n")
}

/// rollup() - Rss, Pss, private (USS) and anonymous memory of this process, from
/// /proc/self/smaps_rollup: "Rss X, Pss Y, USS Z, Anonymous W MB (+ SwapPss V)".
pub fn rollup() -> String {
    let s = std::fs::read_to_string("/proc/self/smaps_rollup").unwrap_or_default();
    let kb = |k: &str| s.lines().find(|l| l.starts_with(k)).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) as f64 / 1024.0;
    format!("Rss {:.1} MB, Pss {:.1} MB, USS {:.1} MB, Anonymous {:.1} MB (+ SwapPss {:.1} MB)", kb("Rss:"), kb("Pss:"), kb("Private_Clean:") + kb("Private_Dirty:"), kb("Anonymous:"), kb("SwapPss:"))
}

/// others_running() - other margin-native and margin-shots processes: Pss splits shared
/// pages with them, so a measurement taken while one runs comes out too low.
pub fn others_running() -> usize {
    let me = std::process::id();
    std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str().and_then(|n| n.parse::<u32>().ok()))
        .filter(|&p| p != me)
        .filter(|p| std::fs::read_to_string(format!("/proc/{p}/comm")).is_ok_and(|c| matches!(c.trim(), "margin-native" | "margin-shots")))
        .count()
}

pub fn vmhwm_kb() -> u64 {
    let s = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    s.lines().find(|l| l.starts_with("VmHWM:")).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse().ok()).unwrap_or(0)
}
