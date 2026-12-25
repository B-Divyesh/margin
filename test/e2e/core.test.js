/**
 * core.test.js - reading, asking and the edits Claude writes into the document.
 *
 * Every step is a real gesture: the mouse moves and clicks at screen coordinates, keys are
 * pressed one at a time. Claude is the mock, so each kind of edit is produced on demand.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from './harness.js';

const SAMPLE = path.join(FIXTURES, 'sample.html');
let server, browser, r;

before(async () => {
	server = await startServer();
	browser = await startBrowser();
	r = await Reader.open(browser, server, SAMPLE);
});
after(async () => { await browser?.close(); await server?.stop(); });

const P = 'main p[data-mg]';            // paragraphs of the sample document
const color = (sel, nth = 0) => r.doc((s, n) => getComputedStyle(document.querySelectorAll(s)[n]).color, sel, nth);

test('the document opens, its own scripts do not run, every passage gets an id', async () => {
	assert.equal(await r.ev(() => document.getElementById('welcome').hidden), true);
	assert.equal(await r.ev(() => document.getElementById('doc-title').textContent), 'Sample: a small network');
	const ids = await r.doc(() => [...document.querySelectorAll('[data-mg]')].map(e => e.dataset.mg));
	assert.ok(ids.length >= 45, `blocks tagged: ${ids.length}`);
	assert.equal(new Set(ids).size, ids.length, 'block ids are unique');
	const tags = await r.ev(() => Object.fromEntries(Object.entries(Object.groupBy(window.__margin.view.blocks, b => b.tag)).map(([k, v]) => [k, v.length])));
	assert.equal(tags.h2, 10); assert.equal(tags.code, 1); assert.equal(tags.table, 1); assert.equal(tags.formula, 1); assert.equal(tags.dd, 2); assert.equal(tags.li, 3);
	// the document carries an inline <script> and an onclick attribute; neither may run
	await r.click(P, 0);
	assert.equal(await r.ev(() => window.__docScriptRan), undefined, 'inline script and handler are blocked');
	assert.equal(await r.doc(() => window.__docScriptRan), undefined);
	assert.ok(r.blocked.length >= 2, 'the browser reported both the inline script and the handler as blocked');
	// the two identical paragraphs still get distinct ids
	const twins = await r.doc(() => [...document.querySelectorAll('[data-mg]')].filter(e => e.textContent === 'The same sentence appears twice.').map(e => e.dataset.mg));
	assert.equal(twins.length, 2); assert.notEqual(twins[0], twins[1]); assert.equal(twins[1], twins[0] + '-2');
	assert.deepEqual(r.errors, []);
});

test('clicking a paragraph makes it the subject; a typed question puts a note right after it, in a second colour', async () => {
	const target = await r.click(P, 2);               // "The weighted sum is z = ..."
	const chip = await r.ev(() => document.getElementById('focus-chip').textContent);
	assert.match(chip, /^“The weighted sum is z/);
	await r.ask('why is there a bias');
	const edits = await r.edits();
	assert.equal(edits.length, 1);
	assert.match(edits[0].cls, /mg-note/);
	assert.equal(edits[0].prev, target.id, 'the note sits directly after the paragraph that was asked about');
	assert.match(edits[0].text, /Mock answer to why is there a bias/);
	assert.equal(edits[0].shown, true);
	const [ink, note] = [await color(P, 2), await color('.mg-note')];
	assert.notEqual(ink, note, `note colour ${note} differs from text colour ${ink}`);
	// what the mock was sent: the focus block, its neighbours and the question
	const turn = server.mockLog().filter(l => l.turn).pop().turn;
	assert.match(turn, /<focus source="click" confidence="0\.95">\n\[b\w+\] \(p\) The weighted sum is z = w1\*x1/);
	assert.match(turn, /<nearby>/); assert.match(turn, /<position>1\. Neuron<\/position>/);
	assert.match(turn, /<question>why is there a bias<\/question>/);
	assert.match(turn, /blocks="[^"]+blocks\.txt"/);
	// stored on disk under the data directory
	const docId = await r.ev(() => window.__margin.doc.id);
	const stored = JSON.parse(fs.readFileSync(path.join(server.dir, 'data/docs', docId, 'edits.json'), 'utf8'));
	assert.equal(stored.length, 1); assert.equal(stored[0].tag, 'note'); assert.equal(stored[0].question, 'why is there a bias'); assert.equal(stored[0].anchor.block, target.id);
	assert.ok(Math.abs(stored[0].t - Date.now()) < 60e3);
	await r.shot('core-note');
});

test('Hide all hides every edit, Show brings them back, the h key toggles', async () => {
	const press = mode => r.page.click(`#edits-group .seg button[data-mode="${mode}"]`);
	await press('none');
	assert.equal((await r.edits())[0].shown, false);
	await press('all');
	assert.equal((await r.edits())[0].shown, true);
	await r.click(P, 5);                               // give the document keyboard focus, as a reader would have
	await r.page.keyboard.press('h');
	assert.equal((await r.edits())[0].shown, false);
	assert.equal(await r.ev(() => document.querySelector('#edits-group .seg button[data-mode="none"]').getAttribute('aria-checked')), 'true');
	await r.page.keyboard.press('h');
	assert.equal((await r.edits())[0].shown, true);
});

test('"Hide last N" hides only edits newer than N units; the number and unit are editable', async () => {
	// add edits of known age through the API: 2 hours, 3 days and 40 days old
	const docId = await r.ev(() => window.__margin.doc.id);
	const anchors = await r.doc(() => [...document.querySelectorAll('main p[data-mg]')].slice(6, 9).map(e => e.dataset.mg));
	const ages = { '2h': 2 * 3600e3, '3d': 3 * 86400e3, '40d': 40 * 86400e3 };
	let i = 0;
	for (const [name, age] of Object.entries(ages)) {
		const res = await server.api(`/api/doc/${docId}/edits`, { method: 'POST', body: JSON.stringify({ id: 'old-' + name, t: Date.now() - age, tag: 'note', anchor: { block: anchors[i++] }, attrs: {}, content: `<p>Written ${name} ago.</p>` }) });
		assert.equal(res.status, 200);
	}
	await r.page.reload({ waitUntil: 'domcontentloaded' });
	await r.page.waitForFunction('document.documentElement.dataset.ready === "1"');
	assert.equal((await r.edits()).length, 4, 'stored edits are applied again after a reload');
	const shown = async () => (await r.edits()).filter(e => e.shown).map(e => e.id.startsWith('old-') ? e.id.slice(4) : 'new').sort();

	await r.page.click('#edits-group .seg button[data-mode="recent"]');          // default: last 30 min
	assert.deepEqual(await shown(), ['2h', '3d', '40d']);
	assert.equal(await r.ev(() => document.getElementById('edit-count').textContent), '1 of 4 hidden');

	// first use: a plain click selects the number; later the field already has focus, so select all like a person would
	let used = false;
	const setN = async n => { await r.page.click('#recent-n'); if (used) { await r.page.keyboard.down('Control'); await r.page.keyboard.press('a'); await r.page.keyboard.up('Control'); } used = true; await r.page.keyboard.type(String(n)); };
	await setN(10);
	assert.deepEqual(await shown(), ['2h', '3d', '40d'], 'last 10 min');
	await r.page.select('#recent-unit', 'hour');
	assert.deepEqual(await shown(), ['3d', '40d'], 'last 10 hours');
	await r.page.select('#recent-unit', 'day');
	assert.deepEqual(await shown(), ['40d'], 'last 10 days');
	await setN(1);
	assert.deepEqual(await shown(), ['2h', '3d', '40d'].slice(1), 'last 1 day');
	await r.page.select('#recent-unit', 'week');
	assert.deepEqual(await shown(), ['40d'], 'last 1 week');
	await r.page.select('#recent-unit', 'month');
	assert.deepEqual(await shown(), ['40d'], 'last 1 month (30.4 days) keeps the 40-day-old edit');
	await setN(2);
	assert.deepEqual(await shown(), [], 'last 2 months hides everything');

	// the choice survives a reload
	await r.page.reload({ waitUntil: 'domcontentloaded' });
	await r.page.waitForFunction('document.documentElement.dataset.ready === "1"');
	assert.equal(await r.ev(() => `${document.getElementById('recent-n').value} ${document.getElementById('recent-unit').value} ${document.getElementById('edits-group').dataset.mode}`), '2 month recent');
	assert.deepEqual(await shown(), []);
	await r.page.click('#edits-group .seg button[data-mode="all"]');
	assert.deepEqual(await shown(), ['2h', '3d', '40d', 'new']);
});

test('an edit that ages out of the hidden window appears by itself', async () => {
	// an edit made 58.5 s ago with "hide last 1 min" must appear within about 1.5 s
	const docId = await r.ev(() => window.__margin.doc.id);
	const anchor = await r.doc(() => document.querySelectorAll('main p[data-mg]')[10].dataset.mg);
	await r.ev((id, anchor) => { const e = { id: 'aging', t: Date.now() - 58500, tag: 'note', anchor: window.__margin.view.anchorFor(anchor), attrs: {}, content: '<p>Almost a minute old.</p>' }; window.__margin.view.apply(e); return window.__margin.postJson(`/api/doc/${id}/edits`, e); }, docId, anchor);
	await r.page.click('#edits-group .seg button[data-mode="recent"]');
	await r.page.click('#recent-n'); await r.page.keyboard.down('Control'); await r.page.keyboard.press('a'); await r.page.keyboard.up('Control'); await r.page.keyboard.type('1');
	await r.page.select('#recent-unit', 'min');
	const vis = () => r.doc(() => document.querySelector('[data-edit="aging"]').getClientRects().length > 0);
	assert.equal(await vis(), false, 'hidden while younger than a minute');
	await r.frame().waitForFunction(() => document.querySelector('[data-edit="aging"]').getClientRects().length > 0, { timeout: 4000 });
	await r.page.click('#edits-group .seg button[data-mode="all"]');
	await r.doc(() => document.querySelector('[data-edit="aging"] .mg-x').click());
	await r.frame().waitForFunction(() => !document.querySelector('[data-edit="aging"]'));
});

test('a rewrite replaces the paragraph in place; hiding edits restores the original; a removed rewrite stays in the file, marked removed', async () => {
	const target = await r.click(P, 12);
	const original = await r.doc(id => document.querySelector(`[data-mg="${id}"]`).textContent, target.id);
	await r.ask('rewrite this more simply');
	const state = () => r.doc(id => { const o = document.querySelector(`[data-mg="${id}"]`), w = o.nextElementSibling; return { originalShown: o.getClientRects().length > 0, rewrite: w?.classList.contains('mg-rewrite') ? { text: w.querySelector('.mg-body').textContent.trim(), shown: w.getClientRects().length > 0, tag: w.localName } : null }; }, target.id);
	let s = await state();
	assert.equal(s.originalShown, false, 'the original is hidden');
	assert.equal(s.rewrite.shown, true); assert.equal(s.rewrite.tag, 'p');
	assert.match(s.rewrite.text, /^Plain version: /);
	assert.notEqual(await color('.mg-rewrite'), await color(P, 2));
	await r.page.click('#edits-group .seg button[data-mode="none"]');
	s = await state();
	assert.equal(s.originalShown, true, 'hide all shows the author\'s text again'); assert.equal(s.rewrite.shown, false);
	await r.page.click('#edits-group .seg button[data-mode="all"]');
	// a second rewrite of the same paragraph supersedes the first
	await r.click('.mg-rewrite', 0);
	await r.ask('simplify again');
	const rewrites = await r.doc(() => [...document.querySelectorAll('.mg-rewrite')].map(e => e.getClientRects().length > 0));
	assert.deepEqual(rewrites, [false, true], 'only the newest rewrite shows');
	// remove both with the ✕ button, by hovering and clicking like a reader
	for (let k = 0; k < 2; k++) {
		const box = await r.rect('.mg-rewrite:not(.mg-off)');
		await r.page.mouse.move(box.x + 30, box.y + 8, { steps: 4 });
		const x = await r.rect('.mg-rewrite:not(.mg-off) > .mg-x');
		await r.page.mouse.click(x.x + x.w / 2, x.y + x.h / 2);
		await sleep(150);
	}
	s = await state();
	assert.equal(s.rewrite, null); assert.equal(s.originalShown, true);
	assert.equal(await r.doc(id => document.querySelector(`[data-mg="${id}"]`).textContent, target.id), original);
	const docId = await r.ev(() => window.__margin.doc.id);
	// The page sends a removal to the server, which writes the file: a moment after the click, a longer one on a busy machine.
	const read = () => JSON.parse(fs.readFileSync(path.join(server.dir, 'data/docs', docId, 'edits.json'), 'utf8')).filter(e => e.tag === 'rewrite');
	for (let i = 0; i < 60 && !read().every(e => e.removed === true); i++) await sleep(50);
	const stored = read();
	assert.equal(stored.length, 2);
	assert.ok(stored.every(e => e.removed === true), 'removed edits stay in the file, marked removed');
});

test('a gloss underlines the phrase; its definition arrives open, closes on a click and shows on hover', async () => {
	const target = await r.click(P, 15);
	await r.ask('what does this mean');
	const g = await r.doc(() => { const e = document.querySelector('.mg-gloss'); return e && { text: e.textContent, def: e.dataset.def, parent: e.closest('[data-mg]').dataset.mg }; });
	assert.ok(g, 'gloss was placed');
	assert.equal(g.parent, target.id);
	assert.equal(g.def, 'a short definition of the term');
	const para = await r.doc(id => document.querySelector(`[data-mg="${id}"]`).textContent, target.id);
	assert.ok(para.startsWith(g.text), `the phrase "${g.text}" is wrapped where it stands`);
	const open = () => r.doc(() => document.querySelector('.mg-gloss').hasAttribute('data-open'));
	assert.equal(await open(), true, 'a new gloss arrives open');
	assert.match(await r.doc(() => document.querySelector('.mg-gloss + .mg-def').innerText), /a short definition/, 'its definition stands after the phrase');
	const box = await r.rect('.mg-gloss');
	await r.page.mouse.move(box.x + box.w / 2, box.y + box.h / 2, { steps: 4 });
	await r.page.mouse.click(box.x + box.w / 2, box.y + box.h / 2);
	await sleep(120);
	assert.equal(await open(), false, 'a click closes it');
	assert.match(await r.doc(() => getComputedStyle(document.querySelector('.mg-gloss'), '::before').content), /a short definition/, 'the pointer on a closed gloss shows the definition');
	await r.page.mouse.click(box.x + box.w / 2, box.y + box.h / 2);
	assert.equal(await open(), true);
	await r.page.click('#edits-group .seg button[data-mode="none"]');
	assert.equal(await r.doc(() => getComputedStyle(document.querySelector('.mg-gloss')).borderBottomStyle), 'none', 'hidden gloss reads as plain text');
	assert.equal(await r.doc(id => document.querySelector(`[data-mg="${id}"]`).textContent, target.id), para, 'the text itself is unchanged');
	await r.page.click('#edits-group .seg button[data-mode="all"]');
});

test('nothing Claude writes can run code: scripts, handlers, links and styles are stripped', async () => {
	await r.click(P, 18);
	await r.ask('xss please');
	const last = (await r.edits()).filter(e => /mg-note/.test(e.cls)).pop();
	assert.match(last.text, /Safe text\./);
	const html = await r.doc(id => document.querySelector(`[data-edit="${id}"]`).innerHTML, last.id);
	for (const bad of ['<img', '<script', '<a ', 'onclick', 'onerror', 'javascript:', 'style=']) assert.ok(!html.includes(bad), `no ${bad} in: ${html}`);
	await r.click(P, 19);
	await r.ask('draw it');
	const svg = await r.doc(() => document.querySelector('.mg-draw svg')?.outerHTML || '');
	assert.match(svg, /<rect/); assert.match(svg, /viewBox="0 0 320 120"/);
	for (const bad of ['<script', 'onload']) assert.ok(!svg.includes(bad), `no ${bad} in the drawing`);
	await sleep(200);
	assert.equal(await r.ev(() => window.__pwned), undefined);
	assert.equal(await r.doc(() => window.__pwned), undefined);
	const drawBox = await r.rect('.mg-draw svg');
	assert.ok(drawBox.w > 200 && drawBox.h > 60, `drawing is visible (${Math.round(drawBox.w)}x${Math.round(drawBox.h)})`);
	await r.shot('core-draw');
});

test('a reply without tags becomes a note; a failed reply and an unknown anchor are handled', async () => {
	const n0 = (await r.edits()).length;
	const target = await r.click(P, 21);
	await r.ask('raw answer');
	let edits = await r.edits();
	assert.equal(edits.length, n0 + 1);
	assert.equal(edits.at(-1).text, 'This reply has no tags at all.'); assert.equal(edits.find(e => e.text === 'This reply has no tags at all.').prev, target.id);
	await r.ask('fail now');
	assert.equal((await r.edits()).length, n0 + 1, 'a failure adds nothing');
	assert.match(await r.ev(() => document.getElementById('ask-status').textContent), /Claude: mock failure/);
	assert.equal(await r.ev(() => document.getElementById('ask-send').disabled), false);
	const t2 = await r.click(P, 23);
	await r.ask('wrong id here');
	edits = await r.edits();
	assert.equal(edits.find(e => /does not exist/.test(e.text)).prev, t2.id, 'an edit with an invented block id lands on the focus block');
});

test('Stop ends a slow answer and keeps what was written; the next question still works', async () => {
	const n0 = (await r.edits()).length;
	await r.click(P, 25);
	const before = await r.turnsDone();
	await r.ask('slow answer', { wait: false });
	await r.frame().waitForFunction(() => document.querySelector('.mg-live')?.textContent.length > 60, { timeout: 8000 });
	assert.equal(await r.ev(() => document.getElementById('ask-stop').hidden), false);
	await r.page.click('#ask-stop');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 5000 }, before);
	assert.match(await r.ev(() => document.getElementById('ask-status').textContent), /stopped/);
	const kept = (await r.edits()).at(-1);
	assert.ok(kept.text.length > 60 && kept.text.length < 600, `partial note kept (${kept.text.length} chars)`);
	assert.equal(await r.doc(() => document.querySelectorAll('.mg-live').length), 0, 'no note is left in the streaming state');
	await r.click(P, 26);
	await r.ask('and after stopping');
	assert.equal((await r.edits()).length, n0 + 2);
	assert.match((await r.edits()).at(-1).text, /Mock answer to and after stopping/);
	// Stop is an interrupt of the turn: the process and its conversation stay
	const log = server.mockLog();
	assert.ok(log.some(l => l.control === 'interrupt'), 'an interrupt control request');
	assert.ok(!log.some(l => l.killed), 'no signal');
	assert.equal(log.filter(l => l.argv && l.argv.includes('stream-json')).length, 1, 'the same process answers the next question');
});

test('Claude runs with reading tools; every other action asks Margin', async () => {
	const argv = server.mockLog().find(l => l.argv).argv;
	const val = k => argv[argv.indexOf(k) + 1];
	assert.equal(val('--tools'), 'Read,Grep,Glob,Task,Skill');
	assert.equal(val('--permission-mode'), 'default');
	assert.equal(val('--permission-prompt-tool'), 'stdio', 'a tool that is not pre-allowed is decided by Margin\'s policy');
	assert.match(val('--allowedTools'), /^mcp__margin__read_block,/);
	assert.ok(argv.includes('--strict-mcp-config'));
	assert.equal(val('--effort'), 'low');
	assert.ok(!argv.includes('--bare') && !argv.some(a => /dangerously/.test(a)));
	assert.match(val('--system-prompt'), /^You are the writing hand of Margin/);
});

test('selected text is sent with the question; the page had no errors', async () => {
	// drag across a few words like a reader selecting a term
	const box = await r.click(P, 28);
	await r.page.mouse.move(box.x + 4, box.y + 12);
	await r.page.mouse.down();
	await r.page.mouse.move(box.x + 150, box.y + 12, { steps: 8 });
	await r.page.mouse.up();
	const sel = await r.doc(() => getSelection().toString());
	assert.ok(sel.length > 5, `selected "${sel}"`);
	await r.ask('explain the selection');
	const turn = server.mockLog().filter(l => l.turn).pop().turn;
	assert.ok(turn.includes(`<selection>${sel.trim()}</selection>`), 'selection reached Claude');
	assert.match(turn, /<focus source="selection" confidence="1\.00">/);
	assert.deepEqual(r.errors, []);
});

test('Markdown and plain-text documents open too', async () => {
	const md = await Reader.open(browser, server, path.join(FIXTURES, 'prd.md'));
	assert.equal(await md.ev(() => document.getElementById('doc-title').textContent), 'Checkout redesign: product requirements');
	const tags = await md.ev(() => window.__margin.view.blocks.map(b => b.tag));
	for (const t of ['h1', 'h2', 'p', 'li', 'code', 'table']) assert.ok(tags.includes(t), `markdown produced a ${t} block`);
	await md.click('main li[data-mg]', 0);
	await md.ask('why');
	assert.equal((await md.edits()).length, 1);
	assert.deepEqual(md.errors, []);
	await md.page.close();
	const txtFile = path.join(server.dir, 'notes.txt');
	fs.writeFileSync(txtFile, 'First paragraph of a plain note.\n\nSecond paragraph, with <angle> & ampersand.\n');
	const txt = await Reader.open(browser, server, txtFile);
	const blocks = await txt.ev(() => window.__margin.view.blocks.map(b => b.text));
	assert.deepEqual(blocks, ['First paragraph of a plain note.', 'Second paragraph, with <angle> & ampersand.']);
	await txt.page.close();
});
