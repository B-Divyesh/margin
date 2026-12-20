import test from 'node:test';
import assert from 'node:assert/strict';
import { tokens, diff } from '../../web/lib/diff.js';

const marked = (text, keep) => { let i = 0; return text.replace(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu, t => (keep[i++] ? t : `[${t}]`)); };
const run = (x, y) => { const d = diff(tokens(x), tokens(y)); return [marked(x, d.a), marked(y, d.b), d.same]; };

test('tokens are words, numbers and single signs, in any alphabet', () => {
	assert.deepEqual(tokens('Cost is T^2 · β, größer'), ['Cost', 'is', 'T', '^', '2', '·', 'β', ',', 'größer']);
	assert.deepEqual(tokens('  '), []);
});
test('the words that changed are marked on both sides, the rest is kept', () => {
	assert.deepEqual(run('The cost grows with the length.', 'The cost doubles with the length.').slice(0, 2), ['The cost [grows] with the length.', 'The cost [doubles] with the length.']);
	assert.deepEqual(run('one two three', 'one two new three').slice(0, 2), ['one two three', 'one two [new] three']);
	assert.deepEqual(run('a b', 'a b'), ['a b', 'a b', 1]);
});
test('a short word kept between two changes is marked with them', () => {
	assert.deepEqual(run('we take red of big things here', 'we take blue of small things here').slice(0, 2), ['we take [red] [of] [big] things here', 'we take [blue] [of] [small] things here']);
});
test('nothing in common, an empty side, and a passage too long to search', () => {
	assert.equal(run('alpha beta', 'gamma delta')[2], 0);
	assert.deepEqual(diff([], ['x']), { a: [], b: [false], same: 0 });
	assert.equal(diff([], []).same, 1);
	const long = Array.from({ length: 3000 }, (_, i) => 'w' + i), t0 = performance.now();
	const d = diff(['start', ...long, 'end'], ['start', ...long.map(x => x + 'x'), 'end']);
	assert.ok(performance.now() - t0 < 500); assert.deepEqual([d.a[0], d.a[1], d.a.at(-1)], [true, false, true]);
});
