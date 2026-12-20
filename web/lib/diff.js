/**
 * diff.js - which words of a passage changed between two versions.
 *
 *   tokens(text)      "Cost is T^2."  ─▶  ["Cost", "is", "T", "^", "2", "."]   (blanks are not compared)
 *   diff(a, b)        ─▶  {a: [kept?], b: [kept?], same}   one flag per token of each side
 *
 * The flags come from a longest common subsequence: the longest list of words that stands in both
 * versions in the same order is "kept", the rest is removed (in @a) or added (in @b).
 */
export const TOKEN = /[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu;
export const tokens = text => text.match(TOKEN) || [];

const CELLS = 4e6;          // the largest table the search may fill: two middles of 2,000 words

/**
 * diff() - compare two token lists.
 * @a, @b: strings; equal strings are the same token.
 *
 * Return: a.length and b.length flags, true where the token is kept, and @same, the kept share
 * of all tokens (1: identical, 0: nothing in common).
 */
export function diff(a, b) {
	const A = new Array(a.length).fill(false), B = new Array(b.length).fill(false);
	let s = 0, ea = a.length, eb = b.length;
	while (s < ea && s < eb && a[s] === b[s]) { A[s] = B[s] = true; s++; }
	while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; A[ea] = B[eb] = true; }
	const n = ea - s, m = eb - s;
	if (n && m && n * m <= CELLS) {
		const w = m + 1, L = new Uint16Array((n + 1) * w);                      // L[i, j]: kept tokens possible from a[i..], b[j..]
		for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = a[s + i] === b[s + j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
		const pairs = [];
		for (let i = 0, j = 0; i < n && j < m;) {
			if (a[s + i] === b[s + j]) pairs.push([s + i++, s + j++]);
			else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) i++; else j++;
		}
		// A comma or a short word kept between two changes splits one change into two marks that are hard to read.
		for (let i = 0; i < pairs.length;) {
			let k = i, size = 0;
			do { size += a[pairs[k][0]].length; k++; } while (k < pairs.length && pairs[k][0] === pairs[k - 1][0] + 1 && pairs[k][1] === pairs[k - 1][1] + 1);
			const [p, q] = pairs[i], [pe, qe] = pairs[k - 1];
			const inside = (p > s || q > s) && (pe < ea - 1 || qe < eb - 1);
			if (size > 2 || !inside) for (let x = i; x < k; x++) A[pairs[x][0]] = B[pairs[x][1]] = true;
			i = k;
		}
	}
	const kept = A.filter(Boolean).length, all = a.length + b.length;
	return { a: A, b: B, same: all ? 2 * kept / all : 1 };
}
