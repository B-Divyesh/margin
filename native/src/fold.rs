//! fold.rs - case-insensitive search that reports byte ranges of the original text.
//!
//! Lower-casing can change the length of a character ('İ' is 2 bytes, its lower case
//! "i̇" is 3; the Kelvin sign is 3 bytes, 'k' is 1), so an offset found in the lower-cased
//! text is not an offset in the original. fold() keeps, for every byte of the folded text,
//! the start of the original character it came from.

/// fold() - @s in lower case, with the byte offset in @s of the character each byte of the
/// result came from.
pub fn fold(s: &str) -> (String, Vec<usize>) {
    let mut out = String::with_capacity(s.len());
    let mut map = Vec::with_capacity(s.len());
    for (i, c) in s.char_indices() {
        for l in c.to_lowercase() {
            let n = out.len();
            out.push(l);
            map.extend(std::iter::repeat_n(i, out.len() - n));
        }
    }
    (out, map)
}

/// find_all() - every match of @q in @s, ignoring case, as byte ranges [start, end) of @s.
/// Matches do not overlap. Both ends are character boundaries of @s.
pub fn find_all(s: &str, q: &str) -> Vec<(usize, usize)> {
    let q = q.to_lowercase();
    if q.is_empty() {
        return vec![];
    }
    let (low, map) = fold(s);
    let at = |b: usize| if b >= low.len() { s.len() } else { map[b] };
    let mut out = vec![];
    let mut i = 0;
    while let Some(o) = low[i..].find(&q) {
        let (a, b) = (i + o, i + o + q.len());
        let (sa, mut sb) = (at(a), at(b));
        if sb <= sa {
            // the match ends inside the folding of one character: take the whole character
            sb = s[sa..].chars().next().map(|c| sa + c.len_utf8()).unwrap_or(s.len());
        }
        out.push((sa, sb));
        i = b;
    }
    out
}

/// find_first() - the first match of @q in @s, ignoring case.
pub fn find_first(s: &str, q: &str) -> Option<(usize, usize)> {
    find_all(s, q).into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_are_in_the_original_text() {
        let s = "İstanbul and the KELVIN sign: \u{212a}m, Σίσυφος";
        for (a, b) in find_all(s, "k") {
            assert!(s.is_char_boundary(a) && s.is_char_boundary(b));
        }
        let m = find_all(s, "σίσυφος");
        assert_eq!(m.len(), 1);
        assert_eq!(&s[m[0].0..m[0].1], "Σίσυφος");
        let m = find_all(s, "stanbul");
        assert_eq!(&s[m[0].0..m[0].1], "stanbul");
        let m = find_all(s, "i");
        assert_eq!(&s[m[0].0..m[0].1], "İ");
        assert_eq!(find_all("Layer, layer, LAYER", "layer").len(), 3);
        assert!(find_all("abc", "").is_empty());
    }
}
