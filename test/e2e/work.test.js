/**
 * work.test.js - the workspace: what a document is, which project it belongs to, the editor
 * following the reader, drafts and files changed on disk, the terminal, the machine pane, plugins.
 *
 * A small project is built in a temporary directory: a repository with two Python files and
 * the requirements document (test/fixtures/prd.md) in its docs/ directory.
 * PANE_SHOTS=DIR writes pictures of the pane at the widths the overflow test checks.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, ROOT, sleep } from './harness.js';
import { TOKENS } from '../../web/lib/tokens.js';

let server, browser, r, proj, dir, onceFile, stateFile;
const P = 'p[data-mg], li[data-mg]';
const W = (...a) => r.ev(...a);
const editor = () => r.ev(() => { const x = window.__margin.extensions.find(e => e.workspace).workspace; const m = document.querySelector('.ed-mark'); return { file: x.file, why: document.querySelector('.ed-why').textContent, mark: m ? { start: Math.round((parseFloat(m.style.top) - 4) / 18) + 1, lines: Math.round(parseFloat(m.style.height) / 18) } : null, text: document.querySelector('.ed-text').value, alts: [...document.querySelectorAll('.ed-alts button')].map(b => b.textContent), dirty: !document.querySelector('.ed-save').disabled, strip: [...document.querySelectorAll('.ed-note:not([hidden]) .t')].map(e => e.textContent), status: document.querySelector('.ed-status').textContent }; });
const blockWith = text => r.doc(t => { const e = [...document.querySelectorAll('[data-mg]')].find(e => e.textContent.includes(t) && !e.querySelector('[data-mg]')); return e?.dataset.mg; }, text);
const clickBlock = async id => { const b = await r.doc(id => { const e = document.querySelector(`[data-mg="${id}"]`); e.scrollIntoView({ block: 'center' }); const q = e.getBoundingClientRect(); return { x: q.left + 30, y: q.top + q.height / 2 }; }, id); const f = await r.ev(() => { const q = document.getElementById('doc').getBoundingClientRect(); return { x: q.left, y: q.top }; }); await r.page.mouse.click(f.x + b.x, f.y + b.y); };
const prect = sel => r.ev(s => { const q = document.querySelector(s).getBoundingClientRect(); return { x: q.x, y: q.y, w: q.width, h: q.height }; }, sel);      // a box in the reader's own page
const termText = () => r.ev(() => window.__margin.extensions.find(e => e.workspace).workspace.term?.text() || '');
const key = async (mod, k, page = r.page) => { await page.keyboard.down(mod); await page.keyboard.press(k); await page.keyboard.up(mod); };
const tab = n => r.page.click(`#side-tabs button:nth-child(${n})`);
const docId = () => W(() => window.__margin.doc.id);
const stored = k => W(k => localStorage.getItem('margin.' + k), k);
const turns = () => server.mockLog().filter(l => l.turn);
const extras = () => W(() => [...document.querySelectorAll('#ask-extras .ask-x')].map(c => c.querySelector('.lab').textContent + (c.classList.contains('off') ? ' (off)' : '')));
/**
 * openPath() - click the file box, empty it, type a path and press Enter, as the reader does. The box is
 * emptied the way a shell line is (Ctrl+A to its start, Ctrl+K to its end): the one-line boxes of the
 * page take the shell's editing keys, so Ctrl+A no longer selects.
 */
const frame = () => r.ev(() => new Promise(f => requestAnimationFrame(() => requestAnimationFrame(f))));
const openPath = async p => { await r.page.click('.ed-open'); await frame(); await key('Control', 'a'); await key('Control', 'k'); assert.equal(await r.page.$eval('.ed-open', e => e.value), '', 'Ctrl+A, Ctrl+K empty the file box'); await r.page.keyboard.type(p, { delay: 2 }); await r.page.keyboard.press('Enter'); await r.page.waitForFunction(p => window.__margin.extensions.find(e => e.workspace).workspace.file === p, { timeout: 4000 }, p); await r.ev(() => new Promise(f => requestAnimationFrame(() => requestAnimationFrame(f)))); };
/** askBox() - click the ask line, type a question, press Enter; wait for the turn to end. (r.ask() presses "/", which the editor takes as text.) */
const askBox = async q => { const n = await r.turnsDone(); await r.page.click('#ask-input'); await r.page.keyboard.type(q, { delay: 2 }); await r.page.keyboard.press('Enter'); await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 30e3 }, n); await sleep(80); };
/**
 * fromList() - leave the document and open it again from the list of recent documents; wait until it can
 * be read. Leaving is a command now (the Margin button offers another document in the palette instead):
 * Alt+Left takes the keys out of the pane, ":" opens the command line, "close doc" finds the command.
 */
const fromList = async () => {
	await key('Alt', 'ArrowLeft');
	await r.page.keyboard.press(':');
	await r.page.waitForFunction(() => document.getElementById('palette').open, { timeout: 4000 });
	await r.page.keyboard.type('close doc');
	await r.page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'Close the document', { timeout: 4000 });
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('welcome').hidden && document.querySelectorAll('#recent button').length > 0, { timeout: 4000 });
	await r.page.click('#recent button');
	await r.page.waitForFunction(() => window.__margin.doc && window.__margin.view?.blocks?.length > 0 && document.getElementById('doc').contentDocument?.readyState === 'complete' && !!document.getElementById('doc').contentDocument.querySelector('[data-mg]'), { timeout: 8000 });
	await sleep(250);
};
/** below() - click in the empty space under the last line: the cursor goes to the end of the text. */
const below = async () => { const b = await r.ev(() => { const b = document.querySelector('.ed-body').getBoundingClientRect(); return { x: b.left + 200, y: b.bottom - 30 }; }); await r.page.mouse.click(b.x, b.y); };
/** discard() - press Discard and confirm, until the editor shows the file as it is on disk. */
const discard = async () => { if (!(await editor()).dirty) return; await r.page.waitForSelector('.ed-reload:not([hidden])', { timeout: 2000 }); try { await r.page.click('.ed-reload'); } catch (e) { throw new Error(`${e.message}: ${JSON.stringify(await r.ev(() => { const out = []; for (let e = document.querySelector('.ed-reload'); e; e = e.parentElement) { const q = e.getBoundingClientRect(); out.push([e.className || e.id || e.tagName, Math.round(q.x), Math.round(q.y), Math.round(q.width), Math.round(q.height), e.scrollTop, e.scrollLeft, getComputedStyle(e).display, e.hidden]); } return { out, win: [innerWidth, innerHeight, scrollX, scrollY] }; }))}`); } await r.page.click('.ed-reload'); await r.page.waitForFunction(() => document.querySelector('.ed-save').disabled, { timeout: 3000 }); };
const future = (file, s) => fs.utimesSync(file, new Date(), new Date(Date.now() + s * 1000));
const shot = async name => { if (process.env.PANE_SHOTS) { fs.mkdirSync(process.env.PANE_SHOTS, { recursive: true }); await r.page.screenshot({ path: path.join(process.env.PANE_SHOTS, name + '.png') }); } };

before(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-work-'));
	proj = path.join(dir, 'shop-project');
	fs.mkdirSync(path.join(proj, '.git/refs/heads'), { recursive: true }); fs.mkdirSync(path.join(proj, 'shop')); fs.mkdirSync(path.join(proj, 'docs'));
	fs.writeFileSync(path.join(proj, '.git/HEAD'), 'ref: refs/heads/main\n'); fs.writeFileSync(path.join(proj, '.git/refs/heads/main'), 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678\n');
	fs.writeFileSync(path.join(proj, '.git/config'), '[remote "origin"]\n\turl = git@github.com:acme/shop-project.git\n');
	fs.writeFileSync(path.join(proj, 'shop/cart.py'), 'import math\n\ndef cart_total(items):\n    return sum(i.price * i.qty for i in items)\n\ndef other_thing():\n    pass\n');
	fs.writeFileSync(path.join(proj, 'shop/address.py'), 'def validate_address(a):\n    return bool(a)\n');
	fs.copyFileSync(path.join(FIXTURES, 'prd.md'), path.join(proj, 'docs/prd.md'));
	onceFile = path.join(dir, 'once.json');
	fs.writeFileSync(onceFile, JSON.stringify({ kind: 'spec', summary: 'Checkout validation and totals.', links: [{ block: 'nope', file: 'shop/cart.py', start: 3, end: 4, why: 'x' }, { block: 'nope', file: '../../etc/passwd', start: 1, end: 2 }],
		flow: { title: 'Checkout total', steps: [{ label: 'validate the address', file: 'shop/address.py', start: 1, end: 2 }, { label: 'sum the cart', file: 'shop/cart.py', start: 3, end: 4 }, { label: 'outside the project', file: '../../etc/passwd', start: 1, end: 9 }] },
		commands: [{ label: 'test', cmd: 'python -m pytest -q' }, { label: 'two lines', cmd: 'echo a\necho b' }] }));
	const png = path.join(dir, 'screen.png');
	fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFklEQVQImWP8z8Dwn4EIwESMolGFNFQIAIZtAg7QF5wLAAAAAElFTkSuQmCC' + 'A'.repeat(120), 'base64'));
	const fakeEditor = path.join(dir, 'fake-editor.sh');
	fs.writeFileSync(fakeEditor, `#!/bin/sh\necho "$@" >> ${path.join(dir, 'editor.log')}\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'ssh_config'), 'Host gpu-box lab\n  HostName 10.0.0.9\nHost *\n  ServerAliveInterval 30\n');
	fs.mkdirSync(path.join(dir, 'srv/config'), { recursive: true });
	// the other program's state, as its add-on would write it; the plugin may run exactly the two commands listed for it here
	stateFile = path.join(dir, 'blender-state.json');
	fs.writeFileSync(stateFile, JSON.stringify({ object: 'Cube', mode: 'EDIT', selected: ['Cube', 'Light'] }));
	fs.writeFileSync(path.join(dir, 'srv/config/config.json'), JSON.stringify({ editor: `${fakeEditor} {file} +{line}`, screen: { command: `cat ${png}` }, follow: { enabled: true, maxPerHour: 2 },
		plugins: { blender: { commands: { state: ['cat', stateFile], slow: 'sleep 5', big: 'head -c 100000 /dev/zero' } } } }));
	// plugins of the reader's own: the example from share/plugins/, one that fails to start, one whose hooks throw
	fs.mkdirSync(path.join(dir, 'srv/config/plugins'));
	fs.copyFileSync(path.join(ROOT, 'share/plugins/blender.js'), path.join(dir, 'srv/config/plugins/blender.js'));
	fs.writeFileSync(path.join(dir, 'srv/config/plugins/broken.js'), 'export function init() { throw new Error("this plugin fails to start"); }\n');
	fs.writeFileSync(path.join(dir, 'srv/config/plugins/flaky.js'), `export function init(app) {
	app.addPane({ id: 'runbook', title: 'Runbook', when: doc => doc.work?.kind === 'ops', mount: host => { host.textContent = 'steps'; } });
	window.__notes = app.addPane({ id: 'notes', title: 'Notes', empty: 'No notes yet.', mount: () => {} });
	window.__run = app.run;
	return { onDoc: d => { document.documentElement.dataset.plugin = d.title; throw new Error('onDoc blew up'); }, onFocus: () => { throw new Error('onFocus blew up'); }, onStatus: () => { document.documentElement.dataset.flakyStatus = '1'; } };
}
`);
	server = await startServer({ dir: path.join(dir, 'srv'), env: { MOCK_CLAUDE_ONCE: onceFile, MARGIN_SSH_CONFIG: path.join(dir, 'ssh_config'), SHELL: '/bin/sh', PS1: '$ ', ENV: '' } });
	browser = await startBrowser({ width: 1500, height: 860 });
	r = await Reader.open(browser, server, path.join(proj, 'docs/prd.md'));
	const ws = () => { window.ws = () => window.__margin.extensions.find(e => e.workspace).workspace; };
	await r.page.evaluateOnNewDocument(ws); await r.ev(ws);          // ws(): the workspace's own state, for the checks below
	await r.ev(() => window.__margin.statusReady);
});
after(async () => { await browser?.close(); await server?.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

test('a requirements document inside a repository: kind and project are found, and the code opens beside it', async () => {
	const chip = await W(() => { const c = document.getElementById('ws-chip'); return { text: c.textContent, title: c.title, hidden: c.hidden }; });
	assert.equal(chip.text, 'spec · shop-project');
	assert.match(chip.title, /reads as spec/); assert.match(chip.title, /the document is inside this repository/); assert.match(chip.title, /2 file paths named in the text exist here/);
	const w = await W(() => window.__margin.doc.work);
	assert.equal(w.project.remote, 'acme/shop-project'); assert.equal(w.project.branch, 'main'); assert.equal(w.project.head, 'a1b2c3d4e5f6');
	assert.deepEqual(w.refs.map(x => x.path), ['shop/address.py', 'shop/cart.py']);
	await r.page.waitForFunction(() => window.__margin.sideOpen && document.querySelector('.ed-text')?.value.length > 0, { timeout: 5000 });
	const e = await editor();
	assert.equal(e.file, 'shop/address.py', 'the first file the text names is shown');
	assert.match(e.text, /def validate_address/);
	assert.equal(e.why, 'lines 1–2 · probably: the first file the document names', 'a guess is called a guess, and the range ends with the file (2 lines, not 12)');
	assert.deepEqual(e.mark, { start: 1, lines: 2 });
	assert.equal(await W(() => document.querySelector('.ed-hl .f')?.textContent), 'validate_address', 'syntax colouring is applied');
	assert.equal(await W(() => document.activeElement === document.querySelector('.ed-text')), false, 'a pane that opens by itself does not take the keyboard');
});

test('one background Claude call maps the project: flow and commands arrive, unsafe entries are dropped', async () => {
	await r.page.waitForFunction(() => /linked \d+ passage/.test(document.querySelector('.ed-status').textContent) || document.querySelectorAll('.flow-step').length > 0, { timeout: 10e3 });
	const once = server.mockLog().filter(l => l.once);
	assert.equal(once.length, 1, 'exactly one call');
	assert.match(once[0].once, /<project root=".*shop-project">\n(.*\n)*shop\/cart\.py/);
	const steps = await W(() => [...document.querySelectorAll('.ed-flow .flow-step')].map(b => ({ label: b.querySelector('.l').textContent, off: b.disabled })));
	assert.deepEqual(steps, [{ label: 'validate the address', off: false }, { label: 'sum the cart', off: false }, { label: 'outside the project', off: true }], 'a step pointing outside the project keeps its label and loses its link');
	const bundle = JSON.parse(fs.readFileSync(path.join(server.dir, 'data/bundles', fs.readdirSync(path.join(server.dir, 'data/bundles'))[0]), 'utf8'));
	assert.equal(bundle.name, 'shop-project'); assert.deepEqual(bundle.commands, [{ label: 'test', cmd: 'python -m pytest -q' }], 'a multi-line command is refused');
	const map = JSON.parse(fs.readFileSync(path.join(server.dir, 'data/docs', (await docId()), 'map.json'), 'utf8'));
	assert.equal(map.links.length, 1, 'the link to a file outside the project was dropped');
});

test('the editor follows the reader: the passage in focus brings its code into view, with the reason and no "probably"', async () => {
	const cart = await blockWith('The total is computed by'), req = await blockWith('Keep the cart total visible');
	assert.ok(cart && req);
	await clickBlock(cart);
	await r.page.waitForFunction(() => /defines validate_address|defines cart_total/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
	let e = await editor();
	// the paragraph names both functions; the first one named is shown, the other is one click away
	assert.equal(e.file, 'shop/address.py'); assert.deepEqual(e.mark, { start: 1, lines: 2 });
	assert.equal(e.why, 'lines 1–2 · defines validate_address', 'an exact hit in the index is stated as a fact');
	assert.equal(await W(() => document.querySelector('.ed-why').title), 'lines 1–2 · defines validate_address', 'the full reason is in the tooltip when the row cuts it');
	assert.ok(e.alts.includes('shop/cart.py:3'), `alternatives offered: ${e.alts}`);
	await r.page.click('.ed-alts button');
	await r.page.waitForFunction(() => /cart\.py|cart_total/.test(document.querySelector('.ed-why').textContent + document.querySelector('.ed-open').value), { timeout: 3000 });
	e = await editor();
	assert.equal(e.file, 'shop/cart.py'); assert.deepEqual(e.mark, { start: 3, lines: 2 });
	assert.equal(await W(() => document.querySelector('.flow-step.on .l')?.textContent), 'sum the cart', 'the flow marks the step these lines belong to');
	// a click on a step of the flow shows its code; the reason is the step's label
	await r.page.click('.ed-flow .flow-step');
	await r.page.waitForFunction(() => document.querySelector('.ed-open').value === 'shop/address.py', { timeout: 3000 });
	assert.equal((await editor()).why, 'lines 1–2 · validate the address');
	await r.page.click('.ed-flow .flow-step:nth-child(2)');
	await r.page.waitForFunction(() => document.querySelector('.ed-open').value === 'shop/cart.py', { timeout: 3000 });
	// a passage with no code in it leaves the editor where it is
	await clickBlock(req); await sleep(1200);
	assert.equal((await editor()).file, 'shop/cart.py');
	// focus set by the eyes takes the same path as a click
	const table = await blockWith('The validation lives') || cart;
	await r.ev(id => window.__margin.view.setFocus(id, 'gaze'), table);
	await r.page.waitForFunction(() => document.querySelector('.ed-open').value === 'shop/address.py', { timeout: 4000 });
});

test('a link checked by Claude is preferred over a guess for the same passage, and says who made it', async () => {
	const req = await blockWith('Keep the cart total visible');
	fs.writeFileSync(onceFile, JSON.stringify({ kind: 'spec', summary: 's', links: [{ block: req, file: 'shop/cart.py', start: 3, end: 4, why: 'computes the total shown at every step' }], flow: { title: 'Checkout total', steps: [{ label: 'validate the address', file: 'shop/address.py', start: 1, end: 2 }, { label: 'sum the cart', file: 'shop/cart.py', start: 3, end: 4 }] }, commands: [{ label: 'test', cmd: 'python -m pytest -q' }, { label: 'one test file', cmd: 'python -m pytest -q tests/test_checkout_address_validation.py' }] }));
	const id = await docId();
	assert.equal((await server.api(`/api/doc/${id}/work/map`, { method: 'POST', body: '{}' })).status, 200);
	await r.page.waitForFunction(() => window.__margin.extensions.find(e => e.workspace).workspace.maps === 2, { timeout: 10e3 });
	await clickBlock(req);
	await r.page.waitForFunction(() => /computes the total shown at every step/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
	const e = await editor();
	assert.equal(e.why, 'lines 3–4 · Claude: computes the total shown at every step');
	assert.deepEqual(e.mark, { start: 3, lines: 2 });
});

test('code that moves is followed: lines added above shift the link, and the editor shows the file as it is on disk', async () => {
	const req = await blockWith('Keep the cart total visible'), other = await blockWith('Validate each address field');
	const file = path.join(proj, 'shop/cart.py'), orig = fs.readFileSync(file, 'utf8');
	await clickBlock(other); await sleep(900);
	fs.writeFileSync(file, '# a comment added in another editor\nimport os\n' + orig); future(file, 4);
	// nothing is unsaved here: within one check of the disk (2 s) the new text is loaded in place and the mark moves with its line
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.startsWith('# a comment added in another editor') && /lines 5–6/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
	assert.deepEqual((await editor()).mark, { start: 5, lines: 2 }, 'the mark moved with the function');
	assert.match((await editor()).strip.join(' '), /cart\.py changed on disk and was reloaded/, 'the strip under the code says so');
	await sleep(2200);                                   // links are kept for 4 s on the page
	await clickBlock(req);
	await r.page.waitForFunction(() => /lines 5–6 · Claude/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
	const id = await docId();
	const cart = await blockWith('The total is computed by');
	const local = (await (await server.api(`/api/doc/${id}/work/links?block=${cart}`)).json()).links.find(l => l.file === 'shop/cart.py');
	assert.deepEqual([local.start, local.end, local.why], [5, 6, 'defines cart_total'], 'the index was brought up to date');
	// the anchored line is deleted: the link is dropped rather than shown on the wrong lines, and so is the mark
	fs.writeFileSync(file, 'import math\n\ndef basket_sum(items):\n    return 0\n'); future(file, 9);
	assert.deepEqual((await (await server.api(`/api/doc/${id}/work/links?block=${req}`)).json()).links, []);
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.includes('basket_sum') && !document.querySelector('.ed-mark'), { timeout: 5000 });
	fs.writeFileSync(file, orig); future(file, 14);
	await clickBlock(other); await sleep(4100); await clickBlock(req);
	await r.page.waitForFunction(() => /lines 3–4/.test(document.querySelector('.ed-why').textContent) && document.querySelector('.ed-text').value.startsWith('import math'), { timeout: 5000 });
});

test('typing and saving writes the file; a disabled Save looks disabled; a file changed on disk brings a bar with three ways forward', async () => {
	assert.equal((await editor()).file, 'shop/cart.py');
	const file = path.join(proj, 'shop/cart.py'), bar = () => W(() => { const b = document.querySelector('.ed-conflict'); return b.hidden ? null : { msg: b.querySelector('.msg').textContent, buttons: [...b.querySelectorAll('button')].filter(x => !x.hidden).map(x => x.textContent) }; });
	assert.deepEqual(await W(() => { const c = getComputedStyle(document.querySelector('.ed-save')); return [c.opacity, c.cursor]; }), ['0.45', 'default'], 'nothing to save: the button is dim and does not invite a click');
	await below();
	await r.page.keyboard.type('\n# checked by the reader');
	await r.page.waitForFunction(() => !document.querySelector('.ed-save').disabled, { timeout: 2000 });
	await r.page.waitForFunction(() => document.querySelector('.ed-hl').textContent === document.querySelector('.ed-text').value + '\n', { timeout: 2000 });      // the coloured layer shows the same text as the input layer
	assert.deepEqual(await W(() => [getComputedStyle(document.querySelector('.ed-save')).opacity, document.querySelector('.ed-dirty').hidden, document.querySelector('#side-tabs .dot')?.title]), ['1', false, 'Unsaved: shop/cart.py'], 'the header and the tab show unsaved changes, and name the file');
	await key('Control', 's');
	await r.page.waitForFunction(() => document.querySelector('.ed-save').disabled, { timeout: 3000 });
	assert.match(fs.readFileSync(file, 'utf8'), /pass\n\n# checked by the reader$/);
	assert.equal((await editor()).status, 'saved cart.py');
	// someone else changes the file while the reader has unsaved text: the save is refused, and a bar that stays offers the ways forward
	await r.page.keyboard.type(' again');
	await sleep(20); fs.writeFileSync(file, 'changed elsewhere\n'); future(file, 5);
	await key('Control', 's');
	await r.page.waitForFunction(() => !document.querySelector('.ed-conflict').hidden, { timeout: 3000 });
	assert.deepEqual(await bar(), { msg: 'cart.py changed on disk, and you have unsaved text.', buttons: ['Keep mine (overwrite)', 'Take theirs (reload)', 'Show both'] });
	assert.equal(fs.readFileSync(file, 'utf8'), 'changed elsewhere\n', 'nothing was overwritten');
	assert.equal(await W(() => document.getElementById('toast').classList.contains('on')), false, 'no toast that goes away by itself');
	await shot('conflict-bar-1500');
	// Show both: their text, read-only, under mine
	await r.page.click('.ed-both');
	await r.page.waitForFunction(() => !document.querySelector('.ed-theirs').hidden && document.querySelector('.ed-theirs pre').textContent === 'changed elsewhere\n', { timeout: 3000 });
	const mine = (await editor()).text;
	assert.match(mine, /# checked by the reader again$/);
	assert.equal(await W(() => document.querySelector('.ed-both').textContent), 'Hide theirs');
	await shot('conflict-show-both-1500');
	// Keep mine: my text is written over theirs
	await r.page.click('.ed-mine');
	await r.page.waitForFunction(() => document.querySelector('.ed-conflict').hidden && document.querySelector('.ed-save').disabled && document.querySelector('.ed-theirs').hidden, { timeout: 3000 });
	assert.equal(fs.readFileSync(file, 'utf8'), mine);
	assert.equal(await W(() => document.activeElement === document.querySelector('.ed-text')), true, 'the keyboard is back in the text');
	// again; this time the regular check of the disk notices it before any save. Take theirs: my text is dropped
	await r.page.keyboard.type(' more');
	fs.writeFileSync(file, 'theirs now\n'); future(file, 10);
	await r.page.waitForFunction(() => !document.querySelector('.ed-conflict').hidden, { timeout: 5000 });
	assert.match((await editor()).text, / more$/, 'my text is untouched while the bar waits');
	await r.page.click('.ed-take');
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value === 'theirs now\n' && document.querySelector('.ed-save').disabled && document.querySelector('.ed-conflict').hidden, { timeout: 3000 });
	// a file removed on disk: the text stays in the editor and can be written again
	fs.rmSync(file);
	await r.page.waitForFunction(() => !document.querySelector('.ed-conflict').hidden, { timeout: 5000 });
	assert.deepEqual(await bar(), { msg: 'cart.py was removed on disk. Your text is still here.', buttons: ['Keep mine (write it again)'] });
	await r.page.click('.ed-mine');
	await r.page.waitForFunction(() => document.querySelector('.ed-conflict').hidden, { timeout: 3000 });
	assert.equal(fs.readFileSync(file, 'utf8'), 'theirs now\n');
	fs.writeFileSync(file, 'import math\n\ndef cart_total(items):\n    return sum(i.price * i.qty for i in items)\n'); future(file, 15);
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.startsWith('import math'), { timeout: 5000 });
});

test('unsaved text stays with its file while the editor shows another, and Discard asks once', async () => {
	const id = await docId();
	await below();
	await r.page.keyboard.type('# kept while away');
	await openPath('shop/address.py');
	assert.match((await editor()).text, /^def validate_address/);
	assert.deepEqual(await W(() => [...document.querySelectorAll('.ed-files button')].map(b => b.textContent)), ['● cart.py'], 'the file that holds unsaved text is named in the header');
	assert.equal(await W(() => document.querySelector('#side-tabs .dot')?.title), 'Unsaved: shop/cart.py', 'and on the tab');
	assert.match(await stored(`draft.${id}.shop/cart.py`), /# kept while away/, 'the text is in the page storage, under this document and file');
	await r.page.click('.ed-files button');
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.endsWith('# kept while away'), { timeout: 3000 });
	let e = await editor();
	assert.equal(e.dirty, true);
	assert.match(e.strip.join(' '), /^Your unsaved text from \d\d:\d\d( [AP]M)? is back in cart\.py\. It is not saved yet\.$/);
	// Discard asks once: the first press arms it, the second drops the text
	assert.equal(await W(() => document.querySelector('.ed-reload').textContent), 'Discard changes');
	await r.page.click('.ed-reload');
	assert.equal(await W(() => document.querySelector('.ed-reload').textContent), 'Really discard changes');
	assert.match((await editor()).text, /# kept while away$/, 'one press drops nothing');
	await r.page.click('.ed-reload');
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.endsWith('for i in items)\n') && document.querySelector('.ed-save').disabled, { timeout: 3000 });
	e = await editor();
	assert.deepEqual([await W(() => !!document.querySelector('#side-tabs .dot')), await stored(`draft.${id}.shop/cart.py`), e.strip], [false, null, []], 'no mark, no draft, no notice left');
});

test('unsaved text survives following a passage, leaving the document, and reloading the window', async () => {
	const id = await docId(), cart = await blockWith('The total is computed by'), other = await blockWith('Validate each address field');
	assert.equal((await editor()).file, 'shop/cart.py');
	await clickBlock(other); await sleep(900);
	await below();
	await r.page.keyboard.type('DRAFT_ONE = 1');
	// the passage in focus refers to another file: the editor stays on the unsaved one and offers the other as a link
	await clickBlock(cart);
	await r.page.waitForFunction(() => !!document.querySelector('.ed-alts .offer'), { timeout: 4000 });
	let e = await editor();
	assert.equal(e.file, 'shop/cart.py', 'the unsaved file was not taken out of view');
	assert.match(e.text, /DRAFT_ONE = 1$/);
	assert.deepEqual(e.alts, ['address.py:1']);
	await r.page.click('.ed-alts .offer');
	await r.page.waitForFunction(() => document.querySelector('.ed-open').value === 'shop/address.py' && /defines validate_address/.test(document.querySelector('.ed-why').textContent), { timeout: 3000 });
	assert.deepEqual(await W(() => [...document.querySelectorAll('.ed-files button')].map(b => b.textContent)), ['● cart.py'], 'the reader went there by a click; the unsaved file is one click back');
	// leave the document (Margin button), come back from the list: the text is there, marked unsaved, and the strip says so
	await fromList();
	await r.page.waitForFunction(() => /DRAFT_ONE = 1$/.test(document.querySelector('.ed-text').value), { timeout: 6000 });
	e = await editor();
	assert.deepEqual([e.file, e.dirty], ['shop/cart.py', true], 'the file with unsaved text is the one shown first');
	assert.match(e.strip.join(' '), /Your unsaved text from .* is back in cart\.py/);
	// type a little more and reload the window at once (before the half second after which drafts are written): nothing is lost
	await below();
	await r.page.keyboard.type(' # and more');
	await r.page.reload({ waitUntil: 'domcontentloaded' });
	await r.page.waitForFunction('document.documentElement.dataset.ready === "1"', { timeout: 20e3 });
	await r.page.waitForFunction(() => /DRAFT_ONE = 1 # and more$/.test(document.querySelector('.ed-text')?.value || ''), { timeout: 6000 });
	e = await editor();
	assert.deepEqual([e.file, e.dirty], ['shop/cart.py', true]);
	assert.doesNotMatch(fs.readFileSync(path.join(proj, 'shop/cart.py'), 'utf8'), /DRAFT_ONE/, 'the file on disk was never written');
	await shot('draft-restored-1500');
	await discard();
	assert.equal(await stored(`draft.${id}.shop/cart.py`), null);
	await r.ev(() => window.__margin.statusReady);
});

test('undo keeps working after Tab; Tab indents as the file does, Shift+Tab unindents, Enter keeps the indentation', async () => {
	await openPath('shop/address.py');
	const start = (await editor()).text;
	assert.equal(start, 'def validate_address(a):\n    return bool(a)\n');
	await below();
	// one key, Tab, one key: at most three steps for the browser's undo (it joins keys typed in one go, the Tab among them)
	await r.page.keyboard.type('#'); await r.page.keyboard.press('Tab'); await r.page.keyboard.type('B');
	assert.equal((await editor()).text, start + '#   B', 'the file indents with four spaces: Tab goes to the next stop with spaces');
	const steps = [];
	for (let i = 0; i < 3; i++) { await key('Control', 'z'); steps.push((await editor()).text); }
	assert.equal(steps[2], start, `three undos restore the start (after each: ${JSON.stringify(steps)})`);
	await r.page.waitForFunction(() => document.querySelector('.ed-save').disabled, { timeout: 2000 });      // nothing is unsaved any more
	for (let i = 0; i < 3; i++) await key('Control', 'y');
	assert.equal((await editor()).text, start + '#   B', 'and redo brings all three back');
	for (let i = 0; i < 3; i++) await key('Control', 'z');
	assert.equal((await editor()).text, start);
	// The browser has one undo history for the whole window. An undo too many in the text does not rewrite the path
	// typed into the file box (leaving the box would then open that file) ...
	for (let i = 0; i < 4; i++) { await key('Control', 'z'); await sleep(50); }
	assert.deepEqual([(await editor()).text, (await editor()).file, await W(() => document.querySelector('.ed-open').value), await W(() => document.activeElement === document.querySelector('.ed-text'))], [start, 'shop/address.py', 'shop/address.py', true]);
	// ... and an undo too many in the ask line does not take text out of the editor
	await r.page.keyboard.type('#keep'); await sleep(50);
	await r.page.click('#ask-input'); await r.page.keyboard.type('ab');
	for (let i = 0; i < 4; i++) { await key('Control', 'z'); await sleep(50); }
	assert.deepEqual([(await editor()).text, await W(() => document.activeElement.id)], [start + '#keep', 'ask-input']);
	await below(); for (let i = 0; i < 5; i++) await r.page.keyboard.press('Backspace');
	assert.equal((await editor()).text, start);
	// Enter keeps the indentation of the line; Shift+Tab takes one step off
	await below(); await r.page.keyboard.press('ArrowUp'); await r.page.keyboard.press('End');
	await r.page.keyboard.press('Enter'); await r.page.keyboard.type('x = 1');
	assert.equal((await editor()).text, 'def validate_address(a):\n    return bool(a)\n    x = 1\n');
	await key('Shift', 'Tab');
	assert.equal((await editor()).text, 'def validate_address(a):\n    return bool(a)\nx = 1\n');
	// Tab over several lines indents them all, and one undo takes that back
	await key('Control', 'a'); await r.page.keyboard.press('Tab');
	assert.equal((await editor()).text, '    def validate_address(a):\n        return bool(a)\n    x = 1\n');
	await key('Control', 'z');
	assert.equal((await editor()).text, 'def validate_address(a):\n    return bool(a)\nx = 1\n');
	await discard();
	// a Makefile is indented with tabs
	fs.writeFileSync(path.join(proj, 'Makefile'), 'test:\n');
	await openPath('Makefile');
	await below(); await r.page.keyboard.press('Tab'); await r.page.keyboard.type('true');
	assert.equal((await editor()).text, 'test:\n\ttrue');
	await discard(); fs.rmSync(path.join(proj, 'Makefile'));
});

test('a file changed by another program is reloaded in place while the Code tab shows it, and only then', async () => {
	const file = path.join(proj, 'shop/long.py'), text = n => Array.from({ length: 240 }, (_, i) => `line_${i + 1} = ${i + n}`).join('\n') + '\n';
	const stats = () => server.log().split('\n').length;
	fs.writeFileSync(file, text(0));
	await openPath('shop/long.py');
	await r.ev(() => { document.querySelector('.ed-body').scrollTop = 1500; });
	await sleep(300);
	fs.writeFileSync(file, text(1000)); future(file, 20);
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.startsWith('line_1 = 1000'), { timeout: 5000 });
	const e = await editor();
	assert.equal(await W(() => document.querySelector('.ed-body').scrollTop), 1500, 'the scroll position is kept');
	assert.deepEqual(e.strip, ['long.py changed on disk and was reloaded.']);
	assert.equal(e.dirty, false);
	// another tab is shown: the disk is not asked; back on the Code tab the file is brought up to date at once
	await tab(3);
	const asked = async () => (await W(() => performance.getEntriesByType('resource').filter(x => /work\/file\?stat=1/.test(x.name)).length));
	await sleep(300); const n0 = await asked();
	fs.writeFileSync(file, text(2000)); future(file, 25);
	await sleep(2600);
	assert.equal(await asked(), n0, 'no check of the disk while the Code tab is not shown');
	assert.match((await editor()).text, /^line_1 = 1000/);
	await tab(1);
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.startsWith('line_1 = 2000'), { timeout: 3000 });
	void stats;
	await openPath('shop/address.py'); fs.rmSync(file);
});

test('Claude is told the text on screen: unsaved lines come from the editor, with the caret line, and credentials hidden; the mark follows edits', async () => {
	const cart = await blockWith('The total is computed by'), other = await blockWith('Validate each address field');
	await clickBlock(other); await sleep(900); await clickBlock(cart);
	await r.page.waitForFunction(() => /lines 1–2 · defines validate_address/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
	// type a line above the marked function: first the text, then Enter
	const t = await prect('.ed-text');
	await r.page.mouse.click(t.x + 60, t.y + 12); await key('Control', 'Home');
	await r.page.keyboard.type('UNSAVEDTOKEN = "sk-abcdefghijklmnopqrstuvwx"'); await r.page.keyboard.press('Enter');
	let e = await editor();
	assert.equal(e.text, 'UNSAVEDTOKEN = "sk-abcdefghijklmnopqrstuvwx"\ndef validate_address(a):\n    return bool(a)\n');
	assert.deepEqual([e.mark, e.why], [{ start: 2, lines: 2 }, 'lines 2–3 · defines validate_address'], 'the mark and its label moved down with the function');
	// a line added inside the function stretches the mark
	await r.page.keyboard.press('End'); await r.page.keyboard.press('Enter'); await r.page.keyboard.type('    pass');
	e = await editor();
	assert.deepEqual([e.mark, e.why], [{ start: 2, lines: 3 }, 'lines 2–4 · defines validate_address']);
	await r.page.waitForFunction(() => document.querySelector('#ask-extras .ask-x[data-key="editor"] .lab')?.textContent === '+ address.py 1-4', { timeout: 2000 });      // the ask line names the lines that will be sent
	const n = turns().length;
	await askBox('why is that');
	const turn = turns().slice(n).pop().turn;
	assert.match(turn, /the editor shows shop\/address\.py \(unsaved changes\), lines 1-4 of 4:\n {4}1 {2}UNSAVEDTOKEN = "\[hidden\]"\n {4}2 {2}def validate_address\(a\):\n {4}3 {6}pass\n {4}4 {6}return bool\(a\)\nthe caret is on line 3\n/, 'the buffer, not the file on disk; numbered; the key hidden; the caret line named');
	assert.ok(!turn.includes('sk-abcdefghijklmnopqrstuvwx'), 'the credential typed into the editor is not sent');
	await discard();
	// saved text is read from disk as before, and is not called unsaved
	await askBox('and now');
	assert.match(turns().pop().turn, /the editor shows shop\/address\.py, lines 1-2 of 2:\n {4}1 {2}def validate_address/);
});

test('the terminal runs in the project; a chip shows the command itself; commands are typed for the reader, never run for them', async () => {
	await tab(2);
	await r.page.waitForFunction(() => !!ws().term && ws().term.text().includes('$'), { timeout: 10e3 });
	assert.equal(await W(() => document.activeElement.classList.contains('xterm-helper-textarea')), true, 'a click on the tab puts the keyboard in the terminal');
	await r.page.keyboard.type('echo MY_API_KEY=live-0123456789\n', { delay: 5 });          // a credential shown in the terminal (see the ask-line test)
	await r.page.keyboard.type('echo sum=$((6*7)); pwd\n', { delay: 15 });
	await r.page.waitForFunction(() => /sum=42/.test(ws().term.text()), { timeout: 5000 });
	assert.match(await termText(), new RegExp(`sum=42\\s+${proj.replace(/[/.]/g, '\\$&')}`), 'it started in the project directory');
	// the project's own commands, and the one that runs the scratch file: the chip is the command, cut at 28 characters, whole in the tooltip
	const chips = await W(() => [...document.querySelectorAll('.term-cmds button')].map(b => ({ text: b.textContent, title: b.title, font: getComputedStyle(b).fontFamily })));
	assert.deepEqual(chips.map(c => c.text), ['python -m pytest -q', 'python -m pytest -q tests/t…', 'python @scratch/scratch.py']);
	assert.equal(chips[1].text.length, 28);
	assert.equal(chips[0].title, 'python -m pytest -q\ntest. Typed for you; press Enter to run.');
	assert.match(chips[1].title, /^python -m pytest -q tests\/test_checkout_address_validation\.py\none test file\./);
	assert.match(chips[2].title, /^python \S+\/data\/work\/\w+\/scratch\.py\nrun the scratch file\./, 'the scratch file lives outside the project; the tooltip has the command as it is typed');
	assert.match(chips[0].font, /mono/i, 'a command is set in the monospace face');
	// the terminal is set in the bundled mono face, measured after the face arrived, on the ground of the editor beside it
	const look = await W(() => { const h = document.querySelector('.term-host'), rows = h.querySelector('.xterm-rows'), t = window.__margin.extensions.find(e => e.workspace).workspace.term.x;
		return { family: getComputedStyle(rows).fontFamily, size: t.options.fontSize, loaded: document.fonts.check(`${t.options.fontSize}px "Margin Mono"`), cell: h.querySelector('.xterm-screen').getBoundingClientRect().width / t.cols,
			face: (() => { const c = document.createElement('canvas').getContext('2d'); c.font = `${t.options.fontSize}px "Margin Mono"`; return c.measureText('W').width; })(),
			scheme: document.documentElement.style.colorScheme, ground: getComputedStyle(h.querySelector('.xterm-scrollable-element')).backgroundColor, pad: getComputedStyle(h).backgroundColor, ink: t.options.theme.foreground, editor: getComputedStyle(document.querySelector('.ed-body')).backgroundColor }; });
	assert.match(look.family, /^"Margin Mono"/, 'the terminal uses Margin Mono, the face of the editor');
	assert.equal(look.size, TOKENS.type.editor[1]);
	assert.equal(look.loaded, true, 'the face was loaded');
	assert.ok(Math.abs(look.cell - look.face) < 0.5, `a cell is ${look.cell} px wide, a letter of Margin Mono ${look.face} px`);
	const c = TOKENS.color[look.scheme === 'dark' ? 'dark' : 'light'], rgb = hex => `rgb(${[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
	assert.deepEqual([look.ground, look.pad, look.ink], [rgb(c.canvas), rgb(c.canvas), c.ink], `the colours are the ${look.scheme || 'system'} tokens`);
	assert.equal(look.editor, rgb(c.canvas), 'the same ground as the editor');
	// the shell changes its scheme (another document, the desktop's scheme): the terminal follows
	const flip = look.scheme === 'dark' ? 'light' : 'dark';
	const after = await W(async s => { const root = document.documentElement.style, was = root.colorScheme; root.colorScheme = s; await new Promise(f => setTimeout(f, 50));
		const h = document.querySelector('.term-host'), got = [getComputedStyle(h.querySelector('.xterm-scrollable-element')).backgroundColor, getComputedStyle(h).backgroundColor];
		root.colorScheme = was; await new Promise(f => setTimeout(f, 50)); return got; }, flip);
	assert.deepEqual(after, [rgb(TOKENS.color[flip].canvas), rgb(TOKENS.color[flip].canvas)], `in the ${flip} scheme the terminal is on the ${flip} canvas`);
	await r.page.click('.term-cmds button');
	await r.page.waitForFunction(() => /\$ python -m pytest -q$/.test(ws().term.text().trimEnd()), { timeout: 5000 });
	await sleep(400);
	assert.match((await termText()).trimEnd(), /\$ python -m pytest -q$/, 'it waits on the prompt; nothing ran');
	await key('Control', 'c');
});

test('keys: readline keys reach the shell; Alt+Left and Alt+Right leave the terminal and the editor for the document and come back; F6 and Ctrl+Shift+letter pass through; each tab has a place for the keyboard', async () => {
	const inDoc = () => W(() => document.activeElement === document.getElementById('doc'));
	const seen = () => W(() => window.__keys.splice(0));
	await W(() => { window.__keys = []; document.addEventListener('keydown', e => { if (!['Alt', 'Control', 'Shift'].includes(e.key) && (e.altKey || e.ctrlKey || /^F\d+$/.test(e.key))) window.__keys.push(`${e.altKey ? 'Alt+' : ''}${e.ctrlKey ? 'Ctrl+' : ''}${e.shiftKey ? 'Shift+' : ''}${e.key}${e.defaultPrevented ? ' (taken)' : ''}`); }); });
	await r.page.click('.term-host');
	// Ctrl+W deletes the word before the cursor, Ctrl+A goes to the start of the line, Ctrl+R searches the history
	await r.page.keyboard.type('echo one two', { delay: 5 }); await key('Control', 'w'); await r.page.keyboard.type('three\n', { delay: 5 });
	await r.page.waitForFunction(() => /\none three/.test(ws().term.text()), { timeout: 4000 });
	await r.page.keyboard.type('cho start-$((2+3))', { delay: 5 }); await key('Control', 'a'); await r.page.keyboard.type('e\n', { delay: 5 });
	await r.page.waitForFunction(() => /\nstart-5/.test(ws().term.text()), { timeout: 4000 });
	await key('Control', 'r'); await r.page.keyboard.type('one thr', { delay: 5 }); await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => ws().term.text().split('\none three').length === 3, { timeout: 4000 });
	assert.deepEqual(await seen(), [], 'Ctrl+W, Ctrl+A and Ctrl+R went to the shell and no further');
	// keys that move about the window are not sent to the shell: "cat -v" prints every byte it is given
	await r.page.keyboard.type('cat -v\n', { delay: 5 }); await sleep(300);
	// Alt+Left and Alt+Right are the frame's keys (keys.js, taken before the page sees them): out to the document, and back to where the keys were
	await key('Alt', 'ArrowLeft');
	assert.equal(await inDoc(), true, 'Alt+Left in the terminal: the keys are in the document');
	await key('Alt', 'ArrowRight');
	assert.equal(await W(() => document.activeElement.classList.contains('xterm-helper-textarea')), true, 'Alt+Right: back in the terminal');
	await r.page.keyboard.press('F6');
	await r.page.keyboard.down('Control'); await key('Shift', 'P'); await r.page.keyboard.up('Control');
	await r.page.keyboard.type('x\n', { delay: 5 });
	await r.page.waitForFunction(() => /cat -v\nx\nx\n/.test(ws().term.text()), { timeout: 4000 });
	await key('Control', 'd'); await sleep(200);
	assert.ok(!/\^\[|\^P/.test((await termText()).split('cat -v').pop()), 'the shell was sent nothing but the x');
	assert.deepEqual(await seen(), ['F6', 'Ctrl+Shift+P'], 'F6 and Ctrl+Shift+P reached the window, untouched');
	assert.equal(await W(() => location.pathname + '|' + !!window.__margin.doc), '/|true', 'and the page is where it was');
	// the editor: the same keys, and nothing changes in the text
	await W(() => window.__margin.showPane('code', { focus: true }));
	assert.equal(await W(() => document.activeElement === document.querySelector('.ed-text')), true, 'Code: the keyboard goes to the text');
	const text = (await editor()).text;
	await key('Alt', 'ArrowLeft');
	assert.equal(await inDoc(), true, 'Alt+Left in the editor: the keys are in the document');
	await r.page.keyboard.press('j');                         // a single key is the document's again, not text for the editor
	await key('Alt', 'ArrowRight');
	assert.equal(await W(() => document.activeElement === document.querySelector('.ed-text')), true, 'Alt+Right: back in the text');
	await r.page.keyboard.press('F6');
	await r.page.keyboard.down('Control'); await key('Shift', 'P'); await r.page.keyboard.up('Control');
	assert.deepEqual(await seen(), ['F6', 'Ctrl+Shift+P']);
	assert.deepEqual([(await editor()).text, (await editor()).dirty], [text, false]);
	// the other tabs
	await W(() => window.__margin.showPane('term', { focus: true }));
	await r.page.waitForFunction(() => document.activeElement.classList.contains('xterm-helper-textarea'), { timeout: 2000 });
	await W(() => window.__margin.showPane('sys', { focus: true }));
	await r.page.waitForFunction(() => document.activeElement.matches('.ws-sys button'), { timeout: 3000 });
	// the tabs themselves: one stop for Tab, arrows move between them
	await tab(1);
	assert.deepEqual(await W(() => [...document.querySelectorAll('#side-tabs button')].filter(b => !b.hidden).map(b => b.tabIndex)).then(t => t.filter(x => x === 0).length), 1, 'one tab is a Tab stop');
	await r.page.keyboard.press('ArrowRight');
	assert.deepEqual(await W(() => [window.__margin.pane, document.activeElement.textContent.trim(), document.activeElement.getAttribute('aria-selected')]), ['term', 'Terminal', 'true']);
	await r.page.keyboard.press('ArrowLeft');
	assert.equal(await W(() => window.__margin.pane), 'code');
	// the file box: entering it selects the path, so that typing replaces it
	await r.page.click('.ed-open'); await frame();
	assert.deepEqual(await W(() => { const o = document.querySelector('.ed-open'); return [o.selectionStart, o.selectionEnd === o.value.length, o.value.length > 0]; }), [0, true, true]);
	// half a path and a click elsewhere open nothing and leave no complaint
	const file = (await editor()).file;
	await r.page.keyboard.type('shop/a'); await below(); await sleep(200);
	assert.deepEqual([(await editor()).file, await W(() => document.querySelector('.ed-open').value), (await editor()).strip], [file, file, []]);
});

test('while the reader types in the editor, the file box or the terminal, the single keys are text and Esc stops nothing', async () => {
	// every single key of the key table, as the reader would hit them while typing code or a command
	const singles = await W(() => window.__margin.keys.table.filter(k => k.when === 'reading' && k.run).flatMap(k => k.keys).filter(k => k.length === 1).join(''));
	assert.ok(singles.length >= 20 && [...'/go:hlnNxuaecw[],?jkb'].every(c => singles.includes(c)), `the single keys: ${singles}`);
	const state = () => W(() => { const a = window.__margin; return { palette: document.getElementById('palette').open, sheet: a.keys.sheetOpen, settings: document.getElementById('settings-dlg').open, side: a.sideOpen, pane: a.pane, filter: a.filter.mode, audio: document.getElementById('audio').getAttribute('aria-pressed'), eyes: document.getElementById('eyes').getAttribute('aria-pressed'), mark: a.view.focus?.id, edits: a.view.edits.size, y: a.view.win.scrollY, doc: a.doc.id }; });
	await tab(1);
	const before = await state(), text = (await editor()).text;
	// the editor
	await below();
	await r.page.keyboard.type(singles, { delay: 2 }); await r.page.keyboard.press('Space');
	assert.equal((await editor()).text, text + singles + ' ', 'the editor has the keys as text');
	assert.deepEqual(await state(), before, 'and nothing else happened');
	await discard();
	// the file box: half a path opens nothing; leaving the box puts the open file's name back
	await r.page.click('.ed-open'); await frame();
	await r.page.keyboard.type(singles, { delay: 2 }); await r.page.keyboard.press('Space');
	assert.equal(await W(() => document.querySelector('.ed-open').value), singles + ' ');
	assert.deepEqual(await state(), before);
	await below(); await sleep(200);
	// the terminal: the keys are on the prompt
	await tab(2); await r.page.click('.term-host');
	await r.page.keyboard.type(singles, { delay: 5 }); await r.page.keyboard.press('Space'); await r.page.keyboard.type('z', { delay: 5 });
	await r.page.waitForFunction(s => ws().term.text().trimEnd().endsWith(s + ' z'), { timeout: 4000 }, singles);
	assert.deepEqual(await state(), { ...before, pane: 'term' });
	await key('Control', 'u');
	// Esc: an answer is being written; Esc in the terminal, the editor and the file box does not stop it
	const n = await r.turnsDone();
	await r.page.click('#ask-input'); await r.page.keyboard.type('a slow answer please', { delay: 2 }); await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => !document.getElementById('ask-stop').hidden, { timeout: 4000 });
	const running = () => W(() => !document.getElementById('ask-stop').hidden);
	await r.page.click('.term-host'); await r.page.keyboard.press('Escape'); await sleep(250);
	assert.equal(await running(), true, 'Esc in the terminal is the shell\'s key: the answer goes on');
	await tab(1); await below(); await r.page.keyboard.press('Escape'); await sleep(250);
	assert.equal(await running(), true, 'Esc in the editor: the answer goes on');
	assert.equal(await W(() => document.activeElement === document.querySelector('.ed-text')), true, 'and the keys stay in the text');
	await r.page.click('.ed-open'); await r.page.keyboard.press('Escape'); await sleep(250);
	assert.equal(await running(), true, 'Esc in the file box: the answer goes on');
	// from the document it stops, as before
	await key('Alt', 'ArrowLeft'); await r.page.keyboard.press('Escape');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 5000 }, n);
	assert.equal(await r.page.$eval('#ask-status', e => e.textContent), 'stopped');
	assert.equal((await editor()).dirty, false);
});

test('a command that fails brings a bar under the terminal; the answer appears there, not in the document, and can be added to it', async () => {
	const barOn = () => W(() => !document.querySelector('.term-bar').hidden);
	await tab(2);
	await r.page.click('.term-host');
	await r.page.keyboard.type('echo this mentions error: and FAILED', { delay: 5 });      // typed, not run: no output to read yet
	await sleep(300);
	assert.equal(await barOn(), false, 'text being typed is not output');
	await key('Control', 'u');
	await r.page.keyboard.type('echo fine\n', { delay: 5 }); await sleep(400);
	assert.equal(await barOn(), false, 'a command that works shows no bar');
	await r.page.keyboard.type('ls /no-such-dir-xyz\n', { delay: 5 });
	await r.page.waitForFunction(() => !document.querySelector('.term-bar').hidden, { timeout: 4000 });
	assert.deepEqual(await W(() => [document.querySelector('.term-bar .msg').textContent, document.querySelector('.term-ask').textContent, document.querySelectorAll('.term-cmds button').length]), ['The last command failed.', 'Ask Claude', 3], 'the bar is its own row: the command chips stay as they were');
	const bar = await prect('.term-bar'), host = await prect('.term-host'), pane = await prect('#side-body');
	assert.ok(bar.y >= host.y + host.h - 1 && bar.y + bar.h <= pane.y + pane.h + 1, 'the bar sits under the terminal, inside the pane');
	const notes = () => r.doc(() => document.querySelectorAll('.mg-note').length);
	const n = turns().length, before = await r.turnsDone(), notes0 = await notes();
	await r.page.click('.term-ask');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 15e3 }, before);
	const turn = turns().slice(n).pop().turn;
	assert.match(turn, /The last command in my terminal failed\. What went wrong, and what should I do next\?/);
	assert.match(turn, /the terminal shows \(last lines\):\n(.*\n)*.*ls \/no-such-dir-xyz\n.*No such file or directory/, 'the failure itself is in what Claude is told');
	assert.equal(await barOn(), false, 'the bar goes once used');
	// the answer is under the terminal, with the command it suggests; the document got nothing
	await r.page.waitForFunction(() => /The directory does not exist/.test(document.querySelector('.term-answer-body').textContent), { timeout: 4000 });
	assert.equal(await W(() => document.querySelector('.term-answer-body b')?.textContent), 'List the parent', 'the answer keeps its formatting');
	assert.equal(await notes(), notes0, 'no note was put into the document');
	assert.equal(await W(() => document.getElementById('toast').classList.contains('on')), false, 'and nothing complains that no edit was made');
	const ans = await prect('.term-answer');
	assert.ok(ans.h <= pane.h * 0.4 + 2 && ans.y + ans.h <= pane.y + pane.h + 1 && (await prect('.term-host')).h > 100, `the answer takes at most two fifths of the pane (${ans.h} of ${pane.h})`);
	await shot('terminal-answer-1500');
	await r.page.click('.term-answer .term-run');
	await r.page.waitForFunction(() => /\$ ls \/$/.test(ws().term.text().trimEnd()), { timeout: 4000 });
	await key('Control', 'u');
	// "Add to document" keeps it as a note after the passage in focus
	await r.page.click('.term-keep');
	await r.page.waitForFunction(() => document.querySelector('.term-keep').textContent === 'Added to document', { timeout: 3000 });
	assert.equal(await notes(), notes0 + 1);
	assert.match(await r.doc(() => [...document.querySelectorAll('.mg-note')].pop().textContent), /The directory does not exist/);
	const id = await docId();
	await sleep(300);
	assert.ok((await (await server.api(`/api/doc/${id}/edits`)).json()).edits.some(e => /The directory does not exist/.test(e.content)), 'and the note is stored with the document');
	await r.page.click('.term-answer-x');
	assert.equal(await W(() => document.querySelector('.term-answer').hidden), true);
	// a new failure brings the bar back; the next command clears it; the x dismisses it
	await r.page.click('.term-host');
	await r.page.keyboard.type('ls /no-such-dir-abc\n', { delay: 5 });
	await r.page.waitForFunction(() => !document.querySelector('.term-bar').hidden, { timeout: 4000 });
	await r.page.keyboard.type('echo fine again\n', { delay: 5 });
	await r.page.waitForFunction(() => document.querySelector('.term-bar').hidden, { timeout: 4000 });
	await r.page.keyboard.type('ls /no-such-dir-abc\n', { delay: 5 });
	await r.page.waitForFunction(() => !document.querySelector('.term-bar').hidden, { timeout: 4000 });
	await r.page.click('.term-x');
	assert.equal(await barOn(), false);
});

test('the Code header keeps two rows of fixed height whatever they hold; the strip under the code is one line when empty and takes notes from other modules', async () => {
	await tab(1);
	const rows = () => W(() => ['.ed-head', '.ed-row2', '.ed-strip', '.ed-body'].map(s => { const q = document.querySelector(s).getBoundingClientRect(); return [Math.round(q.top), Math.round(q.height)]; }));
	const [head, row2, strip0, body0] = await rows();
	assert.deepEqual([head[1], row2[1], strip0[1]], [32, 28, 25], 'row 1 is 32 px, row 2 is 28 px, the empty strip one line');
	assert.equal(await W(() => document.querySelector('.ed-strip').getAttribute('aria-live')), 'polite');
	// fill both rows: a reason, alternatives, the unsaved mark and Discard, a status
	const cart = await blockWith('The total is computed by'), other = await blockWith('Validate each address field');
	await clickBlock(other); await sleep(900); await clickBlock(cart);
	await r.page.waitForFunction(() => /defines validate_address/.test(document.querySelector('.ed-why').textContent) && document.querySelectorAll('.ed-alts button').length > 0, { timeout: 5000 });
	await below(); await r.page.keyboard.type('# x');
	await r.page.waitForFunction(() => !document.querySelector('.ed-dirty').hidden && !document.querySelector('.ed-reload').hidden, { timeout: 2000 });
	await W(() => ws().strip.clear());
	const [head1, row21, , body1] = await rows();
	assert.deepEqual([head1, row21, body1[0]], [head, row2, body0[0]], 'nothing grew and the code did not move');
	await shot('code-header-full-1500');
	// another module adds a line: kind, text, a line of the file to go to, actions
	const id = await W(() => { window.__ran = []; return ws().strip.add({ kind: 'coach', text: 'This function returns before the check.', line: 2, actions: [{ label: 'Explain', title: 'Ask why', run: id => window.__ran.push(id) }] }); });
	assert.deepEqual(await W(() => [...document.querySelectorAll('.ed-note')].map(n => [n.dataset.kind, n.querySelector('.t').textContent, n.querySelector('.ed-line')?.textContent, [...n.querySelectorAll('.chip')].map(b => b.textContent)])), [['coach', 'This function returns before the check.', 'line 2', ['Explain']]]);
	await r.page.click('.ed-note .chip');
	assert.deepEqual(await W(() => window.__ran), [id], 'the action ran, and was told which line of the strip it belongs to');
	await r.page.click('.ed-note .ed-line');
	assert.deepEqual(await W(() => { const t = document.querySelector('.ed-text'); return [document.activeElement === t, t.value.slice(0, t.selectionStart).split('\n').length]; }), [true, 2], 'the line link puts the cursor on that line');
	// many lines: the strip grows to a third of the pane and scrolls; the code keeps the rest
	await W(() => { for (let i = 0; i < 30; i++) ws().strip.add({ kind: 'coach', text: 'note ' + i }); });
	const tall = await prect('.ed-strip'), codeH = (await prect('.ws-code')).h;
	assert.ok(tall.h <= codeH / 3 + 1 && tall.h > 60, `the strip takes at most a third (${tall.h} of ${codeH})`);
	assert.equal(await W(() => { const s = document.querySelector('.ed-strip'); return s.scrollHeight > s.clientHeight; }), true);
	assert.deepEqual((await rows()).slice(0, 2), [head, row2]);
	await shot('strip-full-1500');
	await W(id => ws().strip.remove(id), id);
	assert.equal(await W(() => document.querySelectorAll('.ed-note').length), 30);
	await W(() => ws().strip.clear('coach'));
	assert.equal(await W(() => document.querySelectorAll('.ed-note').length), 0);
	assert.equal((await rows())[2][1], 25);
	await discard();
});

test('at the pane sizes the three dock layouts give, and in the narrowest pane beside a document, nothing is wider than the pane, Save is inside it, and the page does not scroll sideways', async t => {
	const fit = () => W(() => {
		const pane = document.getElementById('side').getBoundingClientRect(), out = [];
		// every box of the pane that is not cut off or scrolled by a part of the pane around it (the code, the terminal's
		// screen, the row of tabs, a row of chips): those parts are checked themselves
		const cut = e => { for (let p = e.parentElement; p && p.id !== 'side'; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible') return true; return false; };
		for (const e of document.querySelectorAll('#side *')) {
			if (!e.getClientRects().length || cut(e)) continue;
			const q = e.getBoundingClientRect();
			if (q.width > pane.width + 0.5 || q.right > pane.right + 0.5 || q.left < pane.left - 0.5) out.push(`${e.className || e.tagName} ${Math.round(q.left)}..${Math.round(q.right)}`);
		}
		const save = document.querySelector('.ed-save').getBoundingClientRect(), st = document.getElementById('stage');
		return { pane: Math.round(pane.width), high: Math.round(pane.height), right: Math.round(pane.right), dock: st.dataset.dock, front: st.dataset.front || null, out, save: save.width > 20 && save.left >= pane.left && save.right <= pane.right && save.top >= pane.top && save.bottom <= pane.bottom,
			page: document.documentElement.scrollWidth <= innerWidth && pane.bottom <= innerHeight + 0.5, rows: ['.ed-head', '.ed-row2'].map(s => Math.round(document.querySelector(s).getBoundingClientRect().height)) };
	});
	// The tiles of the reader's screen, and the layout each gives the pane (app.js layout()): beside the document it has
	// 44 % of the width less the 1 px divider; under it and in its place, the whole width. The last case is the narrowest pane
	// there is: a window of 1100 px, the least that stands side by side, with the divider moved as far right as it goes.
	const CASES = [[1900, 1020, 'right', 835], [944, 1020, 'bottom', 944], [944, 504, 'one', 944], [624, 1020, 'bottom', 624], [1100, 800, 'right', 280, 'narrow']];
	const toDoc = async dock => { if (dock === 'one') await key('Alt', 'ArrowLeft'); }, toPane = async dock => { if (dock === 'one') await key('Alt', 'ArrowRight'); };      // one at a time: the one to be clicked comes to the front first
	for (const [w, h, dock, pane, narrow] of CASES) {
		const at = `${w}x${h}${narrow ? ', divider at the right' : ''}`;
		await r.page.setViewport({ width: w, height: h }); await sleep(350);
		if (narrow) { for (let i = 0; i < 6; i++) { await r.page.keyboard.down('Alt'); await key('Shift', 'ArrowRight'); await r.page.keyboard.up('Alt'); } await sleep(200); }
		await toPane(dock); await tab(1);
		// the worst case for the header: a long reason, alternatives, unsaved text, a note in the strip
		await toDoc(dock);
		await clickBlock(await blockWith('Validate each address field')); await sleep(900); await clickBlock(await blockWith('The total is computed by'));
		await r.page.waitForFunction(() => /defines validate_address/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
		await toPane(dock);
		await below(); await r.page.keyboard.type('# a long line of unsaved text that runs far past the right edge of a narrow pane, as code often does');
		await W(() => ws().strip.add({ id: 'fit', kind: 'coach', text: 'A note from another module that is long enough to need more than one line in a narrow pane.', line: 1, actions: [{ label: 'Explain' }] }));
		await sleep(200);
		let f = await fit();
		t.diagnostic(`${at}: dock ${f.dock}, pane ${f.pane} x ${f.high} px`);
		assert.deepEqual([f.dock, f.pane], [dock, pane], `${at}: the Workspace is ${dock === 'right' ? 'beside the document' : dock === 'bottom' ? 'under the document' : 'in the place of the document'}, ${pane} px wide`);
		if (dock === 'one') assert.equal(f.front, 'side');
		assert.equal(await W(() => { const t = document.querySelector('#side-tabs [aria-selected="true"]').getBoundingClientRect(), s = document.getElementById('side').getBoundingClientRect(); return t.left >= s.left && t.right <= s.right; }), true, `${at}: the tab that is shown is in view`);
		// the row of tabs (GitHub for the repository, and the reader's plugins add two: six in all): the last one keeps clear of the pane's edge and the row does not
		// scroll. Where six do not fit, in the narrowest pane, the tabs not shown are shortened; the one shown is whole.
		const tabs = await W(() => { const s = document.getElementById('side-tabs'), sr = s.getBoundingClientRect(), bs = [...s.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0);
			return { names: bs.map(b => b.textContent), free: Math.round(sr.right - bs[bs.length - 1].getBoundingClientRect().right), short: bs.filter(b => b.scrollWidth > b.clientWidth).map(b => b.textContent), scrolls: s.scrollWidth > s.clientWidth,
				shown: s.querySelector('[aria-selected="true"]').textContent, least: Math.round(Math.min(...bs.map(b => b.getBoundingClientRect().width))) }; });
		t.diagnostic(`${at}: tabs ${tabs.names.join(', ')}; ${tabs.free} px free after the last; shortened: ${tabs.short.join(', ') || 'none'}; narrowest ${tabs.least} px`);
		assert.deepEqual([tabs.names, tabs.shown], [['Code', 'Terminal', 'Machine', 'GitHub', 'Blender', 'Notes'], 'Code']);
		assert.deepEqual([tabs.scrolls, tabs.free >= 4], [false, true], `${at}: ${tabs.free} px between the last tab and the edge of the pane`);
		if (narrow) assert.ok(!tabs.short.includes('Code') && tabs.least >= 30, `${at}: shortened ${tabs.short}, narrowest ${tabs.least} px`);
		else assert.deepEqual(tabs.short, [], `${at}: every tab is whole`);
		assert.deepEqual([f.out, f.save, f.page, f.rows], [[], true, true, [32, 28]], `Code tab at ${at}: ${f.out.join('; ')}`);
		if (pane < 700) assert.equal(await W(() => document.querySelector('.ed-body').scrollWidth > document.querySelector('.ed-body').clientWidth), true, `${at}: the long line (about 800 px) scrolls inside the code, not the pane`);
		await shot(`code-${w}x${h}-${pane}`);
		await W(() => ws().strip.remove('fit')); await discard();
		await tab(2); await sleep(400);
		f = await fit();
		assert.deepEqual([f.out, f.page], [[], true], `Terminal tab at ${at}: ${f.out.join('; ')}`);
		assert.equal(await W(() => { const h = document.querySelector('.term-host').getBoundingClientRect(), x = document.querySelector('.term-host .xterm-screen').getBoundingClientRect(); return (x.right <= h.right + 1 && x.bottom <= h.bottom + 1) || `screen ${x.width} x ${x.height} at ${x.left},${x.top} in a box of ${h.width} x ${h.height} at ${h.left},${h.top}`; }), true, `${at}: the terminal was fitted to its box, the last row whole`);
		await shot(`terminal-${w}x${h}-${pane}`);
		await tab(3); await r.page.waitForFunction(() => document.querySelectorAll('.sys-row').length >= 2, { timeout: 5000 });
		f = await fit();
		assert.deepEqual([f.out, f.page], [[], true], `Machine tab at ${at}: ${f.out.join('; ')}`);
		await shot(`machine-${w}x${h}-${pane}`);
	}
	await W(() => { localStorage.removeItem('margin.docWidth'); document.getElementById('stage').style.removeProperty('--doc-w'); });          // the divider as it was
	await r.page.setViewport({ width: 1500, height: 860 }); await sleep(350);
	await tab(1);
});

test('the ask line shows what goes to Claude with a question; an x leaves a part out of the next one; the screen is off until switched on, and off again in the next document', async () => {
	const chipX = k => r.page.click(`#ask-extras .ask-x[data-key="${k}"] .x`), chipOn = k => r.page.click(`#ask-extras .ask-x[data-key="${k}"] .lab`);
	const label = k => W(k => { const c = document.querySelector(`#ask-extras .ask-x[data-key="${k}"]`); return c ? c.querySelector('.lab').textContent + (c.classList.contains('off') ? ' (off)' : '') : null; }, k);
	await tab(2); await r.page.click('.term-host');
	await r.page.keyboard.type('clear\n', { delay: 5 }); await r.page.keyboard.type('echo MY_API_KEY=live-0123456789; echo sum=$((6*7))\n', { delay: 5 });
	await r.page.waitForFunction(() => /sum=42/.test(ws().term.text()), { timeout: 4000 });
	await tab(1);
	await clickBlock(await blockWith('Validate each address field')); await sleep(900); await clickBlock(await blockWith('The total is computed by'));
	await r.page.waitForFunction(() => /defines validate_address/.test(document.querySelector('.ed-why').textContent) && document.querySelectorAll('#ask-extras .ask-x').length === 4, { timeout: 5000 });
	const ex = await extras();
	assert.match(ex[0], /^\+ address\.py 1-[23]$/); assert.match(ex[1], /^\+ terminal \d+ lines$/); assert.deepEqual(ex.slice(2), ['screen (off)', '+ blender']);
	assert.equal(await W(() => document.getElementById('focus-chip').nextElementSibling.id), 'ask-extras', 'the chips follow the passage chip in the ask line');
	assert.match(await W(() => document.querySelector('#ask-extras .ask-x[data-key="editor"] .lab').title), /^Goes to Claude with your question: lines 1 to [23] of shop\/address\.py as the editor shows them$/);
	// a question: everything the chips name is in it, and nothing else
	let n = turns().length;
	await askBox('why is that');
	let t = turns().slice(n).pop();
	assert.match(t.turn, /<workspace>\nproject: shop-project at .*shop-project \(document kind: spec\)/);
	assert.match(t.turn, /the editor shows shop\/address\.py, lines 1-2 of 2:\n {4}1 {2}def validate_address\(a\):\n {4}2 {6}return bool\(a\)\n/, 'the excerpt keeps the code\'s indentation');
	assert.match(t.turn, /the terminal shows \(last lines\):\n(.*\n)*.*sum=42/);
	assert.match(t.turn, /machine: cpu [\d.]+% of \d+ cores; memory \d+ of \d+ MB; gpu: /);
	assert.ok(!t.turn.includes('gpu-box'), 'ssh host names are not sent to Claude');
	assert.ok(t.turn.includes('MY_API_KEY= [hidden]') && !t.turn.includes('live-0123456789'), 'a credential printed in the terminal is not sent');
	assert.match(t.turn, /blender \(from a plugin\):\nactive object: Cube; mode: EDIT\n<\/workspace>/, 'what the plugin adds is in the question');
	assert.equal(t.images, 0, 'no picture of the screen unless switched on');
	// x on the terminal chip: left out of the next question, and of that one only
	await chipX('terminal');
	assert.match(await label('terminal'), /^terminal \d+ lines \(off\)$/);
	n = turns().length; await askBox('and the code');
	t = turns().slice(n).pop().turn;
	assert.ok(/the editor shows shop\/address\.py/.test(t) && !/the terminal shows/.test(t), 'the editor went, the terminal did not');
	assert.match(await label('terminal'), /^\+ terminal \d+ lines$/, 'the x counted for one question');
	// x on the editor chip and on the plugin's; a chip that is off goes back on with a click
	await chipX('editor'); await chipX('extra:blender'); await chipX('terminal'); await chipOn('terminal');
	assert.deepEqual([await label('editor'), await label('extra:blender')], ['address.py 1-2 (off)', 'blender (off)']);
	n = turns().length; await askBox('and the shell');
	t = turns().slice(n).pop().turn;
	assert.ok(!/the editor shows/.test(t) && !/blender \(from a plugin\)/.test(t) && /the terminal shows/.test(t), 'only the terminal went');
	// all three off: no workspace section is needed for the editor or the terminal
	await chipX('editor'); await chipX('terminal'); await chipX('extra:blender');
	n = turns().length; await askBox('and nothing');
	t = turns().slice(n).pop().turn;
	assert.ok(!/the editor shows|the terminal shows|from a plugin/.test(t));
	// the screen: a switch, off by default; on, one picture goes with each question until it is switched off
	await chipOn('screen');
	assert.equal(await label('screen'), '+ screen');
	n = turns().length; await askBox('what am I looking at');
	assert.equal(turns().slice(n).pop().images, 1, 'one picture went with the question');
	assert.equal(await label('screen'), '+ screen', 'it stays on: a switch, not a single use');
	await chipX('screen');
	n = turns().length; await askBox('and now');
	assert.equal(turns().slice(n).pop().images, 0);
	// switched on, then the document is left: on return it is off
	await chipOn('screen');
	await fromList();
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.length > 0, { timeout: 6000 });
	await clickBlock(await blockWith('The total is computed by'));
	await r.page.waitForFunction(() => !!document.querySelector('#ask-extras .ask-x[data-key="screen"]'), { timeout: 4000 });
	assert.equal(await label('screen'), 'screen (off)');
	n = turns().length; await askBox('once more');
	assert.equal(turns().slice(n).pop().images, 0);
});

test('the Machine tab shows load, suggests a remote machine when there is no GPU, says what the document was taken for, and names the plugins', async () => {
	await tab(3);
	await r.page.waitForFunction(() => document.querySelectorAll('.sys-row').length >= 2, { timeout: 5000 });
	const rows = await W(() => [...document.querySelectorAll('.sys-row')].map(x => x.textContent));
	assert.match(rows[0], /^CPU\d+ % of \d+ cores$/); assert.match(rows[1], /^Memory[\d.]+ of [\d.]+ GB$/);
	const sys = await (await server.api('/api/sys')).json();
	if (!sys.gpu.length) {
		assert.match(await W(() => document.querySelector('.sys-note').textContent), /No GPU on this machine reports its load/);
		await r.page.waitForFunction(() => document.querySelectorAll('.sys-hosts button').length === 2, { timeout: 3000 });
		assert.deepEqual(await W(() => [...document.querySelectorAll('.sys-hosts button')].map(b => b.textContent)), ['ssh gpu-box', 'ssh lab'], 'host patterns are left out');
		await r.page.click('.sys-hosts button');
		await r.page.waitForFunction(() => /\$ ssh gpu-box$/.test(ws().term?.text().trimEnd() || ''), { timeout: 8000 });
		await key('Control', 'c');
		await tab(3);
	}
	assert.equal(await W(() => document.querySelectorAll('.ws-sys input').length), 0, 'the screen switch is no longer here: it is in the ask line');
	assert.equal(await W(() => document.querySelector('.sys-doc button').textContent), 'spec · shop-project');
	const plugins = await W(() => [...document.querySelectorAll('.sys-plugin')].map(p => [p.querySelector('.k').textContent, p.querySelector('.v').textContent, p.classList.contains('bad')]));
	plugins.sort(); plugins[2][1] = plugins[2][1].split('; ').sort().join('; ');
	assert.deepEqual(plugins, [['blender.js', 'loaded', false], ['broken.js', 'did not start: this plugin fails to start', true], ['flaky.js', 'onDoc failed: onDoc blew up; onFocus failed: onFocus blew up', true]], 'each plugin by name: loaded, did not start and why, or which of its hooks failed and why');
});

test('"Open in editor" starts the configured editor at the marked line; a command Claude suggests is typed, not run', async () => {
	await tab(1);
	const cart = await blockWith('The total is computed by');
	await clickBlock(await blockWith('Keep the cart total visible')); await sleep(900); await clickBlock(cart);
	await r.page.waitForFunction(() => !document.querySelector('.ed-ext').hidden && /defines validate_address/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
	const e = await editor();
	await r.page.click('.ed-ext');
	await sleep(500);
	assert.equal(fs.readFileSync(path.join(dir, 'editor.log'), 'utf8').trim(), `${path.join(proj, e.file)} +${e.mark.start}`);
	await askBox('give me the command');
	await r.click('.mg-btn[data-run]');                                  // brought into view first, as a person would
	await r.page.waitForFunction(() => /\$ echo margin-mock-ok$/.test(ws().term?.text().trimEnd() || ''), { timeout: 8000 });
	assert.ok(!/\nmargin-mock-ok/.test(await termText()), 'the command is on the prompt and has not run');
	await key('Control', 'u');
	await tab(1);
});

test('files outside the workspace cannot be read or written; a file that is not there is reported as such and can be written', async () => {
	const id = await docId(), put = body => server.api(`/api/doc/${id}/work/file`, { method: 'PUT', body: JSON.stringify(body) });
	for (const p of ['../../../etc/passwd', '/etc/passwd', 'shop/../../outside.txt']) assert.ok([403, 404].includes((await server.api(`/api/doc/${id}/work/file?path=${encodeURIComponent(p)}`)).status), p);
	assert.equal((await put({ path: '../escape.txt', text: 'x' })).status, 403);
	assert.equal((await put({ path: 'shop/../../escape.txt', text: 'x' })).status, 403);
	assert.equal(fs.existsSync(path.join(dir, 'escape.txt')), false);
	fs.symlinkSync(path.join(dir, 'escape.txt'), path.join(proj, 'shop/link.txt'));      // a link that points out of the project, at a file not yet there
	assert.equal((await put({ path: 'shop/link.txt', text: 'x' })).status, 403);
	assert.equal(fs.existsSync(path.join(dir, 'escape.txt')), false);
	fs.rmSync(path.join(proj, 'shop/link.txt'));
	assert.equal((await server.api(`/api/doc/${id}/work/file?path=shop/cart.py`)).status, 200);
	assert.deepEqual([(await server.api(`/api/doc/${id}/work/file?stat=1&path=shop/cart.py`)).status, (await server.api(`/api/doc/${id}/work/file?stat=1&path=shop/gone.py`)).status], [200, 404]);
	assert.equal((await put({ path: 'shop/new_file.py', text: 'x = 1\n' })).status, 200);
	assert.equal(fs.readFileSync(path.join(proj, 'shop/new_file.py'), 'utf8'), 'x = 1\n');
	fs.rmSync(path.join(proj, 'shop/new_file.py'));
});

test('"Try this code" in a project: the code block in focus goes to a scratch file outside the project; its run command saves it first', async () => {
	const id = await docId(), scratch = path.join(server.dir, 'data/work', id, 'scratch.py'), code = 'def cart_total(items):\n    return sum(i.price * i.qty for i in items)\n';
	await tab(1);
	await clickBlock(await blockWith('Keep the cart total visible'));      // a passage of prose is marked (which block the reading line is on depends on the size of the window)
	await r.page.waitForFunction(() => document.querySelector('.ed-try').hidden, { timeout: 2000 });
	assert.equal(await W(() => document.querySelector('.ed-try').hidden), true, 'no code block in focus: no button');
	const pre = await r.doc(() => { const e = document.querySelector('pre'); e.scrollIntoView({ block: 'center' }); const q = e.getBoundingClientRect(); return { x: q.left + 40, y: q.top + q.height / 2 }; });
	const f = await prect('#doc');
	await r.page.mouse.click(f.x + pre.x, f.y + pre.y);
	await r.page.waitForFunction(() => !document.querySelector('.ed-try').hidden, { timeout: 3000 });
	assert.equal(await W(() => document.querySelector('.ed-try').textContent), 'Try this code');
	await r.page.click('.ed-try');
	await r.page.waitForFunction(() => ws().file === '@scratch/scratch.py' && document.querySelector('.ed-text').value.length > 0, { timeout: 3000 });
	let e = await editor();
	assert.deepEqual([e.text, e.why, e.dirty, await W(() => document.querySelector('.ed-open').value)], [code, 'scratch file for this document', true, '@scratch/scratch.py']);
	// once more: it is added after a blank line; one undo takes it back
	await r.page.click('.ed-try');
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.split('def cart_total').length === 3, { timeout: 3000 });
	assert.equal((await editor()).text, code + '\n' + code);
	await key('Control', 'z');
	assert.equal((await editor()).text, code);
	// the chip that runs the scratch file writes it to disk first, then types the command
	await tab(2);
	await r.page.click('.term-cmds button:nth-child(3)');
	await r.page.waitForFunction(() => /\$ python \S+\/scratch\.py$/.test(ws().term?.text().trimEnd() || ''), { timeout: 8000 });
	assert.equal(fs.readFileSync(scratch, 'utf8'), code, 'what the reader sees is what will run');
	assert.equal(fs.existsSync(path.join(proj, 'scratch.py')) || fs.existsSync(path.join(proj, 'shop/scratch.py')), false, 'the project was not touched');
	await key('Control', 'u');
	await tab(1);
	assert.equal((await editor()).dirty, false);
});

test('the flow card has one place at the top of the margin, can be put away as a tab and brought back; with no margin it is a tab over the document', async () => {
	const arrived = () => W(() => Promise.all(document.getElementById('flow-card').getAnimations().map(a => a.finished)));
	const id = await docId(), card = () => W(() => { const c = document.getElementById('flow-card'), q = c.getBoundingClientRect(); return { x: Math.round(q.x), y: Math.round(q.y), w: Math.round(q.width), h: Math.round(q.height), hidden: c.hidden, tab: c.classList.contains('tab'), over: c.classList.contains('over'), title: c.querySelector('.flow-title')?.textContent, steps: [...c.querySelectorAll('.flow-step')].filter(b => b.getClientRects().length).map(b => `${b.querySelector('.n').textContent} ${b.querySelector('.l').textContent}`) }; });
	await W(id => localStorage.removeItem('margin.flow.' + id), id);
	await r.doc(() => window.scrollTo(0, 0)); await r.settle();
	await r.page.click('#side-toggle');                                  // close the pane: the document has the window
	await r.page.waitForFunction(() => !window.__margin.sideOpen && !document.getElementById('flow-card').hidden && !document.getElementById('flow-card').classList.contains('tab'), { timeout: 3000 });
	// The card was beside the narrower document while the pane was open, and slides to its new place (.35 s): measure where it stops.
	await sleep(50); await arrived();
	const blocks = await r.doc(() => [...document.querySelectorAll('p[data-mg], li[data-mg], h2[data-mg]')].map(e => { const q = e.getBoundingClientRect(); return { id: e.dataset.mg, left: q.left, right: q.right, bottom: q.bottom }; }).filter(b => b.bottom > 0));
	const frame = await prect('#doc'), col = { left: frame.x + Math.min(...blocks.map(b => b.left)), right: frame.x + Math.max(...blocks.map(b => b.right)) };
	let c = await card();
	assert.ok(c.x >= col.right || c.x + c.w <= col.left, `the card is beside the text column, not on it (card ${c.x}..${c.x + c.w}, text ${col.left}..${col.right})`);
	assert.equal(c.y, Math.round(frame.y) + 14, 'at the top of the margin');
	assert.deepEqual([c.title, c.steps], ['Flow, 2 steps', ['1 validate the address', '2 sum the cart']], 'numbered rows of text');
	await shot('flow-card-1500');
	// it stays there whatever the reader does: scrolling, the eyes moving down the page, another passage in focus
	const p0 = [c.x, c.y];
	for (const rel of [0.2, 0.8, 0.5]) {
		await r.ev((rel, bid) => { const a = window.__margin; a.gaze = { x: 300, y: rel * document.getElementById('doc').clientHeight, t: Date.now(), sigma: 40, inDoc: true }; a.view.setFocus(bid, 'gaze'); a.extensions.find(e => e.workspace).onScroll(); }, rel, blocks[Math.floor(rel * (blocks.length - 1))].id);
		await r.doc(y => window.scrollTo(0, y), rel * 300); await sleep(350); await arrived();
		c = await card(); assert.deepEqual([c.x, c.y], p0, `eyes at ${rel * 100} % of the window: the card has not moved`);
	}
	await r.ev(() => { window.__margin.gaze = null; });
	// the passage in focus picks the step, with the pane closed too: this one names shop/address.py first, step 1.
	// (The passage the eyes were on above may have marked another step: wait for this one's.)
	await clickBlock(await blockWith('The total is computed by'));
	await r.page.waitForFunction(() => document.querySelector('#flow-card .flow-step.on')?.dataset.i === '0', { timeout: 4000 });
	// put away: a small tab in the same corner that says where the reader is; the choice is kept for the document
	await r.page.click('#flow-card .flow-x');
	c = await card();
	assert.deepEqual([c.tab, c.steps, c.title, c.y], [true, [], 'Flow 1/2', p0[1]]);
	assert.ok(c.h <= 32 && (c.x >= col.right || c.x + c.w <= col.left), 'one line high, beside the text');
	assert.equal(await stored(`flow.${id}`), '"tab"');
	await shot('flow-tab-1500');
	await r.page.click('#flow-card .flow-title'); await arrived();
	c = await card(); assert.deepEqual([c.tab, c.steps.length, [c.x, c.y]], [false, 2, p0], 'a click brings it back to its place');
	await r.page.click('#focus-chip').catch(() => {});                 // the keyboard is not in a text box
	await W(() => document.activeElement.blur());
	await r.page.keyboard.press('f');
	assert.equal((await card()).tab, true, 'f puts it away');
	await r.page.keyboard.press('f');
	assert.equal((await card()).tab, false, 'and brings it back');
	// a step shows its code: the pane opens on it
	await r.page.click('#flow-card .flow-step:nth-child(2)');
	await r.page.waitForFunction(() => window.__margin.sideOpen && document.querySelector('.ed-open').value === 'shop/cart.py', { timeout: 4000 });
	assert.equal((await editor()).why, 'lines 3–4 · sum the cart');
	await r.page.click('#side-toggle');
	// a window with no margin: only the tab, at the top right corner of the document; opened it lies over the text until put away
	await r.page.setViewport({ width: 860, height: 860 });
	await r.page.waitForFunction(() => { const c = document.getElementById('flow-card'); return !c.hidden && c.classList.contains('tab') && !c.dataset.margin && c.getBoundingClientRect().right <= innerWidth; }, { timeout: 3000 });
	c = await card(); const fr = await prect('#doc');
	assert.ok(c.x + c.w <= fr.x + fr.w && c.x > fr.x + fr.w / 2 && c.y < fr.y + 20, `the tab is in the top right corner (${c.x}, ${c.y})`);
	await shot('flow-tab-860');
	await r.page.click('#flow-card .flow-title'); await sleep(450);      // it slides into place
	c = await card(); assert.deepEqual([c.tab, c.over, c.steps.length], [false, true, 2]);
	await shot('flow-over-860');
	assert.ok(c.x + c.w <= fr.x + fr.w + 1 && c.x >= fr.x, `inside the window (card ${c.x}..${c.x + c.w}, document ${fr.x}..${fr.x + fr.w})`);
	await r.page.click('#flow-card .flow-x');
	assert.equal((await card()).tab, true);
	// the pane open and no margin: no card; the same steps are in the Code tab
	await r.page.click('#side-toggle');
	await r.page.waitForFunction(() => window.__margin.sideOpen && document.getElementById('flow-card').hidden && document.querySelectorAll('.ed-flow .flow-step').length === 2, { timeout: 3000 });
	await r.page.setViewport({ width: 1500, height: 860 }); await sleep(300);
});

test('plugins: a tab with a handle, offered only for the documents it is for; a hook that throws is named and stops nothing; commands come only from the list in config.json', async () => {
	const tabs = () => W(() => [...document.querySelectorAll('#side-tabs button')].filter(b => !b.hidden).map(b => b.querySelector('.tab-title').textContent));
	const after = id => W(id => { const p = document.getElementById('pane-' + id); return getComputedStyle(p, '::after').content; }, id);
	const clickTab = name => W(name => [...document.querySelectorAll('#side-tabs button')].find(b => b.querySelector('.tab-title').textContent === name).getBoundingClientRect().toJSON(), name).then(q => r.page.mouse.click(q.x + q.width / 2, q.y + q.height / 2));
	assert.deepEqual(await tabs(), ['Code', 'Terminal', 'Machine', 'GitHub', 'Blender', 'Notes'], 'Runbook is offered beside runbooks only (when); GitHub beside a document whose repository is on GitHub');
	assert.equal(await W(() => document.documentElement.dataset.plugin), 'Checkout redesign: product requirements', 'the hook ran as far as the line that threw');
	assert.ok(r.console.some(t => /plugin flaky\.js: onDoc failed: onDoc blew up/.test(t)), 'the console names the plugin and the hook');
	const loads = r.console.filter(t => /plugin flaky\.js: onDoc failed/.test(t)).length, said = r.console.filter(t => /plugin flaky\.js: onFocus failed/.test(t)).length;
	assert.ok(said >= 1 && said <= loads, `a hook that fails at every change of focus is reported once per start of the window (${said} reports, ${loads} starts)`);
	assert.ok(r.console.some(t => /broken\.js.*this plugin fails to start/.test(t)), 'a plugin that does not start is reported');
	assert.equal((await server.api('/plugins/..%2Fconfig.json')).status, 404);
	// the empty state, and the handle: el, setTitle, badge, show, setEmpty
	await clickTab('Notes');
	assert.deepEqual([await W(() => window.__margin.pane), await after('notes')], ['notes', '"No notes yet."']);
	await shot('plugin-empty-1500');
	await W(() => { const h = window.__notes; h.el.textContent = 'one note'; h.setTitle('Notes (1)'); });
	assert.deepEqual([(await tabs())[5], await after('notes')], ['Notes (1)', 'none']);
	assert.ok(parseFloat(await W(() => getComputedStyle(document.getElementById('pane-notes')).paddingLeft)) >= 8, 'a plugin pane gets padding without asking');
	await tab(1);
	await W(() => window.__notes.badge(3));
	assert.equal(await W(() => document.querySelector('#side-tabs button[data-id="notes"] .badge')?.textContent), '3');
	await shot('plugin-badge-1500');
	await W(() => window.__notes.show());
	assert.deepEqual(await W(() => [window.__margin.pane, !!document.querySelector('#side-tabs button[data-id="notes"] .badge')]), ['notes', false], 'show() brings the tab forward, and looking at it clears the badge');
	await W(() => window.__notes.badge(true));
	assert.equal(await W(() => !!document.querySelector('#side-tabs button[data-id="notes"] .badge')), false, 'no badge on the tab the reader is looking at');
	await W(() => window.__notes.setEmpty('Nothing matches.'));
	assert.equal(await after('notes'), '"Nothing matches."');
	await W(() => window.__notes.setEmpty(null));
	assert.equal(await after('notes'), 'none');
	// the example plugin reads the other program's state through its one listed command; news it has not shown yet is a ring on its tab
	assert.deepEqual(await W(() => { const b = document.querySelector('#side-tabs button[data-id="blender"] .badge'); return b && b.textContent; }), '', 'a ring, no count: badge(true)');
	await clickTab('Blender');
	assert.equal(await W(() => !!document.querySelector('#side-tabs button[data-id="blender"] .badge')), false);
	await r.page.waitForFunction(() => document.getElementById('pane-blender').textContent === 'object: Cubemode: EDITselected: Cube, Light', { timeout: 4000 });
	fs.writeFileSync(stateFile, JSON.stringify({ object: 'Sphere', mode: 'OBJECT', selected: ['Sphere'] }));
	await r.page.waitForFunction(() => /object: Sphere/.test(document.getElementById('pane-blender').textContent), { timeout: 5000 });
	fs.writeFileSync(stateFile, JSON.stringify({ object: 'Cube', mode: 'EDIT', selected: ['Cube', 'Light'] }));
	await r.page.waitForFunction(() => /object: Cube/.test(document.getElementById('pane-blender').textContent), { timeout: 5000 });
	// the bridge: a listed command runs as listed, whatever the page sends; anything else is refused
	const run = (plugin, name, body = {}) => server.api(`/api/plugin/${plugin}/run/${name}`, { method: 'POST', body: JSON.stringify(body) });
	let res = await run('blender', 'state', { args: ['/etc/passwd'], command: 'id', argv: ['id'] });
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { ok: true, code: 0, stdout: fs.readFileSync(stateFile, 'utf8'), truncated: false, timedOut: false }, 'nothing the page sends becomes part of the command');
	assert.deepEqual([(await run('blender', 'other')).status, (await run('flaky', 'state')).status, (await run('nobody', 'state')).status, (await run('blender', 'state;id')).status], [403, 403, 403, 403], 'not listed, listed for another plugin, no such plugin, not a name');
	assert.match(await W(() => window.__run('state').then(() => 'ran', e => 'refused: ' + e.message)), /^refused: /, 'a plugin reaches only its own commands');
	const t0 = Date.now(); res = await (await run('blender', 'slow')).json();
	assert.deepEqual([res.ok, res.timedOut], [false, true]);
	assert.ok(Date.now() - t0 >= 1900 && Date.now() - t0 < 4000, `stopped after 2 s (${Date.now() - t0} ms)`);
	res = await (await run('blender', 'big')).json();
	assert.deepEqual([res.stdout.length, res.truncated], [65536, true], 'output is cut at 64 kB');
	await tab(1);
});

test('the chip says what the document was taken for; a click explains it and lets the reader correct kind and project', async () => {
	const id = await docId(), fixFile = path.join(server.dir, 'data/docs', id, 'work.json');
	const tabs = () => W(() => [...document.querySelectorAll('#side-tabs button')].filter(b => !b.hidden).map(b => b.querySelector('.tab-title').textContent));
	const chip = () => W(() => document.getElementById('ws-chip').textContent);
	const open0 = await W(() => window.__margin.sideOpen);
	await r.page.click('#ws-chip');
	await r.page.waitForFunction(() => !document.querySelector('.ws-pop').hidden, { timeout: 2000 });
	assert.equal(await W(() => window.__margin.sideOpen), open0, 'the chip does not open or close the pane: the Workspace button does');
	const pop = await W(() => { const p = document.querySelector('.ws-pop'), q = p.getBoundingClientRect(); return { kind: p.querySelector('.ws-kind').value, kinds: [...p.querySelectorAll('.ws-kind option')].map(o => o.textContent), project: p.querySelector('.ws-project').selectedOptions[0].textContent, projects: [...p.querySelectorAll('.ws-project option')].map(o => o.textContent), why: [...p.querySelectorAll('.ws-pop-why li')].map(l => l.textContent), buttons: [...p.querySelectorAll('.ws-pop-acts button')].map(b => b.textContent), inside: q.left >= 0 && q.right <= innerWidth && q.bottom <= innerHeight, focus: document.activeElement.className }; });
	assert.deepEqual([pop.kind, pop.kinds, pop.project, pop.projects, pop.buttons, pop.inside, pop.focus], ['spec', ['spec', 'learning', 'reference', 'ops', 'document'], 'shop-project', ['shop-project', 'none (scratch directory)'], ['Link to code'], true, 'ws-kind']);
	assert.ok(pop.why.some(w => /the document is inside this repository/.test(w)) && pop.why.some(w => /2 file paths named in the text exist here/.test(w)), `the reasons are listed: ${pop.why.join(' | ')}`);
	await shot('chip-popover-1500');
	await r.page.keyboard.press('Escape');
	assert.deepEqual(await W(() => [document.querySelector('.ws-pop').hidden, document.activeElement.id]), [true, 'ws-chip'], 'Escape closes it and the keyboard is back on the chip');
	// the kind: chosen with the keyboard, as in any list
	await r.page.click('#ws-chip');
	await r.page.select('.ws-kind', 'ops');
	await r.page.waitForFunction(() => document.getElementById('ws-chip').textContent === 'ops · shop-project', { timeout: 4000 });
	assert.deepEqual(JSON.parse(fs.readFileSync(fixFile, 'utf8')), { kind: 'ops' }, 'the correction is stored with the document');
	assert.match(await W(() => document.getElementById('ws-chip').title), /^Why: you set the kind to ops; /);
	assert.equal(await W(() => document.querySelector('.ws-pop').hidden), true);
	assert.deepEqual(await tabs(), ['Code', 'Terminal', 'Machine', 'GitHub', 'Runbook', 'Notes (1)'], 'the tab a plugin offers beside runbooks is there now, and the one it does not offer beside them is gone');
	assert.equal((await (await server.api(`/api/doc/${id}/work`)).json()).kind, 'ops');
	// the project: none of them
	await r.page.click('#ws-chip');
	await r.page.select('.ws-project', 'none');
	await r.page.waitForFunction(() => document.getElementById('ws-chip').textContent === 'ops · scratch', { timeout: 4000 });
	assert.deepEqual(await W(() => [ws().work.mode, ws().work.project]), ['learning', null]);
	assert.deepEqual(JSON.parse(fs.readFileSync(fixFile, 'utf8')), { kind: 'ops', project: 'none' });
	// "Use Margin's guess" takes both back
	await r.page.click('#ws-chip');
	assert.deepEqual(await W(() => [...document.querySelectorAll('.ws-pop-acts button')].map(b => b.textContent)), ['Use Margin\'s guess']);
	await r.page.click('.ws-pop-reset');
	await r.page.waitForFunction(() => document.getElementById('ws-chip').textContent === 'spec · shop-project', { timeout: 4000 });
	assert.equal(fs.existsSync(fixFile) ? Object.keys(JSON.parse(fs.readFileSync(fixFile, 'utf8'))).length : 0, 0);
	assert.deepEqual(await tabs(), ['Code', 'Terminal', 'Machine', 'GitHub', 'Blender', 'Notes (1)']);
	// the same popover from the Machine tab; a click elsewhere closes it
	await tab(3);
	await r.page.click('.sys-doc button');
	assert.equal(await W(() => document.querySelector('.ws-pop').hidden), false);
	await r.page.mouse.click(700, 500);
	assert.equal(await W(() => document.querySelector('.ws-pop').hidden), true);
	// the server takes a project only from the candidates or the configured roots, and a kind only from the list
	const put = body => server.api(`/api/doc/${id}/work`, { method: 'PUT', body: JSON.stringify(body) });
	assert.deepEqual([(await put({ project: '/etc' })).status, (await put({ kind: 'banana' })).status], [400, 400]);
	assert.equal(await chip(), 'spec · shop-project');
	await tab(1);
});

test('calls nobody asked for are limited per hour; a pressed button always works', async () => {
	const id = await docId();
	const maps = () => W(() => ws().maps);
	const post = async body => (await server.api(`/api/doc/${id}/work/map`, { method: 'POST', body: JSON.stringify(body) })).json();
	const n = await maps();
	assert.deepEqual(await post({ auto: true }), { started: true }, 'the second automatic call of the hour (the first was made when the document opened)');
	await r.page.waitForFunction(n => ws().maps === n + 1, { timeout: 10e3 }, n);
	assert.deepEqual(await post({ auto: true }), { started: false, reason: 'limit' });
	assert.deepEqual(await post({}), { started: true });
	await r.page.waitForFunction(n => ws().maps === n + 2, { timeout: 10e3 }, n);
});

test('the pane is remembered per document: closed by the reader it stays closed; in a small window it does not open by itself', async () => {
	const id = await docId(), reopen = async () => { await r.page.reload({ waitUntil: 'domcontentloaded' }); await r.page.waitForFunction('document.documentElement.dataset.ready === "1"', { timeout: 20e3 }); await r.ev(() => window.__margin.statusReady); await sleep(500); };
	assert.equal(await W(() => window.__margin.sideOpen), true);
	await r.page.click('#side-toggle');
	assert.deepEqual([await W(() => window.__margin.sideOpen), await stored(`side.${id}`)], [false, 'false'], 'the reader closed it: remembered for this document');
	await reopen();
	assert.equal(await W(() => !!window.__margin.sideOpen), false, 'a specification with a project, but the reader said no: it stays closed');
	// another document has its own answer: a lesson opened in the same window gets the pane the reader last used elsewhere, or none
	// the reader opens it again: that is remembered too
	await r.page.click('#side-toggle');
	await r.page.waitForFunction(() => window.__margin.sideOpen && document.querySelector('.ed-text').value.length > 0, { timeout: 5000 });
	assert.equal(await stored(`side.${id}`), 'true');
	await reopen();
	assert.equal(await W(() => window.__margin.sideOpen), true);
	// no choice made, and a window under 1100 x 700: Margin does not take half of it
	await W(id => { localStorage.removeItem('margin.side.' + id); localStorage.removeItem('margin.side'); }, id);
	await r.page.setViewport({ width: 1000, height: 650 });
	await reopen();
	assert.equal(await W(() => !!window.__margin.sideOpen), false, 'small window: the document keeps it');
	assert.equal(await stored(`side.${id}`), null, 'and that was Margin\'s doing, not a choice of the reader');
	assert.equal(await W(() => document.getElementById('ws-chip').textContent), 'spec · shop-project', 'the chip still says what is there to open');
	await r.page.click('#side-toggle');
	await r.page.waitForFunction(() => window.__margin.sideOpen && document.querySelector('.ed-text').value.length > 0, { timeout: 5000 });
	assert.equal(await W(() => document.documentElement.scrollWidth <= innerWidth), true);
	// a tall narrow window, or a wide low one, is not "small": the pane opens as before
	await W(id => { localStorage.removeItem('margin.side.' + id); localStorage.removeItem('margin.side'); }, id);
	await r.page.setViewport({ width: 1000, height: 900 });
	await reopen();
	assert.equal(await W(() => window.__margin.sideOpen), true);
	await r.page.setViewport({ width: 1500, height: 860 }); await sleep(300);
	assert.deepEqual(r.errors.filter(e => !/40[349] \(/.test(e)), [], 'no errors but the refusals that were meant (409 refused save, 404 file gone, 403 not allowed)');
});

test('a lesson with no project: a scratch file in the lesson\'s language, its code one click away, and no Claude call', async () => {
	const calls = server.mockLog().filter(l => l.once).length;
	fs.mkdirSync(path.join(dir, 'reading')); fs.copyFileSync(path.join(FIXTURES, 'lesson.md'), path.join(dir, 'reading/lesson.md'));      // outside any repository
	const r2 = await Reader.open(browser, server, path.join(dir, 'reading/lesson.md'));
	await r2.ev(() => window.__margin.statusReady);
	assert.equal(await r2.ev(() => document.getElementById('ws-chip').textContent), 'learning · scratch');
	const w = await r2.ev(() => window.__margin.doc.work);
	assert.equal(w.mode, 'learning'); assert.match(w.reasons.join(' '), /reads as learning/); assert.equal(w.lang, 'python'); assert.equal(w.scratch, 'scratch.py');
	assert.equal(await r2.ev(() => window.__margin.sideOpen), true, 'no choice was made for this document: the pane is as the reader left it in the last one');
	await r2.page.click('#side-tabs button:nth-child(1)');
	await r2.page.waitForFunction(() => /scratch file for this document/.test(document.querySelector('.ed-why')?.textContent || ''), { timeout: 5000 });
	assert.equal(await r2.ev(() => document.querySelector('.ed-why').textContent), 'scratch file for this document', 'no line range and no "probably" for a file that is simply the scratch file');
	const id = await r2.ev(() => window.__margin.doc.id);
	const scratch = path.join(server.dir, 'data/work', id, 'scratch.py');
	assert.ok(fs.existsSync(scratch));
	assert.equal(await r2.ev(() => document.querySelector('.ed-try').hidden), true, 'no code block in focus yet');
	// click the code block in the lesson, then "Try this code"
	const pre = await r2.doc(() => { const e = document.querySelector('pre'); e.scrollIntoView({ block: 'center' }); const q = e.getBoundingClientRect(); return { x: q.left + 40, y: q.top + q.height / 2 }; });
	const f = await r2.ev(() => { const q = document.getElementById('doc').getBoundingClientRect(); return { x: q.left, y: q.top }; });
	await r2.page.mouse.click(f.x + pre.x, f.y + pre.y);
	await r2.page.waitForFunction(() => !document.querySelector('.ed-try').hidden, { timeout: 3000 });
	await r2.page.click('.ed-try');
	await r2.page.waitForFunction(() => /^import numpy as np\n\ndef neuron\(x, w, b\):/.test(document.querySelector('.ed-text').value), { timeout: 3000 });
	await key('Control', 's', r2.page);
	await r2.page.waitForFunction(() => document.querySelector('.ed-save').disabled, { timeout: 3000 });
	assert.match(fs.readFileSync(scratch, 'utf8'), /^import numpy as np\n\ndef neuron\(x, w, b\):\n    return np\.dot\(x, w\) \+ b\n\nprint\(neuron\(.*\)\)\n$/);
	// the terminal starts in the scratch directory and offers the command that runs the file
	await r2.page.click('#side-tabs button:nth-child(2)');
	await r2.page.waitForFunction(() => document.querySelectorAll('.term-cmds button').length === 1 && window.__margin.extensions.find(e => e.workspace).workspace.term?.text().includes('$'), { timeout: 10e3 });
	assert.equal(await r2.ev(() => document.querySelector('.term-cmds button').textContent), 'python scratch.py');
	await r2.page.click('.term-cmds button');
	await r2.page.waitForFunction(() => /\$ python scratch\.py$/.test(window.__margin.extensions.find(e => e.workspace).workspace.term.text().trimEnd()), { timeout: 5000 });
	await key('Control', 'u', r2.page);
	await r2.page.keyboard.type('pwd\n');
	await r2.page.waitForFunction(id => window.__margin.extensions.find(e => e.workspace).workspace.term.text().includes(`/data/work/${id}`), { timeout: 5000 }, id);
	assert.equal(server.mockLog().filter(l => l.once).length, calls, 'nothing was asked of Claude');
	assert.deepEqual(r2.errors, []);
	await r2.page.close();
});

test('a document opened while the files of the one before are still on their way gets its own scratch file, and only that', async () => {
	// two lessons outside any project: one in Python (scratch.py), one in JavaScript (scratch.js)
	const py = path.join(dir, 'reading/lesson.md'), js = path.join(dir, 'reading/later.md');
	fs.writeFileSync(js, '# Values that arrive later\n\nA promise stands for a value that is not there yet.\n\n```js\nconst wait = ms => new Promise(done => setTimeout(done, ms));\nconsole.log(await wait(10));\n```\n\nThe function returns at once; the value comes when the timer ends.\n');
	const r3 = await Reader.open(browser, server, py), page = r3.page;
	const state = () => r3.ev(() => { const w = window.__margin.extensions.find(e => e.workspace).workspace; return { doc: window.__margin.doc.name, file: w.file, box: document.querySelector('.ed-open').value, notes: [...document.querySelectorAll('.ed-note:not([hidden]) .t')].map(e => e.textContent), gone: !document.querySelector('.ed-conflict').hidden }; });
	if (!(await r3.ev(() => window.__margin.sideOpen))) await page.click('#side-toggle');
	await page.click('#side-tabs button:nth-child(1)');
	await page.waitForFunction(() => window.__margin.extensions.find(e => e.workspace).workspace.file === 'scratch.py', { timeout: 5000 });
	const idPy = await r3.ev(() => window.__margin.doc.id);
	// the network is slow for the first lesson: what the Code tab asks about it is held back until the test lets it go
	const asked = [], refused = []; let hold = null, held = [];
	const short = u => { const x = new URL(u); return x.pathname.replace(/\/api\/doc\/(\w+)\//, (_, id) => (id === idPy ? 'py:' : 'js:')) + x.search.replace(/[?&]t=[^&]+/, ''); };
	await page.setRequestInterception(true);
	page.on('request', req => { const u = req.url(); if (/\/work\/(tree|file)/.test(u)) asked.push(short(u)); if (hold && u.includes(idPy) && hold.test(u)) held.push(req); else req.continue(); });
	page.on('response', res => { if (/\/work\//.test(res.url()) && res.status() >= 400) refused.push(`${res.status()} ${short(res.url())}`); });
	const letGo = async () => { hold = null; for (const q of held.splice(0)) await q.continue(); await sleep(900); };
	const openOther = async () => { await page.keyboard.press('o'); await page.waitForFunction(() => document.getElementById('palette').open, { timeout: 4000 }); await page.keyboard.type(js, { delay: 1 }); await page.waitForFunction(() => document.querySelector('#pal-list li[aria-selected="true"] .l')?.textContent === 'later.md', { timeout: 4000 }); await page.keyboard.press('Enter'); await page.waitForFunction(() => window.__margin.doc?.name === 'later.md' && !document.getElementById('palette').open && !window.__margin.opening, { timeout: 8000 }); };

	// 1. the window starts with the first lesson; its list of files is still on its way when the reader opens the second
	hold = /\/work\/tree/;
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForFunction('document.documentElement.dataset.ready === "1"', { timeout: 20e3 });
	await page.waitForFunction(() => !!document.getElementById('doc').contentDocument?.querySelector('[data-mg]'));
	assert.equal(held.length, 1, 'the Code tab asked for the files of the first lesson');
	await openOther();
	await page.waitForFunction(() => window.__margin.extensions.find(e => e.workspace).workspace.file === 'scratch.js', { timeout: 5000 });
	await letGo();
	assert.deepEqual(asked.filter(a => /^js:.*scratch\.py/.test(a)), [], 'the second lesson is never asked for the scratch file of the first');
	assert.deepEqual(refused, []);
	assert.deepEqual(await state(), { doc: 'later.md', file: 'scratch.js', box: 'scratch.js', notes: [], gone: false });

	// 2. the same with the file itself on its way, and the reader on the Terminal tab when the second lesson opens
	await page.click('#side-tabs button:nth-child(1)');
	asked.length = 0; hold = /\/work\/file\?path=/;
	await page.goto(server.docUrl(py), { waitUntil: 'domcontentloaded' });
	await page.waitForFunction('document.documentElement.dataset.ready === "1"', { timeout: 20e3 });
	await page.waitForFunction(() => !!document.getElementById('doc').contentDocument?.querySelector('[data-mg]'));
	for (let i = 0; i < 40 && !held.length; i++) await sleep(50);
	assert.equal(held.length, 1, 'the Code tab asked for the scratch file of the first lesson');
	await page.click('#side-tabs button:nth-child(2)');
	await openOther();
	await letGo();
	await page.click('#side-tabs button:nth-child(1)');
	await page.waitForFunction(() => window.__margin.extensions.find(e => e.workspace).workspace.file === 'scratch.js', { timeout: 5000 });
	await sleep(2300);                                   // one round of the two-second look at the disk
	assert.deepEqual(asked.filter(a => /^js:.*scratch\.py/.test(a)), []);
	assert.deepEqual(refused, []);
	assert.deepEqual(await state(), { doc: 'later.md', file: 'scratch.js', box: 'scratch.js', notes: [], gone: false });
	assert.deepEqual(r3.errors, []);
	await page.close();
});

test('with every question Claude is told whether the Workspace is open, which tab it shows and which file; a part left out does not make it "closed"', async () => {
	// a window of its own on a lesson of its own: nothing here depends on what the tests above left open
	fs.mkdirSync(path.join(dir, 'reading'), { recursive: true });
	const file = path.join(dir, 'reading/state.md');
	fs.writeFileSync(file, '# Sums\n\nA sum adds its terms one after the other.\n\n```python\nprint(sum([1, 2, 3]))\n```\n');
	const s = await Reader.open(browser, server, file), page = s.page;
	/** asked() - ask @q; what the page sent as `pane`, whether a work part went with it, and the line Claude got (root and file names left out). */
	const asked = async q => {
		const n = turns().length, before = await s.turnsDone();
		const sent = page.waitForRequest(req => req.method() === 'POST' && /\/api\/doc\/[^/]+\/ask$/.test(new URL(req.url()).pathname), { timeout: 5000 });
		await page.click('#ask-input'); await page.keyboard.type(q, { delay: 2 }); await page.keyboard.press('Enter');
		const body = JSON.parse((await sent).postData());
		await page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 30e3 }, before);
		return { pane: body.pane, work: 'work' in body, line: /<workspace-state [^>]*\/>/.exec(turns().slice(n).pop().turn)[0].replace(/ (root|files)="[^"]*"/g, '') };
	};
	const tabOf = id => page.click(`#side-tabs button[data-id="${id}"]`);
	try {
		await s.click('p');
		if (!(await s.ev(() => window.__margin.sideOpen))) await page.click('#side-toggle');
		await tabOf('code');
		await page.waitForFunction(() => /^scratch\.\w+$/.test(window.__margin.extensions.find(e => e.workspace).workspace.file) && !!document.querySelector('#ask-extras .ask-x[data-key="editor"]'), { timeout: 5000 });
		const name = await s.ev(() => window.__margin.extensions.find(e => e.workspace).workspace.file);          // the scratch file of a document outside any project
		assert.deepEqual(await asked('where am I'), { pane: { open: true, tab: 'code', file: name }, work: true, line: `<workspace-state kind="scratch" pane="open" tab="code" file="${name}"/>` });
		// the terminal and the Machine tab: the tab is named; the file is the one the editor holds
		await tabOf('term');
		await page.waitForFunction(() => !!document.querySelector('#ask-extras .ask-x[data-key="terminal"]'), { timeout: 6000 });
		assert.deepEqual(await asked('and here'), { pane: { open: true, tab: 'term', file: name }, work: true, line: `<workspace-state kind="scratch" pane="open" tab="term" file="${name}"/>` });
		await tabOf('sys');
		assert.equal((await asked('and on this tab')).line, `<workspace-state kind="scratch" pane="open" tab="sys" file="${name}"/>`);
		// a tab of a plugin is none of the three the server knows: no tab is named
		await tabOf('notes');
		assert.deepEqual((await asked('and on a tab of my own')).pane, { open: true, file: name });
		// the reader leaves the editor's lines and the terminal's out of a question: no work part is sent, and the pane is still open.
		// Before the page said so, the server took a question without a work part for one asked with the pane closed.
		await tabOf('code');
		await page.waitForFunction(() => document.querySelectorAll('#ask-extras .ask-x[data-key="editor"] .x, #ask-extras .ask-x[data-key="terminal"] .x').length === 2, { timeout: 4000 });
		await page.click('#ask-extras .ask-x[data-key="editor"] .x'); await page.click('#ask-extras .ask-x[data-key="terminal"] .x');
		assert.deepEqual(await asked('with nothing attached'), { pane: { open: true, tab: 'code', file: name }, work: false, line: `<workspace-state kind="scratch" pane="open" tab="code" file="${name}"/>` });
		// closed: said as closed, with the tab and the file it would show
		await page.click('#side-toggle');
		assert.equal(await s.ev(() => window.__margin.sideOpen), false);
		assert.deepEqual(await asked('and with the pane closed'), { pane: { open: false, tab: 'code', file: name }, work: false, line: `<workspace-state kind="scratch" pane="closed" tab="code" file="${name}"/>` });
		assert.deepEqual(s.errors, []);
	} finally { await page.close(); }
});
