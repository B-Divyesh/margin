import test from 'node:test';
import assert from 'node:assert/strict';
import { place, overlap, freeMargin } from '../../web/lib/place.js';

const VP = { w: 1200, h: 800 };
const rect = (p, size) => ({ x: p.x, y: p.y, w: size.w, h: size.h });

test('overlap area', () => {
	assert.equal(overlap({ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 5, w: 10, h: 10 }), 25);
	assert.equal(overlap({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 }), 0);
	assert.equal(overlap({ x: 0, y: 0, w: 10, h: 10 }, { x: 2, y: 2, w: 3, h: 3 }), 9);
});

test('prefers the right of the target when there is room', () => {
	const target = { x: 300, y: 300, w: 200, h: 40 }, size = { w: 260, h: 80 };
	const p = place({ target, size, viewport: VP });
	assert.equal(p.side, 'right');
	assert.equal(p.x, 512); assert.equal(p.y, 280);
	assert.equal(overlap(rect(p, size), target), 0);
});

test('never covers the target and never leaves the viewport (2000 random cases)', () => {
	let seed = 7; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
	for (let i = 0; i < 2000; i++) {
		const size = { w: 120 + rnd() * 260, h: 40 + rnd() * 120 };
		const target = { w: 40 + rnd() * 500, h: 16 + rnd() * 120 }; target.x = rnd() * (VP.w - target.w); target.y = rnd() * (VP.h - target.h);
		const avoid = [{ x: 0, y: rnd() * 700, w: VP.w, h: 140, weight: 3 }];
		const p = place({ target, size, viewport: VP, avoid });
		const r = rect(p, size);
		assert.ok(r.x >= 8 - 1e-9 && r.y >= 8 - 1e-9 && r.x + r.w <= VP.w - 8 + 1e-9 && r.y + r.h <= VP.h - 8 + 1e-9, `inside viewport: ${JSON.stringify(r)}`);
		// with a full-width band to avoid there is always a side that keeps clear of the target unless the target fills the screen
		const fits = target.h + size.h + 12 + 16 <= VP.h || target.w + size.w + 12 + 16 <= VP.w;
		if (fits) assert.equal(overlap(r, target), 0, `case ${i}: ${JSON.stringify({ target, size, p })}`);
	}
});

test('moves away from the region the reader is looking at', () => {
	const target = { x: 300, y: 380, w: 300, h: 30 }, size = { w: 280, h: 100 };
	const free = place({ target, size, viewport: VP });
	assert.equal(free.side, 'right');
	// the reader's gaze band covers the right-hand position: the callout goes below or above instead
	const gaze = { x: 0, y: 330, w: VP.w, h: 140, weight: 3 };
	const p = place({ target, size, viewport: VP, avoid: [gaze] });
	assert.ok(p.side === 'below' || p.side === 'above', p.side);
	assert.equal(overlap(rect(p, size), gaze), size.w * Math.max(0, Math.min(p.y + size.h, 470) - Math.max(p.y, 330)));
	assert.ok(overlap(rect(p, size), gaze) < overlap(rect(free, size), gaze));
});

test('at the right edge it flips to another side', () => {
	const target = { x: 1000, y: 300, w: 190, h: 40 }, size = { w: 260, h: 80 };
	const p = place({ target, size, viewport: VP });
	assert.notEqual(p.side, 'right');
	assert.equal(overlap(rect(p, size), target), 0);
});

test('freeMargin finds the wider empty strip beside the text column', () => {
	assert.deepEqual(freeMargin({ w: 1400, h: 800 }, { x: 250, w: 700 }), { x: 950, w: 450, side: 'right' });
	assert.deepEqual(freeMargin({ w: 1400, h: 800 }, { x: 600, w: 700 }), { x: 0, w: 600, side: 'left' });
	assert.equal(freeMargin({ w: 900, h: 800 }, { x: 100, w: 700 }), null);
});
