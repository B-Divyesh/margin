//! http.rs - a small HTTP/1.1 server for one user on the loopback interface.
//!
//! One thread per connection. Connections are kept alive between requests. A handler returns a
//! Response whose body is bytes, a file, or a function that takes over the socket (used for
//! the event stream).
//!
//!     accept ──▶ thread: read request ──▶ handler(Request) ──▶ write Response ──▶ next request
use serde_json::Value;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 96;
const IDLE: Duration = Duration::from_secs(75);

pub struct Request {
    pub method: String,
    /// Path with percent-escapes decoded, without the query string.
    pub path: String,
    pub query: Vec<(String, String)>,
    /// Header names are lower case.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
    pub fn query(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
    /// json() - the body as JSON. An empty body is an empty object.
    pub fn json(&self) -> Result<Value, Response> {
        if self.body.is_empty() { return Ok(Value::Object(Default::default())); }
        serde_json::from_slice(&self.body).map_err(|_| Response::error(400, "invalid JSON"))
    }
}

pub enum Body {
    Bytes(Vec<u8>),
    Static(&'static [u8]),
    File(File, u64),
    /// The function receives the socket after the headers are sent and owns it from then on.
    Stream(Box<dyn FnOnce(TcpStream) + Send>),
}

pub struct Response {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Body,
}

impl Response {
    pub fn new(status: u16, ctype: &str, body: Body) -> Self {
        Response { status, headers: vec![("Content-Type", ctype.to_string())], body }
    }
    pub fn json(status: u16, v: &Value) -> Self {
        Self::new(status, "application/json", Body::Bytes(v.to_string().into_bytes())).header("Cache-Control", "no-store")
    }
    pub fn text(status: u16, s: &str) -> Self {
        Self::new(status, "text/plain; charset=utf-8", Body::Bytes(s.as_bytes().to_vec()))
    }
    /// error() - {"error": message} with the given status.
    pub fn error(status: u16, message: &str) -> Self {
        Self::json(status, &serde_json::json!({ "error": message }))
    }
    pub fn empty(status: u16) -> Self {
        Response { status, headers: vec![], body: Body::Bytes(Vec::new()) }
    }
    pub fn header(mut self, k: &'static str, v: &str) -> Self {
        self.headers.push((k, v.to_string()));
        self
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK", 204 => "No Content", 302 => "Found", 304 => "Not Modified", 400 => "Bad Request", 401 => "Unauthorized",
        403 => "Forbidden", 404 => "Not Found", 405 => "Method Not Allowed", 406 => "Not Acceptable", 409 => "Conflict",
        411 => "Length Required", 413 => "Payload Too Large", 429 => "Too Many Requests", 431 => "Request Header Fields Too Large",
        500 => "Internal Server Error", 502 => "Bad Gateway", 503 => "Service Unavailable", _ => "Status",
    }
}

/// percent_decode() - decode %XX escapes; with @plus, '+' becomes a space (query strings).
pub fn percent_decode(s: &str, plus: bool) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(if plus && b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_query(q: &str) -> Vec<(String, String)> {
    q.split('&').filter(|p| !p.is_empty()).map(|p| {
        let (k, v) = p.split_once('=').unwrap_or((p, ""));
        (percent_decode(k, true), percent_decode(v, true))
    }).collect()
}

enum ReadError {
    Closed,
    Bad(u16, &'static str),
}

fn read_line(r: &mut BufReader<TcpStream>, budget: &mut usize) -> Result<String, ReadError> {
    let mut line = Vec::new();
    let n = r.by_ref().take(*budget as u64 + 1).read_until(b'\n', &mut line).map_err(|_| ReadError::Closed)?;
    if n == 0 { return Err(ReadError::Closed); }
    if n > *budget || line.last() != Some(&b'\n') { return Err(ReadError::Bad(431, "headers too large")); }
    *budget -= n;
    while matches!(line.last(), Some(b'\n' | b'\r')) { line.pop(); }
    String::from_utf8(line).map_err(|_| ReadError::Bad(400, "header is not UTF-8"))
}

fn read_request(r: &mut BufReader<TcpStream>, w: &mut TcpStream) -> Result<(Request, bool), ReadError> {
    let mut budget = MAX_HEADER_BYTES;
    let mut first = read_line(r, &mut budget)?;
    while first.is_empty() { first = read_line(r, &mut budget)?; }           // tolerate a stray blank line between requests
    let mut parts = first.split(' ');
    let (Some(method), Some(target), Some(version)) = (parts.next(), parts.next(), parts.next()) else { return Err(ReadError::Bad(400, "bad request line")) };
    if !version.starts_with("HTTP/1.") || !target.starts_with('/') { return Err(ReadError::Bad(400, "bad request line")); }
    let mut headers = Vec::new();
    loop {
        let line = read_line(r, &mut budget)?;
        if line.is_empty() { break; }
        let Some((k, v)) = line.split_once(':') else { return Err(ReadError::Bad(400, "bad header")) };
        headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
        if headers.len() > 100 { return Err(ReadError::Bad(431, "too many headers")); }
    }
    let get = |name: &str| headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
    if get("transfer-encoding").is_some() { return Err(ReadError::Bad(411, "send Content-Length")); }
    let len = match get("content-length") {
        Some(v) => v.parse::<usize>().map_err(|_| ReadError::Bad(400, "bad Content-Length"))?,
        None => 0,
    };
    if len > MAX_BODY_BYTES { return Err(ReadError::Bad(413, "request too large")); }
    if len > 0 && get("expect").is_some_and(|v| v.eq_ignore_ascii_case("100-continue")) {
        w.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").map_err(|_| ReadError::Closed)?;
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body).map_err(|_| ReadError::Closed)?;
    let keep = !get("connection").is_some_and(|v| v.eq_ignore_ascii_case("close")) && version != "HTTP/1.0";
    let (raw_path, raw_query) = target.split_once('?').unwrap_or((target, ""));
    let path = percent_decode(raw_path, false);
    if path.contains('\0') { return Err(ReadError::Bad(400, "bad path")); }
    Ok((Request { method: method.to_string(), path, query: parse_query(raw_query), headers, body }, keep))
}

fn write_head(w: &mut TcpStream, status: u16, headers: &[(&'static str, String)], len: Option<u64>, keep: bool) -> io::Result<()> {
    let mut head = format!("HTTP/1.1 {} {}\r\n", status, reason(status));
    for (k, v) in headers {
        if v.contains(['\r', '\n']) { continue; }                               // never let a value split the header block
        head.push_str(k); head.push_str(": "); head.push_str(v); head.push_str("\r\n");
    }
    if let Some(n) = len { head.push_str(&format!("Content-Length: {n}\r\n")); }
    head.push_str(if keep { "Connection: keep-alive\r\n\r\n" } else { "Connection: close\r\n\r\n" });
    w.write_all(head.as_bytes())
}

fn connection<H: Fn(Request) -> Response>(stream: TcpStream, handler: &H) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(IDLE));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(60)));
    let Ok(clone) = stream.try_clone() else { return };
    let mut reader = BufReader::with_capacity(16 * 1024, clone);
    let mut w = stream;
    loop {
        let (req, keep) = match read_request(&mut reader, &mut w) {
            Ok(x) => x,
            Err(ReadError::Closed) => return,
            Err(ReadError::Bad(status, msg)) => {
                let body = msg.as_bytes();
                let _ = write_head(&mut w, status, &[("Content-Type", "text/plain".into())], Some(body.len() as u64), false).and_then(|_| w.write_all(body));
                return;
            }
        };
        let head_only = req.method == "HEAD";
        let resp = handler(req);
        let ok = match resp.body {
            Body::Bytes(b) => write_head(&mut w, resp.status, &resp.headers, Some(b.len() as u64), keep).and_then(|_| if head_only { Ok(()) } else { w.write_all(&b) }),
            Body::Static(b) => write_head(&mut w, resp.status, &resp.headers, Some(b.len() as u64), keep).and_then(|_| if head_only { Ok(()) } else { w.write_all(b) }),
            Body::File(mut f, len) => write_head(&mut w, resp.status, &resp.headers, Some(len), keep)
                .and_then(|_| if head_only { Ok(()) } else { io::copy(&mut (&mut f).take(len), &mut w).and_then(|n| if n == len { Ok(()) } else { Err(io::ErrorKind::UnexpectedEof.into()) }) }),
            Body::Stream(f) => {
                if write_head(&mut w, resp.status, &resp.headers, None, false).is_ok() {
                    let _ = w.set_read_timeout(None);
                    f(w);
                }
                return;
            }
        };
        if ok.is_err() || !keep { return; }
    }
}

/// serve() - accept connections for ever, one thread each.
pub fn serve<H>(listener: TcpListener, handler: H)
where
    H: Fn(Request) -> Response + Send + Sync + 'static,
{
    let handler = Arc::new(handler);
    let live = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        if live.load(Ordering::Relaxed) >= MAX_CONNECTIONS { continue; }       // dropping the socket closes it
        let (handler, live) = (handler.clone(), live.clone());
        live.fetch_add(1, Ordering::Relaxed);
        let spawned = std::thread::Builder::new().stack_size(256 * 1024).spawn(move || {
            connection(stream, &*handler);
            live.fetch_sub(1, Ordering::Relaxed);
        });
        if spawned.is_err() { /* the closure was dropped with its socket; nothing to undo but the count */ }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode() {
        assert_eq!(percent_decode("/a%20b/%E2%9C%93", false), "/a b/✓");
        assert_eq!(percent_decode("a+b%2Bc", true), "a b+c");
        assert_eq!(percent_decode("a+b", false), "a+b");
        assert_eq!(percent_decode("100%", false), "100%");
        assert_eq!(percent_decode("%zz%4", false), "%zz%4");
        assert_eq!(percent_decode("%41", false), "A");
        assert_eq!(parse_query("doc=%2Fhome%2Fx.html&t=abc&flag"), vec![("doc".into(), "/home/x.html".into()), ("t".into(), "abc".into()), ("flag".into(), "".into())]);
    }

    fn roundtrip(raw: &[u8]) -> String {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || serve(l, |r: Request| {
            if r.path == "/stream" { return Response::new(200, "text/event-stream", Body::Stream(Box::new(|mut s| { let _ = s.write_all(b"data: hi\n\n"); }))); }
            Response::json(200, &serde_json::json!({ "m": r.method, "p": r.path, "q": r.query("x"), "n": r.body.len(), "h": r.header("x-test") }))
        }));
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.write_all(raw).unwrap();
        let mut out = String::new();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let _ = s.read_to_string(&mut out);
        out
    }

    #[test]
    fn requests() {
        let out = roundtrip(b"POST /a%20b?x=1%202 HTTP/1.1\r\nHost: h\r\nX-Test: yes\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello");
        assert!(out.starts_with("HTTP/1.1 200 OK\r\n"), "{out}");
        assert!(out.ends_with(r#"{"h":"yes","m":"POST","n":5,"p":"/a b","q":"1 2"}"#), "{out}");
        // two requests on one connection, the second closes it
        let out = roundtrip(b"GET /1 HTTP/1.1\r\n\r\nGET /2 HTTP/1.1\r\nConnection: close\r\n\r\n");
        assert_eq!(out.matches("HTTP/1.1 200 OK").count(), 2, "{out}");
        assert!(out.contains(r#""p":"/1""#) && out.contains(r#""p":"/2""#));
        let out = roundtrip(b"GET /stream HTTP/1.1\r\n\r\n");
        assert!(out.contains("Connection: close") && out.ends_with("data: hi\n\n"), "{out}");
    }

    #[test]
    fn rejects() {
        assert!(roundtrip(b"GARBAGE\r\n\r\n").starts_with("HTTP/1.1 400"));
        assert!(roundtrip(b"GET http://evil/ HTTP/1.1\r\n\r\n").starts_with("HTTP/1.1 400"));
        assert!(roundtrip(b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n").starts_with("HTTP/1.1 411"));
        assert!(roundtrip(b"POST / HTTP/1.1\r\nContent-Length: 99999999999\r\n\r\n").starts_with("HTTP/1.1 413"));
        let big = format!("GET / HTTP/1.1\r\nX: {}\r\n\r\n", "a".repeat(MAX_HEADER_BYTES));
        assert!(roundtrip(big.as_bytes()).starts_with("HTTP/1.1 431"));
    }
}
