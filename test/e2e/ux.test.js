/**
 * ux.test.js - the interface around the document: the bar, the ask line, the keys, the
 * palette, the start screen, the layout at the sizes a tiling window manager gives, and the
 * reading position.
 *
 * Every step is a real gesture: the mouse clicks at screen coordinates, keys are pressed one
 * at a time, the window is resized to the sizes measured on the reader's screen
 * (1900x1020 full, 944x1020 half, 944x504 quarter, 624x1020 third). The server's home
 * directory is a temporary one, so "~" in a typed path is known.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, startBrowser, startMistral, Reader, FIXTURES, ROOT, sleep } from './harness.js';
import { line } from '../../scripts/keys.mjs';
import { toneMp3, speechWav } from './fixtures.js';

let server, browser, r, home, SAMPLE;
const P = 'main p[data-mg]';
const TILES = [[1900, 1020], [944, 1020], [944, 504], [624, 1020]];
const DEEP = 'notes/deep/deeper/deepest-directory-name/another-long-directory-name-for-the-test';
const text = (sel, page = r.page) => page.$eval(sel, e => e.textContent);
const focusId = (page = r.page) => page.evaluate(() => (document.activeElement?.id || document.activeElement?.tagName));
const inDoc = () => r.ev(() => document.activeElement === document.getElementById('doc'));
const size = async (w, h, page = r.page) => { await page.setViewport({ width: w, height: h }); await page.evaluate(() => new Promise(f => requestAnimationFrame(() => requestAnimationFrame(f)))); await sleep(120); };
const chord = async (mods, key, page = r.page) => { for (const m of mods) await page.keyboard.down(m); await page.keyboard.press(key); for (const m of [...mods].reverse()) await page.keyboard.up(m); };
const scrollY = () => r.doc(() => window.scrollY);
/** soon() - wait, at most @ms, until @fn gives something true: for what glides into place (a scroll, the mark at the passage). */
const soon = async (fn, ms = 1500) => { for (const t0 = Date.now(); ;) { const v = await fn(); if (v || Date.now() - t0 > ms) return v; await sleep(30); } };
const forbidden = [];
/**
 * errors() - what went wrong in the page. Left out: the browser's own console line for a
 * refusal the test asked for (status 415), and for the Workspace asking for the scratch file
 * of the document read before (status 403 on /work/file; the Workspace's affair, reported).
 */
const errors = () => r.errors.filter(e => !/Failed to load resource: the server responded with a status of 415/.test(e) && !(/status of 403/.test(e) && forbidden.length && forbidden.every(p => /\/work\/file\?/.test(p))));
/** measureBar() - what a person sees of the bar: its height, the controls on it, and whether anything is cut off or scrolls sideways. */
const measureBar = (page = r.page) => page.evaluate(() => {
	const b = document.getElementById('bar'), br = b.getBoundingClientRect();
	const shown = [...b.querySelectorAll('button, #doc-title, #edit-count, #edits-label, #recent-n, #recent-unit')].filter(e => e.getClientRects().length && !e.closest('[popover]'));
	const mid = e => { const q = e.getBoundingClientRect(); return q.top + q.height / 2; };
	return {
		height: br.height,
		rows: new Set(shown.map(e => Math.round(mid(e) / 6))).size,
		cut: shown.filter(e => { const q = e.getBoundingClientRect(); return q.right > br.right + 0.5 || q.left < br.left - 0.5 || (e.id !== 'doc-title' && !(e.id === 'eyes' && b.classList.contains('sq2')) && e.scrollWidth > e.clientWidth + 1); }).map(e => e.id || e.textContent.trim()),
		// in the tightest forms the Eyes button shows its first word only: exactly four characters wide
		eyesChars: (() => { const e = document.getElementById('eyes'), cs = getComputedStyle(e), c = document.createElement('canvas').getContext('2d'); c.font = cs.font; return +((e.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) / c.measureText('0').width).toFixed(1); })(),
		squeezed: b.classList.contains('sq2'),
		// a button with neither words nor an icon left (an icon-only button whose icon a squeezed bar hid)
		blank: shown.filter(e => { if (e.tagName !== 'BUTTON' || e.innerText.trim() || e.querySelector('svg')?.getClientRects().length) return false; const s = getComputedStyle(e, '::before'); return s.content === 'none' || s.display === 'none' || !(parseFloat(s.width) > 0); }).map(e => e.id || e.className),
		sideways: document.documentElement.scrollWidth - innerWidth,
		names: shown.map(e => e.id || e.textContent.trim()),
		wide: b.classList.contains('wide'),
		title: document.getElementById('doc-title').getBoundingClientRect().width,
		font: Math.min(...shown.map(e => parseFloat(getComputedStyle(e).fontSize))),
	};
});

before(async () => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-ux-'));
	for (const d of [DEEP, 'Notes Archive', 'nothing-here', '.config']) fs.mkdirSync(path.join(home, d), { recursive: true });
	SAMPLE = path.join(home, 'notes/sample.html');
	fs.copyFileSync(path.join(FIXTURES, 'sample.html'), SAMPLE);
	fs.copyFileSync(path.join(FIXTURES, 'lesson.md'), path.join(home, 'notes/lesson.md'));
	fs.copyFileSync(path.join(FIXTURES, 'lesson.md'), path.join(home, DEEP, 'essay.md'));
	fs.copyFileSync(path.join(FIXTURES, 'lesson.md'), path.join(home, 'Notes Archive/old one.md'));
	fs.writeFileSync(path.join(home, 'notes/plain.txt'), 'first line\n    indented four\n\tone tab\n\nsecond paragraph, line one\nline two\n');
	fs.writeFileSync(path.join(home, 'notes/main.py'), 'def total(items):\n    return sum(i.price for i in items)\n\n\nprint(total([]))\n');
	fs.writeFileSync(path.join(home, 'notes/paper.pdf'), Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64, 0xd0)]));
	fs.writeFileSync(path.join(home, 'notes/latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x63, 0x72, 0xe8, 0x6d, 0x65, 0x0a]));
	fs.writeFileSync(path.join(home, '.hidden.md'), '# hidden\n');
	server = await startServer({ env: { HOME: home } });
	browser = await startBrowser();
	r = await Reader.open(browser, server, SAMPLE);
	r.page.on('response', res => { if (res.status() === 403) forbidden.push(new URL(res.url()).pathname + new URL(res.url()).search.replace(/[?&]t=[^&]+/, '')); });
	await r.ev(() => window.__margin.statusReady);
});
after(async () => { await browser?.close(); await server?.stop(); fs.rmSync(home, { recursive: true, force: true }); });

// ------------------------------------------------------------------------------------ the bar

test('the bar is one row at every tile size: nothing wraps, nothing is cut off, nothing scrolls sideways', async () => {
	assert.equal(await r.page.title(), 'Sample: a small network · Margin');
	await size(1900, 1020);
	const one = (await measureBar()).height;
	assert.ok(one >= 28 && one <= 40, `one row is ${one} px high`);
	// The fullest bar there is: eye tracking on and paused (its button reads "Eyes: paused" and Calibrate shows), edits hidden.
	// The camera is not used here, so the two things eye tracking does to the bar are done by hand.
	await r.ev(() => { document.getElementById('eyes').textContent = 'Eyes: paused'; document.getElementById('eyes-cal').hidden = false; });
	await r.ask('explain this');
	for (const state of ['all', 'none']) {
		await size(1900, 1020);
		await r.page.click(`#edits-group [data-mode="${state}"]`);
		for (const [w, h] of [...TILES, [1100, 800], [760, 600], [680, 800], [640, 800], [600, 800]]) {
			await size(w, h);
			const m = await measureBar(), at = `${w}x${h}, edits ${state}`;
			assert.equal(m.height, one, `${at}: the bar is as high as one row`);
			assert.equal(m.rows, 1, `${at}: every control is on the same line`);
			assert.deepEqual(m.cut, [], `${at}: no control is cut off`);
			assert.deepEqual(m.blank, [], `${at}: every button shows words or an icon`);
			assert.ok(m.sideways <= 0, `${at}: the page does not scroll sideways (${m.sideways} px)`);
			assert.ok(m.font >= 13, `${at}: bar text is at least 13 px (${m.font})`);
			if (m.squeezed) assert.equal(m.eyesChars, 4, `${at}: the Eyes button shows the word "Eyes" and no part of a letter more`);
			for (const id of ['home', 'audio', 'eyes', 'eyes-cal', 'settings', 'side-toggle']) assert.ok(m.names.includes(id), `${at}: ${id} is on the bar`);
			assert.ok(m.names.includes('edits-btn') || m.names.includes('Hide all'), `${at}: the edits control is on the bar`);
			if (w >= 760) assert.ok(m.title >= 45, `${at}: the title keeps at least six characters (${m.title} px)`);
			assert.equal(m.names.at(-1), 'side-toggle', `${at}: Workspace is the last control`);
		}
	}
	await r.ev(() => { document.getElementById('eyes').textContent = 'Eyes'; document.getElementById('eyes-cal').hidden = true; });
	await size(1280, 800);
	await r.page.click('#edits-group [data-mode="all"]');
	assert.deepEqual(errors(), []);
});

test('wide: the three choices for Claude\'s edits read as one sentence; arrow keys move; the count says what is hidden', async () => {
	await size(1280, 800);
	const m = await measureBar();
	assert.equal(m.wide, true);
	const sentence = await r.ev(() => [...document.querySelectorAll('#edits-label, #edits-group .seg [role=radio], #recent-n, #recent-unit')].map(e => (e.matches('input') ? e.value : e.matches('select') ? e.selectedOptions[0].textContent : e.textContent.trim())));
	assert.deepEqual(sentence, ['Edits', 'Show all', 'Hide last', '30', 'min', 'Hide all']);
	// the number and the unit sit inside the middle choice
	const inside = await r.ev(() => { const mid = document.querySelector('.seg-mid').getBoundingClientRect(), n = document.getElementById('recent-n').getBoundingClientRect(), u = document.getElementById('recent-unit').getBoundingClientRect(); return n.left >= mid.left && u.right <= mid.right + 0.5; });
	assert.ok(inside);
	assert.equal(await text('#edit-count'), '1 edit');
	assert.equal(await r.page.$eval('#edit-count', e => e.getAttribute('aria-live')), 'polite');
	// one tab stop; the arrows move and choose
	assert.deepEqual(await r.ev(() => [...document.querySelectorAll('#edits-group [role=radio]')].map(b => b.tabIndex)), [0, -1, -1]);
	await r.page.focus('#edits-group [role=radio][aria-checked="true"]');
	await r.page.keyboard.press('ArrowRight');
	assert.equal(await r.ev(() => document.activeElement.dataset.mode), 'recent');
	assert.equal(await r.ev(() => document.getElementById('edits-group').dataset.mode), 'recent');
	assert.equal(await text('#edit-count'), 'all 1 hidden', 'the one edit was made a moment ago');
	assert.equal((await r.edits())[0].shown, false);
	await r.page.keyboard.press('ArrowRight');
	assert.equal(await r.ev(() => document.activeElement.dataset.mode), 'none');
	await r.page.keyboard.press('ArrowRight');
	assert.equal(await r.ev(() => document.activeElement.dataset.mode), 'all', 'the arrows go round');
	assert.equal(await text('#edit-count'), '1 edit');
	await r.page.keyboard.press('ArrowLeft');
	assert.equal(await r.ev(() => document.activeElement.dataset.mode), 'none');
	assert.equal(await text('#edit-count'), 'all 1 hidden');
	// typing the number chooses the middle choice
	await r.page.click('#recent-n');
	await r.page.keyboard.type('45');
	assert.equal(await r.ev(() => document.getElementById('edits-group').dataset.mode), 'recent');
	assert.equal(await r.ev(() => window.__margin.filter.amount), 45);
	await r.page.keyboard.press('Escape');
	assert.equal(await inDoc(), true, 'Esc leaves the number box for the document');
	await r.page.click('#edits-group [data-mode="all"]');
});

test('narrower: one button states the state and opens a popover with the same choices; Esc closes it', async () => {
	await size(944, 1020);
	assert.equal((await measureBar()).wide, false);
	assert.equal(await text('#edits-btn .f-long'), 'Edits: shown 1');
	assert.equal(await r.page.$eval('#edits-pop', e => e.matches(':popover-open')), false);
	await r.page.click('#edits-btn');
	await r.page.waitForFunction(() => document.getElementById('edits-pop').matches(':popover-open') && document.activeElement.closest('#edits-pop'));
	const pop = await r.ev(() => { const p = document.getElementById('edits-pop').getBoundingClientRect(), b = document.getElementById('edits-btn').getBoundingClientRect(); return { below: p.top >= b.bottom, inside: p.left >= 0 && p.right <= innerWidth, modal: !!document.querySelector('dialog[open]'), expanded: document.getElementById('edits-btn').getAttribute('aria-expanded'), focus: document.activeElement.dataset.mode, choices: [...document.querySelectorAll('#edits-pop [role=radio]')].filter(e => e.getClientRects().length).map(e => e.textContent.trim()), number: document.getElementById('recent-n').getClientRects().length, unit: document.getElementById('recent-unit').getClientRects().length }; });
	assert.deepEqual(pop, { below: true, inside: true, modal: false, expanded: 'true', focus: 'all', choices: ['Show all', 'Hide last', 'Hide all'], number: 1, unit: 1 });
	await r.page.keyboard.press('ArrowDown'); await r.page.keyboard.press('ArrowDown');
	assert.equal(await text('#edits-btn .f-long'), 'Edits: hidden');
	assert.equal((await r.edits())[0].shown, false);
	await r.page.keyboard.press('Escape');
	await r.page.waitForFunction(() => !document.getElementById('edits-pop').matches(':popover-open'));
	assert.equal(await r.page.$eval('#edits-btn', e => e.getAttribute('aria-expanded')), 'false');
	assert.equal(await inDoc(), true, 'the keys are back in the document');
	// with the pointer: "Hide last" puts the caret in the number, another choice closes the popover
	await r.page.click('#edits-btn');
	await r.page.waitForFunction(() => document.getElementById('edits-pop').matches(':popover-open'));
	await r.page.click('#edits-pop [data-mode="recent"]');
	assert.equal(await focusId(), 'recent-n');
	await r.page.keyboard.type('2');
	await r.page.keyboard.press('h');
	assert.deepEqual(await r.ev(() => ({ ...window.__margin.filter })), { mode: 'recent', amount: 2, unit: 'hour' });
	assert.equal(await text('#edits-btn .f-long'), 'Edits: 0 of 1');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('edits-pop').matches(':popover-open'));
	await r.page.click('#edits-btn');
	await r.page.waitForFunction(() => document.getElementById('edits-pop').matches(':popover-open'));
	await r.page.click('#edits-pop [data-mode="all"]');
	await r.page.waitForFunction(() => !document.getElementById('edits-pop').matches(':popover-open'));
	assert.equal(await text('#edits-btn .f-long'), 'Edits: shown 1');
	// under 760 px the kind chip is not shown
	await r.ev(() => { const c = document.getElementById('ws-chip'); c.dataset.was = c.hidden; c.hidden = false; c.textContent ||= 'document'; });
	assert.equal(await r.page.$eval('#ws-chip', e => e.getClientRects().length), 1);
	await size(700, 800);
	assert.equal(await r.page.$eval('#ws-chip', e => e.getClientRects().length), 0);
	await r.ev(() => { const c = document.getElementById('ws-chip'); c.hidden = c.dataset.was === 'true'; });
	await size(1280, 800);
});

test('every control says its key in its tooltip; a pressed toggle is ink on a neutral ground', async () => {
	const tips = await r.ev(() => Object.fromEntries(['home', 'audio', 'eyes', 'eyes-cal', 'settings', 'side-toggle', 'ask-input', 'ask-send', 'ask-deep', 'ask-stop', 'edits-btn'].map(id => [id, document.getElementById(id).title]).concat([...document.querySelectorAll('#edits-group [role=radio]')].map(b => [b.dataset.mode, b.title]))));
	const key = t => /\(([^()]+)\)$/.exec(t)?.[1];
	assert.deepEqual(Object.fromEntries(Object.entries(tips).map(([k, t]) => [k, key(t)])), { home: 'o', audio: 'a', eyes: 'e', 'eyes-cal': 'c', settings: ',', 'side-toggle': 'w', 'ask-input': '/', 'ask-send': 'Enter', 'ask-deep': 'Shift+Enter', 'ask-stop': 'Esc', 'edits-btn': 'h hides all, l hides the last …', all: undefined, recent: 'l', none: 'h' });
	// the keys in the tooltips are the keys of the table
	const table = await r.ev(() => window.__margin.keys.table.filter(k => k.at).map(k => [k.keys[0], k.at]));
	assert.ok(table.length >= 12);
	// a tooltip another module rewrites keeps its key
	await r.ev(() => { document.getElementById('eyes').title = 'Eye tracking needs its model files.'; });
	await sleep(50);
	assert.equal(await r.page.$eval('#eyes', e => e.title), 'Eye tracking needs its model files. (e)');
	// pressed: not the accent colour, which is kept for Claude's writing, the focus marker and Ask
	await r.page.click('#side-toggle');
	const look = await r.ev(() => { const cs = e => getComputedStyle(document.querySelector(e)); const on = cs('#side-toggle'), off = cs('#audio'), ask = cs('#ask-send'); return { on: on.backgroundColor, off: off.backgroundColor, ask: ask.backgroundColor, color: on.color, offColor: off.color, pressed: document.getElementById('side-toggle').getAttribute('aria-pressed') }; });
	assert.equal(look.pressed, 'true');
	assert.notEqual(look.on, look.off, 'a pressed toggle looks pressed');
	assert.notEqual(look.on, look.ask, 'and is not the accent of the one primary action');
	const [cr, cg, cb] = look.on.match(/[\d.]+/g).map(Number);
	assert.ok(Math.max(cr, cg, cb) - Math.min(cr, cg, cb) < 16, `the pressed ground is neutral: ${look.on}`);
	assert.notEqual(look.color, look.offColor, 'and its label is in the full ink');
	await r.page.click('#side-toggle');
});

test('a button clicked with the pointer does not keep the keyboard: the next Space pages the document', async () => {
	await r.doc(() => window.scrollTo(0, 0));
	await r.page.click('#side-toggle');
	assert.equal(await r.page.$eval('#side-toggle', e => e.getAttribute('aria-pressed')), 'true');
	assert.equal(await inDoc(), true);
	await r.page.keyboard.press('Space');
	await r.settle();
	assert.equal(await r.page.$eval('#side-toggle', e => e.getAttribute('aria-pressed')), 'true', 'Space did not press the button again');
	assert.ok(await scrollY() > 300, 'Space paged the document');
	await r.page.click('#side-toggle');
	assert.equal(await r.page.$eval('#side-toggle', e => e.getAttribute('aria-pressed')), 'false');
	// a button reached with Tab keeps the keyboard, and Space presses it
	await r.page.focus('#audio');
	const y = await scrollY();
	await r.page.keyboard.press('Space');
	await sleep(150);
	assert.equal(await scrollY(), y, 'Space on a focused button does not page');
	assert.equal(await focusId(), 'audio');
	await r.page.keyboard.press('Escape');
	assert.equal(await inDoc(), true, 'Esc gives the keys back to the document');
	await r.doc(() => window.scrollTo(0, 0));
});

// ------------------------------------------------------------------------------- the ask line

test('the ask line is a docked row under the document: it covers no text, and stays one row at every tile size', async () => {
	for (const [w, h] of TILES) {
		await size(w, h);
		const m = await r.ev(() => {
			const q = id => document.getElementById(id).getBoundingClientRect().toJSON(), cs = getComputedStyle(document.getElementById('askbar'));
			const row = [...document.querySelectorAll('#ask-row > *, #ask-extras .ask-x')].filter(e => e.getClientRects().length);          // the chips of other modules are in the row too
			const c = document.createElement('canvas').getContext('2d'); c.font = getComputedStyle(document.getElementById('ask-input')).font;
			return { doc: q('doc'), ask: q('askbar'), pane: q('doc-pane'), position: cs.position, shadow: cs.boxShadow, rule: cs.borderTopWidth, mids: new Set(row.map(e => Math.round((e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2) / 6))).size,
				inputCh: q('ask-input').width / c.measureText('0').width, font: Math.min(...row.map(e => parseFloat(getComputedStyle(e).fontSize))), face: getComputedStyle(document.getElementById('ask-input')).fontFamily === getComputedStyle(document.getElementById('bar')).fontFamily,
				right: Math.max(...row.map(e => e.getBoundingClientRect().right)), sideways: document.documentElement.scrollWidth - innerWidth };
		});
		const at = `${w}x${h}`;
		assert.ok(Math.abs(m.doc.bottom - m.ask.top) < 1, `${at}: the document ends where the ask line begins (${m.doc.bottom} / ${m.ask.top})`);
		assert.ok(Math.abs(m.ask.bottom - m.pane.bottom) < 1, `${at}: the ask line is the bottom of the document pane`);
		assert.ok(Math.abs(m.ask.width - m.pane.width) < 1, `${at}: it is as wide as the pane`);
		assert.equal(m.position, 'static', `${at}: it does not float`);
		assert.equal(m.shadow, 'none'); assert.equal(m.rule, '1px');
		assert.equal(m.mids, 1, `${at}: one row`);
		assert.ok(m.ask.height <= 50, `${at}: ${m.ask.height} px high`);
		assert.ok(m.inputCh >= 12, `${at}: the box holds at least 12 characters (${m.inputCh.toFixed(1)})`);
		assert.ok(m.font >= 13 && m.face, `${at}: same face as the bar, at least 13 px`);
		assert.ok(m.right <= m.pane.right + 0.5 && m.sideways <= 0, `${at}: nothing is cut off`);
	}
	await size(1280, 800);
	// the last line of the document can be read: scrolled to the end, it is above the ask line
	await r.doc(() => window.scrollTo(0, document.documentElement.scrollHeight));
	await r.settle();
	const last = await r.doc(() => { const all = [...document.querySelectorAll('[data-mg]')]; return all.at(-1).getBoundingClientRect().bottom <= innerHeight; });
	assert.ok(last, 'the last passage is inside the frame, which ends above the ask line');
	await r.doc(() => window.scrollTo(0, 0));
	assert.equal(await r.page.$eval('#ask-input', e => e.placeholder), 'Ask about this passage', 'no speech key: talking is not offered');
	// the place where other modules say what else goes with a question: between the focus chip and the box, and only chips in it
	assert.deepEqual(await r.page.$eval('#ask-extras', e => [e.parentElement.id, e.previousElementSibling.id, e.nextElementSibling.id, [...e.children].every(c => c.matches('.ask-x'))]), ['ask-row', 'focus-chip', 'ask-input', true]);
});

test('Enter asks and gives the keys back to the document; Up brings earlier questions back; the status is in the same row', async () => {
	await r.click(P, 3);
	await r.page.keyboard.press('/');
	assert.equal(await focusId(), 'ask-input');
	await r.page.keyboard.type('what does this slow sentence say');
	const before = await r.turnsDone();
	await r.page.keyboard.press('Enter');
	assert.equal(await inDoc(), true, 'after Enter the keys are in the document again');
	await r.page.waitForFunction(() => !document.getElementById('ask-status').hidden);
	const st = await r.ev(() => { const s = document.getElementById('ask-status'), row = document.getElementById('ask-row').getBoundingClientRect(), q = s.getBoundingClientRect(); return { inRow: s.parentElement.id === 'ask-row' && q.top >= row.top && q.bottom <= row.bottom, role: s.getAttribute('role'), stop: !document.getElementById('ask-stop').hidden, send: document.getElementById('ask-send').getClientRects().length }; });
	assert.deepEqual(st, { inRow: true, role: 'status', stop: true, send: 0 }, 'while Claude answers: the status and Stop, in the row');
	// Esc in the box only leaves the box; the next Esc stops the answer
	await r.page.keyboard.press('/');
	assert.equal(await focusId(), 'ask-input');
	await r.page.keyboard.press('Escape');
	assert.equal(await inDoc(), true);
	assert.equal(await r.page.$eval('#ask-stop', e => e.hidden), false, 'the answer goes on');
	await r.page.keyboard.press('Escape');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, {}, before);
	assert.equal(await r.page.$eval('#ask-stop', e => e.hidden), true, 'the second Esc stopped it');
	// history
	await r.ask('second question about the same passage');
	await r.page.keyboard.press('/');
	await r.page.keyboard.press('ArrowUp');
	assert.equal(await r.page.$eval('#ask-input', e => e.value), 'second question about the same passage');
	await r.page.keyboard.press('ArrowUp');
	assert.equal(await r.page.$eval('#ask-input', e => e.value), 'what does this slow sentence say');
	await r.page.keyboard.press('ArrowDown'); await r.page.keyboard.press('ArrowDown');
	assert.equal(await r.page.$eval('#ask-input', e => e.value), '', 'Down past the newest is the empty box again');
	await r.page.keyboard.type('typed text');
	await r.page.keyboard.press('ArrowUp');
	assert.equal(await r.page.$eval('#ask-input', e => e.value), 'typed text', 'what was typed is never replaced');
	await chord(['Control'], 'u');
	await chord(['Control'], 'p');
	assert.equal(await r.page.$eval('#ask-input', e => e.value), 'second question about the same passage', 'Ctrl+P is Up');
	await chord(['Control'], 'u');
	await r.page.keyboard.press('Escape');
	assert.equal(await inDoc(), true);
});

test('the editing keys of a shell work in the ask box; Ctrl+W deletes a word and the window stays', async () => {
	await r.ev(() => { window.__w = []; window.addEventListener('keydown', e => { if (e.ctrlKey && e.key === 'w') window.__w.push(e.defaultPrevented); }, true); });
	const val = () => r.page.$eval('#ask-input', e => e.value), at = () => r.page.$eval('#ask-input', e => e.selectionStart);
	await r.page.keyboard.press('/');
	await r.page.keyboard.type('alpha beta ~/notes/gamma delta');
	await chord(['Control'], 'w');
	assert.equal(await val(), 'alpha beta ~/notes/gamma ');
	await chord(['Control'], 'w');
	assert.equal(await val(), 'alpha beta ~/notes/', 'a slash ends a word, as in a shell');
	assert.deepEqual(await r.ev(() => window.__w), [true, true], 'the browser never saw Ctrl+W as "close the window"');
	assert.equal(await r.ev(() => document.documentElement.dataset.ready), '1', 'the page is still there');
	await chord(['Control'], 'a');
	assert.equal(await at(), 0);
	await r.page.keyboard.type('X');
	await chord(['Control'], 'e');
	assert.equal(await at(), 'Xalpha beta ~/notes/'.length);
	await chord(['Alt'], 'b'); await chord(['Alt'], 'b');
	assert.equal(await at(), 'Xalpha '.length, 'Alt+B goes back a word: over "notes", then over "beta"');
	await chord(['Alt'], 'f');
	assert.equal(await at(), 'Xalpha beta'.length, 'Alt+F goes on a word');
	await chord(['Control'], 'b'); await chord(['Control'], 'f'); await chord(['Control'], 'f');
	await chord(['Control'], 'k');
	assert.equal(await val(), 'Xalpha beta ~/notes'.slice(0, await at()));
	await chord(['Control'], 'u');
	assert.equal(await val(), '');
	await chord(['Control'], 'z');
	assert.equal(await val(), 'Xalpha beta ', 'the box\'s own undo takes a deletion back');
	await chord(['Control'], 'e'); await chord(['Control'], 'u');
	await r.page.keyboard.type('so ');
	await chord(['Control'], 'y');
	assert.equal(await val(), 'so Xalpha beta ', 'Ctrl+Y puts back what Ctrl+U took');
	await chord(['Control'], 'u');
	await r.page.keyboard.press('Escape');
	// in the number box of the edits control Ctrl+W must not close the window either
	await r.page.click('#recent-n');
	await chord(['Control'], 'w');
	assert.equal((await r.ev(() => window.__w)).at(-1), true);
	await r.page.keyboard.press('Escape');
	await r.page.click('#edits-group [data-mode="all"]');
	assert.deepEqual(errors(), []);
});

// ------------------------------------------------------------------------------------- keys

test('"?" lists the keys in two columns from the key table; any key closes the list and does nothing else', async () => {
	await r.click(P, 3);
	const n = (await r.edits()).length;
	await r.page.keyboard.press('?');
	await r.page.waitForSelector('#keys-sheet');
	const sheet = await r.ev(() => { const s = document.getElementById('keys-sheet'), dl = s.querySelector('dl'); return { role: s.getAttribute('role'), name: s.getAttribute('aria-label'), columns: getComputedStyle(dl).columnCount, keys: [...dl.querySelectorAll('dt')].map(e => e.textContent), fits: s.getBoundingClientRect().bottom <= innerHeight && s.getBoundingClientRect().right <= innerWidth, modal: !!document.querySelector('dialog[open]') }; });
	assert.equal(sheet.role, 'dialog'); assert.equal(sheet.name, 'Keys'); assert.equal(sheet.columns, '2'); assert.equal(sheet.modal, false); assert.ok(sheet.fits, 'the whole list is on screen');
	const table = await r.ev(() => window.__margin.keys.table.map(k => k.shown || k.keys.join(', ')));
	assert.deepEqual(sheet.keys, table, 'the list is the key table');
	for (const k of ['/', 'j', 'k', 'n', 'N', 'x', 'u', 'h', 'l', 'g', 'o', ':, Ctrl+K', 'w', '[', ']', 'a', 'e', 'c', ',', '?', 'Alt+Right', 'Alt+Left', 'Alt+Shift+Left', 'Alt+Shift+Right', 'hold Space', 'Space, PageDown', 'Shift+Space, PageUp, b', 'Esc']) assert.ok(sheet.keys.includes(k), `the list has ${k}`);
	assert.ok(!table.some(k => /Super|Meta|Win/.test(k)), 'no key uses the logo key: the window manager owns it');
	// the table in the README is this list (node scripts/keys.mjs prints it)
	const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
	const listed = await r.ev(() => [...document.querySelectorAll('#keys-sheet dl > div')].map(d => [d.querySelector('dt').textContent, d.querySelector('dd').textContent]));
	for (const row of listed) assert.ok(readme.includes(line(row) + '\n'), `the README has the row ${line(row)}`);
	await r.page.keyboard.press('x');                         // x removes an edit when the list is not open
	assert.equal(await r.page.$('#keys-sheet'), null, 'any key closes it');
	assert.equal((await r.edits()).length, n, 'and the key did nothing else');
	assert.equal(await inDoc(), true);
	await r.page.keyboard.press('?');
	await r.page.waitForSelector('#keys-sheet');
	await r.page.mouse.click(40, 300);
	assert.equal(await r.page.$('#keys-sheet'), null, 'a click closes it too');
	await size(624, 1020);
	await r.click(P, 3);
	await r.page.keyboard.press('?');
	await r.page.waitForSelector('#keys-sheet');
	assert.equal(await r.page.$eval('#keys-sheet dl', e => getComputedStyle(e).columnCount), '1', 'one column in a third-width tile');
	assert.ok(await r.page.$eval('#keys-sheet', e => e.getBoundingClientRect().right <= innerWidth && e.scrollWidth <= e.clientWidth));
	await r.page.keyboard.press('Escape');
	assert.equal(await r.page.$('#keys-sheet'), null);
	await size(1280, 800);
});

test('Space, Shift+Space, b and the page keys page the document; Space with Ctrl is left to the system', async () => {
	await r.click(P, 0);
	await r.doc(() => window.scrollTo(0, 0));
	const page = await r.doc(() => Math.round(innerHeight * 0.85));
	const down = async key => { const y = await scrollY(); await (Array.isArray(key) ? chord(key.slice(0, -1), key.at(-1)) : r.page.keyboard.press(key)); await r.settle(); return (await scrollY()) - y; };
	assert.ok(Math.abs(await down('Space') - page) <= 1, 'Space: one page down, less two lines');
	assert.ok(Math.abs(await down('PageDown') - page) <= 1);
	assert.ok(Math.abs(await down(['Shift', 'Space']) + page) <= 1, 'Shift+Space: one page up');
	assert.ok(Math.abs(await down('Space') - page) <= 1);
	assert.ok(Math.abs(await down('b') + page) <= 1, 'b: one page up');
	assert.ok(Math.abs(await down('PageUp') + page) <= 1);
	assert.equal(await scrollY(), 0);
	// without a speech key there is nothing to hold Space for: it pages at once and repeats
	await r.page.keyboard.down('Space');
	await sleep(40);
	assert.ok(await scrollY() > 0, 'the page starts to turn on the press');
	assert.ok(await soon(async () => await scrollY() >= page - 1), 'and turns all the way while the key is still down: not on the release');
	await r.page.keyboard.up('Space');
	await r.settle();
	assert.equal(await r.page.$eval('#ask-status', e => e.textContent), '', 'and nothing is said about talking');
	// Ctrl+Space belongs to the system (input methods, launchers)
	await r.doc(() => { window.__sp = null; document.addEventListener('keydown', e => { if (e.code === 'Space') window.__sp = e.defaultPrevented; }); });
	const y = await scrollY();
	await chord(['Control'], 'Space');
	await sleep(120);
	assert.equal(await r.doc(() => window.__sp), false, 'Ctrl+Space is not taken');
	assert.equal(await scrollY(), y);
	await r.doc(() => window.scrollTo(0, 0));
});

test('reduced motion: the page keys jump; otherwise they glide', async () => {
	await r.click(P, 0);
	await r.doc(() => window.scrollTo(0, 0));
	const page = await r.doc(() => Math.round(innerHeight * 0.85));
	await r.page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
	assert.equal(await r.ev(() => window.__margin.calm()), true);
	await r.page.keyboard.press('PageDown');
	assert.ok(Math.abs(await scrollY() - page) <= 1, 'the whole page at once');
	await r.page.emulateMediaFeatures([]);                   // as every page of the test browser: no preference
	assert.equal(await r.ev(() => window.__margin.calm()), false);
	const seen = r.doc(target => new Promise(done => { const ys = []; const tick = () => { ys.push(Math.round(scrollY)); if (ys.length < 90 && Math.abs(scrollY - target) > 1) requestAnimationFrame(tick); else done(ys); }; requestAnimationFrame(tick); }), 2 * page);
	await r.page.keyboard.press('PageDown');
	const ys = await seen;
	assert.ok(ys.filter(y => y > page + 1 && y < 2 * page - 1).length >= 3, `the page glides: ${ys.slice(0, 12)}`);
	await r.settle();
	assert.ok(Math.abs(await scrollY() - 2 * page) <= 1);
	await r.doc(() => window.scrollTo(0, 0));
});

test('j and k move the mark; n and N go to Claude\'s edits; x removes the one at the mark; h and l work the edits control', async () => {
	const mark = () => r.ev(() => window.__margin.view.focus?.id);
	const ids = await r.doc(() => [...document.querySelectorAll('[data-mg]')].map(e => e.dataset.mg));
	const clicked = await r.click(P, 6);
	assert.equal(await mark(), clicked.id);
	const i = ids.indexOf(clicked.id);
	await r.page.keyboard.press('j');
	assert.equal(await mark(), ids[i + 1], 'j: the next passage');
	// the marker glides to the passage (0.18 s)
	const bar = await soon(() => r.doc(id => { const m = document.getElementById('mg-focus').getBoundingClientRect(), b = document.querySelector(`[data-mg="${id}"]`).getBoundingClientRect(); return Math.abs(m.top - b.top) < 2 && getComputedStyle(document.getElementById('mg-focus')).opacity !== '0'; }, ids[i + 1]));
	assert.ok(bar, 'the focus marker moved with it');
	await r.page.keyboard.press('j'); await r.page.keyboard.press('j');
	assert.equal(await mark(), ids[i + 3]);
	await r.page.keyboard.press('k');
	assert.equal(await mark(), ids[i + 2], 'k: the passage before');
	assert.equal(await r.ev(() => window.__margin.view.pickFocus(null).block.id), ids[i + 2], 'the next question is about the marked passage');
	// j keeps the mark on screen: many presses scroll the document
	const y0 = await scrollY();
	for (let n = 0; n < 14; n++) await r.page.keyboard.press('j');
	await r.settle();
	assert.ok(await scrollY() > y0, 'the document followed the mark');
	const vis = await r.doc(id => { const b = document.querySelector(`[data-mg="${id}"]`).getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight; }, await mark());
	assert.ok(vis, 'the marked passage is in view');

	// two more edits, far apart
	await r.click(P, 14); await r.ask('explain this one');
	await r.click(P, 22); await r.ask('and this one');
	const edits = await r.doc(() => [...document.querySelectorAll('[data-edit]')].filter(e => e.getClientRects().length).map(e => e.dataset.edit));
	assert.ok(edits.length >= 3);
	await r.doc(() => window.scrollTo(0, 0)); await r.settle();
	await r.click('h1', 0);
	const inView = id => r.doc(id => { const b = document.querySelector(`[data-edit="${id}"]`).getBoundingClientRect(); return b.top >= 0 && b.top < innerHeight; }, id);
	for (let n = 0; n < edits.length; n++) {
		await r.page.keyboard.press('n'); await r.settle();
		assert.ok(await inView(edits[n]), `n #${n + 1}: the edit is in view`);
		assert.equal(await mark(), await r.ev(id => window.__margin.view.edits.get(id).target, edits[n]), `n #${n + 1}: its passage is marked`);
	}
	await r.page.keyboard.press('n');
	assert.equal(await r.page.$eval('#ask-status', e => e.textContent), 'No edit further down.');
	await r.page.keyboard.press('N'); await r.settle();
	assert.ok(await inView(edits.at(-2)), 'N: the edit before');
	// x removes the edit at the mark; u brings it back when the edits module offers that
	const before = (await r.edits()).length;
	await r.page.keyboard.press('x');
	await r.page.waitForFunction(n => window.__margin.view.edits.size === n - 1 || [...window.__margin.view.edits.values()].filter(e => e.el?.isConnected).length === n - 1, {}, before);
	assert.equal((await r.edits()).length, before - 1, 'x removed the edit n went to');
	await r.page.keyboard.press('u');
	if (await r.ev(() => typeof window.__margin.undoRemove === 'function')) { await sleep(300); assert.equal((await r.edits()).length, before, 'u put it back'); }
	else assert.equal(await r.page.$eval('#ask-status', e => e.textContent), 'Nothing to undo.');

	// h: hide everything, and back to what was shown before
	await r.page.click('#edits-group [data-mode="recent"]');
	await r.click(P, 6);
	await r.page.keyboard.press('h');
	assert.equal(await r.ev(() => window.__margin.filter.mode), 'none');
	assert.equal(await text('#edit-count'), `all ${before - 1 + (await r.ev(() => typeof window.__margin.undoRemove === 'function') ? 1 : 0)} hidden`);
	await r.page.keyboard.press('h');
	assert.equal(await r.ev(() => window.__margin.filter.mode), 'recent', 'h returns to "Hide last", not to "Show all"');
	await r.page.click('#edits-group [data-mode="all"]');
	await r.click(P, 6);
	// l: "Hide last", caret in the number; a letter sets the unit
	await r.page.keyboard.press('l');
	assert.equal(await focusId(), 'recent-n');
	assert.equal(await r.ev(() => window.__margin.filter.mode), 'recent');
	await r.page.keyboard.type('3');
	await r.page.keyboard.press('d');
	assert.deepEqual(await r.ev(() => ({ ...window.__margin.filter })), { mode: 'recent', amount: 3, unit: 'day' });
	await r.page.keyboard.press('w');
	assert.equal(await r.ev(() => window.__margin.filter.unit), 'week');
	await r.page.keyboard.press('M');
	assert.equal(await r.ev(() => window.__margin.filter.unit), 'month');
	await r.page.keyboard.press('m');
	assert.equal(await r.ev(() => window.__margin.filter.unit), 'min');
	await r.page.keyboard.press('Enter');
	assert.equal(await inDoc(), true, 'Enter in the number box is done: back to reading');
	// in a narrow bar l opens the popover on the number
	await size(944, 1020);
	await r.click(P, 6);
	await r.page.keyboard.press('l');
	await r.page.waitForFunction(() => document.getElementById('edits-pop').matches(':popover-open') && document.activeElement.id === 'recent-n');
	await r.page.keyboard.press('Escape');
	await r.page.waitForFunction(() => !document.getElementById('edits-pop').matches(':popover-open'));
	await size(1280, 800);
	await r.page.click('#edits-group [data-mode="all"]');
	assert.deepEqual(errors(), []);
});

// ---------------------------------------------------------------------------------- palette

const pal = () => r.ev(() => { const d = document.getElementById('palette'); return { open: d.open, prompt: d.querySelector('.pal-prompt').textContent, value: d.querySelector('input').value, focus: document.activeElement === d.querySelector('input'), rows: [...d.querySelectorAll('#pal-list li')].map(li => li.querySelector('.l').textContent), selected: d.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent, bold: [...d.querySelectorAll('#pal-list li[aria-selected="true"] .l b')].map(b => b.textContent).join(''), hint: d.querySelector('.pal-hint').textContent, bad: d.querySelector('.pal-hint').classList.contains('bad') }; });
const palRows = n => r.page.waitForFunction(n => document.querySelectorAll('#pal-list li').length === n, {}, n);

test(': and Ctrl+K open the command palette: letters narrow the list, the matched ones are bold, Enter runs', async () => {
	await r.click(P, 2);
	await r.page.keyboard.press(':');
	await r.page.waitForFunction(() => document.getElementById('palette').open);
	let p = await pal();
	assert.equal(p.prompt, ':'); assert.ok(p.focus, 'the caret is in the palette');
	assert.ok(p.rows.length > 12 && p.rows.includes('Go to a heading') && p.rows.includes('Close the document'), `commands listed: ${p.rows.length}`);
	const box = await r.ev(() => { const d = document.getElementById('palette').getBoundingClientRect(), ul = document.getElementById('pal-list'), li = ul.querySelector('li').getBoundingClientRect(), cs = getComputedStyle(document.getElementById('palette')); return { top: d.top, width: d.width, rows: (ul.clientHeight - parseFloat(getComputedStyle(ul).paddingTop) - parseFloat(getComputedStyle(ul).paddingBottom)) / li.height, scrolls: ul.scrollHeight > ul.clientHeight, face: getComputedStyle(ul).fontFamily === getComputedStyle(document.getElementById('bar')).fontFamily, border: cs.borderTopWidth, key: ul.querySelector('li kbd')?.textContent }; });
	assert.ok(box.top < 0.2 * 800 && box.width <= 720, 'one panel near the top');
	assert.ok(Math.abs(box.rows - 12) < 0.05 && box.scrolls, `12 rows show (${box.rows.toFixed(2)}); the rest scroll`);
	assert.ok(box.face, 'commands are words, in the face of the bar'); assert.equal(box.border, '1px'); assert.equal(box.key, '/', 'each command shows its key');
	await r.page.keyboard.type('wrkopen');
	await palRows(1);
	p = await pal();
	assert.equal(p.selected, 'Workspace: open or close');
	assert.equal(p.bold.toLowerCase(), 'wrkopen', 'the matched letters are bold');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('palette').open && document.getElementById('side-toggle').getAttribute('aria-pressed') === 'true');
	assert.equal(await inDoc(), true, 'the keys are back in the document');
	// Ctrl+K opens it too; Down and Ctrl+N move; Esc closes and runs nothing
	await chord(['Control'], 'k');
	await r.page.waitForFunction(() => document.getElementById('palette').open);
	const first = (await pal()).selected;
	await r.page.keyboard.press('ArrowDown'); await chord(['Control'], 'n');
	const third = (await pal()).selected;
	assert.notEqual(third, first);
	await chord(['Control'], 'p'); await r.page.keyboard.press('ArrowUp');
	assert.equal((await pal()).selected, first);
	await r.page.keyboard.press('Escape');
	await r.page.waitForFunction(() => !document.getElementById('palette').open);
	assert.equal(await r.page.$eval('#side-toggle', e => e.getAttribute('aria-pressed')), 'true', 'Esc ran nothing');
	assert.equal(await inDoc(), true);
	await r.page.keyboard.press('w');
	assert.equal(await r.page.$eval('#side-toggle', e => e.getAttribute('aria-pressed')), 'false');
	// in a text box Ctrl+K is the shell's "delete to the end of the line", not the palette
	await r.page.keyboard.press('/');
	await r.page.keyboard.type('keep this');
	await chord(['Control'], 'a'); await chord(['Control'], 'k');
	assert.equal(await r.page.$eval('#ask-input', e => e.value), '');
	assert.equal(await r.page.$eval('#palette', e => e.open), false);
	await r.page.keyboard.press('Escape');
});

test('g lists the headings with the section in view selected; Enter goes there', async () => {
	// the reader is in section 5
	await r.doc(() => { const h = [...document.querySelectorAll('h2')].find(h => /Gradient/.test(h.textContent)); window.scrollTo(0, h.getBoundingClientRect().top + scrollY - 100); });
	await r.settle();
	assert.equal(await inDoc(), true);
	await r.page.keyboard.press('g');
	await r.page.waitForFunction(() => document.getElementById('palette').open);
	let p = await pal();
	assert.equal(p.prompt, 'go to');
	assert.equal(p.rows.length, 11, 'the title and ten sections');
	assert.match(p.selected, /^\s*5\. Gradient/, 'the section being read is selected');
	assert.match(p.rows[1], /^ {2}1\. Neuron/, 'sections are indented under the title');
	await r.page.keyboard.type('actv');
	await palRows(1);
	p = await pal();
	assert.match(p.selected, /2\. Activation/); assert.equal(p.bold.toLowerCase(), 'actv');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('palette').open);
	await r.settle();
	const at = await r.doc(() => { const h = [...document.querySelectorAll('h2')].find(h => /Activation/.test(h.textContent)); return { top: h.getBoundingClientRect().top, id: h.dataset.mg }; });
	assert.ok(Math.abs(at.top - 60) < 3, `the heading is at the top of the page (${at.top})`);
	assert.equal(await r.ev(() => window.__margin.view.focus.id), at.id, 'and is the marked passage');
	assert.equal(await inDoc(), true);
});

test('o opens another document by path or from the recent ones; a path that cannot be opened is said in the palette', async () => {
	await r.click(P, 2);
	await r.page.keyboard.press('o');
	await r.page.waitForFunction(() => document.getElementById('palette').open);
	assert.equal((await pal()).prompt, 'open');
	await r.page.keyboard.type('~/notes/les');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'lesson.md');
	assert.equal((await pal()).bold, 'les');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('palette').open && !window.__margin.opening && window.__margin.doc.path.endsWith('/notes/lesson.md'));
	assert.match(await r.page.title(), / · Margin$/);
	assert.equal(await inDoc(), true);
	// a file Margin does not open: said in the palette, which stays
	await r.page.click('#home');
	await r.page.waitForFunction(() => document.getElementById('palette').open);
	await r.page.keyboard.type('~/notes/paper.pdf');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'paper.pdf');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => document.querySelector('#palette .pal-hint').classList.contains('bad'));
	let p = await pal();
	assert.ok(p.open, 'the palette stays');
	assert.match(p.hint, /^Cannot open ~\/notes\/paper\.pdf: PDF is not supported\. Margin opens \.html, \.md and text files\. Convert it first: pdftohtml/);
	assert.equal(await r.page.$eval('#palette .pal-hint', e => e.getAttribute('role')), 'alert');
	assert.equal(p.value, '~/notes/paper.pdf', 'the path is kept');
	assert.equal(await r.page.$eval('#toast', e => e.classList.contains('on')), false, 'no toast');
	// the recent documents are offered first: the sample, by a few letters of its title
	await chord(['Control'], 'u');
	await r.page.keyboard.type('smpl');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'Sample: a small network');
	assert.equal(await r.page.$eval('#pal-list li[aria-selected="true"] .d', e => e.textContent), '~/notes/sample.html', 'with its path, the home directory written as ~');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('palette').open && !window.__margin.opening && window.__margin.doc.path.endsWith('/notes/sample.html'));
	assert.equal(await r.page.title(), 'Sample: a small network · Margin');
	assert.deepEqual(errors(), []);
});

// --------------------------------------------------------------------- layout with the Workspace

const stageOf = (page = r.page) => page.evaluate(() => {
	const q = id => { const e = document.getElementById(id); return e.getClientRects().length ? e.getBoundingClientRect().toJSON() : null; }, st = document.getElementById('stage');
	const c = document.createElement('canvas').getContext('2d'); c.font = getComputedStyle(document.getElementById('ask-input')).font;
	const pane = document.querySelector('#side-body > .pane.on');
	return { dock: st.dataset.dock, front: st.dataset.front || null, stage: st.getBoundingClientRect().toJSON(), doc: q('doc-pane'), side: q('side'), split: q('split'), strip: q('one-strip') && document.getElementById('one-strip').textContent,
		sideways: document.documentElement.scrollWidth - innerWidth, paneOver: pane && pane.getClientRects().length ? pane.scrollWidth - pane.clientWidth : 0, bar: document.getElementById('bar').getBoundingClientRect().height,
		inputCh: q('ask-input') ? q('ask-input').width / c.measureText('0').width : null,
		// the ask row: how many rows its parts and chips stand in, the chips that show, and the widths of the two that give way
		askRows: new Set([...document.querySelectorAll('#ask-row > *, #ask-extras .ask-x')].filter(e => e.getClientRects().length).map(e => { const b = e.getBoundingClientRect(); return Math.round((b.top + b.height / 2) / 6); })).size,
		chips: [...document.querySelectorAll('#ask-extras .ask-x')].filter(e => e.getClientRects().length).map(e => e.querySelector('.lab').textContent), focusW: q('focus-chip')?.width || 0, extrasW: q('ask-extras')?.width || 0, orient: document.getElementById('split').getAttribute('aria-orientation'), now: +document.getElementById('split').getAttribute('aria-valuenow') };
});

test('the Workspace by keys: w opens it, [ and ] change its tab, Alt+Right and Alt+Left move the keys, Alt+Shift+arrows the divider', async () => {
	await size(1900, 1020);
	await r.click(P, 2);
	await r.ev(() => { window.__layouts = 0; window.__margin.extensions.push({ onLayout: () => { window.__layouts++; } }); });
	await r.page.keyboard.press('w');
	let s = await stageOf();
	assert.equal(s.dock, 'right');
	assert.ok(s.side && s.doc && Math.abs(s.doc.right - s.split.left) < 1 && Math.abs(s.split.right - s.side.left) < 1 && Math.abs(s.doc.top - s.side.top) < 1, 'side by side: document, divider, Workspace');
	assert.ok(Math.abs(s.doc.width / s.stage.width - 0.56) < 0.01, 'the document has 56 % by default');
	assert.equal(s.sideways, 0); assert.equal(s.orient, 'vertical'); assert.equal(s.now, 56);
	assert.equal(await inDoc(), true, 'opening it by key leaves the keys in the document');
	const tab = () => r.ev(() => document.querySelector('#side-tabs [aria-selected="true"]').dataset.id);
	const tabs = await r.ev(() => [...document.querySelectorAll('#side-tabs [role=tab]:not([hidden])')].map(t => t.dataset.id));          // the tabs offered for this document
	const t0 = await tab();
	await r.page.keyboard.press('[');
	assert.equal(await tab(), tabs.at(tabs.indexOf(t0) - 1), '[: the tab before (round the end)');
	await r.page.keyboard.press(']');
	assert.equal(await tab(), t0, ']: the next tab');
	// the keys
	await chord(['Alt'], 'ArrowRight');
	assert.equal(await r.ev(() => document.getElementById('side').contains(document.activeElement)), true, 'Alt+Right: the keys are in the Workspace');
	await r.page.keyboard.press('j');
	await chord(['Alt'], 'ArrowLeft');
	assert.equal(await inDoc(), true, 'Alt+Left: back in the document');
	// the divider, by key and by mouse
	const w0 = s.doc.width;
	await chord(['Alt', 'Shift'], 'ArrowLeft');
	s = await stageOf();
	assert.ok(Math.abs((w0 - s.doc.width) / s.stage.width - 0.05) < 0.005, 'Alt+Shift+Left: 5 % less for the document'); assert.equal(s.now, 51);
	await chord(['Alt', 'Shift'], 'ArrowRight'); await chord(['Alt', 'Shift'], 'ArrowRight');
	s = await stageOf();
	assert.equal(s.now, 61);
	await r.page.mouse.move(s.split.left + 3, 500); await r.page.mouse.down(); await r.page.mouse.move(s.split.left - 187, 520, { steps: 6 }); await r.page.mouse.up();
	const s2 = await stageOf();
	assert.ok(Math.abs((s.doc.width - s2.doc.width) - 190) < 4, `dragging the divider moves it (${s.doc.width - s2.doc.width} px)`);
	assert.ok(await r.ev(() => window.__layouts) >= 4, 'the panes are told about every change');
	// the size is kept for the next time
	await r.page.keyboard.press('w');
	assert.equal((await stageOf()).side, null);
	assert.equal(await inDoc(), true);
	await r.page.keyboard.press('w');
	assert.ok(Math.abs((await stageOf()).doc.width - s2.doc.width) < 1);
	await r.page.keyboard.press('w');
	await r.ev(() => { localStorage.removeItem('margin.docWidth'); });
});

test('the Workspace goes beside the document when wide, under it when narrow and high, in its place when narrow and low; nothing scrolls sideways', async () => {
	await size(1900, 1020);
	await r.click(P, 2);
	await r.page.keyboard.press('w');
	const want = { '1900x1020': 'right', '1100x800': 'right', '1099x800': 'bottom', '944x1020': 'bottom', '624x1020': 'bottom', '944x504': 'one', '624x504': 'one', '1099x699': 'one' };
	const seen = {};
	for (const [at, dock] of Object.entries(want)) {
		const [w, h] = at.split('x').map(Number);
		await size(w, h);
		const s = await stageOf();
		assert.equal(s.dock, dock, at);
		assert.ok(s.sideways <= 0, `${at}: the page does not scroll sideways`);
		assert.ok(s.paneOver <= 1, `${at}: the Workspace pane does not scroll sideways (${s.paneOver} px)`);
		assert.ok(s.bar <= 40, `${at}: the bar is one row`);
		if (dock === 'right') assert.ok(s.side.left > s.doc.right && Math.abs(s.side.top - s.doc.top) < 1, `${at}: beside`);
		if (dock === 'bottom') {
			assert.ok(s.side.top > s.doc.bottom && Math.abs(s.side.left - s.doc.left) < 1 && Math.abs(s.side.width - s.stage.width) < 1, `${at}: under, full width`);
			assert.ok(Math.abs(s.side.height / s.stage.height - 0.45) < 0.02, `${at}: the Workspace has about 45 % of the height`);
			assert.equal(s.orient, 'horizontal');
		}
		if (dock === 'one') assert.ok((s.doc === null) !== (s.side === null) && s.split === null, `${at}: one of the two shows`);
		// a message at the top of the window stands under the bar, and under the strip where there is one: it lies over neither's edge
		const under = await r.ev(() => { window.__margin.toast('The edit was removed.', 300); const b = id => document.getElementById(id).getBoundingClientRect(); return [Math.round(b('toast').top - Math.max(b('bar').bottom, b('one-strip').bottom)), !!b('one-strip').height]; });
		assert.deepEqual(under, [12, dock === 'one'], `${at}: the message is 12 px under the top rows`);
		if (s.doc) {
			assert.ok(s.inputCh >= 12, `${at}: the ask box holds 12 characters (${s.inputCh?.toFixed(1)})`);
			assert.ok(s.chips.some(c => /^\+ scratch\.\w+ \d+-\d+$/.test(c)), `${at}: the ask line says that the editor's lines go with a question (${s.chips})`);
			assert.equal(s.askRows, 1, `${at}: one row, with the chips in it`);
		}
		seen[at] = s;
	}
	// beside the Workspace the row is short: the focus chip gives way first, the chips after it keep their text
	const full = seen['1900x1020'], tight = seen['1100x800'];
	assert.ok(tight.focusW < full.focusW - 20 && tight.focusW > 0, `the focus chip is shorter (${full.focusW} -> ${tight.focusW} px)`);
	assert.ok(tight.extrasW > full.extrasW - 1, `the chips kept their width (${full.extrasW} -> ${tight.extrasW} px)`);
	await size(1100, 800);
	assert.deepEqual(await r.ev(() => [...document.querySelectorAll('#ask-extras .ask-x .lab')].filter(l => l.scrollWidth > l.clientWidth).map(l => l.textContent)), [], 'no chip is cut short while the focus chip can still give way');
	// under the document: the divider is horizontal and moves by key and by mouse
	await size(944, 1020);
	let s = await stageOf();
	await chord(['Alt', 'Shift'], 'ArrowRight');
	let t = await stageOf();
	assert.ok(Math.abs((t.doc.height - s.doc.height) / s.stage.height - 0.05) < 0.005, 'Alt+Shift+Right: 5 % more for the document');
	await r.page.mouse.move(400, t.split.top + 3); await r.page.mouse.down(); await r.page.mouse.move(420, t.split.top - 117, { steps: 6 }); await r.page.mouse.up();
	s = await stageOf();
	assert.ok(Math.abs((t.doc.height - s.doc.height) - 120) < 4, 'dragging the divider up gives the Workspace more');
	await r.ev(() => { localStorage.removeItem('margin.docHeight'); });
	await size(1280, 800);
	await r.page.keyboard.press('w');
	assert.deepEqual(errors(), [], forbidden.join(' '));
});

test('one at a time (a quarter tile): a strip names the hidden one; Alt+Right, Alt+Left, the strip and the Workspace button switch', async () => {
	await size(944, 504);
	await r.click(P, 2);
	let s = await stageOf();
	assert.equal(s.dock, 'one'); assert.equal(s.strip, null, 'no Workspace open: no strip');
	const docH = s.doc.height;
	await r.page.keyboard.press('w');
	s = await stageOf();
	assert.equal(s.front, 'side'); assert.equal(s.doc, null, 'the Workspace takes the place of the document');
	assert.equal(s.strip, 'Document: Sample: a small network');
	assert.ok(s.side.height > docH - 30, 'it has the whole height but the strip');
	await chord(['Alt'], 'ArrowLeft');
	s = await stageOf();
	assert.equal(s.front, 'doc'); assert.equal(s.side, null);
	assert.match(s.strip, /^Workspace: \w+/, 'the strip names the tab that is hidden');
	assert.equal(await inDoc(), true);
	assert.equal(await r.page.$eval('#one-strip', e => /\(Alt\+Right\)$/.test(e.title)), true, 'the strip says its key');
	await r.page.keyboard.press('Space');                    // reading goes on under the strip
	await r.settle();
	assert.ok(await scrollY() > 0);
	await chord(['Alt'], 'ArrowRight');
	s = await stageOf();
	assert.equal(s.front, 'side');
	assert.equal(await r.ev(() => document.getElementById('side').contains(document.activeElement)), true);
	await r.page.click('#one-strip');
	assert.equal((await stageOf()).front, 'doc', 'a click on the strip switches');
	assert.equal(await inDoc(), true);
	await r.page.click('#one-strip');
	assert.equal((await stageOf()).front, 'side');
	// the Workspace button: brings a hidden Workspace forward, closes one that shows
	await chord(['Alt'], 'ArrowLeft');
	await r.page.click('#side-toggle');
	s = await stageOf();
	assert.equal(s.front, 'side'); assert.equal(await r.page.$eval('#side-toggle', e => e.getAttribute('aria-pressed')), 'true');
	await r.page.click('#side-toggle');
	s = await stageOf();
	assert.equal(s.side, null); assert.equal(s.strip, null); assert.ok(s.doc);
	assert.equal(await r.page.$eval('#side-toggle', e => e.getAttribute('aria-pressed')), 'false');
	// growing the window puts the two side by side again, whichever was in front
	await r.page.keyboard.press('w');
	await size(1900, 1020);
	s = await stageOf();
	assert.equal(s.dock, 'right'); assert.ok(s.doc && s.side); assert.equal(s.strip, null); assert.equal(s.front, null);
	await r.page.keyboard.press('w');
	if ((await stageOf()).side) await r.page.click('#side-toggle');
	await size(1280, 800);
	await r.doc(() => window.scrollTo(0, 0));
	assert.deepEqual(errors(), []);
});

// ------------------------------------------------------------------------------ the place kept

/** where() - the passage on the reading line (38 % of the height), and how far its top is from the top of the frame. */
const where = id => r.doc(id => {
	const y = innerHeight * 0.38, off = e => { const q = e.getBoundingClientRect(); return q.top <= y && q.bottom >= y ? 0 : Math.min(Math.abs(q.top - y), Math.abs(q.bottom - y)); };
	const el = id ? document.querySelector(`[data-mg="${id}"]`) : [...document.querySelectorAll('[data-mg]')].filter(e => !e.querySelector('[data-mg]') && e.getClientRects().length).sort((a, b) => off(a) - off(b))[0];
	const q = el.getBoundingClientRect();
	return { id: el.dataset.mg, top: q.top, bottom: q.bottom, h: innerHeight, rel: q.top / innerHeight };
}, id);

test('the reading position is kept: after a reload and after the document is opened again it is where it was', async () => {
	await size(1280, 800);
	await r.click(P, 20);
	await r.page.keyboard.press('k');                         // a marked passage, not in the middle of the frame
	const id = await r.ev(() => window.__margin.view.focus.id);
	const was = await where(id);
	assert.ok(was.top > 0 && was.top < was.h);
	await r.page.reload({ waitUntil: 'domcontentloaded' });
	await r.page.waitForFunction('document.documentElement.dataset.ready === "1"');
	let now = await where(id);
	assert.ok(Math.abs(now.top - was.top) < 2, `after a reload the marked passage is where it was (${was.top} -> ${now.top})`);
	assert.equal(await inDoc(), true, 'and the keys are in the document');
	// no mark: the passage on the reading line is the place
	await r.page.keyboard.press('PageDown'); await r.page.keyboard.press('PageDown');
	await r.settle(); await sleep(650);
	const line = await where();
	await r.page.reload({ waitUntil: 'domcontentloaded' });
	await r.page.waitForFunction('document.documentElement.dataset.ready === "1"');
	now = await where(line.id);
	assert.ok(Math.abs(now.top - line.top) < 2, `after a reload the passage on the reading line is where it was (${line.top} -> ${now.top})`);
	// close the document, open it again from the start screen with the key 1
	await r.page.keyboard.press(':');
	await r.page.waitForFunction(() => document.getElementById('palette').open);
	await r.page.keyboard.type('close doc');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'Close the document');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('welcome').hidden && document.querySelectorAll('#recent button').length > 0);
	assert.equal(await r.page.title(), 'Margin');
	assert.equal(await focusId(), 'open-path');
	await r.page.keyboard.press('1');
	await r.page.waitForFunction(() => !window.__margin.opening && window.__margin.doc?.path.endsWith('/notes/sample.html') && document.getElementById('welcome').hidden);
	await r.settle();
	now = await where(line.id);
	assert.ok(Math.abs(now.top - line.top) < 2, `opened again, the document is where it was left (${line.top} -> ${now.top})`);
	assert.deepEqual(errors(), []);
});

test('when the tile changes size the passage being read stays where it is: full, quarter, full', async () => {
	await size(1900, 1020);
	await r.click(P, 20);
	await r.page.keyboard.press('k'); await r.page.keyboard.press('k');
	const id = await r.ev(() => window.__margin.view.focus.id);
	const a = await where(id);
	await size(944, 504);
	const b = await where(id);
	assert.ok(b.top >= 0 && b.top < b.h, `quarter tile: the marked passage is still on screen (top ${b.top} of ${b.h})`);
	assert.ok(Math.abs(b.top - a.rel * b.h) <= 40, `and within 40 px of the same relative height (${Math.round(b.top)} for ${Math.round(a.rel * b.h)})`);
	await size(1900, 1020);
	const c = await where(id);
	assert.ok(Math.abs(c.top - a.top) <= 40, `back at full size it is within 40 px of where it was (${Math.round(a.top)} -> ${Math.round(c.top)})`);
	// the same holds without a mark, for the passage on the reading line, and in a third-width tile
	await r.page.keyboard.press('PageDown'); await r.settle(); await sleep(300);
	await r.doc(() => getSelection().removeAllRanges());
	await r.ev(() => { const v = window.__margin.view; v.clicked = null; v.hover = null; });      // the reader has not pointed at anything for a while
	await r.page.keyboard.press('PageDown'); await r.settle(); await sleep(300);
	const l0 = await where();
	for (const [w, h] of [[624, 1020], [944, 1020], [1900, 1020]]) {
		await size(w, h);
		const l = await where(l0.id);
		assert.ok(l.top <= l.h * 0.38 + 1 && l.bottom >= l.h * 0.38 - 1, `${w}x${h}: the passage that was on the reading line is on it`);
	}
	// opening the Workspace narrows the document: the place holds
	const before = await where(l0.id);
	await r.page.keyboard.press('w');
	await sleep(200);
	const after = await where(l0.id);
	assert.ok(after.top <= after.h * 0.38 + 1 && after.bottom >= after.h * 0.38 - 1, `with the Workspace beside it the passage is still on the reading line (${Math.round(before.top)} -> ${Math.round(after.top)})`);
	await r.page.keyboard.press('w');
	await size(1280, 800);
});

// ------------------------------------------------------------------------------------ smaller

test('Settings has a name; Esc and Cancel change nothing, Done saves', async () => {
	await r.click(P, 2);
	const effort = () => r.ev(() => ({ now: window.__margin.settings.effort, stored: JSON.parse(localStorage.getItem('margin.settings') || '{}').effort }));
	const was = (await effort()).now;
	const other = was === 'high' ? 'low' : 'high';
	await r.page.keyboard.press(',');
	await r.page.waitForFunction(() => document.getElementById('settings-dlg').open);
	assert.equal(await r.ev(() => document.getElementById(document.getElementById('settings-dlg').getAttribute('aria-labelledby')).textContent), 'Settings');
	await r.page.select('#set-effort', other);
	await r.page.keyboard.press('Escape');
	await r.page.waitForFunction(() => !document.getElementById('settings-dlg').open);
	assert.equal((await effort()).now, was, 'Esc cancels');
	assert.equal(await inDoc(), true);
	await r.page.click('#settings');
	await r.page.waitForFunction(() => document.getElementById('settings-dlg').open);
	assert.equal(await r.page.$eval('#set-effort', e => e.value), was, 'the dialog shows what is in force, not what was abandoned');
	await r.page.select('#set-effort', other);
	await r.page.click('#set-cancel');
	await r.page.waitForFunction(() => !document.getElementById('settings-dlg').open);
	assert.equal((await effort()).now, was, 'Cancel cancels');
	await r.page.keyboard.press(',');
	await r.page.waitForFunction(() => document.getElementById('settings-dlg').open);
	await r.page.select('#set-effort', other);
	await r.page.click('#set-done');
	await r.page.waitForFunction(() => !document.getElementById('settings-dlg').open);
	assert.deepEqual(await effort(), { now: other, stored: other }, 'Done saves');
	assert.equal(await inDoc(), true);
	await r.page.keyboard.press(',');
	await r.page.waitForFunction(() => document.getElementById('settings-dlg').open);
	await r.page.select('#set-effort', was);
	await r.page.click('#set-done');
	await r.page.waitForFunction(() => !document.getElementById('settings-dlg').open);
	assert.equal((await effort()).now, was);
	// in a quarter tile the dialog is taller than the window and scrolls; Done and Cancel stay in view at its foot
	await size(944, 504);
	try {
		await r.ev(() => {
			const d = document.getElementById('settings-dlg');
			window.__readerAtOpen = null;
			new MutationObserver((_, mo) => { if (d.open) { window.__readerAtOpen = document.getElementById('set-reader').textContent; mo.disconnect(); } }).observe(d, { attributes: true, attributeFilter: ['open'] });
		});
		await r.page.keyboard.press(',');
		await r.page.waitForFunction(() => document.getElementById('settings-dlg').open);
		// the reader line is in place when the dialog opens: nothing below it moves while Tab goes through
		await r.page.waitForFunction(() => document.getElementById('set-reader').textContent.trim() !== '', { timeout: 3000 });
		assert.ok((await r.ev(() => window.__readerAtOpen))?.trim(), 'the reader line was filled before the dialog opened, not after');
		const foot = () => r.ev(() => { const d = document.getElementById('settings-dlg'), b = document.getElementById('set-done').getBoundingClientRect(), q = d.getBoundingClientRect();
			return { scrolls: d.scrollHeight - d.clientHeight, inside: b.top >= q.top && b.bottom <= q.bottom + 0.5, hit: document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)?.id }; });
		const f = await foot();
		assert.ok(f.scrolls > 0, `at 944 x 504 the dialog scrolls (by ${f.scrolls} px)`);
		assert.deepEqual([f.inside, f.hit], [true, 'set-done'], 'Done is in view and on top before any scrolling');
		await r.ev(() => { const d = document.getElementById('settings-dlg'); d.scrollTop = d.scrollHeight / 2; });
		assert.deepEqual(await foot().then(g => [g.inside, g.hit]), [true, 'set-done'], 'and halfway down');
		// every control reached by Tab, either way, is scrolled clear of the footer with its focus ring whole: nothing is focused under it (WCAG 2.2, 2.4.11)
		await r.ev(() => { document.getElementById('settings-dlg').scrollTop = 0; document.getElementById('set-model').focus(); });
		const stop = () => r.ev(() => {
			const d = document.getElementById('settings-dlg'), e = document.activeElement, q = e.getBoundingClientRect(), ft = d.querySelector('.dlg-end').getBoundingClientRect().top, top = d.getBoundingClientRect().top + d.clientTop;
			const cs = getComputedStyle(e), ring = cs.outlineStyle === 'none' ? 0 : parseFloat(cs.outlineWidth) + parseFloat(cs.outlineOffset);
			const hit = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2);
			return { id: e.id || e.tagName, inDlg: d.contains(e), inFoot: !!e.closest('.dlg-end'), clear: q.bottom + ring <= ft + 0.5 && q.top - ring >= top - 0.5, onTop: !!hit && (hit === e || e.contains(hit)), scrolled: d.scrollTop };
		});
		const stops = [];
		for (const back of [false, true]) {
			for (let i = 0; i < 30; i++) {
				if (back) await chord(['Shift'], 'Tab'); else await r.page.keyboard.press('Tab');
				const s = await stop();
				if (!s.inDlg || (back && s.id === 'set-model')) break;
				stops.push({ ...s, back });
				if (!back && s.id === 'set-cancel') break;
			}
		}
		const hidden = stops.filter(s => !s.inFoot && !(s.clear && s.onTop)).map(s => `${s.id}${s.back ? ' (Shift+Tab)' : ''}`);
		assert.ok(stops.length >= 10 && stops.some(s => s.scrolled > 0), `Tab went through the dialog and scrolled it (${stops.map(s => s.id).join(' ')})`);
		assert.deepEqual(hidden, [], 'no focused control sits under the footer or off the dialog');
		await r.page.keyboard.press('Escape');
		await r.page.waitForFunction(() => !document.getElementById('settings-dlg').open);
	} finally {
		// a failure above must not leave the dialog open or the window small for the tests after this one
		if (await r.ev(() => document.getElementById('settings-dlg').open)) {
			await r.page.keyboard.press('Escape');
			await r.page.waitForFunction(() => !document.getElementById('settings-dlg').open, { timeout: 2000 }).catch(() => r.ev(() => document.getElementById('settings-dlg').close()));
		}
		await size(1280, 800);
	}
});

test('the shell takes the brightness of the document it frames, not of the system', async () => {
	const lum = c => { const [r0, g, b] = c.match(/[\d.]+/g).map(Number); return (0.2126 * r0 + 0.7152 * g + 0.0722 * b) / 255; };
	const look = async () => ({ bar: lum(await r.page.$eval('#bar', e => getComputedStyle(e).backgroundColor)), ask: lum(await r.page.$eval('#askbar', e => getComputedStyle(e).backgroundColor)), page: lum(await r.doc(() => { const b = getComputedStyle(document.body).backgroundColor, h = getComputedStyle(document.documentElement).backgroundColor; return /, 0\)$/.test(b) ? (/, 0\)$/.test(h) ? 'rgb(255,255,255)' : h) : b; })) });
	await r.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
	await sleep(150);
	// the sample has a white page whatever the system says: the bar must not be a dark slab on it
	let l = await look();
	assert.ok(l.page > 0.8 && l.bar > 0.8 && l.ask > 0.8, `a light document in the dark scheme has a light shell (${JSON.stringify(l)})`);
	// a Markdown document is rendered by Margin and follows the system: dark page, dark shell
	await r.page.keyboard.press('o');
	await r.page.waitForFunction(() => document.getElementById('palette').open);
	await r.page.keyboard.type('~/notes/lesson.md');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'lesson.md');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('palette').open && !window.__margin.opening && window.__margin.doc.path.endsWith('/lesson.md'));
	l = await look();
	assert.ok(l.page < 0.2 && l.bar < 0.2 && l.ask < 0.2, `a dark document has a dark shell (${JSON.stringify(l)})`);
	await r.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
	await sleep(200);
	l = await look();
	assert.ok(l.page > 0.8 && l.bar > 0.8, `and both turn light with the system (${JSON.stringify(l)})`);
	// back to the sample, by its place in the recent list
	await r.page.keyboard.press('o');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'Sample: a small network');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('palette').open && !window.__margin.opening && window.__margin.doc.path.endsWith('/sample.html'));
	assert.deepEqual(errors(), []);
});

test('plain text and source files are shown in one fixed-width face with their lines kept', async () => {
	for (const [file, first, second] of [['plain.txt', 'first line', '    indented four'], ['main.py', 'def total(items):', '    return sum(i.price for i in items)']]) {
		await r.page.keyboard.press('o');
		await r.page.waitForFunction(() => document.getElementById('palette').open);
		await r.page.keyboard.type('~/notes/' + file);
		await r.page.waitForFunction(f => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === f, {}, file);
		await r.page.keyboard.press('Enter');
		await r.page.waitForFunction(f => !document.getElementById('palette').open && !window.__margin.opening && window.__margin.doc.path.endsWith('/' + f), {}, file);
		const t = await r.doc((first, second) => {
			const p = document.querySelector('[data-mg]'), cs = getComputedStyle(p), range = document.createRange(), node = p.firstChild;
			const at = s => { const i = node.data.indexOf(s); range.setStart(node, i); range.setEnd(node, i + 1); return range.getBoundingClientRect(); };
			const c = document.createElement('canvas').getContext('2d'); c.font = cs.font;
			const a = at(first.trim()[0]), b = at(second.trim().slice(0, 6));
			return { mono: c.measureText('iiii').width === c.measureText('MMMM').width, ws: cs.whiteSpace, lines: p.textContent.split('\n').length, nextLine: b.top > a.top + 5, indent: (b.left - a.left) / c.measureText('0').width, size: parseFloat(cs.fontSize) };
		}, first, second);
		assert.equal(t.mono, true, `${file}: fixed-width`);
		assert.match(t.ws, /pre-wrap/);
		assert.ok(t.nextLine, `${file}: the second line is on a line of its own`);
		assert.ok(Math.abs(t.indent - 4) < 0.05, `${file}: four spaces indent by four characters (${t.indent})`);
		assert.ok(t.size >= 13);
	}
	// a tab is four characters wide
	await r.page.keyboard.press('o');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'plain.txt' || document.querySelectorAll('#pal-list li').length > 0);
	await r.page.keyboard.type('plain');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'plain.txt');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('palette').open && !window.__margin.opening && window.__margin.doc.path.endsWith('/plain.txt'));
	assert.equal(await r.doc(() => getComputedStyle(document.querySelector('[data-mg]')).tabSize), '4');
	await r.page.keyboard.press('o');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'Sample: a small network' || [...document.querySelectorAll('#pal-list li .l')].some(l => l.textContent === 'Sample: a small network'));
	await r.page.keyboard.type('smpl');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'Sample: a small network');
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('palette').open && !window.__margin.opening && window.__margin.doc.path.endsWith('/sample.html'));
	assert.deepEqual(errors(), []);
});

// ------------------------------------------------------------------------------ start screen

const startList = page => page.evaluate(() => { const ul = document.getElementById('open-list'); return { shown: !ul.hidden && ul.getClientRects().length > 0, rows: [...ul.querySelectorAll('li .l')].map(l => l.textContent), selected: ul.querySelector('li[aria-selected="true"] .l')?.textContent ?? null, bold: [...ul.querySelectorAll('li[aria-selected="true"] .l b')].map(b => b.textContent).join(''), value: document.getElementById('open-path').value }; });
const listIs = (page, rows) => page.waitForFunction(want => JSON.stringify([...document.querySelectorAll('#open-list li .l')].map(l => l.textContent)) === JSON.stringify(want), { timeout: 5000 }, rows);
const clearBox = async page => { await page.focus('#open-path'); await chord(['Control'], 'e', page); await chord(['Control'], 'u', page); };      // as in a shell: to the end, delete to the start

test('the start screen: Margin and Settings in the bar, and a path box that completes like a shell', async () => {
	const s = await Reader.open(browser, server, null);
	const page = s.page;
	try {
		assert.equal(await page.title(), 'Margin');
		const m = await measureBar(page);
		assert.deepEqual(m.names, ['home', 'settings'], 'no document: only Margin and Settings');
		assert.equal(await focusId(page), 'open-path');
		assert.equal(await page.$eval('#askbar', e => e.getClientRects().length), 0);
		assert.equal(await page.$eval('#status-lines', e => e.textContent), '', 'signed in: nothing needs doing, nothing is said');
		// letters narrow the list; Tab completes what the names share
		await page.keyboard.type('~/no');
		await page.waitForFunction(() => document.querySelectorAll('#open-list li').length === 3);
		let l = await startList(page);
		assert.ok(l.shown);
		assert.deepEqual([...l.rows].sort(), ['Notes Archive/', 'notes/', 'nothing-here/']);
		assert.equal(l.bold.toLowerCase(), 'no', 'the typed letters are bold in the name');
		assert.equal(await page.$eval('#open-path', e => [e.getAttribute('role'), e.getAttribute('aria-expanded'), e.getAttribute('aria-controls')].join(' ')), 'combobox true open-list');
		await page.keyboard.press('Tab');
		assert.equal((await startList(page)).value, '~/not', 'Tab: as far as "notes" and "nothing-here" agree');
		assert.equal(await focusId(page), 'open-path', 'Tab stays in the box');
		await page.keyboard.type('e');
		await page.keyboard.press('Tab');
		await listIs(page, ['deep/', 'latin1.txt', 'lesson.md', 'main.py', 'plain.txt', 'sample.html']);
		l = await startList(page);
		assert.equal(l.value, '~/notes/', 'one name left: Tab completes it');
		assert.ok(!l.rows.includes('paper.pdf'), 'directories first, then the files Margin opens; a PDF is not offered');
		// Down, Up, Ctrl+N, Ctrl+P move the selection
		assert.equal(l.selected, 'deep/');
		await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
		assert.equal((await startList(page)).selected, 'lesson.md');
		await chord(['Control'], 'p', page);
		assert.equal((await startList(page)).selected, 'latin1.txt');
		await chord(['Control'], 'n', page); await chord(['Control'], 'n', page);
		assert.equal((await startList(page)).selected, 'main.py');
		await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
		// Enter on a directory goes into it
		await page.keyboard.press('Enter');
		await listIs(page, ['deeper/']);
		assert.equal((await startList(page)).value, '~/notes/deep/');
		assert.equal(await page.$eval('#welcome', e => e.hidden), false, 'still the start screen');
		await page.keyboard.press('Tab');
		await listIs(page, ['deepest-directory-name/']);
		await page.keyboard.press('Tab'); await listIs(page, ['another-long-directory-name-for-the-test/']);
		await page.keyboard.press('Tab'); await listIs(page, ['essay.md']);
		await page.keyboard.press('Tab');
		assert.equal((await startList(page)).value, `~/${DEEP}/essay.md`);
		// Enter on a file opens it
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => !window.__margin.opening && window.__margin.doc?.path.endsWith('/essay.md') && document.getElementById('welcome').hidden);
		assert.equal(await page.evaluate(() => document.activeElement === document.getElementById('doc')), true, 'the keys are in the document');
		assert.ok((await measureBar(page)).names.includes('side-toggle'), 'with a document the bar has its controls');
		// back to the start screen (the palette's "Close the document")
		await page.keyboard.press(':');
		await page.waitForFunction(() => document.getElementById('palette').open);
		await page.keyboard.type('close');
		await page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'Close the document');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => !document.getElementById('welcome').hidden && document.activeElement.id === 'open-path');
		// an absolute path is understood, and what it completes to writes the home directory as ~
		await page.keyboard.type(home + '/notes/sam');
		await listIs(page, ['sample.html']);
		await page.keyboard.press('Tab');
		assert.equal((await startList(page)).value, '~/notes/sample.html');
		// dot names are listed only when a dot is typed
		await clearBox(page);
		await page.keyboard.type('~/');
		await page.waitForFunction(() => [...document.querySelectorAll('#open-list li .l')].some(l => l.textContent === 'notes/'));
		assert.ok(!(await startList(page)).rows.some(n => n.startsWith('.')));
		await page.keyboard.type('.');
		await page.waitForFunction(() => document.querySelectorAll('#open-list li').length >= 2 && [...document.querySelectorAll('#open-list li .l')].some(l => l.textContent === '.hidden.md'));
		assert.ok((await startList(page)).rows.includes('.config/'));
		// Esc closes the list and keeps what was typed
		await page.keyboard.press('Escape');
		l = await startList(page);
		assert.equal(l.shown, false); assert.equal(l.value, '~/.');
		// a directory that does not exist says so in the list
		await clearBox(page);
		await page.keyboard.type('~/nowhere/x');
		await page.waitForFunction(() => /no such directory/.test(document.getElementById('open-list').textContent));
		assert.deepEqual(s.errors, []);
	} finally { await page.close(); }
});

test('Enter and Tab pressed before the list has caught up with the typing wait for it: what was typed is opened, not an entry of the older list', async () => {
	const s = await Reader.open(browser, server, null);
	const page = s.page;
	// a slow listing (a home on the network, a large directory): the answers of the server are held back until let go
	let hold = false; const held = [];
	const letGo = () => { hold = false; for (const q of held.splice(0)) q.continue(); };
	await page.setRequestInterception(true);
	page.on('request', q => { if (hold && new URL(q.url()).pathname === '/api/ls') held.push(q); else q.continue(); });
	const state = () => page.evaluate(() => [window.__margin.doc?.name || null, !!window.__margin.opening, document.activeElement.value]);
	try {
		const listed = () => page.waitForFunction(() => [...document.querySelectorAll('#open-list li .l')].some(l => l.textContent === 'plain.txt') && document.querySelectorAll('#open-list li').length > 5, { timeout: 4000 });
		await page.keyboard.type('~/notes/');
		await listed();
		assert.equal((await startList(page)).selected, 'deep/', 'the list of the directory, its first entry selected');
		// Tab right after two letters: it completes those letters, not the entry that is selected in the list still on screen
		hold = true;
		await page.keyboard.type('pl');
		await page.keyboard.press('Tab');
		await sleep(250);
		assert.deepEqual([(await startList(page)).value, (await startList(page)).selected, held.length > 0], ['~/notes/pl', 'deep/', true], 'the list is still the old one; nothing is filled in from it');
		letGo();
		await page.waitForFunction(() => document.getElementById('open-path').value === '~/notes/plain.txt', { timeout: 4000 });
		// Enter right after the last letter of a path
		await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.press('k'); await page.keyboard.up('Control');
		await page.keyboard.type('~/notes/');
		await listed();
		hold = true;
		await page.keyboard.type('plain.txt');
		await page.keyboard.press('Enter');
		await sleep(300);
		assert.deepEqual(await state(), [null, false, '~/notes/plain.txt'], 'nothing is opened from the list of a moment ago, and the typed path stays');
		letGo();
		await page.waitForFunction(() => window.__margin.doc?.name === 'plain.txt' && !window.__margin.opening, { timeout: 6000 });
		// the same in the palette, where the list of a moment ago is the documents read before
		await page.keyboard.press('o');
		await page.waitForFunction(() => document.getElementById('palette').open && document.querySelectorAll('#pal-list li').length > 0);
		const before = await page.$eval('#pal-list li[aria-selected="true"] .l', e => e.textContent);
		hold = true;
		await page.keyboard.type('~/notes/main.p');
		await page.keyboard.press('Enter');
		await page.keyboard.type('y');                       // the reader types on before the list is there: that Enter counts for nothing
		await sleep(300);
		assert.deepEqual(await state(), ['plain.txt', false, '~/notes/main.py'], `"${before}" of the older list is not opened`);
		letGo();
		await page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'main.py', { timeout: 4000 });
		await sleep(200);
		assert.deepEqual(await state(), ['plain.txt', false, '~/notes/main.py'], 'the Enter before the last letter opened nothing');
		hold = true;
		await page.keyboard.press('Backspace'); await page.keyboard.type('y');
		await page.keyboard.press('Enter');
		letGo();
		await page.waitForFunction(() => window.__margin.doc?.name === 'main.py' && !window.__margin.opening && !document.getElementById('palette').open, { timeout: 6000 });
		assert.deepEqual(s.errors, []);
	} finally { await page.close(); }
});

test('a path that cannot be opened is said under the box: the path stays, selected, and nothing else on the screen moves', async () => {
	const s = await Reader.open(browser, server, null);
	const page = s.page;
	const state = () => page.evaluate(() => { const e = document.getElementById('open-error'), b = document.getElementById('open-path'); return { shown: !e.hidden && e.getClientRects().length > 0, text: e.textContent, role: e.getAttribute('role'), value: b.value, selected: b.selectionStart === 0 && b.selectionEnd === b.value.length, focus: document.activeElement === b, invalid: b.getAttribute('aria-invalid'), toast: document.getElementById('toast').classList.contains('on'), recentTop: document.getElementById('recent').getBoundingClientRect().top, welcome: !document.getElementById('welcome').hidden }; });
	try {
		const top0 = (await state()).recentTop;
		await page.keyboard.type('~/notes/paper.pdf');
		await listIs(page, ['paper.pdf']);                      // a file named in full is offered, whatever its kind
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => !document.getElementById('open-error').hidden);
		let e = await state();
		assert.equal(e.text, 'Cannot open ~/notes/paper.pdf: PDF is not supported. Margin opens .html, .md and text files. Convert it first: pdftohtml -s -i -noframes FILE');
		assert.deepEqual({ role: e.role, value: e.value, selected: e.selected, focus: e.focus, invalid: e.invalid, toast: e.toast, welcome: e.welcome }, { role: 'alert', value: '~/notes/paper.pdf', selected: true, focus: true, invalid: 'true', toast: false, welcome: true });
		assert.equal(e.recentTop, top0, 'the message has its place reserved: the list below does not jump');
		// typing replaces the selected path and takes the message away
		await page.keyboard.type('~/notes/nope.md');
		e = await state();
		assert.equal(e.shown, false); assert.equal(e.value, '~/notes/nope.md'); assert.equal(e.invalid, 'false');
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => !document.getElementById('open-error').hidden);
		assert.equal((await state()).text, 'Cannot open ~/notes/nope.md: no such file');
		await page.keyboard.type('~/notes/latin1.txt');
		await listIs(page, ['latin1.txt']);
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => /UTF-8/.test(document.getElementById('open-error').textContent) && !document.getElementById('open-error').hidden);
		e = await state();
		assert.equal(e.text, 'Cannot open ~/notes/latin1.txt: it is not UTF-8 text. Margin opens .html, .md and text files');
		assert.ok(e.selected && e.focus && !e.toast);
		assert.equal(e.recentTop, top0);
		// the Open button does the same as Enter
		await page.keyboard.type('~/notes/sample.html');
		await page.click('#open-form button[type=submit]');
		await page.waitForFunction(() => !window.__margin.opening && window.__margin.doc?.path.endsWith('/sample.html') && document.getElementById('welcome').hidden);
		// a document named in the address that cannot be opened ends on the start screen, with the reason
		await page.goto(server.docUrl(path.join(home, 'notes/gone.md')), { waitUntil: 'domcontentloaded' });
		await page.waitForFunction('document.documentElement.dataset.ready === "1"');
		e = await state();
		assert.ok(e.welcome && e.shown && e.selected && e.focus);
		assert.match(e.text, /^Cannot open .*\/notes\/gone\.md: no such file$/);
	} finally { await page.close(); }
});

test('the Recent list: file name always visible, age and edits, reachable with Down, opened with the digits', async () => {
	const s = await Reader.open(browser, server, null);
	const page = s.page;
	try {
		await page.waitForFunction(() => document.querySelectorAll('#recent button').length >= 4);
		const rows = () => page.evaluate(() => [...document.querySelectorAll('#recent button')].map(b => ({ k: b.querySelector('.k').textContent, t: b.querySelector('.t').textContent, n: b.querySelector('.n').textContent, p: b.querySelector('.p').textContent, full: b.querySelector('.p').title, fits: b.querySelector('.p').scrollWidth <= b.querySelector('.p').clientWidth + 1 })));
		let list = await rows();
		assert.deepEqual(list.map(x => x.k), list.map((_, i) => (i < 9 ? String(i + 1) : '')), 'each of the first nine rows shows its digit');
		assert.equal(list[0].t, 'Sample: a small network', 'the document read last is first');
		assert.match(list[0].n, /^(now|\d+ min ago) · \d+ edits$/, `when it was read and how much Claude wrote in it: ${list[0].n}`);
		for (const x of list) { assert.ok(x.full.startsWith('~/'), 'the home directory is written as ~'); assert.ok(x.fits, 'the path fits its row'); assert.equal(x.p.split('/').pop(), x.full.split('/').pop(), 'the file name is visible'); }
		const essay = list.findIndex(x => x.full.endsWith('/essay.md'));
		assert.equal(list[essay].full, `~/${DEEP}/essay.md`);
		assert.match(list[essay].p, /^~\/notes\/.*…\/another-long-directory-name-for-the-test\/essay\.md$/, `a long path is cut in the middle, its ends kept: ${list[essay].p}`);
		assert.equal(list[0].p, '~/notes/sample.html', 'a path that fits is shown whole');
		await size(624, 1020, page);
		list = await rows();
		assert.ok(list.every(x => x.fits && x.p.split('/').pop() === x.full.split('/').pop()), 'the same in a third-width tile');
		assert.equal((await measureBar(page)).height <= 40 && (await measureBar(page)).sideways <= 0, true, 'the start screen fits a third-width tile');
		await size(1280, 800, page);
		// Down from the path box goes into the list; Up comes back
		assert.equal(await focusId(page), 'open-path');
		await page.keyboard.press('ArrowDown');
		assert.equal(await page.evaluate(() => [...document.querySelectorAll('#recent button')].indexOf(document.activeElement)), 0);
		await page.keyboard.press('ArrowDown');
		assert.equal(await page.evaluate(() => [...document.querySelectorAll('#recent button')].indexOf(document.activeElement)), 1);
		await page.keyboard.press('ArrowUp'); await page.keyboard.press('ArrowUp');
		assert.equal(await focusId(page), 'open-path');
		// a digit typed after other text is text
		await page.keyboard.type('~/2');
		assert.equal(await page.$eval('#open-path', e => e.value), '~/2');
		assert.equal(await page.$eval('#welcome', e => e.hidden), false);
		await clearBox(page);
		// a digit in the empty box opens that row
		const second = list[1].full;
		await page.keyboard.press('2');
		await page.waitForFunction(p => document.getElementById('welcome').hidden && window.__margin.doc && !window.__margin.opening && p.endsWith(window.__margin.doc.path.split('/').slice(-2).join('/')), {}, second);
		assert.deepEqual(s.errors, []);
	} finally { await page.close(); }
});

test('the server takes a path in every form it gets typed or pasted in, and refuses what Margin does not show', async () => {
	const open = async p => { const res = await server.api('/api/open', { method: 'POST', body: JSON.stringify({ path: p }) }); const j = await res.json(); return { status: res.status, path: j.doc?.path, error: j.error }; };
	const lesson = path.join(home, 'notes/lesson.md'), old = path.join(home, 'Notes Archive/old one.md');
	for (const p of ['~/notes/lesson.md', '$HOME/notes/lesson.md', '${HOME}/notes/lesson.md', 'notes/lesson.md', '  ~/notes/lesson.md  ', `"${lesson}"`, `'~/notes/lesson.md'`, 'file://' + lesson, 'file://localhost' + lesson]) assert.deepEqual(await open(p), { status: 200, path: lesson, error: undefined }, p);
	for (const p of ['~/Notes Archive/old one.md', 'file://' + old.replace(/ /g, '%20'), '~/Notes\\ Archive/old\\ one.md', `'${old}'`]) assert.deepEqual(await open(p), { status: 200, path: old, error: undefined }, p);
	// one file is one document however it was named: the stored path is the canonical one
	fs.symlinkSync(lesson, path.join(home, 'link-to-lesson.md'));
	for (const p of ['~/notes//deep/../lesson.md', '~/./notes/lesson.md', '~/link-to-lesson.md']) assert.deepEqual(await open(p), { status: 200, path: lesson, error: undefined }, p);
	assert.deepEqual(await open('~/notes/paper.pdf'), { status: 415, path: undefined, error: 'Cannot open ~/notes/paper.pdf: PDF is not supported. Margin opens .html, .md and text files. Convert it first: pdftohtml -s -i -noframes FILE' });
	assert.deepEqual(await open('~/notes'), { status: 415, path: undefined, error: 'Cannot open ~/notes: it is a directory' });
	assert.deepEqual(await open('~/notes/none.md'), { status: 404, path: undefined, error: 'Cannot open ~/notes/none.md: no such file' });
	fs.writeFileSync(path.join(home, 'notes/picture.md'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
	assert.match((await open('~/notes/picture.md')).error, /it is an image\. Margin opens \.html, \.md and text files$/, 'the first bytes decide, not the name');
	// the completion route: token-protected, 500 entries at most
	const ls = async q => (await server.api('/api/ls?path=' + encodeURIComponent(q))).json();
	const got = await ls('~/notes/le');
	assert.deepEqual({ dir: got.dir, leaf: got.leaf, home: got.home, more: got.more }, { dir: '~/notes/', leaf: 'le', home, more: false });
	assert.ok(got.entries.some(e => e.name === 'lesson.md' && e.dir === false) && got.entries.some(e => e.name === 'deep' && e.dir === true));
	assert.equal((await fetch(server.base + '/api/ls?path=~/')).status, 401, 'no token, no listing');
	fs.mkdirSync(path.join(home, 'many'));
	for (let i = 0; i < 520; i++) fs.writeFileSync(path.join(home, 'many', `n${String(i).padStart(3, '0')}.md`), '');
	const many = await ls('~/many/');
	assert.equal(many.entries.length, 500); assert.equal(many.more, true);
});

test('the start screen speaks up only when something needs doing: Claude Code not signed in, with a way to check again', async () => {
	const flag = path.join(home, 'signed-in'), cmd = path.join(home, 'claude-stand-in.sh');
	fs.writeFileSync(cmd, `#!/bin/sh\nif [ -f "${flag}" ]; then echo '{"loggedIn":true,"subscriptionType":"test"}'; else echo '{"loggedIn":false}'; fi\n`, { mode: 0o755 });
	const srv = await startServer({ live: true, env: { HOME: home, MARGIN_CLAUDE_CMD: cmd } });
	const s = await Reader.open(browser, srv, null);
	try {
		await s.ev(() => window.__margin.statusReady);
		const line = () => s.page.$eval('#status-lines', e => e.textContent);
		assert.equal(await line(), 'Claude Code: not signed in. Run claude in a terminal and sign in.Check again');
		const top0 = await s.page.$eval('#recent', e => e.getBoundingClientRect().top);
		fs.writeFileSync(flag, '');
		await s.page.click('#status-lines button');
		await s.page.waitForFunction(() => document.getElementById('status-lines').textContent === '');
		assert.equal(await s.page.$eval('#recent', e => e.getBoundingClientRect().top), top0, 'the line had its place reserved: nothing moved when it went');
		assert.equal(await focusId(s.page), 'open-path');
	} finally { await s.page.close(); await srv.stop(); }
});

test('with a speech key the ask line offers talking; a recording is dropped when the window loses the keyboard', async () => {
	const mistral = await startMistral({ audio: fs.readFileSync(toneMp3()), heard: 'this must never be asked' });
	const srv = await startServer({ env: { HOME: home, MARGIN_MISTRAL_URL: mistral.url, MISTRAL_API_KEY: 'test-key-0123456789abcdef' } });
	const b2 = await startBrowser({ audio: speechWav() });
	try {
		const v = await Reader.open(b2, srv, SAMPLE);
		await v.ev(() => window.__margin.statusReady);
		assert.equal(await v.page.$eval('#ask-input', e => e.placeholder), 'Ask about this passage · hold Space to talk');
		await v.click(P, 2);
		const turns = await v.turnsDone();
		await v.page.keyboard.down('Space');
		await v.page.waitForFunction(() => /listening/.test(document.getElementById('ask-status').textContent), { timeout: 8000 });
		assert.equal(await v.ev(() => window.__margin.talking()), true);
		// another window takes the keyboard (here: another tab comes to the front)
		const other = await b2.newPage();
		await other.bringToFront();
		await v.page.waitForFunction(() => !window.__margin.talking(), { timeout: 5000 });
		await other.close();
		await v.page.bringToFront();
		await v.page.keyboard.up('Space');
		await sleep(500);
		assert.equal(mistral.calls.filter(c => c.path === '/v1/audio/transcriptions').length, 0, 'nothing was sent to be transcribed');
		assert.equal(await v.turnsDone(), turns, 'and nothing was asked');
		assert.equal(await v.page.$eval('#ask-status', e => e.textContent), '');
		// a turns reading aloud on and off, as the Audio button does
		const audio = () => v.page.$eval('#audio', e => e.getAttribute('aria-pressed'));
		assert.equal(await audio(), 'false');
		await v.click(P, 2);
		await v.page.keyboard.press('a');
		await v.page.waitForFunction(() => document.getElementById('audio').getAttribute('aria-pressed') === 'true', { timeout: 5000 });
		await v.page.keyboard.press('a');
		await v.page.waitForFunction(() => document.getElementById('audio').getAttribute('aria-pressed') === 'false', { timeout: 5000 });
		assert.deepEqual(v.errors, []);
	} finally { await b2.close(); await srv.stop(); await mistral.stop(); }
});
