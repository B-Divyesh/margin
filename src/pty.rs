//! pty.rs - a shell on a pseudo-terminal, for the workspace terminal.
//!
//! ```text
//!   page (xterm) ──POST /term/in──▶ master fd ──▶ shell
//!   page (xterm) ◀──event channel── reader thread ◀── master fd
//! ```
use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

pub struct Term {
    master: File,
    child: Mutex<Child>,
    /// The last output, raw, capped: replayed to a page that joins late and summarised for Claude.
    /// The second field counts every byte the shell has written, so a page can tell which output it already has.
    tail: Arc<Mutex<(Vec<u8>, u64)>>,
}

impl Term {
    /// spawn() - start `shell -i` in @cwd on a new pseudo-terminal.
    /// @on_data: called from the reader thread with each chunk of output and the count of bytes written before it;
    ///           an empty chunk means the shell ended.
    pub fn spawn(shell: &str, cwd: &Path, cols: u16, rows: u16, on_data: impl Fn(&[u8], u64) + Send + 'static) -> std::io::Result<Arc<Term>> {
        let (mut m, mut s) = (0, 0);
        let ws = libc::winsize { ws_row: rows.max(2), ws_col: cols.max(10), ws_xpixel: 0, ws_ypixel: 0 };
        if unsafe { libc::openpty(&mut m, &mut s, std::ptr::null_mut(), std::ptr::null(), &ws) } != 0 { return Err(std::io::Error::last_os_error()); }
        unsafe { libc::fcntl(m, libc::F_SETFD, libc::FD_CLOEXEC) };                    // the shell must not inherit the master side
        let master = unsafe { File::from_raw_fd(m) };
        let slave = unsafe { OwnedFd::from_raw_fd(s) };
        let child = {
            let mut cmd = Command::new(shell);
            cmd.arg("-i").current_dir(cwd).env("TERM", "xterm-256color").env("MARGIN_TERMINAL", "1")
                .stdin(Stdio::from(slave.try_clone()?)).stdout(Stdio::from(slave.try_clone()?)).stderr(Stdio::from(slave));
            // In the child: become a session leader and take the pty as controlling terminal, so ^C and job control work.
            unsafe { cmd.pre_exec(|| { if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 { return Err(std::io::Error::last_os_error()); } Ok(()) }) };
            cmd.spawn()?
        };                                                                               // cmd is dropped here: the parent's copies of the slave side close
        let mut reader = master.try_clone()?;
        let tail = Arc::new(Mutex::new((Vec::new(), 0u64)));
        let t2 = tail.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let at = { let mut g = t2.lock().unwrap(); let at = g.1; g.1 += n as u64; let t = &mut g.0; t.extend_from_slice(&buf[..n]); if t.len() > 96_000 { let cut = t.len() - 64_000; t.drain(..cut); } at };
                        on_data(&buf[..n], at);
                    }
                }
            }
            on_data(&[], t2.lock().unwrap().1);
        });
        Ok(Arc::new(Term { master, child: Mutex::new(child), tail }))
    }
    pub fn write(&self, data: &[u8]) -> std::io::Result<()> { (&self.master).write_all(data) }
    pub fn resize(&self, cols: u16, rows: u16) {
        let ws = libc::winsize { ws_row: rows.max(2), ws_col: cols.max(10), ws_xpixel: 0, ws_ypixel: 0 };
        unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ, &ws) };
    }
    pub fn alive(&self) -> bool { matches!(self.child.lock().unwrap().try_wait(), Ok(None)) }
    /// busy() - true while a command started from the shell holds the terminal (its foreground process group is not the shell's).
    pub fn busy(&self) -> bool { let fg = unsafe { libc::tcgetpgrp(self.master.as_raw_fd()) }; fg > 0 && fg != self.child.lock().unwrap().id() as i32 }
    /// close() - hang up the shell and everything it started, then make sure it is gone.
    pub fn close(&self) {
        let mut c = self.child.lock().unwrap();
        if matches!(c.try_wait(), Ok(None)) {
            unsafe { libc::kill(-(c.id() as i32), libc::SIGHUP) };
            for _ in 0..20 { if !matches!(c.try_wait(), Ok(None)) { return; } std::thread::sleep(std::time::Duration::from_millis(10)); }
            let _ = c.kill();
            let _ = c.wait();
        }
    }
    /// raw_tail() - the kept output and the byte count at its end, taken together.
    pub fn raw_tail(&self) -> (Vec<u8>, u64) { self.tail.lock().unwrap().clone() }
    /// text_tail() - the last @lines lines of output as plain text.
    pub fn text_tail(&self, lines: usize) -> String {
        let text = strip_ansi(&self.tail.lock().unwrap().0);
        let all: Vec<&str> = text.lines().map(str::trim_end).filter(|l| !l.is_empty()).collect();
        all[all.len().saturating_sub(lines)..].join("\n")
    }
}

/// strip_ansi() - terminal output without escape sequences; a backspace removes a character, a carriage return restarts the line.
pub fn strip_ansi(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes);
    let mut out = String::with_capacity(s.len());
    let mut line_start = 0;
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\x1b' => match it.next() {
                Some('[') => { for d in it.by_ref() { if ('\x40'..='\x7e').contains(&d) { break; } } }
                Some(']') => { while let Some(d) = it.next() { if d == '\x07' { break; } if d == '\x1b' { it.next(); break; } } }
                Some('(') | Some(')') => { it.next(); }
                _ => {}
            },
            '\r' => { if it.peek() != Some(&'\n') { out.truncate(line_start); } }
            '\n' => { out.push('\n'); line_start = out.len(); }
            '\x08' => { if out.len() > line_start { out.pop(); } }
            c if c < ' ' && c != '\t' => {}
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn ansi() {
        assert_eq!(strip_ansi(b"\x1b[1;32mok\x1b[0m done\r\n"), "ok done\n");
        assert_eq!(strip_ansi(b"\x1b]0;title\x07$ ls\n"), "$ ls\n");
        assert_eq!(strip_ansi(b"abc\x08\x08xy\n"), "axy\n");
        assert_eq!(strip_ansi(b"progress 10%\rprogress 99%\n"), "progress 99%\n");
        assert_eq!(strip_ansi("caf\u{e9} \x1b[Kok".as_bytes()), "caf\u{e9} ok");
    }

    #[test]
    fn shell_round_trip() {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let t = Term::spawn("/bin/sh", Path::new("/tmp"), 80, 24, move |d, _| { let _ = tx.send(d.to_vec()); }).unwrap();
        t.write(b"echo mar$((40+2))gin; pwd\n").unwrap();
        let mut seen = String::new();
        let end = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < end && !(seen.contains("mar42gin") && seen.contains("/tmp")) {
            if let Ok(d) = rx.recv_timeout(Duration::from_millis(200)) { seen.push_str(&String::from_utf8_lossy(&d)); }
        }
        assert!(seen.contains("mar42gin"), "output was: {seen:?}");
        assert!(t.text_tail(10).contains("mar42gin"));
        assert!(t.alive());
        t.resize(100, 30);
        t.write(b"stty size\n").unwrap();
        let end = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < end && !seen.contains("30 100") { if let Ok(d) = rx.recv_timeout(Duration::from_millis(200)) { seen.push_str(&String::from_utf8_lossy(&d)); } }
        assert!(seen.contains("30 100"), "resize reached the shell: {seen:?}");
        t.close();
        assert!(!t.alive());
    }
}
