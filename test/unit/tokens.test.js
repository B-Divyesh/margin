/**
 * tokens.test.js - the design tokens are the one source of the interface's measures and colours:
 * the generated files match design/tokens.json, every colour pair of the tokens meets its
 * contrast floor in both schemes, and the shell's style sheets write no pixel value of their own.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { css, js, page, pairs } from '../../scripts/tokens.mjs';
import { TOKENS } from '../../web/lib/tokens.js';
import { PALETTE } from '../../web/lib/mark.js';

const read = f => fs.readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');

test('web/tokens.css, web/lib/tokens.js and src/page.css are what scripts/tokens.mjs writes from design/tokens.json', () => {
	assert.equal(read('web/tokens.css'), css(), 'run node scripts/tokens.mjs');
	assert.equal(read('web/lib/tokens.js'), js(), 'run node scripts/tokens.mjs');
	assert.equal(read('src/page.css'), page(), 'run node scripts/tokens.mjs');
	assert.match(read('src/store.rs'), /include_str!\("page\.css"\)/, 'the server sets Markdown and text pages with the generated sheet');
});

test('the page colours of a Markdown document are the shell\'s token colours', () => {
	const root = /:root\{([^}]*)\}/.exec(page())[1];
	for (const [v, t] of [['bg', 'canvas'], ['ink', 'ink'], ['mute', 'ink2'], ['rule', 'rule'], ['code', 'chrome'], ['link', 'link']])
		assert.ok(root.includes(`--${v}:light-dark(${TOKENS.color.light[t]},${TOKENS.color.dark[t]})`), `--${v} is ${t}`);
});

test('the line heights of a Markdown or text page are unitless, so an element set smaller keeps a line box of its own size', () => {
	const sheet = page();
	assert.doesNotMatch(sheet, /\d+px\/[\d.]+px/, 'a line height in px is inherited as it is: the label of an edit (.72em) would stand taller than its line');
	const body = /body\{[^}]*font:(\d+) (\d+)px\/([\d.]+) /.exec(sheet), plain = /body\.plain\{font:(\d+) (\d+)px\/([\d.]+) /.exec(sheet);
	for (const [m, k] of [[body, 'body'], [plain, 'pre']]) {
		const [, size, lh] = TOKENS.type[k];
		assert.ok(m, `${k} is set`);
		assert.equal(+m[2], size);
		assert.ok(Math.abs(m[2] * m[3] - lh) < 0.01, `${k}: ${m[2]} px x ${m[3]} is the ${lh} px line of the tokens`);
	}
});

test('every pair of token colours meets its floor in the light and the dark scheme', () => {
	const rows = pairs();
	assert.ok(rows.length >= 40);
	for (const [scheme, what, fg, bg, r, need] of rows) assert.ok(r >= need, `${scheme}: ${what}: ${fg} on ${bg} is ${r.toFixed(2)}, needs ${need}`);
});

test('the spacing is a 4 px scale and the controls sit on it', () => {
	for (const [k, v] of Object.entries(TOKENS.space)) assert.ok(v === 2 || v % 4 === 0, `space ${k} = ${v}`);
	for (const [k, v] of Object.entries(TOKENS.size)) assert.equal(v % 4, 0, `size ${k} = ${v}`);
	for (const [k, [, size, lh]] of Object.entries(TOKENS.type)) assert.equal(lh % 2, 0, `type ${k}: line height ${lh} for ${size} px`);
});

test('Claude\'s palette in the document is taken from the tokens', () => {
	for (const t of ['light', 'dark']) {
		assert.equal(PALETTE[t].accent, TOKENS.color[t].accent);
		assert.equal(PALETTE[t].bg, TOKENS.color[t].note);
		assert.equal(PALETTE[t].say, TOKENS.color[t]['accent-ink']);
	}
});

test('the bar, the ask line, menus, panels, cards, dialogs, explainers and the eye-tracking screens write no pixel value of their own', () => {
	const out = execFileSync(process.execPath, [new URL('../../scripts/pxcount.mjs', import.meta.url).pathname], { encoding: 'utf8' });
	for (const f of ['web/app.css', 'web/connections.css', 'web/doc.js', 'web/versions.js', 'web/draw.js', 'web/scene.js', 'web/gaze/screen.js', 'web/gaze/recui.js']) {
		const m = new RegExp(`^${f.replace('.', '\\.')}\\s+(\\d+) stray`, 'm').exec(out);
		assert.ok(m, `${f} is counted`);
		assert.equal(+m[1], 0, `${f}: run node scripts/pxcount.mjs -v`);
	}
});
