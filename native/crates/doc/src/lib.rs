//! margin-doc - the document: Blitz (HTML, Markdown, text) or hayro (PDF) on a thread of its
//! own, painted into strips, with Claude's edits placed in it and the web reader's block ids.
//!
//!     worker     the document thread: Cmd in, Ev out (README 1, 3.1)
//!     engine     Blitz: open in parts, lay out, paint, find, select, edits in the DOM
//!     pdf        hayro pages as strips
//!     tiles      a strip as packed bytes; pack and unpack
//!     blocks     block ids as web/doc.js tagBlocks() gives them (README 4)
//!     edits      Claude's edits placed and shown as web/doc.js does (README 5)
//!     sanitize   DOMPurify's rules for what Claude writes
//!     source     reading and cutting the page; Markdown and text to HTML
//!     svgfix     SVG colours resolved with Stylo (README 3.3)
//!     fonts      the bundled faces; the font context of a document
//!     net        file: and data: only
//!     sys        the desktop's colour scheme and the window's last size
//!     store      where Margin keeps a document's edits; the document read last
//!     outline    a heading's number; the outline's width
//!     diff       the word diff of two versions of a passage
//!     cmd        blocks, edits and png: the commands without a window
//!     mem        this process's memory, from /proc
//!
//! No gpui: everything here is tested by `cargo test` without a window (native-plan 3.6).
pub mod blocks;
pub mod cmd;
pub mod diff;
pub mod edits;
pub mod engine;
pub mod fold;
pub mod fonts;
pub mod mem;
pub mod net;
pub mod outline;
pub mod pdf;
pub mod sanitize;
pub mod source;
pub mod store;
pub mod svgfix;
pub mod sys;
pub mod tiles;
pub mod worker;

/// init() - start what a document needs before the first one opens: the system font scan,
/// on a thread (fonts::preload()).
pub fn init() {
    fonts::preload();
}
