/**
 * shots.mjs - pictures of the reader in each of its states, at the window sizes a tiling
 * window manager gives it. Stand-ins answer for Claude; nothing leaves the machine.
 *
 *   node scripts/shots.mjs OUT_DIR [WIDTHxHEIGHT ...]
 *   SHOTS_DARK=1       dark colour scheme
 *   SHOTS_DOC=FILE     also open FILE and take a picture at the top and after scrolling
 *
 * Default sizes are the tiles measured on a 1920x1080 screen under a tiling window manager:
 * 1900x1020 (full), 944x1020 (half), 944x504 (quarter), 624x1020 (third).
 *
 * Each picture is OUT_DIR/<size>-<nn>-<state>.png. A line per picture is printed: the height
 * of the top bar, where the Workspace is docked, the widths of the main parts, and in capitals
 * anything that is wrong: a page that scrolls sideways, a control of the bar that is cut off.
 * The last line counts the pictures with something wrong; the exit status is 1 if there is one.
 * MARGIN_E2E_DISK=1 takes the interface from web/ instead of the built binary.
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from '../test/e2e/harness.js';

const out = path.resolve(process.argv[2] || 'test/out/shots');
const sizes = (process.argv.slice(3).length ? process.argv.slice(3) : ['1900x1020', '944x1020', '944x504', '624x1020']).map(s => s.split('x').map(Number));
fs.mkdirSync(out, { recursive: true });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-shots-'));
const proj = path.join(dir, 'shop-project');
fs.mkdirSync(path.join(proj, '.git/refs/heads'), { recursive: true }); fs.mkdirSync(path.join(proj, 'shop')); fs.mkdirSync(path.join(proj, 'docs'));
fs.writeFileSync(path.join(proj, '.git/HEAD'), 'ref: refs/heads/main\n'); fs.writeFileSync(path.join(proj, '.git/refs/heads/main'), 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678\n');
fs.writeFileSync(path.join(proj, 'Makefile'), 'test:\n\tpython -m pytest -q\n');
fs.writeFileSync(path.join(proj, 'shop/cart.py'), 'import math\n\n# Prices are in cents.\ndef cart_total(items):\n    """Sum of price times quantity."""\n    total = 0\n    for i in items:\n        total += i.price * i.qty\n    return total\n\ndef round_cents(x):\n    return int(math.floor(x + 0.5))\n');
fs.writeFileSync(path.join(proj, 'shop/address.py'), 'REQUIRED = ["street", "city", "zip"]\n\ndef validate_address(a):\n    for field in REQUIRED:\n        if not a.get(field):\n            return False, field\n    return True, None\n');
fs.copyFileSync(path.join(FIXTURES, 'prd.md'), path.join(proj, 'docs/prd.md'));
// a lesson and the code it is about: what the coach draws in the Workspace (a folder that is no repository is a lesson's when the text names two of its files)
const course = path.join(dir, 'course');
fs.mkdirSync(path.join(course, 'docs'), { recursive: true });
fs.writeFileSync(path.join(course, '01_mlp.py'), 'import numpy as np\n\ndef forward(x, weights):\n    acts = [x]\n    for w in weights:\n        acts.append(np.tanh(acts[-1] @ w))\n    return acts\n\ndef backward(acts, d):\n    grads = []\n    for i in reversed(range(len(acts) - 1)):\n        grads.append(acts[i] @ d)  # MOCK_HINT\n    return grads\n');
fs.writeFileSync(path.join(course, '02_attn.py'), 'import numpy as np\n\ndef attention(q, k, v):\n    return q @ k.T @ v\n');
fs.writeFileSync(path.join(course, 'docs/lesson.md'), '# Backpropagation by hand\n\n## 1. The forward pass\n\nRun `01_mlp.py`, then read `02_attn.py`. The forward pass multiplies by each weight matrix and keeps every activation.\n\n## 2. The backward pass\n\nThe gradient of a weight matrix is the input transposed times the error; backward() walks the layers in reverse.\n\nEach step of the walk uses the activation that the forward pass kept for that layer.\n');
const once = path.join(dir, 'once.json');
fs.writeFileSync(once, JSON.stringify({ kind: 'spec', summary: 'Checkout: address validation and cart total.', links: [], flow: { title: 'Checkout total', steps: [{ label: 'validate the address', file: 'shop/address.py', start: 3, end: 7 }, { label: 'sum the cart', file: 'shop/cart.py', start: 4, end: 9 }, { label: 'round to cents', file: 'shop/cart.py', start: 11, end: 12 }] }, commands: [{ label: 'Run the tests', cmd: 'make test' }] }));

// a home directory of its own, so the path box has something known to complete
const home = path.join(dir, 'home');
fs.mkdirSync(path.join(home, 'notes/shelf'), { recursive: true }); fs.mkdirSync(path.join(home, 'shop-notes'));
for (const f of ['sample.html', 'lesson.md']) fs.copyFileSync(path.join(FIXTURES, f), path.join(home, 'notes', f));
fs.writeFileSync(path.join(home, 'notes/paper.pdf'), '%PDF-1.7\n');
const server = await startServer({ dir: path.join(dir, 'srv'), env: { HOME: home, MOCK_CLAUDE_ONCE: once, SHELL: '/bin/sh', MARGIN_SSH_CONFIG: '/nonexistent' } });
let failed = 0, wrong = 0, taken = 0;
for (const [w, h] of sizes) {
	const browser = await startBrowser({ width: w, height: h });
	const tag = `${w}x${h}`;
	let n = 0, r = null;
	const shot = async name => {
		const file = `${tag}-${String(++n).padStart(2, '0')}-${name}.png`;
		await r.page.screenshot({ path: path.join(out, file) });
		const m = await r.ev(() => {
			const q = id => { const e = document.getElementById(id); if (!e || !e.getClientRects().length) return null; return Math.round(e.getBoundingClientRect().width); };
			const bar = document.getElementById('bar'), bb = bar.getBoundingClientRect(), st = document.getElementById('stage');
			// cut off: outside the bar, on a second row, or (but for the title, which may end in "…") wider than its box
			const cut = [...bar.querySelectorAll('button, input, select, #doc-title, #edit-count')].filter(e => e.getClientRects().length && !e.closest('[popover]')).filter(e => { const b = e.getBoundingClientRect(); return b.right > bb.right + 1 || b.bottom > bb.bottom + 1 || b.left < -1 || (e.id !== 'doc-title' && !(e.id === 'eyes' && bar.classList.contains('sq2')) && e.scrollWidth > e.clientWidth + 1); }).map(e => e.id || e.textContent.trim());
			const ask = document.getElementById('askbar'), doc = document.getElementById('doc');
			const covers = ask.getClientRects().length && doc.getClientRects().length ? Math.max(0, Math.round(doc.getBoundingClientRect().bottom - ask.getBoundingClientRect().top)) : 0;
			return { bar: Math.round(bb.height), dock: !st.classList.contains('split') ? '-' : st.dataset.dock + (st.dataset.front ? ':' + st.dataset.front : ''), doc: q('doc-pane'), side: q('side'), overflowX: document.documentElement.scrollWidth - innerWidth, cut, covers };
		});
		const bad = [m.bar > 40 ? `BAR WRAPS (${m.bar} px)` : '', m.overflowX > 0 ? `PAGE SCROLLS SIDEWAYS BY ${m.overflowX} px` : '', m.cut.length ? 'CUT OFF: ' + m.cut.join(', ') : '', m.covers ? `ASK LINE COVERS ${m.covers} px OF THE DOCUMENT` : ''].filter(Boolean);
		taken++; if (bad.length) wrong++;
		console.log(`${file}  bar ${m.bar} px; dock ${m.dock}; document ${m.doc ?? '-'} px; side ${m.side ?? '-'} px${bad.length ? '; ' + bad.join('; ') : ''}`);
	};
	const step = async (name, fn) => { try { await fn(); await shot(name); } catch (e) { failed++; console.log(`${tag} ${name}: FAILED ${String(e).split('\n')[0]}`); } };
	const clickText = async text => {
		const b = await r.doc(t => { const e = [...document.querySelectorAll('[data-mg]')].find(e => e.textContent.includes(t) && !e.querySelector('[data-mg]')); if (!e) return null; e.scrollIntoView({ block: 'center' }); const q = e.getBoundingClientRect(); return { x: q.left + Math.min(60, q.width / 2), y: q.top + Math.min(12, q.height / 2) }; }, text);
		if (!b) throw new Error('no passage with: ' + text);
		await sleep(250);
		const off = await r.ev(() => { const q = document.getElementById('doc').getBoundingClientRect(); return { x: q.left, y: q.top }; });
		const b2 = await r.doc(t => { const e = [...document.querySelectorAll('[data-mg]')].find(e => e.textContent.includes(t) && !e.querySelector('[data-mg]')); const q = e.getBoundingClientRect(); return { x: q.left + Math.min(60, q.width / 2), y: q.top + Math.min(12, q.height / 2) }; }, text);
		await r.page.mouse.click(off.x + b2.x, off.y + b2.y);
	};

	const open = async file => {
		const page = await browser.newPage();
		if (process.env.SHOTS_DARK) await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
		await page.close();
		const rd = await Reader.open(browser, server, file);
		if (process.env.SHOTS_DARK) { await rd.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]); await sleep(200); }
		return rd;
	};
	r = await open(null);
	await step('welcome', async () => { await sleep(600); });
	await r.page.close();
	if (process.env.SHOTS_DOC) {
		r = await open(path.resolve(process.env.SHOTS_DOC));
		await step('own-document-top', async () => { await sleep(900); });
		await step('own-document-scrolled', async () => { await r.doc(() => scrollTo(0, 2400)); await sleep(500); await r.page.mouse.click(Math.round(w * 0.55), Math.round(h * 0.5)); await sleep(300); });
		await r.page.close();
	}

	// The shell takes its scheme from the page (followScheme() in app.js): sample.html is white and would set it light,
	// so the dark pass reads a Markdown page, which follows the scheme.
	r = await open(path.join(FIXTURES, process.env.SHOTS_DARK ? 'lesson.md' : 'sample.html'));
	await step('reading', async () => { await sleep(500); });
	await step('question-typed', async () => { await r.click('p', 2); await r.page.keyboard.press('/'); await r.page.keyboard.type('why is this so?', { delay: 2 }); });
	await step('note-written', async () => { await r.page.keyboard.press('Enter'); await r.page.waitForFunction(() => (window.__margin.turnsDone || 0) > 0, { timeout: 20e3 }); await r.ev(() => document.activeElement.blur()); await sleep(400); });
	await step('gloss-and-rewrite', async () => { await r.click('p', 4); await r.ask('what does this mean'); await r.click('p', 5); await r.ask('rewrite this simpler'); await sleep(300); });
	// the choice for Claude's edits: in a wide bar the three stand in the bar, in a narrow one they are behind one button
	const wideBar = () => r.ev(() => document.getElementById('bar').classList.contains('wide'));
	await step('hide-last', async () => { if (await wideBar()) await r.page.click('#edits-group [data-mode="recent"]'); else { await r.page.click('#edits-btn'); await r.page.click('#edits-pop [data-mode="recent"]'); } await sleep(300); });
	await step('show-all', async () => { if (await wideBar()) await r.page.click('#edits-group [data-mode="all"]'); else { await r.page.keyboard.press('Escape'); await r.page.click('#edits-btn'); await r.page.click('#edits-pop [data-mode="all"]'); } await sleep(300); });
	await step('keys-sheet', async () => { await r.click('p', 2); await r.page.keyboard.press('?'); await r.page.waitForSelector('#keys-sheet'); await sleep(200); });
	await r.page.keyboard.press('Escape');
	await step('palette-commands', async () => { await r.page.keyboard.press(':'); await r.page.waitForFunction(() => document.getElementById('palette').open); await r.page.keyboard.type('edit', { delay: 5 }); await sleep(300); });
	await r.page.keyboard.press('Escape');
	await step('palette-headings', async () => { await r.page.keyboard.press('g'); await r.page.waitForFunction(() => document.getElementById('palette').open); await sleep(300); });
	await r.page.keyboard.press('Escape');
	await step('palette-open', async () => { await r.page.keyboard.press('o'); await r.page.waitForFunction(() => document.getElementById('palette').open); await r.page.keyboard.type('~/notes/', { delay: 5 }); await r.page.waitForFunction(() => document.querySelectorAll('#pal-list li').length > 1); await sleep(200); });
	await r.page.keyboard.press('Escape');
	await step('settings', async () => { await r.page.click('#settings'); await sleep(300); });
	await r.page.keyboard.press('Escape');
	await r.page.close();

	r = await open(path.join(proj, 'docs/prd.md'));
	await r.ev(() => window.__margin.statusReady);
	const side = on => r.ev(async want => { if (!!window.__margin.sideOpen !== want) window.__margin.setSide(want); await new Promise(f => setTimeout(f, 400)); }, on);
	// Alt+Left and Alt+Right: the keys go to the document or the Workspace; where only one of the two fits, that one comes to the front
	const alt = async key => { await r.page.keyboard.down('Alt'); await r.page.keyboard.press(key); await r.page.keyboard.up('Alt'); await sleep(300); };
	await r.page.waitForFunction(() => document.querySelectorAll('.flow-step').length > 0 || !!document.querySelector('#flow-card:not([hidden])'), { timeout: 12e3 }).catch(() => {});
	await step('workspace-code', async () => { await side(true); await alt('ArrowLeft'); await clickText('The total is computed by'); await sleep(1500); await alt('ArrowRight'); });
	await step('workspace-terminal', async () => { await r.page.click('#side-tabs button:nth-child(2)'); await sleep(1300); await r.page.keyboard.type('ls shop; echo done\n', { delay: 8 }); await sleep(500); });
	await step('workspace-machine', async () => { await r.page.click('#side-tabs button:nth-child(3)'); await sleep(2500); });
	// narrow and low: one of the two at a time, a strip names the other
	if (await r.ev(() => document.getElementById('stage').dataset.dock === 'one')) await step('workspace-behind-strip', async () => { await alt('ArrowLeft'); });
	await step('spec-flow-card', async () => { await side(false); await clickText('Validate each address field'); await sleep(1200); });
	await r.page.close();

	// the coach: a hint under the code, a proposal that waits for Keep, a walk through the document
	r = await open(path.join(course, 'docs/lesson.md'));
	await r.page.waitForFunction(() => window.__margin.coach?.C.loaded || !window.__margin.sideOpen, { timeout: 12e3 }).catch(() => {});
	const asked = async q => { const n = await r.turnsDone(); await r.page.click('#ask-input'); await r.page.keyboard.type(q, { delay: 2 }); await r.page.keyboard.press('Enter'); await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 20e3 }, n); };
	const shown = sel => r.page.waitForFunction(s => { const e = document.querySelector(s); return e && !e.hidden && e.getClientRects().length > 0; }, { timeout: 8e3 }, sel);
	const narrow = await r.ev(() => document.getElementById('stage').dataset.dock === 'one');
	await step('coach-hint', async () => {
		await side(true); await r.page.click('#side-tabs button:nth-child(1)');          // the tab shown last was the Machine tab
		await r.page.waitForFunction(() => window.__margin.coach?.C.loaded && document.querySelector('.ed-text')?.value.length > 0, { timeout: 12e3 });
		const p = await r.ev(() => { const q = document.querySelector('.ed-text').getBoundingClientRect(); return { x: q.left + 200, y: q.top + 11 * 18 + 13 }; });
		await r.page.mouse.click(p.x, p.y);
		await r.page.keyboard.down('Alt'); await r.page.keyboard.press('h'); await r.page.keyboard.up('Alt');
		await shown('.ed-hint'); await r.page.waitForFunction(() => document.querySelector('.ed-passage')?.textContent.startsWith('§ 2'), { timeout: 8e3 }); await sleep(300);          // the passage is looked up after a rest of 2 s
	});
	await step('coach-proposal', async () => { if (narrow) await alt('ArrowLeft'); await asked('propose the next lines'); if (narrow) await alt('ArrowRight'); await shown('.ed-prop'); await sleep(300); });
	await step('coach-walk', async () => { if (narrow) await alt('ArrowLeft'); await asked('walk me through this'); await shown('#guide'); await r.settle(); await sleep(400); });
	if (r.errors.length) { failed++; console.log(`${tag} page errors in the lesson: ${r.errors.join(' | ').slice(0, 400)}`); }
	await r.page.close();

	// the start screen once documents have been read: completion under the path box, and a path that cannot be opened
	r = await open(null);
	await step('start-completion', async () => { await r.page.waitForFunction(() => document.querySelectorAll('#recent button').length > 0); await r.page.keyboard.type('~/no', { delay: 5 }); await r.page.waitForFunction(() => document.querySelectorAll('#open-list li').length > 0); await sleep(200); });
	await step('start-refused', async () => { await r.page.keyboard.type('tes/paper.pdf', { delay: 5 }); await r.page.waitForFunction(() => document.querySelectorAll('#open-list li').length === 1); await r.page.keyboard.press('Enter'); await r.page.waitForFunction(() => !document.getElementById('open-error').hidden); await sleep(200); });
	const errs = r.errors.filter(e => !/status of 415/.test(e));          // the refusal just photographed is also a line in the browser's console
	if (errs.length) { failed++; console.log(`${tag} page errors: ${errs.join(' | ').slice(0, 400)}`); }
	await browser.close();
}
await server.stop(); fs.rmSync(dir, { recursive: true, force: true });
console.log(`${taken} pictures in ${out}; ${wrong} with something wrong${failed ? `; ${failed} step(s) failed` : ''}`);
process.exit(failed || wrong ? 1 : 0);
