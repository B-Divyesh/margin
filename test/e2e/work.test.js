/**
 * work.test.js - the workspace: what a document is, which project it belongs to, the editor
 * following the reader, the terminal, the machine pane.
 *
 * A small project is built in a temporary directory: a repository with two Python files and
 * the requirements document (test/fixtures/prd.md) in its docs/ directory.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from './harness.js';

let server, browser, r, proj, dir, onceFile;
const P = 'p[data-mg], li[data-mg]';
const W = fn => r.ev(fn);
const editor = () => r.ev(() => { const x = window.__margin.extensions.find(e => e.workspace).workspace; const m = document.querySelector('.ed-mark'); return { file: x.file, why: document.querySelector('.ed-why').textContent, mark: m ? { start: Math.round((parseFloat(m.style.top) - 4) / 18) + 1, lines: Math.round(parseFloat(m.style.height) / 18) } : null, text: document.querySelector('.ed-text').value, alts: [...document.querySelectorAll('.ed-alts button')].map(b => b.textContent) }; });
const blockWith = text => r.doc(t => { const e = [...document.querySelectorAll('[data-mg]')].find(e => e.textContent.includes(t) && !e.querySelector('[data-mg]')); return e?.dataset.mg; }, text);
const clickBlock = async id => { const b = await r.doc(id => { const e = document.querySelector(`[data-mg="${id}"]`); e.scrollIntoView({ block: 'center' }); const q = e.getBoundingClientRect(); return { x: q.left + 30, y: q.top + q.height / 2 }; }, id); const f = await r.ev(() => { const q = document.getElementById('doc').getBoundingClientRect(); return { x: q.left, y: q.top }; }); await r.page.mouse.click(f.x + b.x, f.y + b.y); };
const prect = sel => r.ev(s => { const q = document.querySelector(s).getBoundingClientRect(); return { x: q.x, y: q.y, w: q.width, h: q.height }; }, sel);      // a box in the reader's own page
const termText = () => r.ev(() => window.__margin.extensions.find(e => e.workspace).workspace.term?.text() || '');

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
	fs.writeFileSync(path.join(dir, 'srv/config/config.json'), JSON.stringify({ editor: `${fakeEditor} {file} +{line}`, screen: { command: `cat ${png}` }, follow: { enabled: true, maxPerHour: 2 } }));
	// a plugin of the reader's own: a pane, and something Claude is told with each question
	fs.mkdirSync(path.join(dir, 'srv/config/plugins'));
	fs.writeFileSync(path.join(dir, 'srv/config/plugins/blender.js'), `export function init(app) {
	app.addPane({ id: 'blender', title: 'Blender', mount: host => { host.textContent = 'scene: Cube, Light, Camera'; } });
	return { onDoc: d => { document.documentElement.dataset.plugin = d.title; }, onAsk: () => ({ extra: [{ name: 'blender', text: 'active object: Cube; mode: EDIT' }] }) };
}
`);
	fs.writeFileSync(path.join(dir, 'srv/config/plugins/broken.js'), 'export function init() { throw new Error("this plugin fails to start"); }\n');
	server = await startServer({ dir: path.join(dir, 'srv'), env: { MOCK_CLAUDE_ONCE: onceFile, MARGIN_SSH_CONFIG: path.join(dir, 'ssh_config'), SHELL: '/bin/sh', PS1: '$ ', ENV: '' } });
	browser = await startBrowser({ width: 1500, height: 860 });
	r = await Reader.open(browser, server, path.join(proj, 'docs/prd.md'));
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
	assert.equal(await W(() => document.querySelector('.ed-hl .f')?.textContent), 'validate_address', 'syntax colouring is applied');
});

test('one background Claude call maps the project: flow and commands arrive, unsafe entries are dropped', async () => {
	await r.page.waitForFunction(() => /linked \d+ passage/.test(document.querySelector('.ed-why').textContent) || document.querySelectorAll('.flow-step').length > 0, { timeout: 10e3 });
	const once = server.mockLog().filter(l => l.once);
	assert.equal(once.length, 1, 'exactly one call');
	assert.match(once[0].once, /<project root=".*shop-project">\n(.*\n)*shop\/cart\.py/);
	const steps = await W(() => [...document.querySelectorAll('.ed-flow .flow-step, #flow-card:not([hidden]) .flow-step')].map(b => ({ label: b.querySelector('.l').textContent, off: b.disabled })));
	assert.deepEqual(steps.slice(0, 3), [{ label: 'validate the address', off: false }, { label: 'sum the cart', off: false }, { label: 'outside the project', off: true }], 'a step pointing outside the project keeps its label and loses its link');
	const bundle = JSON.parse(fs.readFileSync(path.join(server.dir, 'data/bundles', fs.readdirSync(path.join(server.dir, 'data/bundles'))[0]), 'utf8'));
	assert.equal(bundle.name, 'shop-project'); assert.deepEqual(bundle.commands, [{ label: 'test', cmd: 'python -m pytest -q' }], 'a multi-line command is refused');
	const map = JSON.parse(fs.readFileSync(path.join(server.dir, 'data/docs', (await W(() => window.__margin.doc.id)), 'map.json'), 'utf8'));
	assert.equal(map.links.length, 1, 'the link to a file outside the project was dropped');
});

test('the editor follows the reader: the passage in focus brings its code into view, marked "probably"', async () => {
	const cart = await blockWith('The total is computed by'), req = await blockWith('Keep the cart total visible');
	assert.ok(cart && req);
	await clickBlock(cart);
	await r.page.waitForFunction(() => /defines validate_address|defines cart_total/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
	let e = await editor();
	// the paragraph names both functions; the first one named is shown, the other is one click away
	assert.equal(e.file, 'shop/address.py'); assert.deepEqual(e.mark, { start: 1, lines: 2 });
	assert.match(e.why, /^probably: defines validate_address \(lines 1–2\)$/);
	assert.ok(e.alts.includes('shop/cart.py:3'), `alternatives offered: ${e.alts}`);
	await r.page.click('.ed-alts button');
	await r.page.waitForFunction(() => /cart\.py|cart_total/.test(document.querySelector('.ed-why').textContent + document.querySelector('.ed-open').value), { timeout: 3000 });
	e = await editor();
	assert.equal(e.file, 'shop/cart.py'); assert.deepEqual(e.mark, { start: 3, lines: 2 });
	assert.equal(await W(() => document.querySelector('.flow-step.on .l')?.textContent), 'sum the cart', 'the flow marks the step these lines belong to');
	// a passage with no code in it leaves the editor where it is
	await clickBlock(req); await sleep(1200);
	assert.equal((await editor()).file, 'shop/cart.py');
	// focus set by the eyes takes the same path as a click
	const table = await blockWith('The validation lives') || cart;
	await r.ev(id => window.__margin.view.setFocus(id, 'gaze'), table);
	await r.page.waitForFunction(() => document.querySelector('.ed-open').value === 'shop/address.py', { timeout: 4000 });
});

test('a link checked by Claude is preferred over a guess for the same passage', async () => {
	const req = await blockWith('Keep the cart total visible');
	fs.writeFileSync(onceFile, JSON.stringify({ kind: 'spec', summary: 's', links: [{ block: req, file: 'shop/cart.py', start: 3, end: 4, why: 'computes the total shown at every step' }], flow: { title: 'Checkout total', steps: [{ label: 'sum the cart', file: 'shop/cart.py', start: 3, end: 4 }] }, commands: [{ label: 'test', cmd: 'python -m pytest -q' }] }));
	const id = await W(() => window.__margin.doc.id);
	assert.equal((await server.api(`/api/doc/${id}/work/map`, { method: 'POST', body: '{}' })).status, 200);
	await r.page.waitForFunction(() => window.__margin.extensions.find(e => e.workspace).workspace.maps === 2, { timeout: 10e3 });
	await clickBlock(req);
	await r.page.waitForFunction(() => /computes the total shown at every step/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
	assert.deepEqual((await editor()).mark, { start: 3, lines: 2 });
});

test('code that moves is followed: lines added above shift the link, and the editor shows the file as it is on disk', async () => {
	const req = await blockWith('Keep the cart total visible'), other = await blockWith('Validate each address field');
	const file = path.join(proj, 'shop/cart.py'), orig = fs.readFileSync(file, 'utf8');
	await clickBlock(other); await sleep(900);
	fs.writeFileSync(file, '# a comment added in another editor\nimport os\n' + orig); fs.utimesSync(file, new Date(), new Date(Date.now() + 4000));
	await sleep(4100);                                   // links are kept for 4 s on the page
	await clickBlock(req);
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.startsWith('# a comment added in another editor') && /lines 5–6/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
	assert.deepEqual((await editor()).mark, { start: 5, lines: 2 }, 'the mark moved with the function');
	const id = await W(() => window.__margin.doc.id);
	const cart = await blockWith('The total is computed by');
	const local = (await (await server.api(`/api/doc/${id}/work/links?block=${cart}`)).json()).links.find(l => l.file === 'shop/cart.py');
	assert.deepEqual([local.start, local.end, local.why], [5, 6, 'defines cart_total'], 'the index was brought up to date');
	// the anchored line is deleted: the link is dropped rather than shown on the wrong lines
	fs.writeFileSync(file, 'import math\n\ndef basket_sum(items):\n    return 0\n'); fs.utimesSync(file, new Date(), new Date(Date.now() + 9000));
	assert.deepEqual((await (await server.api(`/api/doc/${id}/work/links?block=${req}`)).json()).links, []);
	fs.writeFileSync(file, orig); fs.utimesSync(file, new Date(), new Date(Date.now() + 14000));
	await clickBlock(other); await sleep(4100); await clickBlock(req);
	await r.page.waitForFunction(() => /lines 3–4/.test(document.querySelector('.ed-why').textContent) && document.querySelector('.ed-text').value.startsWith('import math'), { timeout: 5000 });
});

test('typing in the editor and saving writes the file; a change on disk is not overwritten', async () => {
	assert.equal((await editor()).file, 'shop/cart.py');
	// a click in the empty space under the last line puts the cursor at the end of the text
	const below = await r.ev(() => { const b = document.querySelector('.ed-body').getBoundingClientRect(); return { x: b.left + 200, y: b.bottom - 30 }; });
	await r.page.mouse.click(below.x, below.y);
	await r.page.keyboard.type('\n# checked by the reader');
	await r.page.waitForFunction(() => !document.querySelector('.ed-save').disabled, { timeout: 2000 });
	await r.page.waitForFunction(() => document.querySelector('.ed-hl').textContent === document.querySelector('.ed-text').value + '\n', { timeout: 2000 });      // the coloured layer shows the same text as the input layer
	assert.ok(await W(() => !!document.querySelector('#side-tabs .dot')), 'the tab shows unsaved changes');
	await r.page.keyboard.down('Control'); await r.page.keyboard.press('s'); await r.page.keyboard.up('Control');
	await r.page.waitForFunction(() => document.querySelector('.ed-save').disabled, { timeout: 3000 });
	assert.match(fs.readFileSync(path.join(proj, 'shop/cart.py'), 'utf8'), /pass\n\n# checked by the reader$/);
	// someone else changes the file; our next save is refused
	await sleep(20); fs.writeFileSync(path.join(proj, 'shop/cart.py'), 'changed elsewhere\n'); fs.utimesSync(path.join(proj, 'shop/cart.py'), new Date(), new Date(Date.now() + 5000));
	await r.page.keyboard.type(' again');
	await r.page.keyboard.down('Control'); await r.page.keyboard.press('s'); await r.page.keyboard.up('Control');
	await r.page.waitForFunction(() => /Not saved: the file changed on disk/.test(document.getElementById('toast').textContent), { timeout: 3000 });
	assert.equal(fs.readFileSync(path.join(proj, 'shop/cart.py'), 'utf8'), 'changed elsewhere\n');
	// unsaved text survives the editor moving to another file and back (it moves by itself while reading)
	const mine = (await editor()).text;
	await r.ev(() => { const o = document.querySelector('.ed-open'); o.value = 'shop/address.py'; o.dispatchEvent(new Event('change')); });
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.startsWith('def validate_address'), { timeout: 3000 });
	assert.ok(await W(() => !!document.querySelector('#side-tabs .dot')), 'the tab still shows that something is unsaved');
	await r.ev(() => { const o = document.querySelector('.ed-open'); o.value = 'shop/cart.py'; o.dispatchEvent(new Event('change')); });
	await r.page.waitForFunction(t => document.querySelector('.ed-text').value === t, { timeout: 3000 }, mine);
	// Revert takes the file as it is on disk
	fs.writeFileSync(path.join(proj, 'shop/cart.py'), 'import math\n\ndef cart_total(items):\n    return sum(i.price * i.qty for i in items)\n');
	await r.page.click('.ed-reload');
	await r.page.waitForFunction(() => document.querySelector('.ed-text').value.endsWith('for i in items)\n') && document.querySelector('.ed-save').disabled, { timeout: 3000 });
	assert.equal(await W(() => !!document.querySelector('#side-tabs .dot')), false);
	await r.ev(() => document.activeElement.blur());
});

test('the terminal runs in the project; commands are typed for the reader, never run for them', async () => {
	await r.page.click('#side-tabs button:nth-child(2)');
	await r.page.waitForFunction(() => !!window.__margin.extensions.find(e => e.workspace).workspace.term, { timeout: 10e3 });
	await r.page.waitForFunction(() => window.__margin.extensions.find(e => e.workspace).workspace.term.text().includes('$'), { timeout: 5000 });
	await r.page.keyboard.type('echo MY_API_KEY=live-0123456789\n', { delay: 5 });          // a credential shown in the terminal (see the next test)
	await r.page.keyboard.type('echo sum=$((6*7)); pwd\n', { delay: 15 });
	await r.page.waitForFunction(() => /sum=42/.test(window.__margin.extensions.find(e => e.workspace).workspace.term.text()), { timeout: 5000 });
	assert.match(await termText(), new RegExp(`sum=42\\s+${proj.replace(/[/.]/g, '\\$&')}`), 'it started in the project directory');
	// the project's own command, offered by the bundle
	assert.deepEqual(await W(() => [...document.querySelectorAll('.term-cmds button')].map(b => b.textContent)), ['test']);
	await r.page.click('.term-cmds button');
	await r.page.waitForFunction(() => /\$ python -m pytest -q$/.test(window.__margin.extensions.find(e => e.workspace).workspace.term.text().trimEnd()), { timeout: 5000 });
	await sleep(400);
	assert.match((await termText()).trimEnd(), /\$ python -m pytest -q$/, 'it waits on the prompt; nothing ran');
	await r.page.keyboard.down('Control'); await r.page.keyboard.press('c'); await r.page.keyboard.up('Control');
});

test('a command that fails is noticed: one click asks Claude about it; typing a command is not mistaken for a failure', async () => {
	const chip = () => W(() => !!document.querySelector('.term-ask'));
	await r.page.click('.term-host');
	await r.page.keyboard.type('echo this mentions error: and FAILED', { delay: 5 });      // typed, not run: no output to read yet
	await sleep(300);
	assert.equal(await chip(), false, 'text being typed is not output');
	await r.page.keyboard.down('Control'); await r.page.keyboard.press('u'); await r.page.keyboard.up('Control');
	await r.page.keyboard.type('echo fine\n', { delay: 5 }); await sleep(400);
	assert.equal(await chip(), false, 'a command that works shows no chip');
	await r.page.keyboard.type('ls /no-such-dir-xyz\n', { delay: 5 });
	await r.page.waitForFunction(() => !!document.querySelector('.term-ask'), { timeout: 4000 });
	assert.deepEqual(await W(() => [...document.querySelectorAll('.term-cmds button')].map(b => b.textContent)), ['test', 'Ask about this error'], 'the project commands stay; the offer is added');
	const n = server.mockLog().filter(l => l.turn).length;
	const before = await r.turnsDone();
	await r.page.click('.term-ask');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 15e3 }, before);
	const turn = server.mockLog().filter(l => l.turn).slice(n).pop().turn;
	assert.match(turn, /The last command in my terminal failed\. What went wrong, and what should I do next\?/);
	assert.match(turn, /the terminal shows \(last lines\):\n(.*\n)*.*ls \/no-such-dir-xyz\n.*No such file or directory/, 'the failure itself is in what Claude is told');
	assert.equal(await chip(), false, 'the chip goes once used');
	// a new failure brings it back; the next command clears it
	await r.page.click('.term-host');
	await r.page.keyboard.type('ls /no-such-dir-abc\n', { delay: 5 });
	await r.page.waitForFunction(() => !!document.querySelector('.term-ask'), { timeout: 4000 });
	await r.page.keyboard.type('echo fine again\n', { delay: 5 });
	await r.page.waitForFunction(() => !document.querySelector('.term-ask'), { timeout: 4000 });
});

test('a question asked with the workspace open tells Claude what the editor and the terminal show', async () => {
	const cart = await blockWith('The total is computed by');
	await r.page.click('#side-tabs button:nth-child(1)');
	await clickBlock(cart);
	await r.page.waitForFunction(() => document.querySelector('.ed-open').value.endsWith('.py'), { timeout: 4000 });
	const n = server.mockLog().filter(l => l.turn).length;
	await r.ask('why is that');
	const turn = server.mockLog().filter(l => l.turn).slice(n).pop();
	assert.match(turn.turn, /<workspace>\nproject: shop-project at .*shop-project \(document kind: spec\)/);
	assert.match(turn.turn, /the editor shows shop\/(address|cart)\.py, lines 1-\d+ of \d+:\n\s+1  /);
	assert.match(turn.turn, /\n {4}2 {6}return bool\(a\)\n|\n {4}4 {6}return sum\(/, 'the excerpt keeps the code\'s indentation');
	assert.match(turn.turn, /the terminal shows \(last lines\):\n(.*\n)*.*sum=42/);
	assert.match(turn.turn, /machine: cpu [\d.]+% of \d+ cores; memory \d+ of \d+ MB; gpu: /);
	assert.ok(!turn.turn.includes('gpu-box'), 'ssh host names are not sent to Claude');
	assert.ok(turn.turn.includes('MY_API_KEY= [hidden]') && !turn.turn.includes('live-0123456789'), 'a credential printed in the terminal is not sent');
	assert.match(turn.turn, /blender \(from a plugin\):\nactive object: Cube; mode: EDIT\n<\/workspace>/, 'what the plugin adds is in the question');
	assert.equal(turn.images, 0, 'no screenshot unless switched on');
});

test('the machine pane shows load, suggests a remote machine when there is no GPU, and screen sharing is opt-in', async () => {
	await r.page.click('#side-tabs button:nth-child(3)');
	await r.page.waitForFunction(() => document.querySelectorAll('.sys-row').length >= 2, { timeout: 5000 });
	const rows = await W(() => [...document.querySelectorAll('.sys-row')].map(x => x.textContent));
	assert.match(rows[0], /^CPU\d+ % of \d+ cores$/); assert.match(rows[1], /^Memory[\d.]+ of [\d.]+ GB$/);
	const sys = await (await server.api('/api/sys')).json();
	if (!sys.gpu.length) {
		assert.match(await W(() => document.querySelector('.sys-note').textContent), /No GPU on this machine reports its load/);
		await r.page.waitForFunction(() => document.querySelectorAll('.sys-hosts button').length === 2, { timeout: 3000 });
		assert.deepEqual(await W(() => [...document.querySelectorAll('.sys-hosts button')].map(b => b.textContent)), ['ssh gpu-box', 'ssh lab'], 'host patterns are left out');
		await r.page.click('.sys-hosts button');
		await r.page.waitForFunction(() => /\$ ssh gpu-box$/.test(window.__margin.extensions.find(e => e.workspace).workspace.term.text().trimEnd()), { timeout: 5000 });
		await r.page.keyboard.down('Control'); await r.page.keyboard.press('c'); await r.page.keyboard.up('Control');
		await r.page.click('#side-tabs button:nth-child(3)');
	}
	await r.page.click('.sys-screen input');
	const n = server.mockLog().filter(l => l.turn).length;
	await r.ask('what am I looking at');
	assert.equal(server.mockLog().filter(l => l.turn).slice(n).pop().images, 1, 'one screenshot went with the question');
	await r.page.click('.sys-screen input');
	await r.ask('and now');
	assert.equal(server.mockLog().filter(l => l.turn).pop().images, 0);
});

test('"Open in editor" starts the configured editor at the marked line; a command Claude suggests is typed, not run', async () => {
	await r.page.click('#side-tabs button:nth-child(1)');
	const cart = await blockWith('The total is computed by');
	await clickBlock(await blockWith('Keep the cart total visible')); await sleep(900); await clickBlock(cart);
	await r.page.waitForFunction(() => !document.querySelector('.ed-ext').hidden && /probably/.test(document.querySelector('.ed-why').textContent), { timeout: 5000 });
	const e = await editor();
	await r.page.click('.ed-ext');
	await r.page.waitForFunction(() => true); await sleep(400);
	assert.equal(fs.readFileSync(path.join(dir, 'editor.log'), 'utf8').trim(), `${path.join(proj, e.file)} +${e.mark.start}`);
	await r.ask('give me the command');
	const btn = await r.rect('.mg-btn[data-run]');
	await r.page.mouse.click(btn.x + btn.w / 2, btn.y + btn.h / 2);
	await r.page.waitForFunction(() => /\$ echo margin-mock-ok$/.test(window.__margin.extensions.find(e => e.workspace).workspace.term.text().trimEnd()), { timeout: 5000 });
	assert.ok(!/\nmargin-mock-ok/.test(await termText()), 'the command is on the prompt and has not run');
	assert.deepEqual(r.errors.filter(e => !/409 \(Conflict\)/.test(e)), [], 'no errors but the refused save, which was meant');
});

test('files outside the workspace cannot be read or written', async () => {
	const id = await W(() => window.__margin.doc.id);
	for (const p of ['../../../etc/passwd', '/etc/passwd', 'shop/../../outside.txt']) assert.ok([403, 404].includes((await server.api(`/api/doc/${id}/work/file?path=${encodeURIComponent(p)}`)).status), p);
	assert.equal((await server.api(`/api/doc/${id}/work/file`, { method: 'PUT', body: JSON.stringify({ path: '../escape.txt', text: 'x' }) })).status, 403);
	assert.equal(fs.existsSync(path.join(dir, 'escape.txt')), false);
	assert.equal((await server.api(`/api/doc/${id}/work/file?path=shop/cart.py`)).status, 200);
});

test('the flow card floats in the empty margin, in the half the reader is not looking at, and moves calmly', async () => {
	const ws = () => window.__margin.extensions.find(e => e.workspace).workspace;
	await r.page.click('#ws-chip');                                  // close the pane: the document has the window
	await r.page.waitForFunction(() => !window.__margin.sideOpen && !document.getElementById('flow-card').hidden, { timeout: 3000 });
	const blocks = await r.doc(() => [...document.querySelectorAll('p[data-mg], li[data-mg], h2[data-mg]')].map(e => { const q = e.getBoundingClientRect(); return { id: e.dataset.mg, left: q.left, right: q.right, top: q.top, bottom: q.bottom }; }).filter(b => b.bottom > 0));
	const frame = await prect('#doc');
	const col = { left: frame.x + Math.min(...blocks.map(b => b.left)), right: frame.x + Math.max(...blocks.map(b => b.right)) };
	// look at height @rel of the window (as the eye tracker reports it) and let the layout react
	const look = async rel => { await r.ev((rel, id) => { const a = window.__margin; a.gaze = { x: 300, y: rel * document.getElementById('doc').clientHeight, t: Date.now(), sigma: 40, inDoc: true }; a.view.setFocus(id, 'gaze'); a.extensions.find(e => e.workspace).onScroll(); }, rel, blocks[Math.floor(rel * (blocks.length - 1))].id); await sleep(450); const c = await prect('#flow-card'); return { ...c, mid: (c.y + c.h / 2 - frame.y) / frame.h, gazeY: frame.y + rel * frame.h }; };
	await sleep(1300);
	let c = await look(0.2);
	assert.ok(c.x >= col.right || c.x + c.w <= col.left, `the card is beside the text column, not on it (card ${c.x}..${c.x + c.w}, text ${col.left}..${col.right})`);
	assert.ok(c.mid > 0.5, `reader at 20 %: the card is in the lower half (${c.mid.toFixed(2)})`);
	const y0 = c.y;
	c = await look(0.55);
	assert.equal(c.y, y0, 'reader at 55 %: the card stays (it moves only past 62 %)');
	await sleep(1300);
	c = await look(0.8);
	assert.ok(c.mid < 0.5, `reader at 80 %: the card went to the upper half (${c.mid.toFixed(2)})`);
	assert.ok(c.gazeY < c.y || c.gazeY > c.y + c.h, 'the card is not where the reader looks');
	const y1 = c.y;
	c = await look(0.2);
	assert.equal(c.y, y1, 'a glance back up within 1.2 s does not move it again');
	await sleep(1300);
	c = await look(0.2);
	assert.equal(c.y, y0, 'the reader stays up there: it returns to the lower half');
	// the passage in focus picks the step, with the pane closed too
	await r.ev(() => { window.__margin.gaze = null; });
	await clickBlock(await blockWith('The total is computed by'));
	await r.page.waitForFunction(() => !!document.querySelector('#flow-card .flow-step.on'), { timeout: 4000 });
	// a window with no margin: no floating card; the same steps sit above the code when the pane is open
	await r.page.setViewport({ width: 860, height: 860 });
	await r.page.waitForFunction(() => document.getElementById('flow-card').hidden, { timeout: 3000 });
	await r.page.setViewport({ width: 1500, height: 860 });
	await r.page.waitForFunction(() => !document.getElementById('flow-card').hidden, { timeout: 3000 });
	await r.page.click('#ws-chip');
	await r.page.waitForFunction(() => window.__margin.sideOpen && document.getElementById('flow-card').hidden && !document.querySelector('.ed-flow').hidden, { timeout: 3000 });
	void ws;
});

test('plugins from the config directory load; one that fails does not stop the others', async () => {
	assert.deepEqual(await W(() => [...document.querySelectorAll('#side-tabs button')].map(b => b.textContent.trim())), ['Code', 'Terminal', 'Machine', 'Blender']);
	assert.equal(await W(() => document.documentElement.dataset.plugin), 'Checkout redesign: product requirements');
	await r.page.click('#side-tabs button:nth-child(4)');
	assert.equal(await W(() => document.querySelector('#pane-blender').textContent), 'scene: Cube, Light, Camera');
	assert.ok(r.console.some(t => /broken\.js.*this plugin fails to start/.test(t)), 'the failure is reported in the console');
	assert.equal((await server.api('/plugins/..%2Fconfig.json')).status, 404);
	await r.page.click('#side-tabs button:nth-child(1)');
});

test('calls nobody asked for are limited per hour; a pressed button always works', async () => {
	const id = await W(() => window.__margin.doc.id);
	const maps = () => W(() => window.__margin.extensions.find(e => e.workspace).workspace.maps);
	const post = async body => (await server.api(`/api/doc/${id}/work/map`, { method: 'POST', body: JSON.stringify(body) })).json();
	const n = await maps();
	assert.deepEqual(await post({ auto: true }), { started: true }, 'the second automatic call of the hour (the first was made when the document opened)');
	await r.page.waitForFunction(n => window.__margin.extensions.find(e => e.workspace).workspace.maps === n + 1, { timeout: 10e3 }, n);
	assert.deepEqual(await post({ auto: true }), { started: false, reason: 'limit' });
	assert.deepEqual(await post({}), { started: true });
	await r.page.waitForFunction(n => window.__margin.extensions.find(e => e.workspace).workspace.maps === n + 2, { timeout: 10e3 }, n);
});

test('a lesson with no project: a scratch file in the lesson\'s language, its code one click away, and no Claude call', async () => {
	const calls = server.mockLog().filter(l => l.once).length;
	fs.mkdirSync(path.join(dir, 'reading')); fs.copyFileSync(path.join(FIXTURES, 'lesson.md'), path.join(dir, 'reading/lesson.md'));      // outside any repository
	const r2 = await Reader.open(browser, server, path.join(dir, 'reading/lesson.md'));
	await r2.ev(() => window.__margin.statusReady);
	assert.equal(await r2.ev(() => document.getElementById('ws-chip').textContent), 'learning · scratch');
	const w = await r2.ev(() => window.__margin.doc.work);
	assert.equal(w.mode, 'learning'); assert.match(w.reasons.join(' '), /reads as learning/); assert.equal(w.lang, 'python'); assert.equal(w.scratch, 'scratch.py');
	assert.equal(await r2.ev(() => window.__margin.sideOpen), true, 'the pane stays as the reader left it in the last document');
	await r2.page.click('#side-tabs button:nth-child(1)');
	await r2.page.waitForFunction(() => /scratch file for this document/.test(document.querySelector('.ed-why')?.textContent || ''), { timeout: 5000 });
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
	await r2.page.keyboard.down('Control'); await r2.page.keyboard.press('s'); await r2.page.keyboard.up('Control');
	await r2.page.waitForFunction(() => document.querySelector('.ed-save').disabled, { timeout: 3000 });
	assert.match(fs.readFileSync(scratch, 'utf8'), /^import numpy as np\n\ndef neuron\(x, w, b\):\n    return np\.dot\(x, w\) \+ b\n\nprint\(neuron\(.*\)\)\n$/);
	// the terminal starts in the scratch directory and offers the command that runs the file
	await r2.page.click('#side-tabs button:nth-child(2)');
	await r2.page.waitForFunction(() => document.querySelectorAll('.term-cmds button').length === 1 && window.__margin.extensions.find(e => e.workspace).workspace.term?.text().includes('$'), { timeout: 10e3 });
	await r2.page.click('.term-cmds button');
	await r2.page.waitForFunction(() => /\$ python scratch\.py$/.test(window.__margin.extensions.find(e => e.workspace).workspace.term.text().trimEnd()), { timeout: 5000 });
	await r2.page.keyboard.down('Control'); await r2.page.keyboard.press('u'); await r2.page.keyboard.up('Control');
	await r2.page.keyboard.type('pwd\n');
	await r2.page.waitForFunction(id => window.__margin.extensions.find(e => e.workspace).workspace.term.text().includes(`/data/work/${id}`), { timeout: 5000 }, id);
	assert.equal(server.mockLog().filter(l => l.once).length, calls, 'nothing was asked of Claude');
	assert.deepEqual(r2.errors, []);
	await r2.page.close();
});
