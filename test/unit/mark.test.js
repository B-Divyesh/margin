import test from 'node:test';
import assert from 'node:assert/strict';
import { PALETTE, rgba, luminance, contrast, over, toneOf, stamp, byline } from '../../web/lib/mark.js';

const near = (a, b, eps = 0.005) => assert.ok(Math.abs(a - b) <= eps, `${a} is not within ${eps} of ${b}`);

test('colours are read as a browser writes them', () => {
	assert.deepEqual(rgba('#fff'), [255, 255, 255, 1]);
	assert.deepEqual(rgba('#6d28a8'), [109, 40, 168, 1]);
	assert.deepEqual(rgba('rgb(17, 17, 17)'), [17, 17, 17, 1]);
	assert.deepEqual(rgba('rgba(0, 0, 0, 0)'), [0, 0, 0, 0]);
	assert.deepEqual(rgba('rgb(10 20 30 / 0.5)'), [10, 20, 30, 0.5]);
	assert.deepEqual(rgba('rgb(10 20 30 / 50%)'), [10, 20, 30, 0.5]);
	assert.deepEqual(rgba('color(srgb 1 0.5 0 / 0.25)'), [255, 127.5, 0, 0.25]);
	for (const bad of ['', 'transparent', 'red', 'color(display-p3 1 0 0)', 'rgb(1, 2)', null]) assert.equal(rgba(bad), null, String(bad));
});

test('luminance and contrast follow WCAG 2', () => {
	assert.equal(luminance([0, 0, 0]), 0);
	near(luminance([255, 255, 255]), 1, 1e-9);
	near(contrast([0, 0, 0], [255, 255, 255]), 21, 1e-9);
	near(contrast([255, 255, 255], [0, 0, 0]), 21, 1e-9);                     // the order does not matter
	near(contrast([118, 118, 118], [255, 255, 255]), 4.54);                  // #767676 on white, the textbook AA grey
	assert.deepEqual(over([0, 0, 0, 0.5], [255, 255, 255]), [127.5, 127.5, 127.5]);
	assert.deepEqual(over([10, 20, 30, 1], [255, 255, 255]), [10, 20, 30]);
});

test('the tone of a ground is the palette that reads better on it', () => {
	for (const [hex, tone] of [['#ffffff', 'light'], ['#f4ecd8', 'light'], ['#808080', 'light'], ['#767676', 'light'], ['#6b6b6b', 'dark'], ['#111111', 'dark'], ['#000000', 'dark'], ['#0b1e3a', 'dark']]) {
		assert.equal(toneOf(luminance(rgba(hex))), tone, hex);
	}
	// at the threshold white text and black text are equally strong
	const L = 0.18;
	near(1.05 / (L + 0.05), (L + 0.05) / 0.05, 0.05);
});

test('every text colour of the palette reaches 4.5:1 on the grounds it is used on', () => {
	for (const [tone, p] of Object.entries(PALETTE)) {
		const c = k => rgba(p[k]);
		for (const [fg, bg] of [['ink', 'bg'], ['accent', 'bg'], ['ink', 'code'], ['bg', 'accent']]) {
			const r = contrast(c(fg), c(bg));
			assert.ok(r >= 4.5, `${tone}: ${fg} on ${bg} is ${r.toFixed(2)}:1`);
		}
	}
	// the rule and the underline are not text: 3:1 against the page they stand on
	assert.ok(contrast(rgba(PALETTE.light.accent), [255, 255, 255]) >= 3);
	assert.ok(contrast(rgba(PALETTE.dark.accent), [17, 17, 17]) >= 3);
	assert.ok(contrast(rgba(PALETTE.light.mark), [255, 255, 255]) >= 3);
	assert.ok(contrast(rgba(PALETTE.dark.mark), [17, 17, 17]) >= 3);
});

test('an edit of today shows its time, an older one its date, one of another year the year too', () => {
	const now = new Date(2026, 11, 20, 15, 30).getTime();
	const today = stamp(new Date(2026, 11, 20, 10, 47).getTime(), now);
	assert.match(today, /^\d{1,2}[:.]47/, today);
	const yesterday = stamp(new Date(2026, 11, 19, 23, 59).getTime(), now);
	assert.match(yesterday, /19/); assert.doesNotMatch(yesterday, /59|2026/, yesterday);
	const old = stamp(new Date(2025, 2, 3, 8, 5).getTime(), now);
	assert.match(old, /2025/); assert.match(old, /3/); assert.doesNotMatch(old, /05/, old);
	// just after midnight an edit made just before it is already "of another day"
	assert.doesNotMatch(stamp(new Date(2026, 11, 19, 23, 59).getTime(), new Date(2026, 11, 20, 0, 1).getTime()), /:/);
});

test('the label names Claude, the kind of edit when it is not a plain answer, and the time', () => {
	const now = new Date(2026, 11, 20, 15, 30).getTime(), t = new Date(2026, 11, 20, 10, 47).getTime();
	assert.match(byline('note', t, now), /^Claude · \d{1,2}[:.]47/);
	assert.match(byline('rewrite', t, now), /^Claude rewrote · \d{1,2}[:.]47/);
	assert.match(byline('ask', t, now), /^Claude asks · /);
	for (const tag of ['draw', 'scene', 'run']) assert.match(byline(tag, t, now), /^Claude · /);
});
