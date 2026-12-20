/**
 * shots.mjs - pictures of the reader in each of its states, at the window sizes a tiling
 * window manager gives it. Stand-ins answer for Claude; nothing leaves the machine.
 *
 *   node scripts/shots.mjs OUT_DIR [WIDTHxHEIGHT ...]       default sizes: full, half, quarter
 *   SHOTS_DARK=1       dark colour scheme
 *   SHOTS_DOC=FILE     also open FILE and take a picture at the top and after scrolling
 *
 * Each picture is OUT_DIR/<size>-<nn>-<state>.png. A line per picture is printed with the
 * widths of the main parts, and any element of the top bar that is cut off or wrapped.
 * MARGIN_E2E_DISK=1 takes the interface from web/ instead of the built binary.
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from '../test/e2e/harness.js';

const out = path.resolve(process.argv[2] || 'test/out/shots');
const sizes = (process.argv.slice(3).length ? process.argv.slice(3) : ['1916x1036', '956x1036', '956x516']).map(s => s.split('x').map(Number));
fs.mkdirSync(out, { recursive: true });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-shots-'));
const proj = path.join(dir, 'shop-project');
fs.mkdirSync(path.join(proj, '.git/refs/heads'), { recursive: true }); fs.mkdirSync(path.join(proj, 'shop')); fs.mkdirSync(path.join(proj, 'docs'));
fs.writeFileSync(path.join(proj, '.git/HEAD'), 'ref: refs/heads/main\n'); fs.writeFileSync(path.join(proj, '.git/refs/heads/main'), 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678\n');
fs.writeFileSync(path.join(proj, 'Makefile'), 'test:\n\tpython -m pytest -q\n');
fs.writeFileSync(path.join(proj, 'shop/cart.py'), 'import math\n\n# Prices are in cents.\ndef cart_total(items):\n    """Sum of price times quantity."""\n    total = 0\n    for i in items:\n        total += i.price * i.qty\n    return total\n\ndef round_cents(x):\n    return int(math.floor(x + 0.5))\n');
fs.writeFileSync(path.join(proj, 'shop/address.py'), 'REQUIRED = ["street", "city", "zip"]\n\ndef validate_address(a):\n    for field in REQUIRED:\n        if not a.get(field):\n            return False, field\n    return True, None\n');
fs.copyFileSync(path.join(FIXTURES, 'prd.md'), path.join(proj, 'docs/prd.md'));
const once = path.join(dir, 'once.json');
fs.writeFileSync(once, JSON.stringify({ kind: 'spec', summary: 'Checkout: address validation and cart total.', links: [], flow: { title: 'Checkout total', steps: [{ label: 'validate the address', file: 'shop/address.py', start: 3, end: 7 }, { label: 'sum the cart', file: 'shop/cart.py', start: 4, end: 9 }, { label: 'round to cents', file: 'shop/cart.py', start: 11, end: 12 }] }, commands: [{ label: 'Run the tests', command: 'make test' }] }));

const server = await startServer({ dir: path.join(dir, 'srv'), env: { MOCK_CLAUDE_ONCE: once, SHELL: '/bin/sh', MARGIN_SSH_CONFIG: '/nonexistent' } });
let failed = 0;
for (const [w, h] of sizes) {
	const browser = await startBrowser({ width: w, height: h });
	const tag = `${w}x${h}`;
	let n = 0, r = null;
	const shot = async name => {
		const file = `${tag}-${String(++n).padStart(2, '0')}-${name}.png`;
		await r.page.screenshot({ path: path.join(out, file) });
		const m = await r.ev(() => {
			const q = id => { const e = document.getElementById(id); if (!e || e.hidden) return null; const b = e.getBoundingClientRect(); return b.width ? Math.round(b.width) : null; };
			const bar = document.getElementById('bar'), bb = bar.getBoundingClientRect();
			const cut = [...bar.querySelectorAll('button, input, select, #doc-title')].filter(e => e.getClientRects().length).filter(e => { const b = e.getBoundingClientRect(); return b.right > innerWidth + 1 || b.bottom > bb.bottom + 1 || b.left < -1 || (e.id === 'doc-title' && e.scrollWidth > e.clientWidth + 1 && e.clientWidth < 60); }).map(e => e.id || e.textContent.trim().slice(0, 12));
			return { bar: Math.round(bb.height), doc: q('doc-pane'), side: q('side'), overflowX: document.documentElement.scrollWidth > innerWidth, cut };
		});
		console.log(`${file}  bar ${m.bar} px high; document ${m.doc} px; side ${m.side ?? '-'} px${m.overflowX ? '; PAGE SCROLLS SIDEWAYS' : ''}${m.cut.length ? '; CUT OFF OR SQUEEZED: ' + m.cut.join(', ') : ''}`);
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

	r = await open(path.join(FIXTURES, 'sample.html'));
	await step('reading', async () => { await sleep(500); });
	await step('question-typed', async () => { await r.click('p', 2); await r.page.keyboard.press('/'); await r.page.keyboard.type('why is this so?', { delay: 2 }); });
	await step('note-written', async () => { await r.page.keyboard.press('Enter'); await r.page.waitForFunction(() => (window.__margin.turnsDone || 0) > 0, { timeout: 20e3 }); await r.ev(() => document.activeElement.blur()); await sleep(400); });
	await step('gloss-and-rewrite', async () => { await r.click('p', 4); await r.ask('what does this mean'); await r.click('p', 5); await r.ask('rewrite this simpler'); await sleep(300); });
	await step('hide-last', async () => { await r.page.click('#edits-group [data-mode="recent"]'); await sleep(300); });
	await step('settings', async () => { await r.page.click('#edits-group [data-mode="all"]'); await r.page.click('#settings'); await sleep(300); });
	await r.page.keyboard.press('Escape');
	await r.page.close();

	r = await open(path.join(proj, 'docs/prd.md'));
	await r.ev(() => window.__margin.statusReady);
	const side = on => r.ev(async want => { const open = !document.getElementById('side').hidden; if (open !== want) document.getElementById('side-toggle').click(); await new Promise(f => setTimeout(f, 400)); }, on);
	await r.page.waitForFunction(() => document.querySelectorAll('.flow-step').length > 0 || !!document.querySelector('#flow-card:not([hidden])'), { timeout: 12e3 }).catch(() => {});
	await step('workspace-code', async () => { await side(true); await clickText('The total is computed by'); await sleep(1500); });
	await step('workspace-terminal', async () => { await r.page.click('#side-tabs button:nth-child(2)'); await sleep(1300); await r.page.keyboard.type('ls shop; echo done\n', { delay: 8 }); await sleep(500); });
	await step('workspace-machine', async () => { await r.page.click('#side-tabs button:nth-child(3)'); await sleep(2500); });
	await step('spec-flow-card', async () => { await side(false); await clickText('Validate each address field'); await sleep(1200); });
	if (r.errors.length) { failed++; console.log(`${tag} page errors: ${r.errors.join(' | ').slice(0, 400)}`); }
	await browser.close();
}
await server.stop(); fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} step(s) failed` : `pictures in ${out}`);
process.exit(failed ? 1 : 0);
