/**
 * contrast.test.js - the shell's colours keep their contrast: 4.5:1 for text, 3:1 for the
 * outline of a control, in the light and the dark scheme (scripts/contrast.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
	const css = fs.readFileSync(new URL('../../web/tokens.css', import.meta.url), 'utf8').replace(/--ink2:light-dark\(#[0-9a-f]+,/, '--ink2:light-dark(#999999,');
	const low = check(css).filter(r => !r.ok).map(r => `${r.fg}/${r.bg}/${r.scheme}`);
	assert.deepEqual(low, ['ink2/chrome/light', 'ink2/raised/light', 'ink2/hover/light', 'ink2/canvas/light']);
});
