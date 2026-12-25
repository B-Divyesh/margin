//! net.rs - the only way a document loads anything: local files and bundled fonts.
//!
//! A document opened in Margin makes no network request. file:// URLs are read from disk;
//! data: URLs are decoded; a Google Fonts style sheet is answered with an empty sheet,
//! because the families it would load (Source Serif 4, IBM Plex Sans, IBM Plex Mono,
//! JetBrains Mono) are registered from the binary (fonts.rs). Every other URL fails.
use blitz_traits::net::{Bytes, DataUriNetProvider, NetHandler, NetProvider, Request};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

#[derive(Default)]
pub struct LocalNet {
    /// Set when a resource arrived; the owner resolves the document again.
    pub arrived: AtomicBool,
    pub served: AtomicUsize,
    pub refused: Mutex<Vec<String>>,
    data: DataUriNetProvider,
}

impl LocalNet {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { data: DataUriNetProvider::new(None), ..Default::default() })
    }
}

impl NetProvider for LocalNet {
    fn fetch(&self, doc_id: usize, req: Request, handler: Box<dyn NetHandler>) {
        let url = req.url.as_str().to_string();
        let data = match req.url.scheme() {
            "file" => req.url.to_file_path().ok().and_then(|p| std::fs::read(p).ok()),
            "data" => {
                self.served.fetch_add(1, Ordering::Relaxed);
                self.arrived.store(true, Ordering::Release);
                return self.data.fetch(doc_id, req, handler);
            }
            "https" | "http" if req.url.host_str() == Some("fonts.googleapis.com") => Some(b"/* fonts are bundled with Margin */".to_vec()),
            _ => None,
        };
        match data {
            Some(b) => {
                self.served.fetch_add(1, Ordering::Relaxed);
                handler.bytes(url, Bytes::from(b));
            }
            None => {
                self.refused.lock().unwrap().push(url.clone());
                handler.error(url, "Margin loads no network resources".into());
            }
        }
        self.arrived.store(true, Ordering::Release);
    }
}
