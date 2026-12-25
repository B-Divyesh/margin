//! net.rs - the only way a document loads anything: local files and bundled fonts.
//!
//! A document opened in Margin makes no network request. file:// URLs are read from disk,
//! inside the document's folder only (native-plan 2.8); data: URLs are decoded; a Google
//! Fonts style sheet is answered with an empty sheet, because the families it would load
//! (Source Serif 4, IBM Plex Sans, IBM Plex Mono, JetBrains Mono) are registered from the
//! binary (fonts.rs). Every other URL fails.
//!
//! Containment of a file: URL (an image, a style sheet, an ``@import``, an ``@font-face``)::
//!
//!     canonical path ── inside the folder? ── open O_NONBLOCK ── the opened file's own path
//!                       no: Outside                               inside? no: Outside
//!     ── fstat: a regular file? ── at most 32 MiB? ── read through take(32 MiB + 1)
//!        no: NotRegular            no: TooLarge
//!     ── at most 256 MiB read for the whole document? no: Budget
//!
//! A refusal never fails the document: the resource is missing, and the refusal is counted
//! (LocalNet::refused). A document with no folder (a GitHub README, a plugin pane) reads no
//! file at all.
use blitz_traits::net::{Bytes, DataUriNetProvider, NetHandler, NetProvider, Request};
use std::fs::File;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

/// Limits - how much a document may read from disk.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// bytes of one resource
    pub per_file: u64,
    /// bytes of every resource of the document together
    pub per_doc: u64,
}

/// LIMITS - 32 MiB per resource, 256 MiB per document (native-plan 2.8).
pub const LIMITS: Limits = Limits { per_file: 32 << 20, per_doc: 256 << 20 };

/// DOC_EXTS - the kinds of file a sibling link may open in the window (web/app.js:89).
pub const DOC_EXTS: &[&str] = &["html", "htm", "md", "markdown", "txt"];

/// Refusal - why a file was not read.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The document has no folder: it reads no file.
    NoFolder,
    /// The canonical path leaves the document's folder (../, an absolute path, a link out).
    Outside,
    /// Not a regular file: a device such as /dev/zero, a FIFO, a socket, a directory.
    NotRegular,
    /// Larger than Limits::per_file.
    TooLarge,
    /// The document has read Limits::per_doc already.
    Budget,
    /// A sibling link to a file that is not a document (DOC_EXTS).
    NotDocument,
    /// The file cannot be found or opened.
    Io(String),
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refusal::NoFolder => write!(f, "this document reads no files"),
            Refusal::Outside => write!(f, "outside the document's folder"),
            Refusal::NotRegular => write!(f, "not a regular file"),
            Refusal::TooLarge => write!(f, "larger than {} MiB", LIMITS.per_file >> 20),
            Refusal::Budget => write!(f, "the document has read {} MiB already", LIMITS.per_doc >> 20),
            Refusal::NotDocument => write!(f, "not a document Margin opens (.html .htm .md .markdown .txt)"),
            Refusal::Io(e) => write!(f, "{e}"),
        }
    }
}

/// inside() - is @path (canonical) @root (canonical) or below it?
fn inside(root: &Path, path: &Path) -> bool {
    path.starts_with(root)
}

/// open_contained() - open @path for reading if it is a regular file inside @root.
/// @root: the document's folder, canonical.
///
/// The path is made canonical (every link and ``..`` resolved) and must lie inside @root.
/// The file is opened with O_NONBLOCK, so a FIFO cannot block the opener, and O_NOCTTY.
/// The path of the opened file is read back from /proc/self/fd: a link swapped between the
/// check and the open is caught there. fstat() must show a regular file.
/// Return: the open file, its size and its canonical path.
pub fn open_contained(root: &Path, path: &Path) -> Result<(File, u64, PathBuf), Refusal> {
    let real = std::fs::canonicalize(path).map_err(|e| Refusal::Io(e.to_string()))?;
    if !inside(root, &real) {
        return Err(Refusal::Outside);
    }
    let f = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_CLOEXEC)
        .open(&real)
        .map_err(|e| Refusal::Io(e.to_string()))?;
    use std::os::fd::AsRawFd;
    if let Ok(opened) = std::fs::read_link(format!("/proc/self/fd/{}", f.as_raw_fd())) {
        if !inside(root, &opened) {
            return Err(Refusal::Outside);
        }
    }
    let m = f.metadata().map_err(|e| Refusal::Io(e.to_string()))?;
    if !m.file_type().is_file() {
        return Err(Refusal::NotRegular);
    }
    Ok((f, m.size(), real))
}

/// read_contained() - the bytes of @path, inside @root and within @limits.
/// @used: bytes the document has read so far; raised by what this read takes.
///
/// The size fstat() gives is checked first and taken from the budget before reading; the
/// read itself goes through Read::take, so a file that grows meanwhile still stops at
/// per_file + 1 bytes and is refused.
pub fn read_contained(root: &Path, path: &Path, limits: Limits, used: &AtomicU64) -> Result<Vec<u8>, Refusal> {
    let (f, size, _) = open_contained(root, path)?;
    if size > limits.per_file {
        return Err(Refusal::TooLarge);
    }
    take_budget(used, size, limits)?;
    let mut out = Vec::with_capacity(size as usize);
    let r = f.take(limits.per_file + 1).read_to_end(&mut out);
    // the budget holds what was read, not what fstat said
    used.fetch_sub(size, Ordering::AcqRel);
    match r {
        Err(e) => Err(Refusal::Io(e.to_string())),
        Ok(n) if n as u64 > limits.per_file => Err(Refusal::TooLarge),
        Ok(n) => {
            take_budget(used, n as u64, limits)?;
            Ok(out)
        }
    }
}

/// take_budget() - add @n bytes to @used unless that passes limits.per_doc.
fn take_budget(used: &AtomicU64, n: u64, limits: Limits) -> Result<(), Refusal> {
    used.fetch_update(Ordering::AcqRel, Ordering::Acquire, |u| u.checked_add(n).filter(|t| *t <= limits.per_doc)).map(|_| ()).map_err(|_| Refusal::Budget)
}

/// sibling() - the document a link to @target opens in the window, if it may.
/// @root: the document's folder, canonical.
///
/// A sibling link replaces the window's document (native-plan 2.8; web/app.js:89): a
/// regular file inside @root whose extension is one of DOC_EXTS. Return: its canonical path.
pub fn sibling(root: &Path, target: &Path) -> Result<PathBuf, Refusal> {
    let (_, _, real) = open_contained(root, target)?;
    let ext = real.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if !DOC_EXTS.contains(&ext.as_str()) {
        return Err(Refusal::NotDocument);
    }
    Ok(real)
}

/// LocalNet - the document's NetProvider.
#[derive(Default)]
pub struct LocalNet {
    /// Set when a resource arrived; the owner resolves the document again.
    pub arrived: AtomicBool,
    pub served: AtomicUsize,
    /// "URL: reason" of every resource not given, in order
    pub refused: Mutex<Vec<String>>,
    data: DataUriNetProvider,
    /// the document's folder, canonical; None: no file is read
    root: Option<PathBuf>,
    limits: Option<Limits>,
    /// bytes read from files so far
    pub read_bytes: AtomicU64,
}

impl LocalNet {
    /// new() - the provider of a document in @folder (None: a document without one, such as
    /// a GitHub README or a plugin pane, which reads no file).
    pub fn new(folder: Option<&Path>) -> Arc<Self> {
        Self::with_limits(folder, LIMITS)
    }

    /// with_limits() - new() with other limits (tests).
    pub fn with_limits(folder: Option<&Path>, limits: Limits) -> Arc<Self> {
        let root = folder.and_then(|f| std::fs::canonicalize(f).ok());
        Arc::new(Self { data: DataUriNetProvider::new(None), root, limits: Some(limits), ..Default::default() })
    }

    /// refusals() - how many resources were not given.
    pub fn refusals(&self) -> usize {
        self.refused.lock().unwrap().len()
    }

    /// file() - the bytes of a file: URL's path, under the rules of read_contained().
    pub fn file(&self, path: &Path) -> Result<Vec<u8>, Refusal> {
        let root = self.root.as_deref().ok_or(Refusal::NoFolder)?;
        read_contained(root, path, self.limits.unwrap_or(LIMITS), &self.read_bytes)
    }
}

impl NetProvider for LocalNet {
    fn fetch(&self, doc_id: usize, req: Request, handler: Box<dyn NetHandler>) {
        let url = req.url.as_str().to_string();
        let data: Result<Vec<u8>, String> = match req.url.scheme() {
            "file" => match req.url.to_file_path() {
                Ok(p) => self.file(&p).map_err(|r| r.to_string()),
                Err(()) => Err("not a local path".into()),
            },
            "data" => {
                self.served.fetch_add(1, Ordering::Relaxed);
                self.arrived.store(true, Ordering::Release);
                return self.data.fetch(doc_id, req, handler);
            }
            "https" | "http" if req.url.host_str() == Some("fonts.googleapis.com") => Ok(b"/* fonts are bundled with Margin */".to_vec()),
            _ => Err("Margin loads no network resources".into()),
        };
        match data {
            Ok(b) => {
                self.served.fetch_add(1, Ordering::Relaxed);
                handler.bytes(url, Bytes::from(b));
            }
            Err(why) => {
                self.refused.lock().unwrap().push(format!("{url}: {why}"));
                handler.error(url, why);
            }
        }
        self.arrived.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    /// a scratch tree: <t>/doc/ (the document's folder) and <t>/sibling/ beside it
    fn tree(name: &str) -> PathBuf {
        let t = std::env::temp_dir().join(format!("margin-net-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&t);
        std::fs::create_dir_all(t.join("doc/img")).unwrap();
        std::fs::create_dir_all(t.join("sibling")).unwrap();
        std::fs::write(t.join("doc/img/a.png"), b"png bytes").unwrap();
        std::fs::write(t.join("doc/next.md"), b"# next").unwrap();
        std::fs::write(t.join("doc/data.bin"), b"bin").unwrap();
        std::fs::write(t.join("sibling/secret.png"), b"secret").unwrap();
        std::fs::write(t.join("sibling/other.md"), b"# other").unwrap();
        std::fs::canonicalize(t).unwrap()
    }

    fn read(root: &Path, p: &Path) -> Result<Vec<u8>, Refusal> {
        read_contained(root, p, LIMITS, &AtomicU64::new(0))
    }

    #[test]
    fn a_file_inside_is_read() {
        let t = tree("in");
        let root = t.join("doc");
        assert_eq!(read(&root, &root.join("img/a.png")).unwrap(), b"png bytes");
        // a path with .. that stays inside
        assert_eq!(read(&root, &root.join("img/../img/a.png")).unwrap(), b"png bytes");
        // a link inside the folder to a file inside it
        symlink(root.join("img/a.png"), root.join("link.png")).unwrap();
        assert_eq!(read(&root, &root.join("link.png")).unwrap(), b"png bytes");
        std::fs::remove_dir_all(t).unwrap();
    }

    #[test]
    fn dev_zero_is_refused() {
        let t = tree("zero");
        let root = t.join("doc");
        // by its own name: outside the folder
        assert_eq!(read(&root, Path::new("/dev/zero")), Err(Refusal::Outside));
        // through a link in the folder: still outside once resolved
        symlink("/dev/zero", root.join("zero.png")).unwrap();
        assert_eq!(read(&root, &root.join("zero.png")), Err(Refusal::Outside));
        // a folder that holds it (as /dev would): not a regular file, and nothing was read
        let used = AtomicU64::new(0);
        assert_eq!(read_contained(Path::new("/dev"), Path::new("/dev/zero"), LIMITS, &used), Err(Refusal::NotRegular));
        assert_eq!(used.load(Ordering::Relaxed), 0);
        std::fs::remove_dir_all(t).unwrap();
    }

    #[test]
    fn a_fifo_is_refused_without_blocking() {
        let t = tree("fifo");
        let root = t.join("doc");
        let fifo = root.join("pipe.png");
        let c = std::ffi::CString::new(fifo.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        // no writer: a blocking open would wait for ever
        let t0 = std::time::Instant::now();
        assert_eq!(read(&root, &fifo), Err(Refusal::NotRegular));
        assert!(t0.elapsed() < std::time::Duration::from_secs(1));
        // a directory is not a regular file either
        assert_eq!(read(&root, &root.join("img")), Err(Refusal::NotRegular));
        std::fs::remove_dir_all(t).unwrap();
    }

    #[test]
    fn paths_out_of_the_folder_are_refused() {
        let t = tree("out");
        let root = t.join("doc");
        // ../ to a sibling folder
        assert_eq!(read(&root, &root.join("../sibling/secret.png")), Err(Refusal::Outside));
        assert_eq!(read(&root, &root.join("img/../../sibling/secret.png")), Err(Refusal::Outside));
        // an absolute path outside
        assert_eq!(read(&root, &t.join("sibling/secret.png")), Err(Refusal::Outside));
        assert_eq!(read(&root, Path::new("/etc/passwd")), Err(Refusal::Outside));
        // a link in the folder that points out of it, to a file and to a folder
        symlink(t.join("sibling/secret.png"), root.join("out.png")).unwrap();
        assert_eq!(read(&root, &root.join("out.png")), Err(Refusal::Outside));
        symlink(t.join("sibling"), root.join("sib")).unwrap();
        assert_eq!(read(&root, &root.join("sib/secret.png")), Err(Refusal::Outside));
        // a folder whose name starts like the root's is not inside it
        std::fs::create_dir_all(t.join("doc2")).unwrap();
        std::fs::write(t.join("doc2/x.png"), b"x").unwrap();
        assert_eq!(read(&root, &t.join("doc2/x.png")), Err(Refusal::Outside));
        // missing
        assert!(matches!(read(&root, &root.join("nope.png")), Err(Refusal::Io(_))));
        std::fs::remove_dir_all(t).unwrap();
    }

    #[test]
    fn sizes_are_capped() {
        let t = tree("size");
        let root = t.join("doc");
        // 40 MiB, sparse: refused by its size before a byte is read
        let big = root.join("big.png");
        File::create(&big).unwrap().set_len(40 << 20).unwrap();
        let used = AtomicU64::new(0);
        assert_eq!(read_contained(&root, &big, LIMITS, &used), Err(Refusal::TooLarge));
        assert_eq!(used.load(Ordering::Relaxed), 0);
        // exactly the limit is read
        let small = Limits { per_file: 9, per_doc: 21 };
        assert_eq!(read_contained(&root, &root.join("img/a.png"), small, &used).unwrap().len(), 9);
        // the document's budget of 21: 9 + 9 = 18 fits, a third 9 does not; the refusal takes nothing
        assert!(read_contained(&root, &root.join("img/a.png"), small, &used).is_ok());
        assert_eq!(used.load(Ordering::Relaxed), 18);
        assert_eq!(read_contained(&root, &root.join("img/a.png"), small, &used), Err(Refusal::Budget));
        assert_eq!(used.load(Ordering::Relaxed), 18);
        // a smaller file still fits the rest
        assert!(read_contained(&root, &root.join("data.bin"), small, &used).is_ok());
        assert_eq!(used.load(Ordering::Relaxed), 21);
        std::fs::remove_dir_all(t).unwrap();
    }

    #[test]
    fn sibling_links() {
        let t = tree("sib");
        let root = t.join("doc");
        assert_eq!(sibling(&root, &root.join("next.md")).unwrap(), root.join("next.md"));
        assert_eq!(sibling(&root, &root.join("img/../next.md")).unwrap(), root.join("next.md"));
        assert_eq!(sibling(&root, &root.join("../sibling/other.md")), Err(Refusal::Outside));
        assert_eq!(sibling(&root, &t.join("sibling/other.md")), Err(Refusal::Outside));
        assert_eq!(sibling(&root, &root.join("data.bin")), Err(Refusal::NotDocument));
        assert_eq!(sibling(&root, &root.join("img")), Err(Refusal::NotRegular));
        symlink(t.join("sibling/other.md"), root.join("away.md")).unwrap();
        assert_eq!(sibling(&root, &root.join("away.md")), Err(Refusal::Outside));
        std::fs::remove_dir_all(t).unwrap();
    }

    #[test]
    fn a_document_without_a_folder_reads_nothing() {
        let t = tree("none");
        let net = LocalNet::new(None);
        assert_eq!(net.file(&t.join("doc/img/a.png")), Err(Refusal::NoFolder));
        let net = LocalNet::new(Some(&t.join("doc")));
        assert_eq!(net.file(&t.join("doc/img/a.png")).unwrap(), b"png bytes");
        assert_eq!(net.read_bytes.load(Ordering::Relaxed), 9);
        std::fs::remove_dir_all(t).unwrap();
    }
}
