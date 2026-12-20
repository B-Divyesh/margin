/**
 * contrast.test.js - the shell's colours keep their contrast: 4.5:1 for text, 3:1 for the
 * outline of a control, in the light and the dark scheme (scripts/contrast.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { check, ratio, tokens } from '../../scripts/contrast.mjs';

test('the contrast ratio is the WCAG one', () => {
	assert.equal(ratio('#000000', '#ffffff'), 21);
	assert.equal(ratio('#ffffff', '#ffffff'), 1);
	assert.equal(ratio('#777777', '#ffffff').toFixed(2), '4.48');          // the well-known grey that just misses 4.5
	assert.deepEqual(tokens(':root{--a:light-dark(#fff,#1E1E1E);--b:red}'), { a: ['#ffffff', '#1e1e1e'] });
});

test('every pair of colours the shell uses meets its floor in both schemes', () => {
	const rows = check();
	assert.ok(rows.length >= 28);
	for (const r of rows) assert.ok(r.ok, `${r.fg} on ${r.bg}, ${r.scheme}: ${r.ratio.toFixed(2)} is below ${r.floor} (${r.use})`);
});

test('a colour that is too faint is reported', () => {
	const css = ':root{--bg:light-dark(#fff,#000);--panel:light-dark(#fff,#000);--ink:light-dark(#000,#fff);--press:light-dark(#eee,#333);--mute:light-dark(#999,#aaa);--accent:light-dark(#6d28a8,#c9a0f7);--accent-bg:light-dark(#f3eafb,#2a2036);--on-accent:light-dark(#fff,#1b1024);--ok:light-dark(#1d6b3a,#7fd49b);--warn:light-dark(#9a5b00,#f0b860);--bad:light-dark(#a3261e,#ff8a80);--edge:light-dark(#85857d,#767676)}';
	const low = check(css).filter(r => !r.ok).map(r => `${r.fg}/${r.bg}/${r.scheme}`);
	assert.deepEqual(low, ['mute/bg/light', 'mute/panel/light']);
});
