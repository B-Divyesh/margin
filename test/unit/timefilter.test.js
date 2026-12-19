import test from 'node:test';
import assert from 'node:assert/strict';
import { isHidden, nextChange, normalize, windowMs, UNIT_MS } from '../../web/lib/timefilter.js';

const NOW = 1_800_000_000_000;
const ago = ms => NOW - ms;

test('window lengths', () => {
	assert.equal(windowMs(30, 'min'), 1_800_000);
	assert.equal(windowMs(1, 'day'), 86_400_000);
	assert.equal(windowMs(1, 'week'), 7 * 86_400_000);
	assert.equal(windowMs(1, 'month'), 30.4375 * 86_400_000);
	assert.equal(windowMs(0, 'min'), 0); assert.equal(windowMs('x', 'min'), 0); assert.equal(windowMs(5, 'fortnight'), 0); assert.equal(windowMs(-3, 'hour'), 0);
});

test('all shows everything, none hides everything', () => {
	for (const age of [0, 1e3, 1e12]) {
		assert.equal(isHidden(ago(age), { mode: 'all', amount: 30, unit: 'min' }, NOW), false);
		assert.equal(isHidden(ago(age), { mode: 'none', amount: 30, unit: 'min' }, NOW), true);
	}
	assert.equal(isHidden(ago(5), null, NOW), false);
});

test('recent hides edits younger than the window, on every unit', () => {
	for (const unit of Object.keys(UNIT_MS)) {
		const f = { mode: 'recent', amount: 3, unit }, w = 3 * UNIT_MS[unit];
		assert.equal(isHidden(ago(w - 1), f, NOW), true, `${unit}: just inside`);
		assert.equal(isHidden(ago(w), f, NOW), false, `${unit}: exactly at the edge is shown`);
		assert.equal(isHidden(ago(w + 1), f, NOW), false, `${unit}: outside`);
		assert.equal(isHidden(ago(0), f, NOW), true);
	}
});

test('nextChange is the time until the youngest hidden edit ages out', () => {
	const f = { mode: 'recent', amount: 10, unit: 'min' };
	assert.equal(nextChange([ago(9 * 60e3), ago(4 * 60e3), ago(20 * 60e3)], f, NOW), 60e3);
	assert.equal(nextChange([ago(20 * 60e3)], f, NOW), null, 'nothing hidden, nothing to wait for');
	assert.equal(nextChange([ago(60e3)], { mode: 'all' }, NOW), null);
	assert.equal(nextChange([], f, NOW), null);
});

test('normalize repairs bad input', () => {
	assert.deepEqual(normalize({ mode: 'recent', amount: '45', unit: 'hour' }), { mode: 'recent', amount: 45, unit: 'hour' });
	assert.deepEqual(normalize({ mode: 'bogus', amount: -2, unit: 'eon' }), { mode: 'all', amount: 1, unit: 'min' });
	assert.deepEqual(normalize({ amount: 99999 }), { mode: 'all', amount: 999, unit: 'min' });
	assert.deepEqual(normalize(undefined), { mode: 'all', amount: 30, unit: 'min' });
	assert.deepEqual(normalize({ amount: 2.6 }), { mode: 'all', amount: 3, unit: 'min' });
});
