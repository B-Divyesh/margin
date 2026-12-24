/**
 * harness.js - starts a Margin server and a headless browser for end-to-end tests.
 *
 * Every test drives the reader the way a person does: real key presses, real mouse moves and
 * clicks at screen coordinates, a fake camera and a fake microphone fed from files. Claude is
 * replaced by test/mock-claude.js unless MARGIN_E2E_LIVE=1.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
export const FIXTURES = path.join(ROOT, 'test/fixtures');
export const OUT = path.join(ROOT, 'test/out');
fs.mkdirSync(OUT, { recursive: true });

const BROWSERS = [process.env.MARGIN_BROWSER, '/usr/bin/brave', '/usr/bin/chromium', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium-browser'].filter(Boolean);
export const browserPath = () => BROWSERS.find(b => fs.existsSync(b));
export const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * startServer() - run the server on a free port with its own data directories.
 * @o: {env: extra environment, live: use the real `claude` command, dir: reuse a data dir}
 *
 * Return: {port, token, url(path), dir, log(), mockLog(), stop()}.
 */
export async function startServer(o = {}) {
	const dir = o.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'margin-e2e-'));
	const token = 'e2e' + Math.random().toString(36).slice(2);
	const env = {
		...process.env, MARGIN_DATA_DIR: path.join(dir, 'data'), MARGIN_STATE_DIR: path.join(dir, 'state'), MARGIN_CACHE_DIR: path.join(dir, 'cache'), MARGIN_CONFIG_DIR: path.join(dir, 'config'),
		MARGIN_TOKEN: token, MARGIN_PORT: '0', MOCK_CLAUDE_LOG: path.join(dir, 'mock.log'),
		// the plan meter Claude Code caches; a test never reads the reader's own
		MARGIN_CLAUDE_JSON: path.join(dir, 'claude.json'), ...o.env,
	};
	if (!o.live) env.MARGIN_CLAUDE_CMD = `node ${path.join(ROOT, 'test/mock-claude.js')}`;
	// MARGIN_E2E_DISK=1 serves web/ from disk (no rebuild between edits); the default tests the files embedded in the binary.
	if (process.env.MARGIN_E2E_DISK) env.MARGIN_WEB_DIR = path.join(ROOT, 'web'); else delete env.MARGIN_WEB_DIR;
	const bin = process.env.MARGIN_BIN || path.join(ROOT, 'target/release/margin');
	if (!fs.existsSync(bin)) throw new Error(`${bin} is missing. Run: cargo build --release`);
	const proc = spawn(bin, ['serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
	let log = '';
	proc.stdout.on('data', d => { log += d; }); proc.stderr.on('data', d => { log += d; });
	const port = await new Promise((resolve, reject) => {
		const t = setTimeout(() => reject(new Error('server did not start:\n' + log)), 10e3);
		const check = () => { const m = /listening on 127\.0\.0\.1:(\d+)/.exec(log); if (m) { clearTimeout(t); resolve(+m[1]); } };
		proc.stdout.on('data', check); proc.on('exit', c => reject(new Error(`server exited (${c}):\n${log}`)));
	});
	const base = `http://127.0.0.1:${port}`;
	return {
		port, token, dir, base, proc,
		url: (p = '/') => base + p + (p.includes('?') ? '&' : '?') + 't=' + token,
		docUrl: file => `${base}/?t=${token}&doc=${encodeURIComponent(file)}`,
		api: (p, init = {}) => fetch(base + p, { ...init, headers: { 'x-margin-token': token, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers } }),
		log: () => log,
		mockLog: () => { try { return fs.readFileSync(env.MOCK_CLAUDE_LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } },
		stop: async () => { proc.kill('SIGTERM'); await new Promise(r => proc.once('exit', r)); if (!o.dir && !o.keep) fs.rmSync(dir, { recursive: true, force: true }); },
	};
}

/**
 * startMistral() - a local stand-in for the speech API, so tests need no key and cost nothing.
 * @o: {audio: Buffer returned as synthesised speech, heard: text returned for every recording,
 *      delay: ms before each reply}
 *
 * Return: {url, calls: [{path, auth, body|fields}], stop()}.
 */
export async function startMistral(o = {}) {
	const http = await import('node:http');
	const calls = [];
	const srv = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', c => chunks.push(c));
		req.on('end', async () => {
			const raw = Buffer.concat(chunks);
			const call = { path: req.url, method: req.method, auth: req.headers.authorization || '', type: req.headers['content-type'] || '', bytes: raw.length, t: Date.now() };
			if (call.type.startsWith('application/json')) call.body = JSON.parse(raw.toString('utf8'));
			if (call.type.startsWith('multipart/form-data')) {
				const text = raw.toString('latin1');
				call.fields = Object.fromEntries([...text.matchAll(/name="(\w+)"\r\n\r\n([^\r]*)\r\n/g)].map(m => [m[1], m[2]]));
				const f = /name="file"; filename="([^"]+)"\r\nContent-Type: ([^\r]+)\r\n\r\n/.exec(text);
				if (f) { call.file = { name: f[1], type: f[2], bytes: raw.length - (f.index + f[0].length) - (call.type.split('boundary=')[1].length + 8) }; }
			}
			calls.push(call);
			if (o.delay) await sleep(o.delay);
			const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
			if (!/^Bearer .{8,}/.test(call.auth)) return send(401, { message: 'Unauthorized' });
			if (req.url === '/v1/audio/voices') return send(200, { items: [{ id: 'voice-1', name: 'Jane - Calm' }, { id: 'voice-2', name: 'Paul - Neutral' }], total: 2 });
			if (req.url === '/v1/audio/speech') return send(200, { audio_data: (o.audio || Buffer.alloc(0)).toString('base64') });
			if (req.url === '/v1/audio/transcriptions') return send(200, { text: o.heard ?? 'why is that' });
			send(404, { message: 'no such route' });
		});
	});
	await new Promise(r => srv.listen(0, '127.0.0.1', r));
	return { url: `http://127.0.0.1:${srv.address().port}/v1`, calls, stop: () => new Promise(r => { srv.closeAllConnections?.(); srv.close(r); }) };
}

/**
 * startBrowser() - launch a headless browser.
 * @o: {video: .y4m or .mjpeg file for the fake camera, audio: .wav file for the fake
 *      microphone, width, height, headful}
 *
 * Every page of it reports "no preference" for reduced motion, as a reader's desktop does unless it is set
 * otherwise: the smooth scroll and the pointer's flight are what a reader sees, so they are what the tests
 * exercise. A test of the calm paths asks for "reduce" itself (page.emulateMediaFeatures). The value is set
 * per page (motion()): the switch for the whole browser, --force-prefers-reduced-motion=0, made every page
 * report "reduce" in this browser.
 */
export async function startBrowser(o = {}) {
	const exe = browserPath();
	if (!exe) throw new Error('No Chromium-based browser found. Set MARGIN_BROWSER.');
	const args = ['--no-first-run', '--disable-extensions', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--disable-features=Translate,BraveRewards', `--window-size=${o.width || 1280},${o.height || 800}`];
	if (o.video) args.push('--use-file-for-fake-video-capture=' + o.video);
	if (o.audio) args.push('--use-file-for-fake-audio-capture=' + o.audio);
	if (o.args) args.push(...o.args);
	// The browser downloads updates of its parts soon after it starts and can leave the pieces in the temporary
	// directory. Where that is in memory, a day of test runs filled 1.9 GB and the graphics process died for want of
	// memory. The updater is off, and each browser has a temporary directory of its own that goes when it closes.
	args.push('--disable-component-update');
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-browser-'));
	const browser = await puppeteer.launch({ executablePath: exe, headless: o.headful ? false : 'new', args, env: { ...process.env, TMPDIR: tmp }, defaultViewport: { width: o.width || 1280, height: o.height || 800 } });
	browser.process()?.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
	const newPage = browser.newPage.bind(browser);
	browser.newPage = async (...a) => motion(await newPage(...a));
	return browser;
}

/**
 * motion() - make @page report "no preference" for reduced motion unless a test says otherwise.
 *
 * emulateMediaFeatures() replaces the whole list each time it is called. So that a test which sets only the
 * colour scheme does not fall back to what the machine of the day reports, the default is added to every call
 * that does not name the feature.
 * Return: the page.
 */
async function motion(page) {
	const emulate = page.emulateMediaFeatures.bind(page);
	page.emulateMediaFeatures = (features = []) => emulate(features.some(f => f.name === 'prefers-reduced-motion') ? features : [...features, { name: 'prefers-reduced-motion', value: 'no-preference' }]);
	await page.emulateMediaFeatures([]);
	return page;
}

/**
 * Reader - a page with the reader open, plus the gestures a person makes.
 */
export class Reader {
	constructor(page, server) { this.page = page; this.server = server; this.errors = []; this.console = []; this.blocked = []; }

	static async open(browser, server, file, o = {}) {
		const page = await browser.newPage();
		const r = new Reader(page, server);
		page.on('pageerror', e => r.errors.push(String(e)));
		page.on('console', m => { const t = m.text(); if (/Content Security Policy directive 'script-src 'none''/.test(t)) { r.blocked.push(t); return; }      // the document's own scripts, refused as intended
			if (m.type() === 'error' && !/favicon|Failed to load resource: the server responded with a status of 404|^INFO: /.test(t)) r.errors.push('console: ' + t); r.console.push(t); });
		await page.goto((file ? server.docUrl(file) : server.url('/')) + (o.query || ''), { waitUntil: 'domcontentloaded' });
		await page.waitForFunction('document.documentElement.dataset.ready === "1"', { timeout: o.timeout || 20e3 });
		return r;
	}

	/** frame() - the document inside the iframe. */
	frame() { return this.page.frames().find(f => f.url().includes('/docfile/')); }
	ev(fn, ...args) { return this.page.evaluate(fn, ...args); }
	doc(fn, ...args) { return this.frame().evaluate(fn, ...args); }

	/** rect() - a block's box in page coordinates (iframe offset included). @sel: CSS selector inside the document. */
	async rect(sel, nth = 0) {
		const off = await this.ev(() => { const r = document.getElementById('doc').getBoundingClientRect(); return { x: r.left, y: r.top }; });
		const r = await this.doc((s, n) => { const el = document.querySelectorAll(s)[n]; if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height, id: el.dataset.mg || el.dataset.edit || null }; }, sel, nth);
		return r && { ...r, x: r.x + off.x, y: r.y + off.y };
	}

	/** click() - move the mouse to an element of the document and click it, as a person would. */
	async click(sel, nth = 0, o = {}) {
		await this.settle();
		await this.doc((s, n) => document.querySelectorAll(s)[n]?.scrollIntoView({ block: 'center' }), sel, nth);
		await this.settle();
		const r = await this.rect(sel, nth);
		if (!r) throw new Error('no element ' + sel + ' #' + nth);
		const x = r.x + (o.dx ?? Math.min(r.w / 2, 60)), y = r.y + (o.dy ?? Math.min(r.h / 2, 12));
		await this.page.mouse.move(x - 40, y - 30, { steps: 3 });
		await this.page.mouse.move(x, y, { steps: 5 });
		await this.page.mouse.click(x, y);
		return r;
	}

	/** settle() - wait until the document has stopped scrolling, as a person does before clicking. */
	async settle() {
		let last = -1, still = 0;
		for (let i = 0; i < 80 && still < 3; i++) { const y = await this.doc(() => window.scrollY); still = y === last ? still + 1 : 0; last = y; await sleep(30); }
	}

	turnsDone() { return this.ev(() => window.__margin.turnsDone || 0); }

	/** ask() - type a question into the ask box and press Enter; wait for the turn to end. */
	async ask(question, o = {}) {
		const before = await this.turnsDone();
		await this.page.keyboard.press('/');
		await this.page.waitForFunction('document.activeElement && document.activeElement.id === "ask-input"');
		await this.page.keyboard.type(question, { delay: o.delay ?? 2 });
		await this.page.keyboard.press('Enter');
		if (o.wait === false) return;
		await this.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: o.timeout || 30e3 }, before);
		await this.ev(() => document.getElementById('ask-input').blur());
		await sleep(80);
	}

	edits() { return this.doc(() => [...document.querySelectorAll('[data-edit]')].map(el => ({ id: el.dataset.edit, cls: el.className, text: (el.querySelector(':scope > .mg-body') || el).textContent.replace(/✕/g, '').trim().slice(0, 200), shown: el.getClientRects().length > 0, prev: el.previousElementSibling?.dataset.mg || null }))); }
	shot(name) { return this.page.screenshot({ path: path.join(OUT, name + '.png') }); }
}
