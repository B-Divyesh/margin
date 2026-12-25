//! margin-shots - the window's test and measurement harness: gpui's headless platform, no
//! display, no input to any desktop (README 7, 9).
//!
//!     margin-shots FILE OUTDIR [options]          window shots and the window's gate numbers
//!     margin-shots FILE OUTDIR --interact [--edits E.json]   the interaction checks
//!     margin-shots FILE OUTDIR --ask              the asking checks, against a scratch Margin
//!     margin-shots bench FILE [options]           Phase 0 gate measurements on the document thread
//!
//! The options are margin-native's (margin-doc cmd.rs Args). "margin-shots shots FILE OUTDIR"
//! is the same as without "shots", as "margin-native shots" was before the crate split.
mod bench;
mod shots;

use margin_doc::cmd::{self, Args};

fn main() {
    margin_shell::init();
    margin_doc::init();
    let mut args = Args::parse(std::env::args().skip(1));
    let r = match args.pos.first().map(String::as_str) {
        Some("bench") => cmd::deep(move || bench::bench(&args)),
        Some("shots") => shots::shots(&args),
        Some(_) => {
            args.pos.insert(0, "shots".into());
            shots::shots(&args)
        }
        None => Err("usage: margin-shots FILE OUTDIR [--interact|--ask] [options] | margin-shots bench FILE".into()),
    };
    if let Err(e) = r {
        eprintln!("margin-shots: {e}");
        std::process::exit(1);
    }
}
