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
import { startServer, startBrowser, startMistral, Reader, FIXTURES, sleep } from './harness.js';
import { toneMp3, speechWav } from './fixtures.js';

let server, browser, r, home, SAMPLE;
const P = 'main p[data-mg]';
const TILES = [[1900, 1020], [944, 1020], [944, 504], [624, 1020]];
const text = (sel, page = r.page) => page.$eval(sel, e => e.textContent);
const focusId = (page = r.page) => page.evaluate(() => (document.activeElement?.id || document.activeElement?.tagName));
const inDoc = () => r.ev(() => document.activeElement === document.getElementById('doc'));
const size = async (w, h, page = r.page) => { await page.setViewport({ width: w, height: h }); await page.evaluate(() => new Promise(f => requestAnimationFrame(() => requestAnimationFrame(f)))); await sleep(120); };
const chord = async (mods, key, page = r.page) => { for (const m of mods) await page.keyboard.down(m); await page.keyboard.press(key); for (const m of [...mods].reverse()) await page.keyboard.up(m); };
const scrollY = () => r.doc(() => window.scrollY);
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
		sideways: document.documentElement.scrollWidth - innerWidth,
		names: shown.map(e => e.id || e.textContent.trim()),
		wide: b.classList.contains('wide'),
		title: document.getElementById('doc-title').getBoundingClientRect().width,
		font: Math.min(...shown.map(e => parseFloat(getComputedStyle(e).fontSize))),
	};
});

before(async () => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-ux-'));
	for (const d of ['notes/deep/deeper/deepest-directory-name', 'Notes Archive', 'nothing-here', '.config']) fs.mkdirSync(path.join(home, d), { recursive: true });
	SAMPLE = path.join(home, 'notes/sample.html');
	fs.copyFileSync(path.join(FIXTURES, 'sample.html'), SAMPLE);
	fs.copyFileSync(path.join(FIXTURES, 'lesson.md'), path.join(home, 'notes/lesson.md'));
	fs.copyFileSync(path.join(FIXTURES, 'lesson.md'), path.join(home, 'notes/deep/deeper/deepest-directory-name/essay.md'));
	fs.copyFileSync(path.join(FIXTURES, 'lesson.md'), path.join(home, 'Notes Archive/old one.md'));
	fs.writeFileSync(path.join(home, 'notes/plain.txt'), 'first line\n    indented four\n\tone tab\n\nsecond paragraph, line one\nline two\n');
	fs.writeFileSync(path.join(home, 'notes/main.py'), 'def total(items):\n    return sum(i.price for i in items)\n\n\nprint(total([]))\n');
	fs.writeFileSync(path.join(home, 'notes/paper.pdf'), Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(64, 0xd0)]));
	fs.writeFileSync(path.join(home, 'notes/latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x63, 0x72, 0xe8, 0x6d, 0x65, 0x0a]));
	fs.writeFileSync(path.join(home, '.hidden.md'), '# hidden\n');
	server = await startServer({ env: { HOME: home } });
	browser = await startBrowser();
	r = await Reader.open(browser, server, SAMPLE);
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
		for (const [w, h] of [...TILES, [1100, 800], [760, 600], [600, 800]]) {
			await size(w, h);
			const m = await measureBar(), at = `${w}x${h}, edits ${state}`;
			assert.equal(m.height, one, `${at}: the bar is as high as one row`);
			assert.equal(m.rows, 1, `${at}: every control is on the same line`);
			assert.deepEqual(m.cut, [], `${at}: no control is cut off`);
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
	assert.deepEqual(r.errors, []);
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
	const look = await r.ev(() => { const cs = e => getComputedStyle(document.querySelector(e)); const on = cs('#side-toggle'), off = cs('#audio'), ask = cs('#ask-send'); return { on: on.backgroundColor, off: off.backgroundColor, ask: ask.backgroundColor, weight: on.fontWeight, pressed: document.getElementById('side-toggle').getAttribute('aria-pressed') }; });
	assert.equal(look.pressed, 'true');
	assert.notEqual(look.on, look.off, 'a pressed toggle looks pressed');
	assert.notEqual(look.on, look.ask, 'and is not the accent of the one primary action');
	const [cr, cg, cb] = look.on.match(/[\d.]+/g).map(Number);
	assert.ok(Math.max(cr, cg, cb) - Math.min(cr, cg, cb) < 16, `the pressed ground is neutral: ${look.on}`);
	assert.equal(look.weight, '700');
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
			const row = [...document.querySelectorAll('#ask-row > *')].filter(e => e.getClientRects().length);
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
		assert.ok(m.ask.height <= 40, `${at}: ${m.ask.height} px high`);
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
	assert.equal(await r.page.$eval('#ask-input', e => e.placeholder), 'Ask about the marked passage…  / to type', 'no speech key: talking is not offered');
	assert.equal(await r.page.$eval('#ask-extras', e => e.previousElementSibling.id + ' ' + e.childNodes.length), 'focus-chip 0', 'an empty place for the edits module, after the focus chip');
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
	assert.deepEqual(r.errors, []);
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
	assert.ok(await scrollY() >= page - 1, 'the page turned on the press, not on the release');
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
	await r.page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
	assert.equal(await r.ev(() => window.__margin.calm()), false);
	const seen = r.doc(target => new Promise(done => { const ys = []; const tick = () => { ys.push(Math.round(scrollY)); if (ys.length < 90 && Math.abs(scrollY - target) > 1) requestAnimationFrame(tick); else done(ys); }; requestAnimationFrame(tick); }), 2 * page);
	await r.page.keyboard.press('PageDown');
	const ys = await seen;
	assert.ok(ys.filter(y => y > page + 1 && y < 2 * page - 1).length >= 3, `the page glides: ${ys.slice(0, 12)}`);
	await r.settle();
	assert.ok(Math.abs(await scrollY() - 2 * page) <= 1);
	await r.page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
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
	const bar = await r.doc(id => { const m = document.getElementById('mg-focus').getBoundingClientRect(), b = document.querySelector(`[data-mg="${id}"]`).getBoundingClientRect(); return Math.abs(m.top - b.top) < 2 && getComputedStyle(document.getElementById('mg-focus')).opacity !== '0'; }, ids[i + 1]);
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
	assert.deepEqual(r.errors, []);
});
