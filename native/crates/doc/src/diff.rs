//! diff.rs - the word diff of two versions of a passage (key v; web/versions.js).

/// diff() - which words of @a and @b the two share, in order (a longest common subsequence
/// of their words). Return: (for each word of @a: kept, for each word of @b: kept), with the
/// byte range of each word.
pub fn diff(a: &str, b: &str) -> (Vec<(std::ops::Range<usize>, bool)>, Vec<(std::ops::Range<usize>, bool)>) {
    let words = |s: &str| -> Vec<std::ops::Range<usize>> {
        let mut out = vec![];
        let mut start = None;
        for (i, c) in s.char_indices() {
            match (c.is_whitespace(), start) {
                (true, Some(st)) => {
                    out.push(st..i);
                    start = None;
                }
                (false, None) => start = Some(i),
                _ => {}
            }
        }
        if let Some(st) = start {
            out.push(st..s.len());
        }
        out
    };
    let (wa, wb) = (words(a), words(b));
    let (n, m) = (wa.len().min(2000), wb.len().min(2000));
    // lcs[i][j]: the longest common run of wa[i..] and wb[j..]
    let mut lcs = vec![0u16; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            lcs[at(i, j)] = if a[wa[i].clone()] == b[wb[j].clone()] { lcs[at(i + 1, j + 1)] + 1 } else { lcs[at(i + 1, j)].max(lcs[at(i, j + 1)]) };
        }
    }
    let (mut ka, mut kb) = (vec![false; wa.len()], vec![false; wb.len()]);
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if a[wa[i].clone()] == b[wb[j].clone()] {
            ka[i] = true;
            kb[j] = true;
            i += 1;
            j += 1;
        } else if lcs[at(i + 1, j)] >= lcs[at(i, j + 1)] {
            i += 1;
        } else {
            j += 1;
        }
    }
    (wa.into_iter().zip(ka).collect(), wb.into_iter().zip(kb).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_taken_out_and_put_in() {
        let (a, b) = diff("the quick brown fox", "the slow brown dog");
        let out: Vec<bool> = a.iter().map(|x| x.1).collect();
        let inn: Vec<bool> = b.iter().map(|x| x.1).collect();
        assert_eq!(out, vec![true, false, true, false]);
        assert_eq!(inn, vec![true, false, true, false]);
        assert_eq!(&"the slow brown dog"[b[1].0.clone()], "slow");
    }
}
