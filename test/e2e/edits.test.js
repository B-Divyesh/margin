/**
 * edits.test.js - how Claude's writing looks and behaves inside the document.
 *
 * Every kind of edit has to be legible (a mark besides the colour, a label, enough contrast on a
 * light page, on a page that is dark by its own CSS and on a page with no colours in the dark
 * scheme), reversible (remove and undo, the original of a rewrite, hidden edits that leave a
 * trace) and reachable by key. Clicks and keys are real. The keys n, N, x and u belong to the
 * key table of the shell; where this file needs them it calls the hooks they are bound to:
 * view.nextEdit(dir), app.removeEdit(), app.undoRemove().
 *
 * Each test reads its own copy of a fixture, so no test sees the edits of another.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from './harness.js';
import { PALETTE, rgba, contrast } from '../../web/lib/mark.js';

let server, browser, seq = 0;
before(async () => { server = await startServer(); browser = await startBrowser(); });
after(async () => { await browser?.close(); await server?.stop(); });

const P = 'main p[data-mg]';
const css = hex => `rgb(${rgba(hex).slice(0, 3).join(', ')})`;

/**
 * open() - a reader on a fresh copy of a fixture.
 * @o: {scheme: 'light' | 'dark', motion: 'no-preference' | 'reduce'}. The test browser is started with a
 *     switch that reports "reduce motion"; a reader's desktop does not, so the default here is no preference.
 */
async function open(file, o = {}) {
	const copy = path.join(server.dir, `${++seq}-${file}`);
	fs.copyFileSync(path.join(FIXTURES, file), copy);
	const r = await Reader.open(browser, server, copy);
	r.media = m => r.page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: m.motion || o.motion || 'no-preference' }, { name: 'prefers-color-scheme', value: m.scheme || o.scheme || 'light' }]);
	await r.media({});
	r.docId = await r.ev(() => window.__margin.doc.id);
	r.stored = () => JSON.parse(fs.readFileSync(path.join(server.dir, 'data/docs', r.docId, 'edits.json'), 'utf8'));
	r.view = (fn, ...args) => r.ev(new Function('...a', `return (${fn})(window.__margin.view, ...a)`), ...args);
	r.reload = async () => { await r.page.reload({ waitUntil: 'domcontentloaded' }); await r.page.waitForFunction('document.documentElement.dataset.ready === "1"'); };
	r.away = () => r.page.mouse.move(6, 300, { steps: 3 });                 // the pointer rests in the left margin, over no passage
	return r;
}
/** ask() - click a paragraph and ask about it. Return: the paragraph's box and id. */
async function ask(r, nth, question) { const b = await r.click(P, nth); await r.ask(question); return b; }
const toast = r => r.ev(() => { const t = document.getElementById('toast'), b = t.querySelector('button'); return { on: t.classList.contains('on') && getComputedStyle(t).visibility === 'visible', text: t.firstChild?.textContent.trim() || '', button: b ? b.textContent : null }; });
const opacity = (r, sel, nth = 0) => r.doc((s, n) => +getComputedStyle(document.querySelectorAll(s)[n]).opacity, sel, nth);
const active = r => r.doc(() => { const a = document.activeElement; return a && { cls: a.className, edit: a.dataset.edit || null, ring: a.matches(':focus-visible'), text: a.textContent.slice(0, 40) }; });
/** tabTo() - press Tab until the keyboard is on an element that matches @sel, as a reader would. */
async function tabTo(r, sel, max = 6) {
	for (let i = 0; i < max; i++) { await r.page.keyboard.press('Tab'); if (await r.doc(s => !!document.activeElement?.matches(s), sel)) return i + 1; }
	assert.fail(`Tab did not reach ${sel} in ${max} presses; the keyboard is on ${JSON.stringify(await active(r))}`);
}

/**
 * sweep() - contrast of every piece of text Claude wrote that shows on the page, computed in the page.
 * Return: [{what, ratio}] with the WCAG ratio of the text colour (opacity counted) on what is painted behind it.
 */
const sweep = r => r.doc(() => {
	const parse = s => { const n = (String(s).match(/-?[\d.]+(e-?\d+)?/g) || []).map(Number); if (n.length < 3) return null; const k = /^color\(/.test(s) ? 255 : 1; return [n[0] * k, n[1] * k, n[2] * k, n[3] ?? 1]; };
	const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
	const lum = c => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
	const mix = (f, b, a) => [0, 1, 2].map(i => f[i] * a + b[i] * (1 - a));
	const probe = document.createElement('div'); probe.style.backgroundColor = 'Canvas'; document.documentElement.appendChild(probe);
	const canvas = parse(getComputedStyle(probe).backgroundColor).slice(0, 3); probe.remove();
	const ground = el => {                                                   // what is painted behind an element: every layer up to the canvas
		const layers = [];
		for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c && c[3] > 0) { layers.push(c); if (c[3] >= 0.999) break; } }
		return layers.reduceRight((under, c) => mix(c, under, c[3]), canvas);
	};
	const ratio = (fg, bg) => { const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a); return (hi + 0.05) / (lo + 0.05); };
	const out = [];
	for (const host of document.querySelectorAll('[data-edit]:not(.mg-gloss), .mg-def, .mg-replaced.mg-orig')) {
		if (!host.getClientRects().length) continue;
		for (const el of [host, ...host.querySelectorAll('*')]) {
			if (![...el.childNodes].some(n => n.nodeType === 3 && n.data.trim()) || !el.getClientRects().length) continue;
			let alpha = 1; for (let e = el; e; e = e.parentElement) alpha *= +getComputedStyle(e).opacity;
			if (alpha < 0.05) continue;                                         // not shown: a remove control at rest, a part of a scene that has not appeared
			const cs = getComputedStyle(el), svg = el.namespaceURI === 'http://www.w3.org/2000/svg';
			const ink = parse(svg ? cs.fill : cs.color), bg = ground(el);
			out.push({ what: `${el.localName}.${String(el.className.baseVal ?? el.className).split(' ').join('.')} "${el.textContent.trim().slice(0, 24)}"`, ratio: Math.round(ratio(mix(ink, bg, ink[3] * alpha), bg) * 100) / 100 });
		}
	}
	return out;
});
/** oneOfEach() - a note and a gloss on paragraph 1, then a rewrite, a command, a question back, a drawing and an explainer. */
async function oneOfEach(r) {
	await ask(r, 1, 'why is this so'); await ask(r, 1, 'what does this mean'); await ask(r, 2, 'rewrite this simpler');
	await ask(r, 3, 'give me the command'); await ask(r, 4, 'this is unclear'); await ask(r, 5, 'draw it'); await ask(r, 6, 'animate it');
	assert.deepEqual((await r.edits()).map(e => e.cls.split(' ')[1] + (/mg-ask/.test(e.cls) ? '-ask' : '')), ['mg-gloss', 'mg-note', 'mg-rewrite', 'mg-run', 'mg-note-ask', 'mg-draw', 'mg-scene'], 'one of each kind, in document order');
}

test('a table that stacks only when narrow is left as its author wrote it at full width', async () => {
	const r = await open('stack.html');
	const cells = () => r.doc(() => ({ width: innerWidth, head: document.querySelector('.stack thead').getClientRects().length > 0, cells: [...document.querySelectorAll('.stack tbody tr:first-child td')].map(td => ({ label: td.dataset.l, before: getComputedStyle(td, '::before').content })) }));
	await r.page.setViewport({ width: 1200, height: 800 });
	await r.frame().waitForFunction(() => innerWidth === 1200);
	let c = await cells();
	assert.deepEqual(c.cells.map(x => x.label), ['Symbol', 'Meaning', 'Example value'], 'each cell knows its column heading (the page\'s own script does not run)');
	assert.deepEqual(c.cells.map(x => x.before), ['none', 'none', 'none'], 'at 1200 px nothing is printed before a cell');
	assert.equal(c.head, true, 'the header row shows');
	await r.page.setViewport({ width: 560, height: 800 });
	await r.frame().waitForFunction(() => innerWidth === 560);
	c = await cells();
	assert.deepEqual(c.cells.map(x => x.before), ['"Symbol"', '"Meaning"', '"Example value"'], 'below 600 px the page\'s own rule labels each cell');
	assert.equal(c.head, false);
	assert.deepEqual(r.errors, []);
	await r.page.close();
});

test('a new gloss shows its answer; it is a button that keeps the author\'s colour, opens by click and by key, and can be removed and brought back', async () => {
	const r = await open('sample.html');
	const target = await r.click(P, 2);                                        // "The weighted sum is z = ..."
	const para = fn => r.doc(new Function('id', `const p = document.querySelector('[data-mg="' + id + '"]'); return (${fn})(p)`), target.id);
	const pristine = await para(p => ({ html: p.innerHTML, text: p.innerText, color: getComputedStyle(p).color }));
	await r.ask('what does this mean');
	const gloss = () => r.doc(() => {
		const g = document.querySelector('.mg-gloss'), d = g?.nextElementSibling; if (!g) return null;
		const cs = getComputedStyle(g), x = d.querySelector('.mg-x').getBoundingClientRect();
		return { text: g.textContent, role: g.getAttribute('role'), tab: g.getAttribute('tabindex'), expanded: g.getAttribute('aria-expanded'), open: g.hasAttribute('data-open'), controls: g.getAttribute('aria-controls'), color: cs.color, line: `${cs.borderBottomWidth} ${cs.borderBottomStyle} ${cs.borderBottomColor}`, tip: getComputedStyle(g, '::before').content,
			def: { id: d.id, text: d.firstChild.data.trim(), shown: d.getClientRects().length > 0, color: getComputedStyle(d).color, x: { w: x.width, h: x.height, label: d.querySelector('.mg-x').getAttribute('aria-label') } } };
	});
	let g = await gloss();
	assert.equal(g.text, 'The weighted', 'the phrase is wrapped where it stands');
	assert.equal(g.open, true, 'a new gloss arrives open');
	assert.equal(g.def.shown, true); assert.equal(g.def.text, '(a short definition of the term)', 'its answer is on the page, not behind a hover');
	assert.deepEqual([g.role, g.tab, g.expanded, g.controls], ['button', '0', 'true', g.def.id], 'it is a button that says it is expanded and what it controls');
	assert.equal(g.color, pristine.color, 'the author\'s words keep the author\'s colour');
	assert.equal(g.line, `2px dotted ${css(PALETTE.light.accent)}`, 'the mark is the underline');
	assert.equal(g.def.color, css(PALETTE.light.ink), 'the meaning is in Claude\'s colour');
	assert.equal(await para(p => p.innerText), pristine.text.replace('The weighted', 'The weighted (a short definition of the term)'), 'the meaning reads in line, after the phrase');

	// a click closes it; resting the pointer on the closed gloss shows the meaning in a box
	const box = await r.click('.mg-gloss');
	g = await gloss();
	assert.deepEqual([g.open, g.expanded, g.def.shown], [false, 'false', false], 'a click closes it');
	assert.equal(await para(p => p.innerText), pristine.text, 'closed, the paragraph reads as the author wrote it');
	await sleep(100);
	assert.equal(g.tip, '"a short definition of the term"', 'the pointer on a closed gloss shows the meaning');
	assert.equal((await active(r))?.cls || '', '', 'a click with the mouse does not leave the keyboard on the gloss');

	// by key: Tab reaches it, Enter opens, Space closes and does not page the document
	await r.away();
	await r.click(P, 1);                                                       // the keyboard starts from the paragraph above
	await tabTo(r, '.mg-gloss');
	assert.equal((await active(r)).ring, true, 'the focus ring shows');
	await r.page.keyboard.press('Enter');
	g = await gloss(); assert.deepEqual([g.open, g.expanded, g.def.shown], [true, 'true', true], 'Enter opens it');
	const y0 = await r.doc(() => scrollY);
	await r.page.keyboard.press('Space'); await sleep(350);
	g = await gloss(); assert.deepEqual([g.open, g.expanded], [false, 'false'], 'Space closes it');
	assert.equal(await r.doc(() => scrollY), y0, 'Space on the gloss does not page down');
	assert.equal(await r.ev(() => document.getElementById('ask-status').textContent), '', 'and does not start a recording');
	await r.page.keyboard.press('Enter');

	// remove it with its own control, which shows while the meaning is open; then undo
	g = await gloss();
	assert.ok(g.def.x.w >= 24 && g.def.x.h >= 24, `the remove control is ${g.def.x.w}x${g.def.x.h} px`);
	assert.equal(g.def.x.label, 'Remove this edit');
	await r.click('.mg-def > .mg-x');
	await r.frame().waitForFunction(() => !document.querySelector('.mg-gloss'));
	assert.equal(await para(p => p.innerHTML), pristine.html, 'removed: the paragraph is the author\'s again, to the letter');
	assert.equal(await para(p => p.childNodes.length), 1, 'in one piece');
	assert.deepEqual(await toast(r), { on: true, text: 'Edit removed.', button: 'Undo (u)' });
	assert.equal(r.stored()[0].removed, true);
	await r.page.click('#toast button');
	await r.frame().waitForFunction(() => !!document.querySelector('.mg-gloss'));
	g = await gloss();
	assert.deepEqual([g.text, g.open, g.def.text], ['The weighted', true, '(a short definition of the term)'], 'undo puts it back on the same words, open');
	assert.equal('removed' in r.stored()[0], false);

	// hidden, it is the author's text again; a stored gloss loads closed
	await r.click(P, 6);
	await r.page.keyboard.press('h');
	assert.equal(await para(p => p.innerText), pristine.text, 'Hide all: the text reads as written');
	g = await gloss();
	assert.equal(g.line.split(' ')[1], 'none', 'no underline'); assert.deepEqual([g.role, g.tab, g.expanded], [null, null, null], 'and no button for the keyboard to stop on');
	await r.page.keyboard.press('h');
	await r.reload();
	g = await gloss();
	assert.deepEqual([g.open, g.expanded, g.def.shown, g.role], [false, 'false', false, 'button'], 'after a reload the stored gloss waits closed');
	await r.click('.mg-gloss');
	assert.equal((await gloss()).def.shown, true, 'and opens on a click');
	assert.deepEqual(r.errors, []);
	await r.page.close();
});

test('the remove control is a 24 px target that shows under the marker and on keyboard focus; removal is undone from the toast, in place and with the original time', async () => {
	const r = await open('sample.html');
	await ask(r, 2, 'first question'); await ask(r, 2, 'second question'); await ask(r, 8, 'a question elsewhere');
	const notes = () => r.doc(() => [...document.querySelectorAll('.mg-note')].map(n => ({ id: n.dataset.edit, t: n.dataset.t, by: n.querySelector('.mg-by').textContent, text: n.querySelector('.mg-body').textContent, prev: n.previousElementSibling.dataset.mg || n.previousElementSibling.dataset.edit })));
	const [first, second, other] = await notes();
	assert.match(first.text, /first question/); assert.match(second.text, /second question/);
	assert.equal(second.prev, first.id, 'the second note stands under the first');
	const X = '.mg-note > .mg-x';

	// at rest, with the marker on another passage, no control shows
	await r.click(P, 12); await r.away();
	assert.deepEqual([await opacity(r, X, 0), await opacity(r, X, 1), await opacity(r, X, 2)], [0, 0, 0], 'at rest no remove control shows');
	// the marker on the passage: the control of the edit under it shows, without any hover
	await r.click(P, 2); await r.away();
	assert.equal(await r.view(v => v.editAtFocus()), second.id, 'the edit under the marker is the newest one of the passage');
	assert.deepEqual([await opacity(r, X, 0), await opacity(r, X, 1), await opacity(r, X, 2)], [0, 1, 0], 'the control of the edit under the marker shows');
	// a click on a note itself moves the marker beside that note
	await r.click('.mg-note', 0); await r.away();
	assert.equal(await r.view(v => v.editAtFocus()), first.id);
	assert.deepEqual([await opacity(r, X, 0), await opacity(r, X, 1)], [1, 0]);
	await sleep(260);                                                          // the marker glides to its place in 0.18 s
	const mark = await r.rect('#mg-focus'), box = await r.rect('.mg-note', 0);
	assert.ok(Math.abs(mark.y - box.y) < 1 && Math.abs(mark.h - box.h) < 1 && mark.x < box.x, 'the marker stands beside the note that was clicked');
	// keyboard focus shows it too
	await r.click(P, 8); await r.away();
	assert.equal(await opacity(r, X, 2), 1); assert.equal(await opacity(r, X, 0), 0);
	await r.click(P, 1);
	await tabTo(r, '.mg-x');
	assert.equal(await r.doc(() => document.activeElement.parentElement.dataset.edit), first.id, 'Tab from the paragraph above reaches the first note\'s control');
	assert.equal(await opacity(r, X, 0), 1, 'a control that has the keyboard shows');
	const size = await r.doc(s => [...document.querySelectorAll(s)].map(x => { const b = x.getBoundingClientRect(); return [b.width, b.height]; }), X);
	for (const [w, h] of size) assert.ok(w >= 24 && h >= 24, `remove control is ${w}x${h} px`);

	// remove the first note with the mouse: toast with a real Undo button; the record stays in the store
	const before = r.stored();
	await r.click(X, 0);
	await r.frame().waitForFunction(() => document.querySelectorAll('.mg-note').length === 2);
	assert.deepEqual(await toast(r), { on: true, text: 'Edit removed.', button: 'Undo (u)' });
	assert.equal(await r.ev(() => { const t = document.getElementById('toast'); return `${t.getAttribute('role')} ${t.querySelector('button').localName} ${getComputedStyle(t).pointerEvents}`; }), 'status button auto', 'the toast is announced and its button takes clicks');
	await r.page.waitForFunction(id => fetch(`/api/doc/${id}/edits`).then(x => x.json()).then(j => j.edits.length === 2), {}, r.docId);
	let stored = r.stored();
	assert.equal(stored.length, 3); assert.equal(stored[0].removed, true, 'the removed record is kept, marked removed');
	assert.deepEqual((await notes()).map(n => n.id), [second.id, other.id]);

	// Undo: back above the second note, same time, same label; the stored record is what it was
	await r.page.click('#toast button');
	await r.frame().waitForFunction(() => document.querySelectorAll('.mg-note').length === 3);
	assert.deepEqual(await notes(), [first, second, other], 'the note is back in its place, with its time and label');
	assert.deepEqual(r.stored(), before, 'the store reads as before the removal');
	assert.equal((await toast(r)).text, 'Edit restored.');

	// two removals, two undos, newest first; the hook the u key calls
	await r.click(X, 1); await r.frame().waitForFunction(() => document.querySelectorAll('.mg-note').length === 2);
	await r.click(X, 1); await r.frame().waitForFunction(() => document.querySelectorAll('.mg-note').length === 1);
	assert.deepEqual((await notes()).map(n => n.id), [first.id]);
	assert.equal(await r.ev(() => window.__margin.undoRemove()), true);
	assert.deepEqual((await notes()).map(n => n.id), [first.id, other.id], 'the edit removed last comes back first');
	assert.equal(await r.ev(() => window.__margin.undoRemove()), true);
	assert.deepEqual(await notes(), [first, second, other]);
	assert.equal(await r.ev(() => window.__margin.undoRemove()), false, 'nothing is left to bring back');
	assert.equal((await toast(r)).text, 'No removed edit to bring back.');

	// the toast stays for 8 s; after it the hook still brings the edit back
	await r.click(X, 2); await r.frame().waitForFunction(() => document.querySelectorAll('.mg-note').length === 2);
	const t0 = Date.now();
	await sleep(7000);
	assert.equal((await toast(r)).on, true, 'the toast still shows after 7 s');
	await sleep(8700 - (Date.now() - t0));
	assert.equal((await toast(r)).on, false, 'and is gone after 8.7 s');
	assert.equal(await r.ev(() => document.activeElement === document.querySelector('#toast button')), false);
	assert.equal(await r.ev(() => window.__margin.undoRemove()), true, 'the removal can still be undone');
	assert.deepEqual(await notes(), [first, second, other]);
	// a removal that the server refuses puts the edit back and says so
	await r.view(v => v.apply({ id: 'never-stored', t: Date.now(), tag: 'note', anchor: v.anchorFor(v.blocks[9].id), attrs: {}, content: '<p>Not in the store.</p>' }, { quiet: true }));
	await r.click('[data-edit="never-stored"] > .mg-x');
	await r.page.waitForFunction(() => /^Could not remove/.test(document.getElementById('toast').textContent));
	assert.equal(await r.doc(() => !!document.querySelector('[data-edit="never-stored"]')), true, 'the edit the server does not know is shown again');
	assert.deepEqual(r.errors.filter(e => !/404/.test(e)), []);
	await r.page.close();
});

test('a rewrite is a ruled block with a label, and "original" shows the author\'s paragraph struck above it, by mouse and by key', async () => {
	const r = await open('sample.html');
	const target = await ask(r, 3, 'rewrite this more simply');
	const state = () => r.doc(id => {
		const o = document.querySelector(`[data-mg="${id}"]`), w = o.nextElementSibling, cs = getComputedStyle(w), b = w.querySelector('.mg-orig-btn'), oc = getComputedStyle(o);
		const or = o.getBoundingClientRect(), wr = w.getBoundingClientRect();
		return { tag: w.localName, role: w.getAttribute('role'), rule: `${cs.borderLeftWidth} ${cs.borderLeftStyle} ${cs.borderLeftColor}`, ground: cs.backgroundColor, shadow: cs.boxShadow, by: w.querySelector('.mg-by').textContent, body: w.querySelector('.mg-body').textContent,
			button: { text: b.textContent, pressed: b.getAttribute('aria-pressed'), name: b.localName }, original: { shown: o.getClientRects().length > 0, struck: oc.textDecorationLine, above: or.bottom <= wr.top + 0.5, text: o.textContent } };
	}, target.id);
	// a new edit is ringed for 1.6 s so the eye finds it; the ring fades and leaves nothing
	assert.match((await state()).shadow, /0px 0px 0px 3px$/, 'a new edit is ringed');
	await r.frame().waitForFunction(() => getComputedStyle(document.querySelector('.mg-rewrite')).boxShadow === 'none', { timeout: 4000 });
	let s = await state();
	assert.equal(s.tag, 'p'); assert.equal(s.role, null, 'the rewrite stays a paragraph');
	assert.equal(s.rule, `3px solid ${css(PALETTE.light.accent)}`, 'marked by a rule'); assert.equal(s.ground, css(PALETTE.light.bg), 'and a ground, like a note');
	assert.equal(s.shadow, 'none', 'no tick beside the first letter');
	assert.match(s.by, /^Claude rewrote · \d{1,2}[:.]\d\d/); assert.match(s.body, /^Plain version: /);
	assert.deepEqual(s.button, { text: 'original', pressed: 'false', name: 'button' });
	assert.equal(s.original.shown, false, 'the author\'s paragraph is hidden');

	// with the mouse
	await r.click('.mg-orig-btn');
	s = await state();
	assert.deepEqual([s.original.shown, s.original.struck, s.original.above, s.button.pressed], [true, 'line-through', true, 'true'], 'the original shows struck through, above the rewrite');
	assert.match(s.original.text, /^With x = \(2, 3\)/);
	assert.equal((await active(r))?.cls || '', '', 'the button does not keep the keyboard after a click');
	await r.click('.mg-orig-btn');
	s = await state(); assert.deepEqual([s.original.shown, s.button.pressed], [false, 'false'], 'a second click hides it again');

	// by key: the marker goes to the edit, Tab reaches the button, Enter and Space press it
	await r.click(P, 1);
	assert.equal(await r.view(v => v.nextEdit(1)), true);
	assert.deepEqual(await active(r).then(a => [/mg-rewrite/.test(a.cls), a.ring]), [true, true], 'the keyboard is on the rewrite');
	await r.page.keyboard.press('Tab');
	assert.match((await active(r)).cls, /mg-orig-btn/, 'Tab goes to "original"');
	await r.page.keyboard.press('Enter');
	s = await state(); assert.deepEqual([s.original.shown, s.button.pressed], [true, 'true'], 'Enter shows the original');
	const y0 = await r.doc(() => scrollY);
	await r.page.keyboard.press('Space'); await sleep(350);
	s = await state(); assert.deepEqual([s.original.shown, s.button.pressed], [false, 'false'], 'Space hides it');
	assert.equal(await r.doc(() => scrollY), y0, 'and does not page the document');
	await r.page.keyboard.press('Enter');

	// the state belongs to the edit and is not stored: hide all gives the plain original, a reload starts closed
	await r.click(P, 6);
	await r.page.keyboard.press('h');
	s = await r.doc(id => { const o = document.querySelector(`[data-mg="${id}"]`); return { shown: o.getClientRects().length > 0, struck: getComputedStyle(o).textDecorationLine, opacity: getComputedStyle(o).opacity, rewrite: o.nextElementSibling.getClientRects().length > 0 }; }, target.id);
	assert.deepEqual(s, { shown: true, struck: 'none', opacity: '1', rewrite: false }, 'Hide all: the author\'s paragraph, not struck');
	await r.page.keyboard.press('h');
	assert.equal((await state()).original.shown, true, 'shown again with the edits, the original is still open');
	assert.deepEqual(Object.keys(r.stored()[0]).sort(), ['anchor', 'attrs', 'content', 'id', 'question', 'source', 't', 'tag', 'turn'], 'nothing about it is stored');
	await r.reload();
	s = await state(); assert.deepEqual([s.original.shown, s.button.pressed], [false, 'false'], 'after a reload the original is hidden again');
	assert.deepEqual(r.errors, []);
	await r.page.close();
});
