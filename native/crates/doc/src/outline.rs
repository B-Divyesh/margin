//! outline.rs - how the outline (key g) splits and sizes its entries.
//!
//! The reader draws the outline as a drawer (margin-reader); the rules that need no window
//! are here, where they are tested: a heading's number apart from its title, and the drawer's
//! width for what its entries ask (README 3.5).
use margin_proto::tokens as tok;

/// heading_number() - split a heading into its number and its title: "3.2 Second step" into
/// ("3.2", "Second step"), "4. Results" into ("4.", "Results"), "A.1 Proofs" into ("A.1",
/// "Proofs").
///
/// Return: None for a heading without a number ("Part I. Basics", "A tour").
pub fn heading_number(text: &str) -> Option<(&str, &str)> {
    let (num, rest) = text.trim().split_once(char::is_whitespace)?;
    let rest = rest.trim_start();
    if rest.is_empty() || num.len() > 12 {
        return None;
    }
    // digits and dots, a digit first ("1.", "2.3.4"); or a capital letter and a dot, then
    // digits and dots ("A.", "B.2")
    let digits = |s: &str| s.chars().all(|c| c.is_ascii_digit() || c == '.') && !s.contains("..");
    let ok = match num.as_bytes() {
        [d, ..] if d.is_ascii_digit() => digits(num),
        [l, b'.', ..] if l.is_ascii_uppercase() => digits(&num[2..]),
        _ => false,
    };
    ok.then_some((num, rest))
}

/// outline_width() - the panel width for entries that ask for @want px in a window @view_w
/// wide: @want within [width.side-min, 40 % of the window], never wider than the window.
pub fn outline_width(want: f32, view_w: f32) -> f32 {
    let lo = tok::W_SIDE_MIN;
    let hi = (view_w * 0.4).max(lo);
    want.clamp(lo, hi).min(view_w).ceil()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heading_numbers_are_split_from_titles() {
        assert_eq!(heading_number("3.2 Second step: the rule"), Some(("3.2", "Second step: the rule")));
        assert_eq!(heading_number("4. Results"), Some(("4.", "Results")));
        assert_eq!(heading_number("10.12  Two spaces"), Some(("10.12", "Two spaces")));
        assert_eq!(heading_number("A.1 Proofs"), Some(("A.1", "Proofs")));
        assert_eq!(heading_number("B. Glossary"), Some(("B.", "Glossary")));
        // not numbers: words, a part, a year in a title, a number alone
        assert_eq!(heading_number("Part I. Basics"), None);
        assert_eq!(heading_number("A tour of the code"), None);
        assert_eq!(heading_number("I/O and memory"), None);
        assert_eq!(heading_number("1..2 ranges"), None);
        assert_eq!(heading_number("7."), None);
        assert_eq!(heading_number("A title without a number"), None);
    }

    #[test]
    fn the_outline_fits_its_entries_within_limits() {
        // what the entries ask, while it is within [280, 40 % of the window]
        assert_eq!(outline_width(390.0, 1280.0), 390.0);
        assert_eq!(outline_width(390.4, 1920.0), 391.0);
        // never narrower than width.side-min
        assert_eq!(outline_width(150.0, 1920.0), tok::W_SIDE_MIN);
        // never wider than 40 % of the window, the longest entries wrap
        assert_eq!(outline_width(700.0, 1280.0), 512.0);
        // a narrow window: side-min wins over 40 %, the window wins over side-min
        assert_eq!(outline_width(500.0, 600.0), tok::W_SIDE_MIN);
        assert_eq!(outline_width(500.0, 200.0), 200.0);
    }
}
