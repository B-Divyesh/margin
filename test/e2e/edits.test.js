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
import test, { before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from './harness.js';
import { PALETTE, rgba, contrast } from '../../web/lib/mark.js';

let server, browser, seq = 0;
const opened = [];
before(async () => { server = await startServer(); browser = await startBrowser(); });
after(async () => { await browser?.close(); await server?.stop(); });
// A reader holds connections to the server for as long as its page lives, and a browser opens only a few
// to one host: the page of a failed test must not starve the tests after it.
afterEach(async () => { for (const r of opened.splice(0)) await r.page.close().catch(() => {}); });

const P = 'main p[data-mg]';
const css = hex => `rgb(${rgba(hex).slice(0, 3).join(', ')})`;

/**
 * open() - a reader on a fresh copy of a fixture.
 * @o: {scheme: 'light' | 'dark', motion: 'no-preference' | 'reduce'}. Without @o.motion the page reports no
 *     preference, as every page of the test browser does (harness.js).
 */
async function open(file, o = {}) {
	const copy = path.join(server.dir, `${++seq}-${file}`);
	fs.copyFileSync(path.join(FIXTURES, file), copy);
	const r = await Reader.open(browser, server, copy);
	opened.push(r);
	r.media = m => r.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: m.scheme || o.scheme || 'light' }, ...(m.motion || o.motion ? [{ name: 'prefers-reduced-motion', value: m.motion || o.motion }] : [])]);
	await r.media({});
	return equip(r);
}
/** equip() - what the tests ask of a reader besides its gestures: the stored edits, a look into the view, a reload. */
async function equip(r) {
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
			const cross = el.matches('.mg-x');                                  // its cross is drawn by ::before
			if (!(cross || [...el.childNodes].some(n => n.nodeType === 3 && n.data.trim())) || !el.getClientRects().length) continue;
			let alpha = 1; for (let e = el; e; e = e.parentElement) alpha *= +getComputedStyle(e).opacity;
			if (alpha < 0.05) continue;                                         // not shown: a remove control at rest, a part of a scene that has not appeared
			const cs = getComputedStyle(el, cross ? '::before' : undefined), svg = el.namespaceURI === 'http://www.w3.org/2000/svg';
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
	assert.equal(g.def.color, css(PALETTE.light.say), 'the meaning is in Claude\'s colour');
	assert.equal(await para(p => p.innerText), pristine.text.replace('The weighted', 'The weighted (a short definition of the term)'), 'the meaning reads in line, after the phrase');

	// a click closes it; resting the pointer on the closed gloss shows the meaning in a box
	const box = await r.click('.mg-gloss');
	g = await gloss();
	assert.deepEqual([g.open, g.expanded, g.def.shown], [false, 'false', false], 'a click closes it');
	assert.equal(await para(p => p.innerText), pristine.text, 'closed, the paragraph reads as the author wrote it');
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
	// the marker glides to its place in 0.18 s
	await r.frame().waitForFunction(() => { const m = document.getElementById('mg-focus').getBoundingClientRect(), n = document.querySelector('.mg-note').getBoundingClientRect(); return Math.abs(m.top - n.top) < 1 && Math.abs(m.height - n.height) < 1; }, { timeout: 3000 });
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
	assert.equal(s.rule, `2px solid ${css(PALETTE.light.accent)}`, 'marked by a rule'); assert.equal(s.ground, css(PALETTE.light.bg), 'and a ground, like a note');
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
});

test('an edit that is still being written is not removed: the hook behind x refuses it and says how to stop it', async () => {
	const r = await open('sample.html');
	await ask(r, 2, 'first question');
	const first = (await r.edits())[0].id;
	await r.click(P, 2);
	await r.ask('a slow answer', { wait: false });                          // about 3 s of writing
	await r.frame().waitForFunction(() => (document.querySelector('.mg-note.mg-live .mg-body')?.textContent.length || 0) > 60, { timeout: 8000 });
	const live = await r.doc(() => document.querySelector('.mg-note.mg-live').dataset.edit);
	assert.equal(await r.doc(() => !!document.querySelector('.mg-note.mg-live .mg-x')), false, 'an edit that is being written has no remove control');
	assert.equal(await r.view(v => v.editAtFocus()), live, 'the edit under the marker is the one being written, not the note before it');
	assert.equal(await r.ev(() => window.__margin.removeEdit()), false, 'the hook removes nothing');
	assert.deepEqual(await toast(r), { on: true, text: 'This edit is still being written. Esc stops it.', button: null });
	assert.equal(await r.view((v, id) => v.remove(id), live), null, 'nor does the view');
	assert.deepEqual((await r.edits()).map(e => e.id), [first, live], 'both notes stand');
	assert.equal(await r.doc(() => !!document.querySelector('.mg-note.mg-live')), true, 'and the answer is still being written');
	// the answer goes on to its end, on the page and into the store
	await r.page.waitForFunction(() => (window.__margin.turnsDone || 0) > 1, { timeout: 20e3 });
	const done = (await r.edits()).find(e => e.id === live);
	assert.equal(done.shown, true); assert.match(done.text, /^This note arrives slowly/);
	await r.page.waitForFunction(id => fetch(`/api/doc/${id}/edits`).then(x => x.json()).then(j => j.edits.length === 2), {}, r.docId);
	assert.deepEqual(r.stored().map(e => [e.id, e.removed === true, e.content.length > 600]), [[first, false, false], [live, false, true]], 'the whole answer is stored once');
	// finished, it is removed like any other edit
	assert.equal(await r.ev(() => window.__margin.removeEdit()), true);
	assert.deepEqual((await r.edits()).map(e => e.id), [first]);
	assert.deepEqual(await toast(r), { on: true, text: 'Edit removed.', button: 'Undo (u)' });
	assert.deepEqual(r.errors, []);
});

test('notes on a list item stay in view when the item is rewritten and are not struck with its original; the keys reach only edits that are on the page', async () => {
	const r = await open('sample.html');
	const LI = 'main ul > li[data-mg]', list = () => r.doc(() => document.querySelector('main ul').innerText);
	const pristine = await list();
	await r.click(LI, 0); await r.ask('why is this so');
	await r.click(LI, 0); await r.ask('rewrite this simpler');
	const state = () => r.doc(sel => {
		const li = document.querySelector(sel), w = li.nextElementSibling;
		return { original: { shown: li.getClientRects().length > 0, struck: getComputedStyle(li).textDecorationLine }, rewrite: w.classList.contains('mg-rewrite') && w.getClientRects().length > 0,
			notes: [...document.querySelectorAll('main ul .mg-note')].map(n => ({ text: n.querySelector('.mg-body').textContent.slice(0, 24), shown: n.getClientRects().length > 0, in: n.parentElement === li ? 'item' : n.parentElement === w ? 'rewrite' : 'elsewhere', struck: !!n.closest('.mg-orig') })) };
	}, LI);
	const first = { text: 'Mock answer to why is th', shown: true, in: 'rewrite', struck: false };
	let s = await state();
	assert.deepEqual([s.original.shown, s.rewrite], [false, true], 'the rewrite stands for the item');
	assert.deepEqual(s.notes, [first], 'the note that was on the item shows, inside the rewrite');
	// a question about the rewritten item: its answer is on the page too
	await r.click('.mg-rewrite'); await r.ask('and how does that follow');
	const second = { ...first, text: 'Mock answer to and how d' };
	assert.deepEqual((await state()).notes, [first, second], 'the answer to a question about a rewritten item shows, after the first');
	await r.click('.mg-rewrite > .mg-orig-btn');
	s = await state();
	assert.deepEqual(s.original, { shown: true, struck: 'line-through' }, 'the author\'s item shows struck through');
	assert.deepEqual(s.notes, [first, second], 'Claude\'s notes are not inside what is struck');

	// what the keys reach is what the reader sees: an edit that is not laid out is neither a stop nor under the marker
	const seen = await r.doc(() => [...document.querySelectorAll('[data-edit]')].filter(e => e.getClientRects().length > 0).map(e => e.dataset.edit));
	assert.equal(seen.length, 3);
	await r.click('main h1');
	const walked = [];
	for (let i = 0; i < 5 && await r.view(v => v.nextEdit(1)); i++) { walked.push(await r.view(v => v.focus.edit)); assert.equal(await r.view(v => v.editAtFocus()), walked.at(-1)); }
	assert.deepEqual(walked, seen, 'the stops are the edits on the page, in page order');

	// the rewrite removed: the notes are back in the author's item; undone: in the rewrite again
	await r.click('.mg-rewrite'); await r.click('.mg-rewrite > .mg-x');
	await r.frame().waitForFunction(() => !document.querySelector('.mg-rewrite'));
	assert.deepEqual(await r.doc(sel => [...document.querySelector(sel).querySelectorAll(':scope > .mg-note')].map(n => n.checkVisibility()), LI), [true, true], 'without the rewrite the notes stand in the item again');
	await r.page.click('#toast button');
	await r.frame().waitForFunction(() => !!document.querySelector('.mg-rewrite'));
	assert.deepEqual((await state()).notes, [first, second], 'with the rewrite back, in the rewrite');
	// Hide all: the list reads as the author wrote it
	await r.click(P, 6); await r.page.keyboard.press('h');
	assert.equal(await list(), pristine, 'Hide all: the list is the author\'s');
	assert.deepEqual(r.errors, []);
});

test('every block edit says who wrote it and when, run in with its first line and in the page\'s own face', async () => {
	const r = await open('sample.html');
	await oneOfEach(r);
	const labels = await r.doc(() => [...document.querySelectorAll('[data-edit]:not(.mg-gloss)')].map(el => {
		const by = el.querySelector(':scope > .mg-by'), body = el.querySelector(':scope > .mg-body'), cs = getComputedStyle(by);
		const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT); let first = null; while ((first = walker.nextNode()) && !first.data.trim());
		const text = el.matches('.mg-draw, .mg-scene') ? null : first;         // a drawing or an explainer has a figure, not a first line
		let sameLine = null, baseline = null;
		if (text) {
			const box = n => { const range = document.createRange(); range.selectNodeContents(n); return range.getClientRects()[0]; };
			const words = box(text), label = box(by.firstChild);
			sameLine = label.right <= words.left && label.top >= words.top - 1 && label.bottom <= words.bottom + 1;
			// a zero-size inline-block sits with its bottom edge on the baseline of the line it is in
			const probe = () => { const p = document.createElement('span'); p.style.cssText = 'display:inline-block;width:0;height:0'; return p; };
			const a = probe(), b = probe(); by.appendChild(a); text.before(b);
			baseline = Math.abs(a.getBoundingClientRect().bottom - b.getBoundingClientRect().bottom); a.remove(); b.remove();
		}
		const h0 = el.offsetHeight; by.style.display = 'none'; const h1 = el.offsetHeight; by.style.display = '';
		return { kind: el.className.split(' ')[1] + (el.classList.contains('mg-ask') ? '-ask' : ''), text: by.textContent, title: by.title, face: cs.fontFamily === getComputedStyle(el).fontFamily, select: cs.userSelect, sameLine, baseline, cost: h0 - h1, first: by === el.firstElementChild };
	}));
	const time = String.raw`\d{1,2}[:.]\d\d( [AP]M)?`;
	assert.deepEqual(labels.map(l => l.kind), ['mg-note', 'mg-rewrite', 'mg-run', 'mg-note-ask', 'mg-draw', 'mg-scene']);
	for (const l of labels) {
		assert.match(l.text, new RegExp(`^${l.kind === 'mg-rewrite' ? 'Claude rewrote' : l.kind === 'mg-note-ask' ? 'Claude asks' : 'Claude'} · ${time}$`), `${l.kind} is labelled "${l.text}"`);
		assert.match(l.title, /^Claude · .+ · “.+”$/, 'the full date and the question are in its tooltip');
		assert.equal(l.face, true, `${l.kind}: the label is set in the face of the text around it`);
		assert.equal(l.select, 'none', 'copying the text does not copy the label');
		assert.equal(l.first, true);
		if (l.sameLine == null) continue;                                       // a drawing or an explainer: the label stands over the figure
		assert.equal(l.sameLine, true, `${l.kind}: the label stands before the first words, on their line`);
		assert.ok(l.baseline <= 1, `${l.kind}: the label is ${l.baseline.toFixed(2)} px off the baseline of the words`);
	}
	const cost = Object.fromEntries(labels.map(l => [l.kind, l.cost]));
	assert.equal(cost['mg-run'], 0, 'the label adds no height to a command');
	assert.equal(cost['mg-note-ask'], 0, 'nor to a question back');
	assert.equal(cost['mg-note'], 0, 'nor to a one-line note');
	assert.equal((await r.edits()).find(e => /mg-note/.test(e.cls)).text.startsWith('Claude'), false, 'the label is not part of what Claude said');

	// an edit of another day carries its date, one of another year the year too
	const day = 86400e3, old = Date.now() - 3 * day, older = Date.now() - 500 * day;
	await r.view((v, a, b) => { for (const [id, t] of [['old-1', a], ['old-2', b]]) v.apply({ id, t, tag: 'note', anchor: v.anchorFor(v.blocks[12].id), attrs: {}, content: '<p>An older note.</p>' }, { quiet: true }); }, old, older);
	const dated = await r.doc((a, b) => ({ got: ['old-1', 'old-2'].map(id => document.querySelector(`[data-edit="${id}"] > .mg-by`).textContent),
		want: [`Claude · ${new Intl.DateTimeFormat([], { day: 'numeric', month: 'short' }).format(a)}`, `Claude · ${new Intl.DateTimeFormat([], { day: 'numeric', month: 'short', year: 'numeric' }).format(b)}`] }), old, older);
	if (new Date(old).getFullYear() === new Date().getFullYear()) assert.equal(dated.got[0], dated.want[0], 'an edit of three days ago shows its date');
	assert.equal(dated.got[1], dated.want[1], 'an edit of another year shows the year');
	assert.doesNotMatch(dated.got[1], /\d:\d\d/, 'and no time of day');
	assert.deepEqual(r.errors, []);
});

test('in a Markdown and a plain-text page the label of a rewrite takes one line, and the rewrite\'s next lines start at its left edge', async () => {
	// The generated page sheet (src/page.css) must give the body a unitless line height. In px it is inherited as
	// it is: the label, set at .72em, stood 30 px tall in a 28 px line, and line 2 started under the label's right edge.
	for (const [file, nth, width] of [['prd.md', 1, 1280], ['plain.txt', 1, 760]]) {                // text is 100 columns wide: narrower, so the rewrite wraps
		const r = await open(file);
		await r.page.setViewport({ width, height: 800 });
		await r.frame().waitForFunction(w => innerWidth <= w, {}, width);
		await ask(r, nth, 'rewrite this simpler');
		const m = await r.doc(() => {
			const w = document.querySelector('.mg-rewrite'), by = w.querySelector(':scope > .mg-by'), body = w.querySelector(':scope > .mg-body'), cs = getComputedStyle(w);
			const rects = []; const walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
			for (let n; (n = walk.nextNode());) { const g = document.createRange(); g.selectNodeContents(n); rects.push(...[...g.getClientRects()].filter(x => x.width > 0)); }
			const lines = new Map();                                             // line top -> left of its first word
			for (const x of rects) { const k = Math.round(x.top); lines.set(k, Math.min(lines.get(k) ?? Infinity, x.left)); }
			const box = w.getBoundingClientRect();
			return { plain: document.body.classList.contains('plain'), line: (c => parseFloat(c.lineHeight) * (c.lineHeight.endsWith('px') ? 1 : parseFloat(c.fontSize)))(getComputedStyle(body)), label: by.getBoundingClientRect().height,
				left: box.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft), starts: [...lines.entries()].sort((a, b) => a[0] - b[0]).map(e => Math.round(e[1] * 10) / 10) };
		});
		const what = `${file} (${m.plain ? 'plain text' : 'Markdown'})`;
		assert.equal(m.plain, file.endsWith('.txt'), what);
		assert.ok(m.starts.length >= 2, `${what}: the rewrite takes ${m.starts.length} line(s) at ${width} px; the check needs two`);
		assert.ok(m.label <= m.line + 0.5, `${what}: the label is ${m.label} px tall in a ${m.line} px line`);
		for (const [i, x] of m.starts.slice(1).entries()) assert.ok(Math.abs(x - m.left) <= 1, `${what}: line ${i + 2} of the rewrite starts at x ${x}, its box's content at ${m.left}`);
		assert.deepEqual(r.errors, []);
	}
});

test('the marker of the passage in focus is neutral: the accent belongs to Claude\'s writing', async () => {
	const r = await open('sample.html');
	await r.click(P, 2);
	const m = await r.doc(() => { const e = document.getElementById('mg-focus'), cs = getComputedStyle(e); return { source: e.dataset.source, bg: cs.backgroundColor, w: cs.width }; });
	assert.deepEqual(m, { source: 'click', bg: css(PALETTE.light.mark), w: '2px' });
	const mark = rgba(PALETTE.light.mark), sat = c => (Math.max(...c.slice(0, 3)) - Math.min(...c.slice(0, 3))) / Math.max(...c.slice(0, 3));
	assert.ok(sat(mark) < 0.25 && sat(rgba(PALETTE.light.accent)) > 0.6, 'the marker is a grey, the accent is not');
	assert.ok(contrast(mark, [255, 255, 255]) >= 3, 'and it is seen on white: ' + contrast(mark, [255, 255, 255]).toFixed(2));
	// the pointer of the eye tracker is the same grey, dotted
	await r.view(v => v.setFocus(v.blocks[4].id, 'gaze'));
	const g = await r.doc(() => { const e = document.getElementById('mg-focus'), cs = getComputedStyle(e); return { source: e.dataset.source, line: `${cs.borderLeftWidth} ${cs.borderLeftStyle} ${cs.borderLeftColor}` }; });
	assert.deepEqual(g, { source: 'gaze', line: `2px dotted ${css(PALETTE.light.mark)}` });
});

for (const [name, file, scheme, tone] of [['a light page', 'sample.html', 'light', 'light'], ['a page that is dark by its own CSS', 'dark.html', 'light', 'dark'], ['a page with no colours, in the dark scheme', 'nocolor.html', 'dark', 'dark']]) {
	test(`on ${name} Claude's writing takes the ${tone} palette and every text of it reaches 4.5:1`, async () => {
		const r = await open(file, { scheme });
		await r.reload();                                                       // the page is loaded under this scheme, not switched to it
		const seen = await r.doc(() => { const cs = getComputedStyle(document.body); return { tone: document.documentElement.dataset.mgTone, text: cs.color, scheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light' }; });
		assert.equal(seen.scheme, scheme, 'the desktop scheme is ' + scheme);
		assert.equal(seen.tone, tone, `the page measures ${tone}`);
		assert.equal(await r.view(v => v.tone), tone);
		const ground = await r.view(v => v.ground);
		assert.ok(contrast(rgba(seen.text), ground) >= 4.5, `the measured ground ${ground} is the one the page's own text is read on (${contrast(rgba(seen.text), ground).toFixed(1)}:1)`);
		await oneOfEach(r);
		await r.click('.mg-orig-btn');                                          // the struck original counts too
		for (let i = 0; i < 2; i++) await r.click('.mg-scene .ctl button:nth-child(3)');      // Next, twice: every part of the explainer is on
		assert.equal(await r.doc(() => document.querySelector('.mg-scene .n').textContent), '3 / 3');
		assert.equal(await r.doc(() => document.querySelector('.mg-gloss').hasAttribute('data-open')), true, 'the gloss is open');
		await r.click('.mg-note'); await r.away();                              // the marker is on a note: its remove control shows
		await r.frame().waitForFunction(() => ![...document.querySelectorAll('.mg-flash')].some(e => getComputedStyle(e).boxShadow !== 'none'), { timeout: 5000 });
		const pal = PALETTE[tone];
		const style = await r.doc(() => { const q = s => getComputedStyle(document.querySelector(s)); return { note: q('.mg-note').backgroundColor, ink: q('.mg-note').color, by: q('.mg-by').color, rule: q('.mg-note').borderLeftColor, gloss: q('.mg-gloss').borderBottomColor, def: q('.mg-def').backgroundColor, mark: q('#mg-focus').backgroundColor }; });
		assert.deepEqual(style, { note: css(pal.bg), ink: css(pal.ink), by: css(pal.accent), rule: css(pal.accent), gloss: css(pal.accent), def: css(pal.bg), mark: css(pal.mark) }, 'the palette in use');
		const all = await sweep(r);
		// the sweep must have seen every style Claude writes in, or it proves nothing
		const kinds = ['span.mg-by', 'span.mg-body', 'button.mg-btn.mg-orig-btn', 'button.mg-x', 'span.mg.mg-def', 'button.mg-btn "Put in terminal"', 'code.mg-body', 'p.cap', 'span.n', 'button.mg-btn "Next"', 'text.', 'p.mg-replaced.mg-orig', 'b.', 'sub.'];
		for (const k of kinds) assert.ok(all.some(x => x.what.startsWith(k)), `the sweep saw ${k}: ${all.map(x => x.what).join(' | ')}`);
		assert.ok(all.length >= 30, `${all.length} texts measured`);
		const low = all.filter(x => x.ratio < 4.5);
		assert.deepEqual(low, [], `texts under 4.5:1 on ${name}`);
		// what is not text: the rule, the underline and the marker need 3:1 against the page
		for (const [what, c] of [['rule', pal.accent], ['marker', pal.mark]]) assert.ok(contrast(rgba(c), ground) >= 3, `${what} on the page: ${contrast(rgba(c), ground).toFixed(2)}:1`);
		assert.deepEqual(r.errors, []);
		await r.shot(`edits-${tone}-${file.replace('.html', '')}`);
	});
}

/** styled() - a reader on a small page with the style sheet @style; @more: markup after its two paragraphs. */
async function styled(style, more = '') {
	const file = path.join(server.dir, `${++seq}-styled.html`);
	fs.writeFileSync(file, `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>A page of its own</title><style>${style}</style></head><body><main><h1>A page of its own</h1><p>The weighted sum is z = w1*x1 + w2*x2 + b. Each weight states how much one input matters.</p><p>A second paragraph, long enough to be a block of its own.</p>${more}</main></body></html>`);
	const r = await Reader.open(browser, server, file);
	opened.push(r);
	return equip(r);
}
/** written() - ask for a note and return the colours it is written in. */
async function written(r) {
	await ask(r, 1, 'why is this so');
	return r.doc(() => { const cs = getComputedStyle(document.querySelector('.mg-note')); return { ink: cs.color, ground: cs.backgroundColor }; });
}

test('a page whose background is a picture or a gradient is judged by the colour of its text', async () => {
	for (const [name, style, tone] of [['dark gradient', 'body{background:linear-gradient(#101020,#202040);color:#e0e0e0}', 'dark'], ['light gradient', 'body{background:linear-gradient(#ffffff,#e8e8f0);color:#222222}', 'light']]) {
		const r = await styled(style);
		assert.equal(await r.doc(() => getComputedStyle(document.body).backgroundColor), 'rgba(0, 0, 0, 0)', 'the page paints no colour that could be measured');
		assert.equal(await r.ev(() => window.__margin.view.tone), tone, `a ${name} with ${tone === 'dark' ? 'light' : 'dark'} text measures ${tone}`);
		assert.deepEqual(await written(r), { ink: css(PALETTE[tone].ink), ground: css(PALETTE[tone].bg) }, `Claude writes in the ${tone} palette`);
		assert.deepEqual(r.errors, []);
	}
});

test('a page that writes its colours in another colour space (oklch, lab, display-p3) is measured as it is painted', async () => {
	const pages = [
		['oklch(0.2 0.02 260)', 'oklch(0.92 0 0)', 'dark'], ['oklch(0.98 0.01 90)', 'oklch(0.25 0 0)', 'light'], ['lab(10 0 0)', 'lab(90 0 0)', 'dark'],
		['color(display-p3 0.08 0.08 0.1)', 'color(display-p3 0.9 0.9 0.9)', 'dark'], ['color-mix(in oklab, black 90%, blue)', '#eeeeee', 'dark'],
	];
	for (const [ground, ink, tone] of pages) {
		const r = await styled(`body{background:${ground};color:${ink}}`);
		const seen = await r.doc(() => getComputedStyle(document.body).backgroundColor);
		assert.doesNotMatch(seen, /^rgb/, `the browser reports ${ground} in its own colour space: ${seen}`);
		const m = await r.ev(() => { const v = window.__margin.view; return { tone: v.tone, ground: v.ground }; });
		assert.equal(m.tone, tone, `${ground} measures ${tone}`);
		assert.ok(m.ground.every(v => Number.isInteger(v) && v >= 0 && v <= 255), `the ground is told as sRGB bytes: ${m.ground}`);
		assert.ok(tone === 'dark' ? contrast(m.ground, [255, 255, 255]) > 12 : contrast(m.ground, [0, 0, 0]) > 12, `and is the colour that is painted: ${m.ground}`);
		assert.deepEqual(await written(r), { ink: css(PALETTE[tone].ink), ground: css(PALETTE[tone].bg) }, `Claude writes in the ${tone} palette on ${ground}`);
		assert.deepEqual(r.errors, []);
		await r.page.close();
	}
});

test('the palette follows the page when the desktop scheme changes under a page that allows both', async () => {
	const r = await open('nocolor.html', { scheme: 'light' });
	await ask(r, 1, 'why is this so');
	const look = () => r.doc(() => ({ tone: document.documentElement.dataset.mgTone, ground: getComputedStyle(document.querySelector('.mg-note')).backgroundColor }));
	assert.deepEqual(await look(), { tone: 'light', ground: css(PALETTE.light.bg) });
	const heard = r.ev(() => new Promise(done => { window.__margin.view.hooks.onTone = (tone, ground) => done({ tone, ground }); }));
	await r.media({ scheme: 'dark' });
	await r.frame().waitForFunction(() => document.documentElement.dataset.mgTone === 'dark', { timeout: 3000 });
	assert.deepEqual(await look(), { tone: 'dark', ground: css(PALETTE.dark.bg) });
	const told = await heard;
	assert.equal(told.tone, 'dark', 'the shell is told the new tone'); assert.ok(contrast(told.ground, [255, 255, 255]) > 15, 'and the measured ground');
	assert.deepEqual((await sweep(r)).filter(x => x.ratio < 4.5), []);
	await r.media({ scheme: 'light' });
	await r.frame().waitForFunction(() => document.documentElement.dataset.mgTone === 'light', { timeout: 3000 });
	await r.page.close();
	// a page with its own colours does not move with the desktop
	const d = await open('dark.html', { scheme: 'light' });
	await d.media({ scheme: 'dark' }); await sleep(200);
	assert.equal(await d.doc(() => document.documentElement.dataset.mgTone), 'dark', 'a page that paints itself dark stays dark');
	await d.page.close();
	const s = await open('sample.html', { scheme: 'dark' });
	assert.equal(await s.doc(() => document.documentElement.dataset.mgTone), 'light', 'a white page stays light under a dark desktop');
});

test('while a filter hides edits the author\'s page is exactly as written, and each passage that holds a hidden edit shows a tick that opens it', async () => {
	const r = await open('sample.html');
	const page = () => r.doc(() => ({ text: document.body.innerText, height: document.documentElement.scrollHeight, blocks: [...document.querySelectorAll('[data-mg]')].map(b => { const x = b.getBoundingClientRect(), n = v => Math.round(v * 10) / 10; return [b.dataset.mg, n(x.left), n(x.top + scrollY), n(x.width), n(x.height)]; }) }));
	const pristine = await page();
	await oneOfEach(r);
	const day = 86400e3;
	await r.view((v, t) => v.apply({ id: 'old-1', t, tag: 'note', anchor: v.anchorFor(v.blocks[14].id), attrs: {}, content: '<p>A note of three days ago.</p>' }, { quiet: true }), Date.now() - 3 * day);
	const oldBlock = await r.view(v => v.blocks[14].id);
	const mode = async m => { await r.page.click(`#edits-group [data-mode="${m}"]`); await sleep(60); };
	const ticks = () => r.doc(() => [...document.querySelectorAll('#mg-ticks > .mg-tick')].filter(t => !t.hidden).map(t => {
		const b = t.getBoundingClientRect(), p = document.querySelector(`[data-mg="${t.dataset.block}"]`).getBoundingClientRect();
		return { block: t.dataset.block, title: t.title, label: t.getAttribute('aria-label'), tag: t.localName, size: `${b.width}x${b.height}`, gutter: b.right <= p.left + 1 && b.left >= 0, beside: b.top >= p.top - 12 && b.bottom <= p.top + 40 };
	}));
	const shown = () => r.doc(() => [...document.querySelectorAll('[data-edit]')].filter(e => !e.classList.contains('mg-off')).map(e => e.className.split(' ')[1]));
	const blocks = await r.doc(sel => [...document.querySelectorAll(sel)].slice(1, 7).map(p => p.dataset.mg), P);

	// Hide all
	await mode('none');
	assert.deepEqual(await shown(), [], 'Hide all hides every edit');
	assert.deepEqual(await page(), pristine, 'text, positions and height of the page are the author\'s');
	let t = await ticks();
	assert.deepEqual(t.map(x => x.block), [...blocks, oldBlock], 'one tick per passage that holds hidden edits, in page order');
	assert.deepEqual(t.map(x => x.title), ['2 edits by Claude hidden', ...Array(6).fill('1 edit by Claude hidden')]);
	for (const x of t) { assert.equal(x.label, x.title); assert.equal(x.tag, 'button'); assert.equal(x.size, '24x24'); assert.ok(x.gutter, 'the tick stands in the left gutter'); assert.ok(x.beside, 'beside the first line of its passage'); }
	assert.equal(await r.doc(() => document.getElementById('mg-ticks').parentElement === document.documentElement), true, 'the ticks live outside the text flow');
	assert.deepEqual(await r.view(v => v.refreshFilter()), { total: 8, hidden: 8 });
	await r.doc(() => scrollTo(0, 0)); await r.settle();
	await r.shot('edits-ticks');

	// a click on a tick shows the edits of that passage, and only those
	const count0 = await r.ev(() => document.getElementById('edit-count').textContent);
	await r.click('.mg-tick', 2);                                              // the passage with the command
	assert.deepEqual(await shown(), ['mg-run'], 'the tick opens its passage');
	t = await ticks();
	assert.deepEqual(t.map(x => x.block), [...blocks.filter((b, i) => i !== 2), oldBlock], 'its tick is gone, the others stay');
	for (const x of t) assert.ok(x.gutter && x.beside, 'the ticks moved with their passages');
	assert.deepEqual(await r.view(v => v.refreshFilter()), { total: 8, hidden: 7 });
	assert.notEqual(await r.ev(() => document.getElementById('edit-count').textContent), count0, 'the count in the top bar follows');
	assert.equal(await r.view(v => v.editAtFocus()), (await r.edits()).find(e => /mg-run/.test(e.cls)).id, 'the marker is on the edit that was opened');

	// by key: Tab reaches a tick, Enter opens the passage and the keyboard moves to its first edit
	await r.click(P, 0);
	await tabTo(r, '.mg-tick');
	assert.deepEqual(await r.doc(() => [document.activeElement.dataset.block, document.activeElement.matches(':focus-visible')]), [blocks[0], true], 'Tab stops on the first tick, with a ring');
	await r.page.keyboard.press('Enter');
	assert.deepEqual(await shown(), ['mg-gloss', 'mg-note', 'mg-run'], 'Enter opens both edits of the first passage');
	assert.match((await active(r)).cls, /mg-gloss/, 'the keyboard is on the first of them');
	assert.equal((await ticks()).length, 5);
	// choosing the same filter again changes nothing; another filter closes what was opened
	await mode('none');
	assert.deepEqual(await shown(), ['mg-gloss', 'mg-note', 'mg-run'], 'the same filter again keeps the passages open');
	await mode('all');
	assert.equal((await ticks()).length, 0, 'no ticks when nothing is hidden');
	assert.equal((await shown()).length, 8);
	await mode('none');
	assert.deepEqual(await shown(), [], 'after the filter changed, everything is hidden again');
	assert.deepEqual(await page(), pristine);

	// Hide last 30 min: today's edits are hidden and ticked, the old note stays
	await mode('recent');
	assert.deepEqual(await shown(), ['mg-note'], 'only the note of three days ago shows');
	t = await ticks();
	assert.deepEqual(t.map(x => x.block), blocks, 'the passage of the old note has no tick');
	await r.click(P, 0);
	await tabTo(r, '.mg-tick'); await r.page.keyboard.press('Tab'); await r.page.keyboard.press('Space'); await sleep(100);
	assert.deepEqual(await shown(), ['mg-rewrite', 'mg-note'], 'Space on the second tick opens the rewrite');
	assert.match((await active(r)).cls, /mg-rewrite/);
	assert.equal(await r.ev(() => document.getElementById('ask-status').textContent), '', 'Space on a tick does not start a recording');

	// an answer asked while a filter hides edits is shown: the reader asked for it
	await mode('none');
	await ask(r, 9, 'why is that');
	assert.deepEqual(await shown(), ['mg-note'], 'the new answer shows under Hide all');
	assert.deepEqual(await r.view(v => v.refreshFilter()), { total: 9, hidden: 8 });
	await r.reload();
	assert.deepEqual(await shown(), [], 'after a reload the filter hides it like the others');
	assert.equal((await ticks()).length, 7, 'one tick per passage with stored edits');
	assert.deepEqual(r.errors, []);
});

test('edits in a part of the page that is folded away (a closed details) are neither stops nor ticked until it is opened', async () => {
	const r = await styled('body{font:17px/1.6 Georgia,serif;margin:0}main{max-width:44rem;margin:0 auto;padding:2rem 3rem 30rem}summary{cursor:pointer}',
		'<details><summary>More on the weights</summary><p>Each weight is one number. A positive weight raises the sum when its input rises.</p></details><p>A last paragraph that follows the folded part of the page.</p>');
	const FOLDED = 'details p[data-mg]';
	await ask(r, 1, 'why is this so');                                        // a note on the open page
	await r.click('summary');                                                 // the reader unfolds the part, asks there, folds it again
	await r.click(FOLDED); await r.ask('and why is that');
	const [outer, inner] = (await r.edits()).map(e => e.id);
	await r.click('summary');
	assert.equal(await r.doc(() => document.querySelector('details').open), false);
	const rendered = () => r.doc(() => [...document.querySelectorAll('[data-edit]')].filter(e => e.checkVisibility()).map(e => e.dataset.edit));
	assert.deepEqual(await rendered(), [outer], 'folded, the note inside is not on the page');
	assert.equal(await r.doc(() => document.querySelector('details [data-edit]').getClientRects().length), 1, 'although it still reports a box');
	// the walk passes it by, and a remove key on its passage takes nothing
	await r.click('main h1');
	const walked = [];
	for (let i = 0; i < 3 && await r.view(v => v.nextEdit(1)); i++) walked.push(await r.view(v => v.focus.edit));
	assert.deepEqual(walked, [outer], 'the only stop is the note that shows');
	assert.equal(await r.view((v, sel) => { v.setFocus(v.dom.querySelector(sel).dataset.mg, 'click'); return v.editAtFocus(); }, FOLDED), null, 'no edit is under a marker on the folded passage');
	// hidden by the filter: one tick shows, for the passage on the page; the folded passage gets its tick when it is unfolded
	const ticks = () => r.doc(() => [...document.querySelectorAll('.mg-tick')].map(t => { const b = t.getBoundingClientRect(), p = document.querySelector(`[data-mg="${t.dataset.block}"]`).getBoundingClientRect(); return { shown: t.checkVisibility(), beside: Math.abs(b.top + 12 - (p.top + Math.min(p.height, 28) / 2)) < 1 }; }));
	await r.page.click('#edits-group [data-mode="none"]');
	assert.deepEqual((await ticks()).map(t => t.shown), [true, false], 'the folded passage shows no tick');
	await r.click('summary');
	await r.frame().waitForFunction(() => [...document.querySelectorAll('.mg-tick')].every(t => t.checkVisibility()), { timeout: 3000 });
	assert.deepEqual(await ticks(), [{ shown: true, beside: true }, { shown: true, beside: true }], 'unfolded, its tick stands beside it');
	assert.deepEqual(r.errors, []);
});

test('the hook behind n and N walks Claude\'s edits in page order with the marker, the keyboard and the view', async () => {
	const r = await open('sample.html');
	await oneOfEach(r);
	const ids = (await r.edits()).map(e => e.id);
	const at = () => r.doc(() => { const a = document.activeElement, m = document.getElementById('mg-focus'); const b = a.getBoundingClientRect(); return { edit: a.dataset.edit || null, tick: a.matches('.mg-tick') ? a.dataset.block : null, ring: a.matches(':focus-visible'), source: m.dataset.source, inView: b.top >= 0 && b.top < innerHeight - 40, cur: document.querySelector('.mg-cur')?.dataset.edit || null }; });
	await r.click('main h1, main p[data-mg]', 0);
	const walked = [];
	for (let i = 0; i < 9; i++) {
		const moved = await r.view(v => v.nextEdit(1)); await r.settle();
		if (!moved) break;
		const a = await at(); walked.push(a.edit);
		assert.deepEqual([a.ring, a.source, a.inView, a.cur], [true, 'key', true, a.edit], `stop ${i + 1}: ringed, marked, on screen`);
		assert.equal(await r.view(v => v.editAtFocus()), a.edit, 'the remove hook would take this edit');
	}
	assert.deepEqual(walked, ids, 'forward: every edit once, in page order');
	assert.equal(await r.view(v => v.nextEdit(1)), false, 'at the last edit the hook returns false');
	assert.equal((await at()).edit, ids.at(-1), 'and stays there');
	const back = [];
	for (let i = 0; i < 9 && await r.view(v => v.nextEdit(-1)); i++) { await r.settle(); back.push((await at()).edit); }
	assert.deepEqual(back, ids.slice(0, -1).reverse(), 'backward: the same stops in reverse');
	assert.equal(await r.view(v => v.nextEdit(-1)), false, 'at the first edit the hook returns false');

	// it starts from the passage the reader is on
	await r.click(P, 4); await r.away();
	await r.view(v => v.nextEdit(1));
	assert.equal((await at()).edit, ids[4], 'from a passage, forward goes to the edit of that passage');
	await r.click(P, 4, { dx: 300 }); await r.away();
	await r.view(v => v.nextEdit(-1));
	assert.equal((await at()).edit, ids[3], 'and backward to the one before it');
	// the marker does not jump back to the passage under the pointer when the page scrolls
	await sleep(700);
	assert.equal(await r.view(v => v.focus.edit), ids[3], 'the marker stays on the edit');

	// the remove hook without an argument takes the edit under the marker; undo brings it back
	assert.equal(await r.ev(() => window.__margin.removeEdit().then(() => true)), true);
	assert.deepEqual((await r.edits()).map(e => e.id), ids.filter(id => id !== ids[3]));
	assert.equal(await r.ev(() => window.__margin.undoRemove()), true);
	assert.deepEqual((await r.edits()).map(e => e.id), ids);

	// with the edits hidden the stops are the ticks
	await r.page.click('#edits-group [data-mode="none"]');
	await r.click('main h1, main p[data-mg]', 0);
	assert.equal(await r.view(v => v.nextEdit(1)), true);
	let a = await at();
	assert.deepEqual([a.edit, !!a.tick, a.ring], [null, true, true], 'the first stop is the tick of the first passage');
	assert.equal(await r.view(v => v.nextEdit(1)), true);
	assert.notEqual((await at()).tick, a.tick, 'then the next tick');
	await r.page.keyboard.press('Enter');
	a = await at();
	assert.equal(a.edit, ids[2], 'Enter on it opens the rewrite and puts the keyboard there');
	assert.deepEqual(r.errors, []);
});

test('with "reduce motion" set, the view jumps instead of gliding, the pointer appears at its target and an explainer waits for Play', async () => {
	for (const motion of ['reduce', 'no-preference']) {
		const r = await open('sample.html', { motion });
		const calm = motion === 'reduce';
		assert.equal(await r.view(v => v.calm()), calm);
		// every scroll position the document passes through, frame by frame
		const watch = () => r.doc(() => { window.__ys = [scrollY]; const tick = () => { if (!window.__ys) return; if (window.__ys.at(-1) !== scrollY) window.__ys.push(scrollY); requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
		const stops = () => r.doc(() => { const ys = window.__ys; window.__ys = null; return ys; });
		await watch();
		const dy = await r.view(v => v.reveal(v.blocks.at(-1).el));
		await sleep(900);
		let ys = await stops();
		assert.ok(dy > 300, `the last passage is ${Math.round(dy)} px away`);
		if (calm) assert.equal(ys.length, 2, `the view jumped there in one step (${ys.join(', ')})`);
		else assert.ok(ys.length > 5, `the view glided there over ${ys.length} frames`);
		await r.doc(() => scrollTo(0, 0));

		// the pointer
		await r.click(P, 1);
		await r.doc(() => { window.__ps = []; const tick = () => { if (!window.__ps) return; const p = document.getElementById('mg-pointer'), b = p?.getBoundingClientRect(), last = window.__ps.at(-1); if (p?.classList.contains('on') && (!last || Math.hypot(last[0] - b.x, last[1] - (b.y + scrollY)) > 0.5)) window.__ps.push([b.x, b.y + scrollY]); requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
		await r.ask('where is this defined');
		await r.frame().waitForFunction(() => document.getElementById('mg-callout')?.classList.contains('on'), { timeout: 5000 });
		await sleep(300);
		const ps = await r.doc(() => { const v = window.__ps; window.__ps = null; return v; });
		if (calm) assert.equal(ps.length, 1, `the pointer appeared at its target and did not move (${ps.length} positions)`);
		else assert.ok(ps.length > 8, `the pointer flew there (${ps.length} positions)`);
		// its caption is Claude's writing too
		const cap = await r.doc(() => { const c = document.getElementById('mg-callout'), k = c.querySelector('.k'); const q = e => getComputedStyle(e); return { text: c.textContent.length, ink: q(c).color, bg: q(c).backgroundColor, hint: k ? { ink: q(k).color, alpha: +q(k).opacity } : null }; });
		assert.ok(cap.text > 0, 'the caption was written');
		const bg = rgba(cap.bg).slice(0, 3);
		assert.ok(contrast(rgba(cap.ink), bg) >= 4.5, 'caption text on its ground');
		if (cap.hint) { const c = rgba(cap.hint.ink), seen = c.slice(0, 3).map((v, i) => v * cap.hint.alpha + bg[i] * (1 - cap.hint.alpha)); assert.ok(contrast(seen, bg) >= 4.5, `the hint under the caption: ${contrast(seen, bg).toFixed(2)}:1`); }
		await r.page.keyboard.press('Escape');

		// the explainer
		await r.click(P, 6);
		await r.ask('animate how it forms');
		const scene = () => r.doc(() => { const s = document.querySelector('.mg-scene'); return { n: s.querySelector('.n').textContent, play: s.querySelector('.ctl button:nth-child(2)').textContent }; });
		if (calm) {
			await sleep(2700);                                                     // longer than its first step takes when it plays
			assert.deepEqual(await scene(), { n: '1 / 3', play: 'Play' }, 'the explainer did not start by itself');
			await r.click('.mg-scene .ctl button:nth-child(2)');
			await r.frame().waitForFunction(() => document.querySelector('.mg-scene .n').textContent !== '1 / 3', { timeout: 5000 });
			assert.equal((await scene()).n, '2 / 3', 'Play starts it');
		} else await r.frame().waitForFunction(() => document.querySelector('.mg-scene .n').textContent !== '1 / 3', { timeout: 8000 });      // the explainer started by itself
		assert.deepEqual(r.errors, []);
		await r.page.close();
	}
});

test('a rewrite of a table stands in its place; words about a table are a note and the table stays', async () => {
	const r = await open('sample.html'), T = 'main table[data-mg]';
	const look = () => r.doc(sel => {
		const t = document.querySelector(sel), w = document.querySelector('.mg-rewrite'), seen = e => !!e && e.getClientRects().length > 0;
		return { author: seen(t), table: seen(w?.querySelector('table')), cells: [...(w?.querySelectorAll('td, th') || [])].map(c => c.textContent), raised: !!w?.querySelector('sup'), label: w?.querySelector('.mg-by')?.textContent.replace(/ · .*/, ''), notes: document.querySelectorAll('.mg-note').length, nested: !!w?.closest('table') };
	}, T);
	await r.click(T); await r.ask('please correct the table');
	assert.deepEqual(await look(), { author: false, table: true, cells: ['Layer', 'Weights', 'hidden', 'AT'], raised: true, label: 'Claude rewrote', notes: 0, nested: false });
	await r.click('.mg-rewrite > .mg-orig-btn');
	assert.deepEqual(await look().then(s => [s.author, s.table]), [true, true], 'the original shows on demand');
	await r.reload();
	assert.deepEqual(await look().then(s => [s.author, s.table, s.label]), [false, true, 'Claude rewrote'], 'and it is the same after a reload');
	await r.click('.mg-rewrite'); await r.click('.mg-rewrite > .mg-x');
	await r.frame().waitForFunction(() => !document.querySelector('.mg-rewrite'));
	assert.equal((await look()).author, true, 'removed: the author\'s table is back');

	await r.click(T); await r.ask('correct the table, in words');
	assert.deepEqual(await look().then(s => [s.author, s.table, s.notes]), [true, false, 1], 'no table in the answer: nothing is replaced');
	assert.equal(r.stored().at(-1).tag, 'note');
});

test('a rewrite whose passage has changed in the file becomes a note and takes no other passage\'s place', async () => {
	const r = await open('sample.html');
	await r.click(P, 2); await r.ask('rewrite this simpler');
	const begins = await r.doc(() => document.querySelector('.mg-replaced').firstChild.data.trimStart().slice(0, 14));
	const s0 = await r.doc(() => [...document.querySelectorAll('.mg-replaced')].length);
	assert.equal(s0, 1);
	const file = path.join(server.dir, `${seq}-sample.html`), text = fs.readFileSync(file, 'utf8');
	assert.equal(text.split(begins).length, 2, `"${begins}" is in the file once`);
	fs.writeFileSync(file, text.replace(begins, 'Changed by the author. ' + begins));
	await r.reload();
	const s = await r.doc(() => ({ hidden: document.querySelectorAll('.mg-replaced').length, rewrites: document.querySelectorAll('.mg-rewrite').length, notes: [...document.querySelectorAll('.mg-note .mg-body')].map(n => n.textContent.slice(0, 13)), paragraphs: [...document.querySelectorAll('main p[data-mg]')].filter(p => !p.getClientRects().length).length }));
	assert.deepEqual(s, { hidden: 0, rewrites: 0, notes: ['Plain version'], paragraphs: 0 }, 'every paragraph of the file shows');
});

test('Claude is given exponents and indices as ^ and _, and the page is left as it was', async () => {
	const file = path.join(server.dir, `${++seq}-math.html`);
	fs.writeFileSync(file, '<!doctype html><title>M</title><main><h2>1. M</h2><p>The scores Q K<sup>T</sup> are divided by D<sub>h</sub>, and π<sub>ref</sub> is fixed<sup>[1]</sup>.</p><table><tr><td>A<sup>T</sup></td><td>2<sup>10</sup></td></tr></table><p>Plain words.</p></main>');
	const r = await equip(await Reader.open(browser, server, file)); opened.push(r);
	const blocks = () => { try { return fs.readFileSync(path.join(server.dir, 'data/docs', r.docId, 'blocks.txt'), 'utf8'); } catch { return ''; } };
	for (let i = 0; i < 50 && !blocks(); i++) await sleep(40);
	assert.match(blocks(), /The scores Q K\^T are divided by D_h, and π_\{ref\} is fixed\[1\]\./);
	assert.match(blocks(), /A\^T\s+2\^\{10\}/);
	assert.equal(await r.doc(() => document.querySelector('main p').textContent), 'The scores Q KT are divided by Dh, and πref is fixed[1].');
	assert.equal(await r.doc(() => document.querySelector('main p sup').childNodes.length), 1, 'no mark is left in the page');
});
