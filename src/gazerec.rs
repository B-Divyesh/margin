//! gazerec.rs - storage of eye-tracking test recordings.
//!
//! The page records landmarks of the reader's face while they follow a guided test (README 6.9),
//! compresses the lines with gzip and sends them here in parts. This module only stores bytes:
//!
//! ```text
//!   POST   /api/gaze/rec               start    -> {"id": "rec-<unix ms>"}
//!   POST   /api/gaze/rec/<id>/data     append   one or more complete gzip members
//!   POST   /api/gaze/rec/<id>/video    append   the optional video, as the browser encoded it
//!   POST   /api/gaze/rec/<id>/done     finish   <id>.jsonl.gz.part -> <id>.jsonl.gz
//!   GET    /api/gaze/rec               list     -> {"dir": ..., "recs": [{id, time, bytes, video}]}
//!   DELETE /api/gaze/rec/<id>          delete   data and video
//! ```
//!
//! Files live in `<data dir>/gaze/`. The name comes from the clock, never from the request: an id
//! is accepted only in the form this module issued. Nothing here reads the content or sends it
//! anywhere. Every route is behind the session token like the rest of the API (server.rs).

use crate::http::{Request, Response};
use crate::util::{dirs, home, mkdirs, now_ms};
use serde_json::json;
use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

/// Largest landmark file. A three-minute test is about 9 MB; this allows a long one.
const MAX_DATA: u64 = 96 * 1024 * 1024;
/// Largest video file. 640x480 for three minutes is 20 to 60 MB as the browser encodes it.
const MAX_VIDEO: u64 = 512 * 1024 * 1024;
/// Recordings kept. Starting one more is refused until the reader deletes one.
const MAX_RECS: usize = 50;
/// An unfinished recording older than this is removed when the next one starts.
const STALE_MS: u64 = 3600 * 1000;
/// The last number given out. A name is never issued twice, also not after its recording was deleted:
/// a late request for the old recording would otherwise reach the new one.
static LAST: AtomicU64 = AtomicU64::new(0);

fn dir() -> PathBuf {
    let d = dirs().data.join("gaze");
    mkdirs(&d);
    d
}

/// valid_id() - true for "rec-" followed by 10 to 16 digits, the only form start() issues.
fn valid_id(id: &str) -> bool {
    id.strip_prefix("rec-").is_some_and(|n| (10..=16).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}

fn data_file(id: &str, part: bool) -> PathBuf {
    dir().join(format!("{id}.jsonl.gz{}", if part { ".part" } else { "" }))
}

fn video_file(id: &str) -> PathBuf {
    dir().join(format!("{id}.webm"))
}

fn size(p: &PathBuf) -> u64 {
    fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

/// start() - create an empty recording.
///
/// Removes unfinished recordings older than an hour first.
/// Return: the id, or a message when 50 recordings are already kept.
pub fn start() -> Result<String, String> {
    let now = now_ms();
    let mut kept = 0;
    for e in fs::read_dir(dir()).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if let Some(id) = name.strip_suffix(".jsonl.gz.part") {
            let t: u64 = id.trim_start_matches("rec-").parse().unwrap_or(0);
            if now.saturating_sub(t) > STALE_MS { let _ = fs::remove_file(e.path()); let _ = fs::remove_file(video_file(id)); }
        } else if name.ends_with(".jsonl.gz") { kept += 1; }
    }
    if kept >= MAX_RECS { return Err(format!("{MAX_RECS} recordings are kept already; delete one first")); }
    // Two starts in the same millisecond: the second takes the next number. create_new keeps another process out.
    for _ in 0..1000 {
        let t = LAST.fetch_max(now - 1, Ordering::SeqCst).max(now - 1) + 1;
        if LAST.compare_exchange(t - 1, t, Ordering::SeqCst, Ordering::SeqCst).is_err() { continue; }
        let id = format!("rec-{t}");
        if data_file(&id, false).exists() { continue; }
        match fs::OpenOptions::new().create_new(true).write(true).mode(0o600).open(data_file(&id, true)) {
            Ok(_) => return Ok(id),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("no free recording name".into())
}

/// append() - add bytes to an unfinished recording.
/// @id:    as issued by start()
/// @video: append to the video file instead of the landmark file
/// @bytes: the request body
///
/// Return: the file's size afterwards, or (status, message).
pub fn append(id: &str, video: bool, bytes: &[u8]) -> Result<u64, (u16, String)> {
    if !valid_id(id) || !data_file(id, true).exists() { return Err((404, "no such recording in progress".into())); }
    let (file, max) = if video { (video_file(id), MAX_VIDEO) } else { (data_file(id, true), MAX_DATA) };
    let have = size(&file);
    if have + bytes.len() as u64 > max { return Err((413, format!("the recording would exceed {} MB", max / 1024 / 1024))); }
    let mut f = fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&file).map_err(|e| (500, e.to_string()))?;
    f.write_all(bytes).map_err(|e| (500, e.to_string()))?;
    Ok(have + bytes.len() as u64)
}

/// finish() - close a recording: it appears in the list from now on.
///
/// Return: its size in bytes, or (status, message). An empty recording is removed and refused.
pub fn finish(id: &str) -> Result<u64, (u16, String)> {
    let part = data_file(id, true);
    if !valid_id(id) || !part.exists() { return Err((404, "no such recording in progress".into())); }
    let n = size(&part);
    if n == 0 { let _ = fs::remove_file(&part); let _ = fs::remove_file(video_file(id)); return Err((400, "the recording is empty".into())); }
    fs::rename(&part, data_file(id, false)).map_err(|e| (500, e.to_string()))?;
    Ok(n)
}

/// list() - finished recordings, newest first, and the directory as the reader would type it.
pub fn list() -> serde_json::Value {
    let mut recs = Vec::new();
    for e in fs::read_dir(dir()).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(id) = name.strip_suffix(".jsonl.gz") else { continue };
        if !valid_id(id) { continue; }
        let time: u64 = id[4..].parse().unwrap_or(0);
        recs.push(json!({ "id": id, "time": time, "bytes": size(&e.path()), "video": size(&video_file(id)) }));
    }
    recs.sort_by_key(|r| std::cmp::Reverse(r["time"].as_u64().unwrap_or(0)));
    let d = dir();
    let shown = match d.strip_prefix(home()) { Ok(rest) => format!("~/{}", rest.display()), Err(_) => d.display().to_string() };
    json!({ "dir": shown, "recs": recs })
}

/// remove() - delete a recording, finished or not, with its video.
///
/// Return: false when there was none.
pub fn remove(id: &str) -> bool {
    if !valid_id(id) { return false; }
    let mut any = false;
    for f in [data_file(id, false), data_file(id, true), video_file(id)] { any |= fs::remove_file(f).is_ok(); }
    any
}

/// handle() - the routes under /api/gaze/rec.
/// @req:  the request, already authorised
/// @rest: the path segments after /api/gaze/rec
pub fn handle(req: &Request, rest: &[&str]) -> Response {
    let fail = |(status, msg): (u16, String)| Response::error(status, &msg);
    match (req.method.as_str(), rest) {
        ("GET", []) => Response::json(200, &list()),
        ("POST", []) => match start() { Ok(id) => Response::json(200, &json!({ "id": id })), Err(e) => Response::error(409, &e) },
        ("POST", [id, kind @ ("data" | "video")]) => match append(id, *kind == "video", &req.body) { Ok(n) => Response::json(200, &json!({ "bytes": n })), Err(e) => fail(e) },
        ("POST", [id, "done"]) => match finish(id) { Ok(n) => Response::json(200, &json!({ "id": id, "bytes": n })), Err(e) => fail(e) },
        ("DELETE", [id]) => if remove(id) { Response::json(200, &json!({ "ok": true })) } else { Response::error(404, "no such recording") },
        _ => Response::error(404, "no such route"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_come_from_the_clock_and_nothing_else_is_a_file_name() {
        for bad in ["", "rec-", "rec-12", "rec-12345678901234567", "rec-1234567890a", "../rec-1234567890123", "rec-1234567890123/..", "rec-1234567890123.webm", "x-1234567890123"] {
            assert!(!valid_id(bad), "{bad}");
            assert!(append(bad, false, b"x").is_err());
            assert!(finish(bad).is_err());
            assert!(!remove(bad));
        }
        assert!(valid_id("rec-1766000000000"));
    }

    #[test]
    fn a_recording_is_written_in_parts_listed_when_finished_and_deleted() {
        let id = start().unwrap();
        assert!(valid_id(&id));
        assert!(!list()["recs"].as_array().unwrap().iter().any(|r| r["id"] == id.as_str()), "not listed before it is finished");
        assert_eq!(append(&id, false, b"abc").unwrap(), 3);
        assert_eq!(append(&id, false, b"defg").unwrap(), 7);
        assert_eq!(append(&id, true, &[0u8; 10]).unwrap(), 10);
        assert_eq!(finish(&id).unwrap(), 7);
        assert_eq!(fs::read(data_file(&id, false)).unwrap(), b"abcdefg");
        let l = list();
        let r = l["recs"].as_array().unwrap().iter().find(|r| r["id"] == id.as_str()).expect("listed").clone();
        assert_eq!((r["bytes"].as_u64(), r["video"].as_u64()), (Some(7), Some(10)));
        assert!(append(&id, false, b"more").is_err(), "a finished recording takes no more");
        assert!(remove(&id));
        assert!(!data_file(&id, false).exists() && !video_file(&id).exists());
        assert!(!remove(&id));
    }

    #[test]
    fn an_empty_recording_is_refused_and_two_starts_never_share_a_file() {
        let (a, b) = (start().unwrap(), start().unwrap());
        assert_ne!(a, b);
        assert!(finish(&a).is_err());
        assert!(!data_file(&a, true).exists());
        assert!(remove(&b));
        let mut seen = std::collections::HashSet::new();
        for _ in 0..200 { let id = start().unwrap(); assert!(remove(&id)); assert!(seen.insert(id), "a name freed by a deletion is not issued again"); }
    }

    #[test]
    fn the_size_limit_holds() {
        let id = start().unwrap();
        let big = vec![0u8; 16 * 1024 * 1024];
        let mut n = 0;
        while append(&id, false, &big).is_ok() { n += 1; assert!(n < 100); }
        assert_eq!(n as u64, MAX_DATA / big.len() as u64);
        assert!(size(&data_file(&id, true)) <= MAX_DATA);
        assert!(remove(&id));
    }
}
