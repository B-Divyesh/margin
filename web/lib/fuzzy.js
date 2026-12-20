/**
 * fuzzy.js - rank a list against a few typed letters, for the command line of the reader.
 *
 * The letters must occur in the text in order. A match scores higher when the letters are
 * together, start the text or start a word in it. The first letter is tried at up to 12 places
 * and the best fit is kept, so "ab" prefers "x ab" to "a xx b".
 */

const BOUNDARY = new Set(' \t/\\._-:()[]{}');
const STARTS = 12;          // places tried for the first letter

/**
 * match() - how well @query fits @text.
 * Letters in @query match either case; a capital letter in @query matches only a capital.
 * Spaces in @query are ignored.
 *
 * Return: {score, at: [index of each matched letter]}, or null when it does not fit.
 * An empty @query fits everything with score 0.
 */
export function match(query, text) {
	const q = query.replace(/\s+/g, ''), n = q.length;
	if (!n) return { score: 0, at: [] };
	const ql = q.toLowerCase(), tl = text.toLowerCase();
	for (let k = 0, p = -1; k < n; k++) { p = tl.indexOf(ql[k], p + 1); if (p < 0) return null; }          // cheap refusal
	const fits = (k, i) => tl[i] === ql[k] && (q[k] === ql[k] || text[i] === q[k]);
	let best = null;
	for (let s = tl.indexOf(ql[0]), tries = 0; s >= 0 && tries < STARTS; s = tl.indexOf(ql[0], s + 1), tries++) {
		if (!fits(0, s)) continue;
		const at = [s]; let score = 0;
		for (let k = 1, i = s + 1; k < n; k++, i++) { while (i < text.length && !fits(k, i)) i++; if (i >= text.length) break; at.push(i); }
		if (at.length < n) break;                    // no later start can fit either
		for (let k = 0; k < n; k++) {
			const i = at[k];
			score += 10;
			if (i === 0) score += 12;
			else if (BOUNDARY.has(text[i - 1])) score += 9;
			else if (text[i] !== tl[i] && text[i - 1] === tl[i - 1]) score += 6;          // camelCase
			if (k && at[k - 1] === i - 1) score += 8;
			else if (k) score -= Math.min(6, i - at[k - 1] - 1);
		}
		score -= Math.min(10, s) * 0.5 + text.length * 0.05;
		if (!best || score > best.score) best = { score, at };
	}
	return best;
}

/**
 * rank() - the items that fit @query, best first.
 * @items: array.  @key: item -> text to match (default: the item itself).  @limit: at most this many.
 *
 * Items with equal scores keep their order in @items, so a list already in a useful order
 * (most recent first) stays in that order while nothing is typed.
 * Return: [{item, score, at}].
 */
export function rank(query, items, key = x => x, limit = 50) {
	const out = [];
	for (let i = 0; i < items.length; i++) { const m = match(query, key(items[i])); if (m) out.push({ item: items[i], score: m.score, at: m.at, i }); }
	out.sort((a, b) => b.score - a.score || a.i - b.i);
	return out.slice(0, limit).map(({ i, ...r }) => r);
}

/**
 * common() - the longest text every name in @names starts with (what the Tab key fills in).
 */
export function common(names) {
	if (!names.length) return '';
	let p = names[0];
	for (const s of names) { let i = 0; while (i < p.length && i < s.length && p[i] === s[i]) i++; p = p.slice(0, i); if (!p) break; }
	return p;
}

/**
 * marked() - @text as DOM nodes with the matched letters in <b>.
 */
export function marked(text, at, doc = document) {
	const f = doc.createDocumentFragment(); const set = new Set(at); let run = '', bold = false;
	const flush = () => { if (!run) return; if (bold) { const b = doc.createElement('b'); b.textContent = run; f.appendChild(b); } else f.appendChild(doc.createTextNode(run)); run = ''; };
	for (let i = 0; i < text.length; i++) { const b = set.has(i); if (b !== bold) { flush(); bold = b; } run += text[i]; }
	flush();
	return f;
}
