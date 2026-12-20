/**
 * mark.js - how Claude's writing is marked: its colours, the tone of the page it is written on,
 * and the line that says who wrote an edit and when.
 *
 * Pure functions and one table, no DOM: doc.js builds its style sheet from them, the unit tests
 * and scripts/contrast-edits.mjs compute with them.
 */

/**
 * PALETTE - the colours of Claude's writing on a light page and on a dark page.
 *
 *   accent  rules, labels, the underline of a gloss      ink   Claude's text
 *   bg      the ground under Claude's text               rule  hairlines inside a note
 *   code    the ground of code inside a note             mark  the marker of the passage in focus
 *
 * The mark is neutral on purpose: the accent says "Claude wrote this" and nothing else.
 */
export const PALETTE = {
	light: { accent: '#6d28a8', ink: '#4f1f80', bg: '#f7f1fc', rule: '#dcc7ef', code: '#efe4f8', mark: '#5f6b7a' },
	dark: { accent: '#c9a0f7', ink: '#dcc6fb', bg: '#261c36', rule: '#4b3567', code: '#1b1326', mark: '#9aa7b5' },
};

/**
 * rgba() - read a colour as a browser or a style sheet writes it.
 * @s: "#abc", "#aabbcc", "rgb(1, 2, 3)", "rgba(1 2 3 / .5)" or "color(srgb .1 .2 .3 / .5)".
 *
 * Return: [r, g, b, a] with r, g, b in 0..255 and a in 0..1, or null.
 */
export function rgba(s) {
	s = String(s || '').trim();
	let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
	if (m) { const h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1]; return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)).concat(1); }
	m = /^(rgba?|color)\(\s*(srgb\s+)?([^)]+)\)$/i.exec(s);
	if (!m || (m[1] === 'color' && !m[2])) return null;
	const n = m[3].split(/[\s,/]+/).filter(Boolean).map(x => (x.endsWith('%') ? parseFloat(x) / 100 : parseFloat(x)));
	if (n.length < 3 || n.some(Number.isNaN)) return null;
	const k = m[1] === 'color' ? 255 : 1;
	return [n[0] * k, n[1] * k, n[2] * k, n[3] ?? 1];
}

const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };

/** luminance() - relative luminance of [r, g, b] as WCAG 2 defines it: 0 for black, 1 for white. */
export const luminance = c => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);

/** contrast() - WCAG 2 contrast ratio of two opaque colours [r, g, b]: 1 (the same) to 21 (black on white). */
export function contrast(a, b) {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
}

/** over() - the colour seen when @fg [r, g, b, a] lies on the opaque @bg [r, g, b]. */
export const over = (fg, bg) => [0, 1, 2].map(i => fg[i] * (fg[3] ?? 1) + bg[i] * (1 - (fg[3] ?? 1)));

/**
 * toneOf() - which palette a ground of relative luminance @L needs.
 *
 * Below 0.18 white text has the higher contrast, above it black text: (1.05 / (L + 0.05)) equals
 * ((L + 0.05) / 0.05) at L = 0.179.
 */
export const toneOf = L => (L < 0.18 ? 'dark' : 'light');

const fmt = {};
const format = (name, opts, t) => (fmt[name] ||= new Intl.DateTimeFormat([], opts)).format(t);

/**
 * stamp() - the short time of an edit.
 * @t: when the edit was made, ms since the epoch.  @now: the present.
 *
 * Return: the time of day for an edit of today ("10:47"), the date for an older one ("19 Dec"),
 * with the year when it is not this year. The words follow the reader's locale.
 */
export function stamp(t, now = Date.now()) {
	const d = new Date(t), n = new Date(now);
	if (d.toDateString() === n.toDateString()) return format('time', { hour: '2-digit', minute: '2-digit' }, d);
	return d.getFullYear() === n.getFullYear() ? format('day', { day: 'numeric', month: 'short' }, d) : format('year', { day: 'numeric', month: 'short', year: 'numeric' }, d);
}

/** byline() - the label an edit carries: who wrote it, what it is when it is not a plain answer, and when. */
export function byline(tag, t, now = Date.now()) {
	return `${tag === 'rewrite' ? 'Claude rewrote' : tag === 'ask' ? 'Claude asks' : 'Claude'} · ${stamp(t, now)}`;
}
