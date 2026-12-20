/**
 * contrast.mjs - contrast ratios of the shell's colours, in both colour schemes.
 *
 *   node scripts/contrast.mjs
 *
 * Reads the colour tokens from web/app.css and prints, for each pair the shell uses, the
 * WCAG 2 contrast ratio and whether it meets its floor: 4.5:1 for text, 3:1 for the outline of
 * a control. The exit status is 1 if a pair is below its floor. test/unit/contrast.test.js runs
 * the same check, so a token cannot be changed below the floor without a failing test.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CSS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../web/app.css');

/* [foreground, ground, floor, where it is used] */
export const PAIRS = [
	['ink', 'bg', 4.5, 'text on the window ground'],
	['ink', 'panel', 4.5, 'text of the bar and the ask line'],
	['ink', 'press', 4.5, 'label of a pressed toggle'],
	['mute', 'bg', 4.5, 'muted text on the window ground'],
	['mute', 'panel', 4.5, 'muted text, placeholder, kind chip'],
	['accent', 'panel', 4.5, 'focus ring, status text in the accent'],
	['accent', 'accent-bg', 4.5, 'the marked passage quoted in the ask line'],
	['on-accent', 'accent', 4.5, 'label of the Ask button'],
	['bad', 'bg', 4.5, 'a path that did not open, on the start screen'],
	['bad', 'panel', 4.5, 'an error in the ask line'],
	['ok', 'panel', 4.5, 'a status that is fine'],
	['warn', 'panel', 4.5, 'a status that needs attention'],
	['edge', 'panel', 3, 'outline of a control in the bar'],
	['edge', 'bg', 3, 'outline of a control on the window ground'],
];

/**
 * tokens() - the colour tokens of a stylesheet
 * @css: text of the stylesheet; tokens are written --name:light-dark(#light,#dark)
 * Return: { name: [light, dark] } with colours as #rrggbb
 */
export function tokens(css) {
	const out = {};
	const hex = h => '#' + (h.length === 3 ? [...h].map(c => c + c).join('') : h).toLowerCase();
	for (const m of css.matchAll(/--([a-z-]+):light-dark\(#([0-9a-f]{3}|[0-9a-f]{6}),#([0-9a-f]{3}|[0-9a-f]{6})\)/gi)) out[m[1]] ??= [hex(m[2]), hex(m[3])];
	return out;
}

/**
 * luminance() - relative luminance of a colour (WCAG 2)
 * @hex: #rrggbb
 * Return: 0 (black) to 1 (white)
 */
export function luminance(hex) {
	const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * ratio() - contrast ratio of two colours (WCAG 2)
 * Return: 1 (the same) to 21 (black on white)
 */
export function ratio(a, b) {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
}

/**
 * check() - every pair in both schemes
 * @css: text of the stylesheet (default: web/app.css)
 * Return: [{ fg, bg, scheme, ratio, floor, ok, use }]
 */
export function check(css = fs.readFileSync(CSS, 'utf8')) {
	const t = tokens(css), out = [];
	for (const [fg, bg, floor, use] of PAIRS) for (const [i, scheme] of [[0, 'light'], [1, 'dark']]) {
		if (!t[fg] || !t[bg]) throw new Error(`no token --${t[fg] ? bg : fg} in the stylesheet`);
		const r = ratio(t[fg][i], t[bg][i]);
		out.push({ fg, bg, scheme, ratio: r, floor, ok: r >= floor, use });
	}
	return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const rows = check();
	console.log('pair                     scheme  ratio   floor  use');
	for (const r of rows) console.log(`${(r.fg + ' on ' + r.bg).padEnd(24)} ${r.scheme.padEnd(7)} ${r.ratio.toFixed(2).padStart(5)}   ${String(r.floor).padEnd(5)}  ${r.use}${r.ok ? '' : '   BELOW THE FLOOR'}`);
	const low = rows.filter(r => !r.ok).length;
	console.log(`${rows.length} pairs; ${low} below the floor; lowest text ${Math.min(...rows.filter(r => r.floor === 4.5).map(r => r.ratio)).toFixed(2)}, lowest outline ${Math.min(...rows.filter(r => r.floor === 3).map(r => r.ratio)).toFixed(2)}`);
	process.exit(low ? 1 : 0);
}
