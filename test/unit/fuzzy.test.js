/** fuzzy.test.js - ranking of commands, headings and file names against typed letters. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { match, rank, common } from '../../web/lib/fuzzy.js';

test('letters must occur in order; case is ignored unless a capital is typed', () => {
	assert.ok(match('ws', 'Toggle workspace'));
	assert.equal(match('sw', 'ws'), null);
	assert.ok(match('readme', 'README.md'));
	assert.equal(match('README', 'readme.md'), null, 'a typed capital matches only a capital');
	assert.deepEqual(match('', 'anything'), { score: 0, at: [] });
	assert.deepEqual(match('ab', 'xxaxxb xab').at, [8, 9], 'the best stretch, not the first letters met');
});

test('word starts and runs of letters rank first', () => {
	const cmds = ['Hide Claude’s notes', 'Open a document', 'Toggle the workspace', 'Eye tracking', 'Read notes aloud', 'Go to a heading', 'Show keys', 'Settings'];
	const top = q => rank(q, cmds)[0]?.item;
	assert.equal(top('op'), 'Open a document');
	assert.equal(top('work'), 'Toggle the workspace');
	assert.equal(top('eye'), 'Eye tracking');
	assert.equal(top('gh'), 'Go to a heading', 'initials of words');
	assert.equal(top('set'), 'Settings');
	assert.equal(top('aloud'), 'Read notes aloud');
	assert.deepEqual(rank('zzz', cmds), []);
});

test('file names: a prefix beats a match in the middle; shorter beats longer', () => {
	const files = ['notes/old-index.html', 'index.html', 'src/reindex.rs', 'docs/index.html.bak'];
	assert.deepEqual(rank('index', files).map(r => r.item).slice(0, 2), ['index.html', 'docs/index.html.bak']);
	assert.equal(rank('idx', ['an_index_of_things', 'idx']).at(0).item, 'idx');
});

test('nothing typed: the given order is kept, and the limit holds', () => {
	const items = Array.from({ length: 80 }, (_, i) => 'item ' + i);
	const r = rank('', items, x => x, 10);
	assert.deepEqual(r.map(x => x.item), items.slice(0, 10));
});

test('Tab fills in what all candidates share', () => {
	assert.equal(common(['kernel-docs/', 'kernel-notes/']), 'kernel-');
	assert.equal(common(['docs']), 'docs');
	assert.equal(common(['a', 'b']), '');
	assert.equal(common([]), '');
});

test('speed: 4000 file names are ranked in a few milliseconds', () => {
	const files = Array.from({ length: 4000 }, (_, i) => `src/module_${i % 97}/file_${i}_handler.rs`);
	const t0 = performance.now(); let n = 0;
	for (const q of ['fh', 'mod12', 'handler', 'f399']) n += rank(q, files).length;
	const ms = (performance.now() - t0) / 4;
	console.log(`  ranking 4000 names: ${ms.toFixed(1)} ms per keystroke (mean of 4 queries)`);
	assert.ok(n > 0 && ms < 60);
});
