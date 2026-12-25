//! crash.rs - what the server writes to its log when it ends, so that an end can be explained.
//!
//! `margin serve` started by the launcher writes standard output and standard error to
//! <state>/server.log. Every line the server writes about its own life carries the local time:
//!
//!     2026-12-25 04:36:12.345 +0100 margin listening on 127.0.0.1:47821 (pid 4242, build ...)
//!     2026-12-25 05:02:40.002 +0100 margin: panic in thread 'http' at src/server.rs:410:9: ...
//!     2026-12-25 05:02:40.003 +0100 margin: fatal signal 6 (SIGABRT): the process ends
//!
//! The release build aborts on a panic (Cargo.toml: panic = "abort"). The panic hook runs before
//! the abort, so its line is the last but one the log gets. An abort that is no panic (the C
//! library finding its heap broken, `kill -ABRT`), an illegal instruction or a floating point
//! trap is noted by a signal handler that uses only async-signal-safe calls. It cannot read the
//! time zone there, so it uses the offset that stamp() last found (kept in OFFSET; zone() renews
//! it every 20 s): its line has the same form and zone as the others. SIGSEGV and SIGBUS are left to the Rust runtime,
//! which reports a stack overflow itself and then aborts. A SIGKILL (the kernel's out-of-memory
//! killer, systemd-oomd, `kill -9`) leaves nothing: the log then ends without a "stopped" line.
use std::io::Write;
use std::sync::atomic::{AtomicI64, Ordering};

/// OFFSET - the local zone's offset from UTC in seconds, as stamp() last found it. The fatal-signal
/// handler reads it (an atomic load is async-signal-safe); it cannot ask the C library.
static OFFSET: AtomicI64 = AtomicI64::new(0);

/// stamp() - the local time now, "YYYY-MM-DD HH:MM:SS.mmm +hhmm". Keeps the offset in OFFSET.
pub fn stamp() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let t = now.as_secs() as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    unsafe { libc::localtime_r(&t, &mut tm); }
    OFFSET.store(tm.tm_gmtoff as i64, Ordering::Relaxed);
    let off = tm.tm_gmtoff / 60;
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03} {}{:02}{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec, now.subsec_millis(),
        if off < 0 { '-' } else { '+' }, off.abs() / 60, off.abs() % 60)
}

/// say() - one line on standard output with the time in front, written at once.
pub fn say(line: std::fmt::Arguments) {
    let mut o = std::io::stdout().lock();
    let _ = writeln!(o, "{} {line}", stamp());
    let _ = o.flush();
}

/// zone() - find the local offset again, for the fatal-signal line (a change to or from summer
/// time). Called by install() and by the server every 20 s.
pub fn zone() { let _ = stamp(); }

/// install() - the panic hook and the fatal-signal handler. Called once by `margin serve`.
pub fn install() {
    zone();
    std::panic::set_hook(Box::new(|info| {
        let p = info.payload();
        let msg = p.downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| p.downcast_ref::<String>().cloned()).unwrap_or_else(|| "(no message)".into());
        let at = info.location().map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column())).unwrap_or_else(|| "an unknown place".into());
        let th = std::thread::current();
        let mut e = std::io::stderr().lock();
        let _ = writeln!(e, "{} margin: panic in thread '{}' at {at}: {msg}", stamp(), th.name().unwrap_or("unnamed"));
        if std::env::var_os("RUST_BACKTRACE").is_some_and(|v| v != "0") { let _ = writeln!(e, "{}", std::backtrace::Backtrace::force_capture()); }
        let _ = e.flush();
    }));
    for sig in [libc::SIGABRT, libc::SIGILL, libc::SIGFPE] {
        unsafe { libc::signal(sig, on_fatal as extern "C" fn(i32) as libc::sighandler_t); }
    }
}

/// on_fatal() - write "<local time> margin: fatal signal N (NAME): the process ends" and end the
/// process with the same signal. Only clock_gettime(), an atomic load, write(), signal() and
/// raise(): no memory is allocated and no lock is taken, since the heap or a lock may be what broke.
extern "C" fn on_fatal(sig: i32) {
    let mut ts: libc::timespec = unsafe { std::mem::zeroed() };
    unsafe { libc::clock_gettime(libc::CLOCK_REALTIME, &mut ts); }
    let mut buf = [0u8; 128];
    let n = fatal_line(&mut buf, ts.tv_sec as i64, (ts.tv_nsec / 1_000_000) as u32, OFFSET.load(Ordering::Relaxed), sig);
    unsafe {
        libc::write(2, buf.as_ptr().cast(), n);
        libc::signal(sig, libc::SIG_DFL);
        libc::raise(sig);
    }
}

/// fatal_line() - the line on_fatal() writes, into @buf without allocating.
/// @secs, @ms: the time (UTC).  @off: the local offset from UTC in seconds.  @sig: the signal.
/// Return: its length.
fn fatal_line(buf: &mut [u8; 128], secs: i64, ms: u32, off: i64, sig: i32) -> usize {
    struct W<'a> { b: &'a mut [u8; 128], n: usize }
    impl W<'_> {
        fn s(&mut self, s: &[u8]) { for &c in s { if self.n < self.b.len() { self.b[self.n] = c; self.n += 1; } } }
        fn d(&mut self, v: u64, width: usize) {
            let mut t = [b'0'; 20]; let mut i = 20; let mut v = v;
            loop { i -= 1; t[i] = b'0' + (v % 10) as u8; v /= 10; if v == 0 { break; } }
            for _ in (20 - i)..width { self.s(b"0"); }
            let digits = t; self.s(&digits[i..]);
        }
    }
    // civil from days (Howard Hinnant): the local date of @secs
    let local = secs + off;
    let days = local.div_euclid(86_400); let rem = local.rem_euclid(86_400);
    let z = days + 719_468; let era = z.div_euclid(146_097); let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1; let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    let name: &[u8] = match sig { libc::SIGABRT => b"SIGABRT", libc::SIGILL => b"SIGILL", libc::SIGFPE => b"SIGFPE", _ => b"?" };
    let mut w = W { b: buf, n: 0 };
    w.d(y.max(0) as u64, 4); w.s(b"-"); w.d(m as u64, 2); w.s(b"-"); w.d(d as u64, 2); w.s(b" ");
    w.d((rem / 3600) as u64, 2); w.s(b":"); w.d((rem / 60 % 60) as u64, 2); w.s(b":"); w.d((rem % 60) as u64, 2); w.s(b"."); w.d(ms as u64, 3);
    let m = off.abs() / 60;
    w.s(if off < 0 { b" -" } else { b" +" }); w.d((m / 60) as u64, 2); w.d((m % 60) as u64, 2);
    w.s(b" margin: fatal signal "); w.d(sig.max(0) as u64, 1); w.s(b" ("); w.s(name); w.s(b"): the process ends\n");
    w.n
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_fatal_line_names_time_and_signal() {
        let mut b = [0u8; 128];
        // 2026-12-25 04:02:40.003 UTC
        let n = fatal_line(&mut b, 1_798_171_360, 3, 0, libc::SIGABRT);
        assert_eq!(std::str::from_utf8(&b[..n]).unwrap(), "2026-12-25 04:02:40.003 +0000 margin: fatal signal 6 (SIGABRT): the process ends\n");
        let n = fatal_line(&mut b, 0, 999, 0, libc::SIGILL);
        assert_eq!(std::str::from_utf8(&b[..n]).unwrap(), "1970-01-01 00:00:00.999 +0000 margin: fatal signal 4 (SIGILL): the process ends\n");
        let n = fatal_line(&mut b, 951_782_400, 0, 0, libc::SIGFPE);           // a leap day
        assert!(std::str::from_utf8(&b[..n]).unwrap().starts_with("2000-02-29 00:00:00.000 +0000 margin: fatal signal 8 (SIGFPE)"));
    }

    #[test]
    fn the_fatal_line_is_in_the_same_zone_as_the_others() {
        let mut b = [0u8; 128];
        // the same instant in India (+5:30), in New York in winter (-5:00), and in Kiritimati (+14:00), the day after
        let n = fatal_line(&mut b, 1_798_171_360, 3, 19_800, libc::SIGABRT);
        assert_eq!(std::str::from_utf8(&b[..n]).unwrap(), "2026-12-25 09:32:40.003 +0530 margin: fatal signal 6 (SIGABRT): the process ends\n");
        let n = fatal_line(&mut b, 1_798_171_360, 3, -18_000, libc::SIGABRT);
        assert!(std::str::from_utf8(&b[..n]).unwrap().starts_with("2026-12-24 23:02:40.003 -0500 margin: "));
        let n = fatal_line(&mut b, 1_798_171_360, 3, 50_400, libc::SIGABRT);
        assert!(std::str::from_utf8(&b[..n]).unwrap().starts_with("2026-12-25 18:02:40.003 +1400 margin: "));
        // what stamp() last found is what the handler uses
        let s = stamp();
        let off = OFFSET.load(Ordering::Relaxed);
        let sign = if off < 0 { '-' } else { '+' };
        assert!(s.ends_with(&format!("{sign}{:02}{:02}", off.abs() / 3600, off.abs() / 60 % 60)), "{s} {off}");
    }

    #[test]
    fn the_stamp_reads_as_a_local_time() {
        let s = stamp();
        let b = s.as_bytes();
        assert_eq!(s.len(), 29, "{s}");
        assert!(b[4] == b'-' && b[7] == b'-' && b[10] == b' ' && b[13] == b':' && b[16] == b':' && b[19] == b'.' && b[23] == b' ' && (b[24] == b'+' || b[24] == b'-'), "{s}");
    }
}
