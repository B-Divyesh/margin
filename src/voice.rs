//! voice.rs - speech through Mistral's Voxtral API.
//!
//! Speech is optional. Text to speech runs only when the reader turns audio on; speech to
//! text runs when the reader holds the talk key. The API key is read from the environment
//! (MISTRAL_API_KEY) or from one of the env files named in the user's config. Margin never
//! writes it anywhere and never logs it.
//!
//! One HTTPS connection is kept open between requests, so a request does not pay for a new
//! TLS handshake.
use crate::util::{cfg_str, config, dirs, expand, fnv64, squash, write_atomic};
use base64::Engine;
use serde_json::{json, Value};
use std::fs;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

/// api() - base URL of the speech API. MARGIN_MISTRAL_URL replaces it; the tests point it at a local mock.
fn api() -> String {
    std::env::var("MARGIN_MISTRAL_URL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "https://api.mistral.ai/v1".into())
}

/// A failure with the HTTP status the reader should see.
pub struct VoiceError(pub u16, pub String);

fn agent() -> &'static ureq::Agent {
    static A: OnceLock<ureq::Agent> = OnceLock::new();
    A.get_or_init(|| {
        use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
        ureq::Agent::config_builder()
            .tls_config(TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build())
            .timeout_global(Some(Duration::from_secs(60)))
            .max_idle_age(Duration::from_secs(120))
            .http_status_as_error(false)
            .user_agent("margin")
            .build()
            .into()
    })
}

/// parse_env_key() - the value of MISTRAL_API_KEY in the text of an env file.
fn parse_env_key(text: &str) -> Option<String> {
    for line in text.lines() {
        let l = line.trim().strip_prefix("export ").unwrap_or(line.trim()).trim_start();
        let Some(rest) = l.strip_prefix("MISTRAL_API_KEY") else { continue };
        let Some(v) = rest.trim_start().strip_prefix('=') else { continue };
        let v = v.trim();
        let v = v.split_once(" #").map(|(a, _)| a).unwrap_or(v).trim().trim_matches(|c| c == '"' || c == '\'');
        if !v.is_empty() { return Some(v.to_string()); }
    }
    None
}

fn key() -> Option<String> {
    static K: Mutex<Option<String>> = Mutex::new(None);
    let mut k = K.lock().unwrap();
    if k.is_some() { return k.clone(); }
    let mut found = std::env::var("MISTRAL_API_KEY").ok().filter(|s| !s.trim().is_empty());
    if found.is_none() {
        for f in config()["voice"]["envFiles"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
            let Some(p) = f.as_str() else { continue };
            if let Some(v) = fs::read_to_string(expand(p)).ok().and_then(|t| parse_env_key(&t)) { found = Some(v); break; }
        }
    }
    *k = found;                                   // a missing key is looked up again next time
    k.clone()
}

pub fn available() -> bool {
    key().is_some()
}

fn need_key() -> Result<String, VoiceError> {
    key().ok_or_else(|| VoiceError(503, "No Mistral API key. Set MISTRAL_API_KEY or name an env file in voice.envFiles.".into()))
}

fn finish(path: &str, r: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Result<Value, VoiceError> {
    let mut r = r.map_err(|e| VoiceError(502, format!("Mistral {path}: {e}")))?;
    let status = r.status().as_u16();
    let bytes = r.body_mut().with_config().limit(64 * 1024 * 1024).read_to_vec().map_err(|e| VoiceError(502, format!("Mistral {path}: {e}")))?;
    if !(200..300).contains(&status) {
        let detail: String = String::from_utf8_lossy(&bytes).chars().take(200).collect();
        return Err(VoiceError(502, format!("Mistral {path}: HTTP {status} {detail}")));
    }
    serde_json::from_slice(&bytes).map_err(|_| VoiceError(502, format!("Mistral {path}: reply is not JSON")))
}

fn voice_id() -> Result<String, VoiceError> {
    static V: Mutex<Option<String>> = Mutex::new(None);
    if let Some(v) = V.lock().unwrap().clone() { return Ok(v); }
    let k = need_key()?;
    let d = finish("/audio/voices", agent().get(&format!("{}/audio/voices", api())).header("Authorization", &format!("Bearer {k}")).call())?;
    let want = cfg_str("voice", "voice");
    let items = d["items"].as_array().or(d["data"].as_array()).cloned().unwrap_or_default();
    let name = |v: &Value| v["name"].as_str().unwrap_or("").to_lowercase();
    let pick = items.iter().find(|v| v["id"] == want.as_str())
        .or_else(|| items.iter().find(|v| name(v) == want.to_lowercase()))
        .or_else(|| items.iter().find(|v| name(v).contains("neutral")))
        .or_else(|| items.first());
    let id = pick.and_then(|v| v["id"].as_str()).ok_or_else(|| VoiceError(502, "Mistral returned no voices".into()))?.to_string();
    *V.lock().unwrap() = Some(id.clone());
    Ok(id)
}

/// warm() - open the connection and resolve the voice before the first request needs them.
pub fn warm() -> Result<(), VoiceError> {
    voice_id().map(|_| ())
}

/// speak() - text to speech.
/// @text: plain text, at most a few sentences.
///
/// Return: MP3 audio. Results are cached on disk by model, voice and text.
pub fn speak(text: &str) -> Result<Vec<u8>, VoiceError> {
    let text: String = squash(text).chars().take(1500).collect();
    if text.is_empty() { return Err(VoiceError(400, "nothing to say".into())); }
    let k = need_key()?;
    let (model, vid) = (cfg_str("voice", "ttsModel"), voice_id()?);
    let file = dirs().cache.join("tts").join(format!("{:016x}{:016x}.mp3", fnv64(format!("{model}|{vid}|{text}").as_bytes()), fnv64(text.as_bytes())));
    if let Ok(b) = fs::read(&file) { if !b.is_empty() { return Ok(b); } }
    let body = json!({ "model": model, "input": text, "voice_id": vid, "response_format": "mp3" }).to_string();
    let d = finish("/audio/speech", agent().post(&format!("{}/audio/speech", api())).header("Authorization", &format!("Bearer {k}")).header("Content-Type", "application/json").send(body.as_bytes()))?;
    let b64 = d["audio_data"].as_str().ok_or_else(|| VoiceError(502, "Mistral speech: no audio in the reply".into()))?;
    let audio = base64::engine::general_purpose::STANDARD.decode(b64.trim()).map_err(|_| VoiceError(502, "Mistral speech: audio is not base64".into()))?;
    let _ = write_atomic(&file, &audio);
    Ok(audio)
}

/// plan() - split text into pieces to synthesise one after another.
///
/// The first piece is one sentence, so speech starts after the time it takes to synthesise a
/// sentence, not the whole note. Later pieces are groups of sentences up to about 400
/// characters; each is fetched while the one before it plays.
pub fn plan(text: &str) -> Vec<String> {
    let text: String = squash(text).chars().take(6000).collect();
    let chars: Vec<char> = text.chars().collect();
    let len = |s: &str| s.chars().count();
    let mut sentences: Vec<String> = Vec::new();
    let mut cur = String::new();
    for (i, c) in chars.iter().enumerate() {
        cur.push(*c);
        if !matches!(c, '.' | '?' | '!') || chars.get(i + 1).is_some_and(|n| *n != ' ') { continue; }      // "0.5" and "a.b" are not sentence ends
        let word = cur.trim_end_matches('.').rsplit(' ').next().unwrap_or("").to_lowercase();
        if *c == '.' && matches!(word.as_str(), "e.g" | "i.e" | "vs" | "cf" | "fig" | "eq" | "no" | "approx") { continue; }
        if len(cur.trim()) >= 2 { sentences.push(cur.trim().to_string()); cur.clear(); }
    }
    if !cur.trim().is_empty() { sentences.push(cur.trim().to_string()); }
    let mut out: Vec<String> = Vec::new();
    for s in sentences {
        let join = match out.last() {
            None => false,
            Some(last) if out.len() == 1 => len(last) < 16,                 // the first piece is one sentence, unless it is as short as "Yes."
            Some(last) => len(last) + len(&s) < 400,
        };
        if join { let last = out.last_mut().unwrap(); last.push(' '); last.push_str(&s); } else { out.push(s); }
    }
    // a single very long sentence is cut at spaces
    out.into_iter().flat_map(|p| {
        if len(&p) <= 600 { return vec![p]; }
        let (mut parts, mut cur) = (Vec::new(), String::new());
        for w in p.split(' ') {
            if len(&cur) + len(w) > 380 && !cur.is_empty() { parts.push(std::mem::take(&mut cur)); }
            if !cur.is_empty() { cur.push(' '); }
            cur.push_str(w);
        }
        if !cur.is_empty() { parts.push(cur); }
        parts
    }).collect()
}

/// multipart() - a multipart/form-data body. Return: (content type, body).
fn multipart(fields: &[(&str, &str)], file_name: &str, mime: &str, file: &[u8]) -> (String, Vec<u8>) {
    let boundary = format!("----margin{:016x}", fnv64(file) ^ crate::util::now_ms());
    let mut body = Vec::with_capacity(file.len() + 512);
    for (k, v) in fields {
        body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").as_bytes());
    }
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{file_name}\"\r\nContent-Type: {mime}\r\n\r\n").as_bytes());
    body.extend_from_slice(file);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

/// transcribe() - speech to text.
/// @audio: recorded audio.  @mime: its content type (audio/webm, audio/ogg, audio/wav).
///
/// Return: the text heard.
pub fn transcribe(audio: &[u8], mime: &str) -> Result<String, VoiceError> {
    if audio.is_empty() { return Err(VoiceError(400, "empty recording".into())); }
    let k = need_key()?;
    let mime = mime.split(';').next().unwrap_or("audio/webm").trim();
    let mime = if mime.starts_with("audio/") && mime.len() < 40 && mime.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'.' | b'+')) { mime } else { "audio/webm" };
    let ext = if mime.contains("ogg") { "ogg" } else if mime.contains("wav") { "wav" } else if mime.contains("mp4") || mime.contains("m4a") { "m4a" } else if mime.contains("mpeg") || mime.contains("mp3") { "mp3" } else { "webm" };
    let (model, lang) = (cfg_str("voice", "sttModel"), cfg_str("voice", "language"));
    let mut fields = vec![("model", model.as_str())];
    if !lang.is_empty() { fields.push(("language", lang.as_str())); }
    let (ctype, body) = multipart(&fields, &format!("speech.{ext}"), mime, audio);
    let d = finish("/audio/transcriptions", agent().post(&format!("{}/audio/transcriptions", api())).header("Authorization", &format!("Bearer {k}")).header("Content-Type", &ctype).send(&body[..]))?;
    Ok(d["text"].as_str().unwrap_or("").trim().to_string())
}

/// speakable() - reduce an HTML fragment to text worth reading aloud.
pub fn speakable(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut i = 0;
    while i < html.len() {
        let Some(off) = html[i..].find('<') else { out.push_str(&html[i..]); break };
        out.push_str(&html[i..i + off]);
        let at = i + off;
        let Some(end) = html[at..].find('>').map(|o| at + o) else { break };
        let tag = html[at + 1..end].to_ascii_lowercase();
        let name: String = tag.trim_start_matches('/').chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
        i = end + 1;
        if !tag.starts_with('/') && matches!(name.as_str(), "pre" | "svg" | "table") {       // not worth hearing
            let close = format!("</{name}");
            i = crate::store::find_ci(html, &close, end).and_then(|c| html[c..].find('>').map(|o| c + o + 1)).unwrap_or(html.len());
            out.push(' ');
        } else if tag == "sub" || tag == "/sub" || tag == "/sup" { out.push(' '); }
        else if tag == "sup" { out.push_str(" to the "); }
        else if tag.starts_with('/') && matches!(name.as_str(), "p" | "li" | "dd" | "dt" | "tr") || name == "br" { out.push_str(". "); }
    }
    let out = out.replace("&lt;", " less than ").replace("&gt;", " greater than ").replace("&amp;", " and ").replace("&nbsp;", " ").replace("&quot;", "\"").replace("&#39;", "'");
    let mut s = squash(&out);
    for pat in [" .", ". .", ".."] { while s.contains(pat) { s = s.replace(pat, "."); } }
    s.trim_matches(|c| c == ' ').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_files() {
        assert_eq!(parse_env_key("# comment\nOTHER=1\nMISTRAL_API_KEY=abc123\n").as_deref(), Some("abc123"));
        assert_eq!(parse_env_key("export MISTRAL_API_KEY = \"q-w_e\"  # mine").as_deref(), Some("q-w_e"));
        assert_eq!(parse_env_key("MISTRAL_API_KEY=\nMISTRAL_API_KEYS=x"), None);
    }

    #[test]
    fn speech_text() {
        assert_eq!(speakable("<p>The sum is w<sub>1</sub>x<sub>1</sub>.</p><p>Then x<sup>2</sup> &lt; 4</p>"), "The sum is w 1 x 1. Then x to the 2 less than 4.");
        assert_eq!(speakable("<p>Before</p><pre>code\nhere</pre><ul><li>one</li><li>two</li></ul>"), "Before. one. two.");
        assert_eq!(speakable("plain"), "plain");
    }

    #[test]
    fn pieces() {
        assert_eq!(plan("The sum adds one term per input, weighted by w. With x = 0.5 and w = 2 the term is 1.0. Then the bias is added."),
            vec!["The sum adds one term per input, weighted by w.", "With x = 0.5 and w = 2 the term is 1.0. Then the bias is added."]);
        // a very short opener is joined with the next sentence; "e.g." does not end a sentence
        assert_eq!(plan("Yes. It is the bias, e.g. a constant added at the end. More follows here."), vec!["Yes. It is the bias, e.g. a constant added at the end.", "More follows here."]);
        assert_eq!(plan("Yes. It is the bias. Done. And more."), vec!["Yes. It is the bias.", "Done. And more."]);
        assert_eq!(plan("The ratio is: a to b. Next."), vec!["The ratio is: a to b.", "Next."]);
        assert_eq!(plan("no sentence end"), vec!["no sentence end"]);
        assert!(plan("").is_empty());
        let long = "word ".repeat(300);
        let parts = plan(&long);
        assert!(parts.len() >= 3 && parts.iter().all(|p| p.chars().count() <= 400), "{:?}", parts.iter().map(|p| p.len()).collect::<Vec<_>>());
        assert_eq!(parts.join(" "), long.trim());
        let many = (1..=30).map(|i| format!("Sentence number {i} is here.")).collect::<Vec<_>>().join(" ");
        let parts = plan(&many);
        assert_eq!(parts[0], "Sentence number 1 is here.");
        assert!(parts[1..].iter().all(|p| p.chars().count() < 400));
        assert_eq!(parts.join(" "), many);
    }

    #[test]
    fn form() {
        let (ct, body) = multipart(&[("model", "m1")], "speech.webm", "audio/webm", b"AUDIO");
        let b = ct.strip_prefix("multipart/form-data; boundary=").unwrap();
        let text = String::from_utf8(body).unwrap();
        assert_eq!(text, format!("--{b}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nm1\r\n--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.webm\"\r\nContent-Type: audio/webm\r\n\r\nAUDIO\r\n--{b}--\r\n"));
    }
}
