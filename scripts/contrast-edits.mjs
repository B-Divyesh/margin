/**
 * contrast-edits.mjs - which palette a page gets, and the contrast of every colour pair Claude's
 * writing uses, computed from web/lib/mark.js. The README quotes this output (section 2.9); run
 * it again after a palette change.
 *
 *   node scripts/contrast-edits.mjs
 *
 * Text needs 4.5:1, a rule, an underline or a marker needs 3:1 (WCAG 2.2, 1.4.3 and 1.4.11).
 * Exit status 1 when a pair is below what it needs.
 *
 * The page under the edits is not ours: its ground is taken as white for the light palette and
 * as the browser's dark canvas (#121212) for the dark one. test/e2e/edits.test.js measures the
 * same pairs in a browser on three real pages.
 */
import { PALETTE, rgba, contrast, over, luminance, toneOf } from '../web/lib/mark.js';
import { TOKENS } from '../web/lib/tokens.js';

const PAGE = { light: '#ffffff', dark: '#121212' };
const rgb = hex => rgba(hex).slice(0, 3);
/** seen() - the colour of @fg at opacity @a on @bg, as [r, g, b]. */
const seen = (fg, bg, a = 1) => over([...rgb(fg), a], rgb(bg));

/** pairs() - [what, foreground, opacity, background, ratio needed] for one tone. */
const pairs = (p, page, t) => [
	['text of a note and a rewrite', p.ink, 1, p.bg, 4.5],
	['meaning in an open gloss', p.say, 1, p.bg, 4.5],
	['label "Claude · 10:47"', p.accent, 1, p.bg, 4.5],
	['code inside a note', p.ink, 1, p.code, 4.5],
	['"original", pressed', p.bg, 1, p.accent, 4.5],
	['labels inside an explainer (80 %)', p.ink, 0.8, p.bg, 4.5],
	['step counter of an explainer (75 %)', p.ink, 0.75, p.bg, 4.5],
	['muted: ×, BEFORE / AFTER, a caption\'s keys', t.ink2, 1, p.bg, 4.5],
	['rule, underline, tick on the page', p.accent, 1, page, 3],
	['rule against Claude\'s ground', p.accent, 1, p.bg, 3],
	['marker of the passage in focus (90 %)', p.mark, 0.9, page, 3],
];

// Part 1: the tone of a page, from the luminance of its ground.
console.log(['ground ', 'what'.padEnd(34), '  L   ', 'palette'].join('  '));
for (const [hex, what] of [['#ffffff', 'white paper'], ['#767676', 'mid grey, just above the limit'], ['#757575', 'mid grey, just below the limit'], ['#121212', 'the browser\'s dark canvas'], ['#111111', 'test/fixtures/dark.html']]) {
	const L = luminance(rgb(hex));
	console.log([hex, what.padEnd(34), L.toFixed(4), toneOf(L)].join('  '));
}
{	// one entry expanded: #111111
	const c = 0x11 / 255, lin = ((c + 0.055) / 1.055) ** 2.4;
	console.log(`\n#111111: c = 17/255 = ${c.toFixed(4)}; linear = ((c + 0.055)/1.055)^2.4 = ${lin.toFixed(5)}; L = (0.2126 + 0.7152 + 0.0722) x ${lin.toFixed(5)} = ${luminance(rgb('#111111')).toFixed(4)}`);
	const p = PALETTE.light, a = luminance(rgb(p.ink)), b = luminance(rgb(p.bg));
	console.log(`${p.ink} on ${p.bg}: L = ${a.toFixed(4)} and ${b.toFixed(4)}; ratio = (${b.toFixed(4)} + 0.05)/(${a.toFixed(4)} + 0.05) = ${((b + 0.05) / (a + 0.05)).toFixed(2)}\n`);
}

// Part 2: every pair.
let low = 0;
console.log(['tone ', 'pair'.padEnd(42), 'colours'.padEnd(20), 'ratio', 'needs'].join('  '));
for (const tone of ['light', 'dark']) {
	for (const [what, fg, a, bg, need] of pairs(PALETTE[tone], PAGE[tone], TOKENS.color[tone])) {
		const ratio = contrast(seen(fg, bg, a), rgb(bg));
		if (ratio < need) low++;
		console.log([tone.padEnd(5), what.padEnd(42), `${fg} on ${bg}`.padEnd(20), ratio.toFixed(2).padStart(5), `${need}${ratio < need ? '  TOO LOW' : ''}`].join('  '));
	}
}
process.exit(low ? 1 : 0);
