//! margin-proto - what margin-native shares with Margin's server and web reader.
//!
//! tokens   design/tokens.json as constants, checked against the file by the tests
//! ask      a question's turn and Claude's events of kind "claude" (web/app.js onClaude())
//!
//! No gpui here: the crates that test without a window (margin-doc, margin-client) use it.
pub mod ask;
pub mod tokens;

/// now_ms() - milliseconds since the Unix epoch, as JavaScript's Date.now() (edits' "t").
pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}
