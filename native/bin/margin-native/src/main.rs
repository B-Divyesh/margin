//! margin-native - Margin's reader without a browser.
//!
//!     margin-native FILE [--edits EDITS.json|--no-edits] [--dark|--light]   open a window
//!     margin-native                                                 open the document read last
//!     margin-native blocks FILE                                     block ids, one JSON line each
//!     margin-native png FILE OUT.png [--y CSS_PX] [options]         one viewport, engine only
//!     margin-native edits FILE --edits EDITS.json                   what each edit shows, one JSON line each
//!
//! The commands without a window (blocks, png, edits) are margin-doc's (cmd.rs); bench and
//! shots are margin-shots'.
use margin_doc::cmd::{self, Args};

fn main() {
    margin_shell::init();
    margin_doc::init();
    let args = Args::parse(std::env::args().skip(1));
    // a window was asked for (not one of the commands that only print or write files)
    let window = !matches!(args.pos.first().map(String::as_str), Some("blocks" | "bench" | "png" | "edits" | "shots"));
    // The commands without a window walk documents on a thread with the document thread's
    // stack (cmd::deep()), so a deeply nested page does not overflow it.
    let r = match args.pos.first().map(String::as_str) {
        Some("blocks") => cmd::deep(move || cmd::blocks(&args, &mut std::io::stdout().lock())),
        Some("png") => cmd::deep(move || cmd::png(&args, &mut std::io::stderr())),
        Some("edits") => cmd::deep(move || cmd::edits(&args, &mut std::io::stdout().lock())),
        Some(c @ ("bench" | "shots")) => Err(format!("{c} is margin-shots' now: margin-shots {c} ...")),
        Some(_) => margin_reader::run(args),
        // No FILE, as from an application launcher: the document read last.
        None => match margin_doc::store::recent() {
            Some(p) => {
                let mut args = args;
                args.pos.push(p.to_string_lossy().into_owned());
                margin_reader::run(args)
            }
            None => Err("no document has been read yet; open one with: margin-native FILE".into()),
        },
    };
    if let Err(e) = r {
        eprintln!("margin-native: {e}");
        if window { tell_desktop(&e); }
        std::process::exit(1);
    }
}

/// tell_desktop() - show @msg as a desktop notification when a window was asked for on a desktop
/// and no terminal shows standard error, as when an application launcher or a file manager started
/// the reader. Never in a headless run (GPUI_HEADLESS) or without a display. Nothing happens if
/// notify-send is missing.
fn tell_desktop(msg: &str) {
    use std::io::IsTerminal;
    let var = |k: &str| std::env::var_os(k).is_some_and(|v| !v.is_empty());
    if std::io::stderr().is_terminal() || var("GPUI_HEADLESS") || !(var("WAYLAND_DISPLAY") || var("DISPLAY")) { return; }
    let _ = std::process::Command::new("notify-send").args(["-a", "Margin", "Margin", msg])
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
}
