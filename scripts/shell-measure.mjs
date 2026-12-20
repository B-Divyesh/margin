/**
 * shell-measure.mjs - the numbers README section 12 quotes about Margin's own browser instance.
 *
 *   node scripts/shell-measure.mjs [RUNS]        RUNS starts of the browser (default 5)
 *
 * Nothing appears on the desktop: the browser runs headless, on a profile in a temporary
 * directory that the launcher prepares exactly as it does for a real window (the launcher is
 * given a stand-in browser that writes its arguments down; the real browser is then started
 * with those arguments plus --headless=new). Measured:
 *   - time from starting the browser to Margin's page being ready, first start and later starts;
 *   - processes and memory of the browser's process tree, 8 s after the page is ready;
 *   - size of the profile on disk after the browser has exited;
 *   - time `margin FILE` takes, with and without a server running;
 *   - how many pages one browser can keep open on one server;
 *   - what the other ways to draw a window would add on disk (Arch package database, where there is one).
 * MARGIN_BIN names the binary (default target/release/margin).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { startServer, startBrowser, browserPath, FIXTURES, ROOT, sleep } from '../test/e2e/harness.js';

const BIN = process.env.MARGIN_BIN || path.join(ROOT, 'target/release/margin');
const RUNS = Math.max(2, +process.argv[2] || 5);
const SAMPLE = path.join(FIXTURES, 'sample.html');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-measure-'));
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const span = a => `median ${Math.round(median(a))} ms, ${Math.round(Math.min(...a))} to ${Math.round(Math.max(...a))} (n=${a.length})`;

fs.mkdirSync(path.join(dir, 'config'), { recursive: true }); fs.mkdirSync(path.join(dir, 'rt'));
const fake = path.join(dir, 'brave'), log = path.join(dir, 'browser.log');
fs.writeFileSync(fake, `#!/bin/sh\n{ for a in "$@"; do printf '%s\\n' "$a"; done; echo ----; } >> ${log}\n`, { mode: 0o755 });
fs.writeFileSync(path.join(dir, 'config/config.json'), JSON.stringify({ browser: fake }));
const env = { ...process.env, MARGIN_DATA_DIR: path.join(dir, 'data'), MARGIN_STATE_DIR: path.join(dir, 'state'), MARGIN_CACHE_DIR: path.join(dir, 'cache'), MARGIN_CONFIG_DIR: path.join(dir, 'config'), MARGIN_PORT: '0',
	MARGIN_CLAUDE_CMD: `node ${path.join(ROOT, 'test/mock-claude.js')}`, XDG_RUNTIME_DIR: path.join(dir, 'rt') };
delete env.MARGIN_TOKEN; delete env.MARGIN_NO_BROWSER; delete env.MARGIN_WEB_DIR;
const margin = (...args) => { const t = performance.now(); const r = spawnSync(BIN, args, { env, encoding: 'utf8' }); if (r.status) throw new Error(`margin ${args.join(' ')}: ${r.stderr}`); return performance.now() - t; };
const calls = () => { try { return fs.readFileSync(log, 'utf8').split('----\n').filter(Boolean).map(c => c.trim().split('\n')); } catch { return []; } };
/** windowArgs() - run `margin FILE` and return the arguments it gave the browser (the stand-in writes them a moment later). */
async function windowArgs() {
	const n = calls().length;
	margin(SAMPLE);
	for (let i = 0; i < 200 && calls().length === n; i++) await sleep(10);
	return calls()[n];
}

/**
 * tree() - the process tree under @root.
 * Return: n: the browser's own processes; pss, priv: their proportional and private memory in kB (from
 * /proc/PID/smaps_rollup); kinds: what they are; helpers: other programs the browser had started at that moment.
 */
function tree(root) {
	const parent = new Map();
	for (const p of fs.readdirSync('/proc')) { if (!/^\d+$/.test(p)) continue; try { parent.set(+p, +fs.readFileSync(`/proc/${p}/stat`, 'utf8').split(') ').pop().split(' ')[1]); } catch { /* gone */ } }
	const pids = [root];
	for (let grew = true; grew;) { grew = false; for (const [p, q] of parent) if (pids.includes(q) && !pids.includes(p)) { pids.push(p); grew = true; } }
	const exe = p => { try { return fs.readlinkSync(`/proc/${p}/exe`); } catch { return ''; } };
	let n = 0, pss = 0, priv = 0; const kinds = {}, helpers = new Set();
	for (const p of pids) {
		try {
			const cmd = fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split(/[\0 ]/).filter(Boolean);      // Chromium rewrites its title: one string, spaces between
			if (exe(p) !== exe(root)) { helpers.add(cmd.slice(0, 3).map(a => path.basename(a)).join(' ')); continue; }
			const r = fs.readFileSync(`/proc/${p}/smaps_rollup`, 'utf8');
			pss += +/^Pss:\s+(\d+)/m.exec(r)[1];
			priv += [...r.matchAll(/^Private_(?:Clean|Dirty):\s+(\d+)/gm)].reduce((a, m) => a + +m[1], 0);
			n++;
			// what the process is: Chromium names it in --type=, and a utility in --utility-sub-type=
			const kind = p === root ? 'browser' : (cmd.find(a => a.startsWith('--utility-sub-type='))?.split('.').pop() ?? cmd.find(a => a.startsWith('--type='))?.slice(7) ?? '?');
			kinds[kind] = (kinds[kind] || 0) + 1;
		} catch { /* gone */ }
	}
	return { n, pss, priv, kinds: Object.entries(kinds).map(([k, c]) => (c > 1 ? `${c} ${k}` : k)).join(', '), helpers: [...helpers] };
}

try {
	// ---- the launcher
	const cold = [], warm = [];
	for (let i = 0; i < 10; i++) { cold.push(margin(SAMPLE)); warm.push(margin(SAMPLE)); margin('stop'); await sleep(120); }
	// ---- the browser on its own profile
	const args = await windowArgs();
	const url = args.find(a => a.startsWith('--app=')).slice(6);
	const profile = args.find(a => a.startsWith('--user-data-dir=')).slice(16);
	const version = spawnSync(browserPath(), ['--version'], { encoding: 'utf8' }).stdout.trim();
	const ready = [], procs = [], pss = [], priv = [], disk = [], helpers = new Set(); let kinds = '';
	for (let i = 0; i < RUNS; i++) {
		const now = await windowArgs();                   // what the launcher does before each start: housekeeping on the profile
		const t0 = performance.now();
		// --app is left in: the browser loads Margin by itself, as it does for a real window
		const browser = await puppeteer.launch({ executablePath: browserPath(), ignoreDefaultArgs: true, pipe: true, defaultViewport: null, args: [...now, '--headless=new', '--mute-audio', '--window-size=1900,1020'] });
		try {
			let target;                                    // the window the browser opened by itself; waitForTarget() does not see it settle
			for (const end = performance.now() + 30e3; !target && performance.now() < end; await sleep(5)) target = browser.targets().find(t => t.type() === 'page' && t.url().startsWith(new URL(url).origin));
			if (!target) throw new Error('Margin\'s page did not appear: ' + browser.targets().map(t => t.type() + ' ' + t.url().slice(0, 40)).join(' | '));
			const page = await target.page();
			await page.waitForFunction('document.documentElement.dataset.ready === "1"', { timeout: 30e3, polling: 10 });
			ready.push(performance.now() - t0);
			if ((await browser.pages()).length !== 1) throw new Error('more than Margin\'s page is open: ' + (await browser.pages()).map(p => p.url().slice(0, 40)));
			for (let k = 0; k < 16; k++) { await sleep(500); tree(browser.process().pid).helpers.forEach(h => helpers.add(h)); }      // 8 s; note what else it runs meanwhile
			const m = tree(browser.process().pid);
			procs.push(m.n); pss.push(m.pss / 1024); priv.push(m.priv / 1024); kinds = m.kinds;
		} finally { await browser.close(); }
		await sleep(400);
		disk.push(+spawnSync('du', ['-sb', profile], { encoding: 'utf8' }).stdout.split('\t')[0] / 1e6);
	}
	margin('stop');
	// ---- pages per server
	const server = await startServer({ env: { XDG_RUNTIME_DIR: path.join(dir, 'rt') } });
	const b = await startBrowser({});
	const answers = [];
	try {
		const pages = [];
		for (let i = 1; i <= 6; i++) {
			const page = await b.newPage(); pages.push(page);
			await page.goto(server.docUrl(SAMPLE), { waitUntil: 'domcontentloaded', timeout: 10e3 }).catch(() => {});
			await page.waitForFunction('document.documentElement.dataset.ready === "1"', { timeout: 6000 }).catch(() => {});
			const t = performance.now();
			const got = await Promise.race([pages[0].evaluate(() => fetch('/api/ping').then(r => r.status)), sleep(2500).then(() => null)]);
			answers.push(got === 200 ? `answered in ${Math.round(performance.now() - t)} ms` : 'no answer in 2.5 s');
		}
	} finally { await b.close(); await server.stop(); }

	const r1 = x => x.toFixed(1), range = a => `${r1(Math.min(...a))} to ${r1(Math.max(...a))}`;
	console.log(`browser:                       ${version}, headless, ${os.cpus().length} processors, load ${os.loadavg()[0].toFixed(1)}`);
	console.log(`arguments:                     ${args.filter(a => !a.startsWith('--app=') && !a.startsWith('--user-data-dir=')).join(' ')}`);
	console.log(`start to page ready, 1st run:  ${Math.round(ready[0])} ms (the profile is created)`);
	console.log(`start to page ready, later:    ${span(ready.slice(1))}`);
	console.log(`processes:                     ${[...new Set(procs)].join(' or ')}: ${kinds}`);
	console.log(`other programs it started:     ${[...helpers].join('; ') || 'none'}`);
	console.log(`memory, sum of PSS:            ${range(pss)} MB, 8 s after ready (n=${pss.length})`);
	console.log(`memory, private:               ${range(priv)} MB`);
	console.log(`profile on disk:               ${range(disk)} MB after exit`);
	console.log(`margin FILE, no server:        ${span(cold)}`);
	console.log(`margin FILE, server running:   ${span(warm)}`);
	answers.forEach((a, i) => console.log(`${i + 1} page${i ? 's' : ' '} open, a request:       ${a}`));
	// ---- the alternatives, from the package database
	const pk = spawnSync('pacman', ['-Si', 'webkitgtk-6.0', 'qt6-webengine', 'electron44', 'cef', 'servo'], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
	const field = (block, name) => new RegExp(`^${name}\\s*: (.*)$`, 'm').exec(block)?.[1] ?? '?';
	for (const block of (pk.stdout || '').split(/\n\n+/).filter(b => /^Name/m.test(b)))
		console.log(`package ${(field(block, 'Name') + ' ' + field(block, 'Version')).padEnd(26)} ${field(block, 'Installed Size').padStart(10)} installed, ${field(block, 'Download Size')} to download`);
} finally {
	spawnSync(BIN, ['stop'], { env });
	await sleep(200);
	fs.rmSync(dir, { recursive: true, force: true });
}
