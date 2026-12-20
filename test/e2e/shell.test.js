/**
 * shell.test.js - Margin as an application of its own: permissions granted in advance, the
 * server's lifetime, links that leave Margin, one window of another program for Claude.
 *
 * Every browser is headless. The camera and the microphone are Chromium's fake devices. The
 * default browser, the screenshot tool and Hyprland are stand-ins that write down how they were
 * called; the real compositor is never asked and nothing is photographed.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { startServer, startBrowser, browserPath, Reader, FIXTURES, ROOT, sleep } from './harness.js';
import { startHypr } from '../lib/hypr.js';

const BIN = process.env.MARGIN_BIN || path.join(ROOT, 'target/release/margin');
const SAMPLE = path.join(FIXTURES, 'sample.html');
let dir, browser, hypr, emptyRt;
/** recorder() - a stand-in program that appends its arguments, one per line, to a log. @tail: shell lines run after that. */
function recorder(name, tail = '') {
	const file = path.join(dir, name), log = file + '.log';
	fs.writeFileSync(file, `#!/bin/sh\n{ for a in "$@"; do printf '%s\\n' "$a"; done; echo ----; } >> ${log}\n${tail}\n`, { mode: 0o755 });
	return { file, calls: () => { try { return fs.readFileSync(log, 'utf8').split('----\n').filter(Boolean).map(c => c.replace(/\n$/, '').split('\n')); } catch { return []; } } };
}
/** serverWith() - a server with its own directories and the given config.json. */
async function serverWith(name, config, env = {}, plugins = []) {
	const d = path.join(dir, name);
	fs.mkdirSync(path.join(d, 'config/plugins'), { recursive: true });
	fs.writeFileSync(path.join(d, 'config/config.json'), JSON.stringify(config));
	for (const p of plugins) fs.copyFileSync(p, path.join(d, 'config/plugins', path.basename(p)));
	const s = await startServer({ dir: d, env: { XDG_RUNTIME_DIR: emptyRt, SHELL: '/bin/sh', PS1: '$ ', ENV: '', ...env } });
	s.exited = new Promise(r => s.proc.once('exit', code => r(code)));
	s.pages = async () => (await (await s.api('/api/pages')).json()).pages;
	return s;
}
async function until(fn, ms = 3000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return Date.now() - t0; await sleep(25); } return -1; }
const post = (s, p, body, headers = {}) => s.api(p, { method: 'POST', body: JSON.stringify(body), headers });

before(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-shell-'));
	emptyRt = path.join(dir, 'empty-rt'); fs.mkdirSync(emptyRt);
	hypr = await startHypr(path.join(dir, 'rt'));
	browser = await startBrowser({});
});
after(async () => { await browser?.close(); await hypr?.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

test('camera and microphone are allowed in advance, for Margin\'s own address and no other', async () => {
	// The profile is prepared by the launcher itself, started with a stand-in browser that writes its arguments down.
	const fake = recorder('brave');
	const d = path.join(dir, 'grant');
	fs.mkdirSync(path.join(d, 'config'), { recursive: true });
	fs.writeFileSync(path.join(d, 'config/config.json'), JSON.stringify({ browser: fake.file }));
	const env = { ...process.env, MARGIN_DATA_DIR: path.join(d, 'data'), MARGIN_STATE_DIR: path.join(d, 'state'), MARGIN_CACHE_DIR: path.join(d, 'cache'), MARGIN_CONFIG_DIR: path.join(d, 'config'), MARGIN_PORT: '0',
		MARGIN_CLAUDE_CMD: `node ${path.join(ROOT, 'test/mock-claude.js')}`, XDG_RUNTIME_DIR: emptyRt };
	if (process.env.MARGIN_E2E_DISK) env.MARGIN_WEB_DIR = path.join(ROOT, 'web'); else delete env.MARGIN_WEB_DIR;
	delete env.MARGIN_TOKEN; delete env.MARGIN_NO_BROWSER;
	const r = spawnSync(BIN, [SAMPLE], { env, encoding: 'utf8', timeout: 15e3 });
	assert.equal(r.status, 0, r.stderr);
	await until(() => fake.calls().length === 1);
	const args = fake.calls()[0];
	const url = args.find(a => a.startsWith('--app=')).slice(6);
	const port = new URL(url).port;
	assert.ok(!args.some(a => /fake-ui|auto-accept/.test(a)), 'no switch that answers permission prompts for every address');
	// a second local program on another port, as the reader has several
	const other = http.createServer((q, s) => { s.writeHead(200, { 'Content-Type': 'text/html' }); s.end('<title>another local program</title>'); });
	await new Promise(done => other.listen(0, '127.0.0.1', done));
	// The real browser on that profile with the launcher's own arguments: headless, fake devices, sound muted, and no
	// --use-fake-ui-for-media-stream, so a permission is granted only if the profile says so.
	const b = await puppeteer.launch({ executablePath: browserPath(), ignoreDefaultArgs: true, pipe: true, defaultViewport: { width: 1280, height: 800 },
		args: [...args.filter(a => !a.startsWith('--app=')), '--headless=new', '--use-fake-device-for-media-stream', '--mute-audio', 'about:blank'] });
	try {
		const state = page => page.evaluate(async () => Object.fromEntries(await Promise.all(['camera', 'microphone'].map(async n => [n, (await navigator.permissions.query({ name: n })).state]))));
		const page = await b.newPage();
		// The page itself tries to play a sound before any key or click, and again after a key. It reports on the console:
		// asking the page through evaluate() would count as a click.
		const told = tag => new Promise(done => page.on('console', m => { const t = m.text(); if (t.startsWith(`margin-probe ${tag} `)) done(JSON.parse(t.slice(`margin-probe ${tag} `.length))); }));
		const untouched = told('untouched'), afterKey = told('afterKey');
		await page.evaluateOnNewDocument(() => {
			if (window.top !== window) return;
			const beep = async tag => {
				const n = 4000, buf = new ArrayBuffer(44 + n), v = new DataView(buf), w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
				w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, 'data'); v.setUint32(40, n, true);
				for (let i = 0; i < n; i++) v.setUint8(44 + i, 128 + 20 * Math.sin(i / 3));
				const o = { activated: navigator.userActivation.hasBeenActive };
				try { const a = new Audio(URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }))); await a.play(); a.pause(); o.sound = 'played'; } catch (e) { o.sound = e.name; }
				if (tag === 'afterKey') { try { await navigator.clipboard.writeText('margin'); o.copy = 'written'; } catch (e) { o.copy = e.name; } }
				console.log(`margin-probe ${tag} ${JSON.stringify(o)}`);
			};
			addEventListener('DOMContentLoaded', () => beep('untouched'));
			addEventListener('keydown', e => { if (e.key === 'F9') setTimeout(() => beep('afterKey'), 30); }, true);
		});
		await page.goto(url, { waitUntil: 'domcontentloaded' });
		const probe = { untouched: await untouched };
		await page.waitForFunction('document.documentElement.dataset.ready === "1"', { timeout: 20e3 });
		assert.equal(new URL(page.url()).origin, `http://127.0.0.1:${port}`);
		assert.deepEqual(await state(page), { camera: 'granted', microphone: 'granted' }, 'no prompt will be shown for Margin');
		const tracks = await page.evaluate(async () => { const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }); const t = s.getTracks().map(t => `${t.kind} ${t.readyState}`).sort(); s.getTracks().forEach(t => t.stop()); return t; });
		assert.deepEqual(tracks, ['audio live', 'video live'], 'camera and microphone open without a question');
		// what else would need a grant? measured here: sound and Copy work after the first key or click, and every question starts with one
		await page.bringToFront();
		await page.keyboard.press('F9');
		probe.afterKey = await afterKey;
		console.log(`sound before any key or click: ${probe.untouched.sound}; after one key: sound ${probe.afterKey.sound}, copy ${probe.afterKey.copy}`);
		assert.deepEqual(probe.untouched, { activated: false, sound: 'NotAllowedError' }, 'the browser plays no sound for a page nobody has touched');
		assert.deepEqual(probe.afterKey, { activated: true, sound: 'played', copy: 'written' }, 'neither speech nor Copy needs a grant once a key was pressed');
		// the other program on 127.0.0.1 gets nothing from Margin's grant
		const p2 = await b.newPage();
		await p2.goto(`http://127.0.0.1:${other.address().port}/`);
		assert.deepEqual(await state(p2), { camera: 'prompt', microphone: 'prompt' }, 'another port is another address: it must still ask');
		const got = await Promise.race([p2.evaluate(() => navigator.mediaDevices.getUserMedia({ video: true }).then(s => { s.getTracks().forEach(t => t.stop()); return 'a stream'; }, e => e.name)), sleep(3000).then(() => 'a prompt nobody answers')]);
		assert.notEqual(got, 'a stream');
		// the launcher sees by the browser's own lock that the profile is in use
		assert.match(spawnSync(BIN, ['status'], { env, encoding: 'utf8' }).stdout, /^profile: +own, .+, in use by browser pid \d+$/m);
	} finally { await b.close(); other.close(); }
	// the browser has run and written its own state: Margin's grant is still there, and the next start leaves the file alone
	const prefFile = path.join(d, 'data/browser/Default/Preferences');
	const ex = JSON.parse(fs.readFileSync(prefFile, 'utf8')).profile.content_settings.exceptions;
	assert.equal(ex.media_stream_camera[`http://127.0.0.1:${port},*`].setting, 1);
	assert.equal(ex.media_stream_mic[`http://127.0.0.1:${port},*`].setting, 1);
	assert.ok(Object.entries(ex.media_stream_camera).every(([k, v]) => k.includes(`:${port},`) || v.setting !== 1), 'no other address is allowed');
	const before = fs.readFileSync(prefFile, 'utf8');
	const sessions = path.join(d, 'data/browser/Default/Sessions');
	assert.ok(fs.readdirSync(sessions).length > 0, 'the browser wrote down its open windows, in the directory the launcher clears');
	assert.equal(spawnSync(BIN, [SAMPLE], { env, encoding: 'utf8', timeout: 15e3 }).status, 0);
	assert.equal(fs.readFileSync(prefFile, 'utf8'), before, 'same port: nothing is written again');
	assert.equal(fs.existsSync(sessions), false, 'the next start does not bring back the windows of the last one');
	assert.match(spawnSync(BIN, ['status'], { env, encoding: 'utf8' }).stdout, /^profile: +own, .+, not in use$/m);
	spawnSync(BIN, ['stop'], { env });
});

test('the server knows at once that a window closed, and stops when none has been open for the linger time', async () => {
	const opener = recorder('opener-env');
	const server = await serverWith('linger', { server: { lingerMinutes: 0.03 } }, { MARGIN_OPENER: `${opener.file} --from-env` });      // 1.8 s
	const r = await Reader.open(browser, server, null);
	assert.deepEqual(await server.pages(), [{ doc: null }], 'the start page counts as a page');
	// a person types the path and presses Enter
	await r.page.click('#open-path');
	await r.page.keyboard.type(SAMPLE);
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(() => window.__margin.doc?.name === 'sample.html');
	assert.ok(await until(async () => (await server.pages())[0]?.path === SAMPLE) >= 0);
	assert.equal((await server.pages()).length, 1, 'still one stream for this page');
	await r.ask('explain the sum');
	assert.equal((await r.edits()).length, 1);
	await r.page.click('#home');
	assert.ok(await until(async () => { const p = await server.pages(); return p.length === 1 && p[0].doc === null; }) >= 0, 'back on the start page: one stream, no document');
	// the opener named in the environment is used as given
	assert.equal((await post(server, '/api/external', { url: 'https://example.org/from-env' })).status, 200);
	assert.ok(await until(() => opener.calls().length === 1) >= 0);
	assert.deepEqual(opener.calls()[0], ['--from-env', 'https://example.org/from-env']);
	// the window closes
	const t0 = Date.now();
	await r.page.close();
	const seen = await until(async () => (await server.pages()).length === 0, 2000);
	assert.ok(seen >= 0 && seen < 1000, `the server saw the page go within ${seen} ms; it does not wait for the 20 s heartbeat`);
	const code = await Promise.race([server.exited, sleep(8000).then(() => 'still running')]);
	const lived = Date.now() - t0;
	assert.equal(code, 0, 'the server stopped by itself');
	assert.ok(lived >= 1700 && lived < 6000, `after the linger time, not before (${lived} ms)`);
	console.log(`page gone seen after ${seen} ms; server stopped ${lived} ms after the window closed (linger 1.8 s)`);
	assert.match(server.log(), /no page connected for \d+ s: stopping/);
	assert.equal(fs.existsSync(path.join(server.dir, 'state/server.json')), false, 'the record is gone, so the next `margin FILE` starts a server');
	// what Claude wrote is on disk: a new server shows it again
	const again = await serverWith('linger', { server: { lingerMinutes: 0 } });
	try {
		const r2 = await Reader.open(browser, again, SAMPLE);
		assert.equal((await r2.edits()).length, 1, 'the edit made before the stop is back');
		await r2.page.close();
		assert.ok(await until(async () => (await again.pages()).length === 0, 2000) >= 0);
		await sleep(2500);
		assert.equal(again.proc.exitCode, null, 'lingerMinutes 0: the server stays');
	} finally { await again.stop(); }
});

test('a terminal that runs a command keeps the server until the command ends', async () => {
	const server = await serverWith('busy', { server: { lingerMinutes: 0.03 } });
	const r = await Reader.open(browser, server, SAMPLE);
	const id = await r.ev(() => window.__margin.doc.id);
	assert.equal((await post(server, `/api/doc/${id}/term`, { cols: 80, rows: 24 })).status, 200);
	await sleep(400);                                    // the shell prints its prompt
	assert.equal((await post(server, `/api/doc/${id}/term/in`, { data: 'sleep 6\n' })).status, 200);
	// the window closes once the command runs: a child of the shell, which is a child of the server
	const runs = () => spawnSync('sh', ['-c', `for p in $(pgrep -P ${server.proc.pid}); do pgrep -P $p -x sleep; done`], { encoding: 'utf8' }).stdout.trim() !== '';
	assert.ok(await until(runs, 5000) >= 0, 'the shell started the command');
	const t0 = Date.now();
	await r.page.close();
	assert.ok(await until(async () => (await server.pages()).length === 0, 2000) >= 0);
	await sleep(3600);
	assert.equal(server.proc.exitCode, null, 'the linger time has passed twice, but a command is running in the terminal');
	const code = await Promise.race([server.exited, sleep(9000).then(() => 'still running')]);
	const lived = Date.now() - t0;
	assert.equal(code, 0);
	assert.ok(lived >= 5500, `it stopped once the command had ended (${lived} ms; the command took 6 s)`);
});

test('a web link in a document opens in the default browser, not inside Margin', async () => {
	const opener = recorder('opener');
	const server = await serverWith('links', { opener: `${opener.file} --new-tab` });
	try {
		const doc = path.join(dir, 'links.html');
		fs.writeFileSync(doc, '<!doctype html><title>Links</title><h1>Links</h1><p id="a">A page with <a href="https://example.org/a path?q=1&r=$(id)&s=`id`;x#part">an odd address</a>.</p><p>And <a href="notes.txt">a file beside it</a>.</p><p>Or <a href="//example.org/no-scheme">an address without a scheme</a>.</p>');
		fs.writeFileSync(path.join(dir, 'notes.txt'), 'Notes beside the document.\n');
		const r = await Reader.open(browser, server, doc);
		const targets = () => browser.targets().filter(t => t.type() === 'page').length;
		const n = targets();
		await r.click('a[href^="https://"]');
		assert.ok(await until(() => opener.calls().length === 1) >= 0, 'the opener was started');
		assert.deepEqual(opener.calls()[0], ['--new-tab', 'https://example.org/a%20path?q=1&r=$(id)&s=`id`;x#part'], 'the whole address is one argument; no shell reads it');
		await sleep(300);
		assert.equal(targets(), n, 'no window or tab opened in Margin\'s browser');
		assert.equal(await r.ev(() => window.__margin.doc.name), 'links.html', 'and the document stayed');
		// a middle click, which a browser answers with a new tab, takes the same way out; so does a link that names a host and no scheme
		const link = await r.rect('a[href^="https://"]');
		await r.page.mouse.click(link.x + 20, link.y + link.h / 2, { button: 'middle' });
		assert.ok(await until(() => opener.calls().length === 2) >= 0, 'the opener was started for the middle click');
		assert.equal(opener.calls()[1][1], opener.calls()[0][1]);
		await r.click('a[href^="//"]');
		assert.ok(await until(() => opener.calls().length === 3) >= 0);
		assert.deepEqual(opener.calls()[2], ['--new-tab', 'http://example.org/no-scheme']);
		await sleep(300);
		assert.equal(targets(), n, 'still no window or tab in Margin\'s browser');
		// a link to a file beside the document still opens in Margin
		await r.click('a[href="notes.txt"]');
		await r.page.waitForFunction(() => window.__margin.doc?.name === 'notes.txt', { timeout: 5000 });
		assert.equal(opener.calls().length, 3);
		// the route takes web addresses only, from Margin's own page only
		for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'mailto:someone@example.org', '--version', 'https://', '']) {
			const res = await post(server, '/api/external', { url });
			assert.equal(res.status, 400, url);
		}
		assert.equal((await fetch(server.base + '/api/external', { method: 'POST', body: '{"url":"https://example.org/"}' })).status, 401, 'no token');
		assert.equal((await post(server, '/api/external', { url: 'https://example.org/' }, { Origin: 'https://example.org' })).status, 403, 'another site cannot ask');
		await sleep(200);
		assert.equal(opener.calls().length, 3, 'none of those started the opener');
		assert.deepEqual(r.errors, []);
	} finally { await server.stop(); }
});

test('windows of other programs are listed, and the one the reader chooses is photographed for Claude', async () => {
	const png = path.join(dir, 'window.png');
	fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFklEQVQImWP8z8Dwn4EIwESMolGFNFQIAIZtAg7QF5wLAAAAAElFTkSuQmCC' + 'A'.repeat(120), 'base64'));
	const mode = path.join(dir, 'grim-mode');
	// stands for grim: writes a PNG; in mode "no-T" it cannot capture a window by identifier, as on a compositor without that protocol
	const grim = recorder('grim', `if [ "$(cat ${mode} 2>/dev/null)" = no-T ] && [ "$1" = -T ]; then echo "cannot find toplevel" >&2; exit 1; fi\ncat ${png}`);
	// the plugin shipped in share/plugins/ is the picker: a tab that lists the windows
	const server = await serverWith('windows', { screen: { command: `${grim.file} -s 1 -` } }, { XDG_RUNTIME_DIR: hypr.rt }, [path.join(ROOT, 'share/plugins/window.js')]);
	try {
		const list = await (await server.api('/api/sys/windows')).json();
		assert.deepEqual(list, { hyprland: true, windows: [
			{ class: 'firefox', title: 'Scheduling notes - Mozilla Firefox', workspace: '2', stableId: '18000011' },
			{ class: 'Alacritty', title: 'sh', workspace: '2', stableId: '18000005' },
			{ class: 'blender', title: 'Blender [untitled.blend]', workspace: '5', stableId: '1800000f' },
			{ class: 'brave-127.0.0.1__-Default', title: 'Dashboard', workspace: '6', stableId: '18000015' },
		] }, 'the window focused last comes first; Margin\'s own windows and unmapped ones are left out');
		const r = await Reader.open(browser, server, SAMPLE);
		const id = await r.ev(() => window.__margin.doc.id);
		const pictures = () => server.mockLog().filter(l => l.turn).pop().images;
		const rows = () => r.ev(() => [...document.querySelectorAll('#pane-window label')].map(l => l.textContent.trim()));
		const choose = async text => { const n = (await rows()).indexOf(text); assert.ok(n >= 0, text); await r.page.click(`#pane-window label:nth-of-type(${n + 1}) input`); };
		// the reader opens the Workspace, goes to the Window tab and picks a window
		await r.page.click('#side-toggle');
		await r.page.click('#side-tabs button[data-id="window"]');
		await r.page.waitForFunction(() => document.querySelectorAll('#pane-window label').length === 5, { timeout: 5000 });
		assert.deepEqual(await rows(), ['None', 'Scheduling notes - Mozilla Firefox (firefox, workspace 2)', 'sh (Alacritty, workspace 2)', 'Blender [untitled.blend] (blender, workspace 5)', 'Dashboard (brave-127.0.0.1__-Default, workspace 6)']);
		await r.click('p');
		await r.ask('what do you see');
		assert.equal(await pictures(), 0, 'nothing is photographed until a window is chosen');
		assert.deepEqual(grim.calls(), []);
		await choose('Scheduling notes - Mozilla Firefox (firefox, workspace 2)');
		await r.ask('what does that window show');
		assert.equal(await pictures(), 1, 'one picture went with the question');
		assert.deepEqual(grim.calls(), [['-T', '18000011', '-']], 'the program of screen.command, with the window identifier as its own argument');
		// the compositor cannot capture by identifier: the rectangle of the window, because it is on the workspace that is shown
		fs.writeFileSync(mode, 'no-T');
		await r.ask('and now');
		assert.equal(await pictures(), 1);
		assert.deepEqual(grim.calls().slice(1), [['-T', '18000011', '-'], ['-s', '1', '-g', '958,50 944x1020', '-']], 'the geometry is one argument, spaces included');
		// a window on a workspace that is not shown has no rectangle on screen: nothing is sent, and the reader is told why
		await choose('Blender [untitled.blend] (blender, workspace 5)');
		await r.ask('and the model');
		assert.equal(await pictures(), 0);
		assert.deepEqual(grim.calls().slice(3), [['-T', '1800000f', '-']], 'never the whole screen instead');
		assert.equal(await r.ev(() => document.getElementById('toast').textContent), 'No picture was sent: the window "Blender [untitled.blend]" is on a workspace that is not shown; nothing was sent');
		// the keyboard chooses too: on a row the arrow keys move the choice; the page does not take them to scroll the document
		fs.writeFileSync(mode, '');
		const top = await r.doc(() => { scrollTo(0, 200); return scrollY; });
		await choose('Blender [untitled.blend] (blender, workspace 5)');      // the chosen row again: it takes the focus
		await r.page.keyboard.press('ArrowUp');
		assert.equal(await r.ev(() => document.querySelector('#pane-window input:checked').value), '18000005', 'one row up: the terminal');
		assert.equal(await r.doc(() => scrollY), top, 'the document stayed where it was');
		await r.ask('and the terminal');
		assert.equal(await pictures(), 1);
		assert.deepEqual(grim.calls().pop(), ['-T', '18000005', '-']);
		// back to None: no picture, no capture
		await choose('None');
		const calls = grim.calls().length;
		await r.ask('just the text');
		assert.equal(await pictures(), 0);
		assert.equal(grim.calls().length, calls);
		// what a page could send besides: Margin's own window, a window that is gone, something that is not an identifier
		await r.ev(() => { window.__screenErrors = []; window.__margin.extensions.push({ onEvent: ev => { if (ev.type === 'screen_error') window.__screenErrors.push(ev.error); } }); });
		const ask = async screen => {
			const n = server.mockLog().filter(l => l.turn).length;
			assert.equal((await post(server, `/api/doc/${id}/ask`, { question: 'what does that window show', screen })).status, 200);
			assert.ok(await until(() => server.mockLog().filter(l => l.turn).length > n, 10e3) >= 0, 'the question reached Claude');
			return pictures();
		};
		assert.equal(await ask('1800000c'), 0, 'Margin does not photograph itself');
		assert.equal(await ask('18009999'), 0);
		assert.equal(await ask('-o eDP-1'), 0);
		assert.equal(grim.calls().length, calls, 'the capture program was not started for any of them');
		assert.ok(await until(async () => (await r.ev(() => window.__screenErrors.length)) === 3) >= 0);
		assert.deepEqual(await r.ev(() => window.__screenErrors), ['that window is no longer open', 'that window is no longer open', 'not a window identifier']);
		// the whole screen, as before: the command as configured (the default is now `grim -s 1 -`, logical pixels)
		assert.equal(await ask(true), 1);
		assert.deepEqual(grim.calls().pop(), ['-s', '1', '-']);
		assert.ok(hypr.requests().every(q => q === 'j/clients' || q === 'j/monitors'), 'the compositor was only asked, never told');
		// a window whose title is one long word: the row wraps inside the pane, nothing is cut off at the side
		const recorded = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'hypr-clients.json'), 'utf8')), long = 'build_log_' + 'x'.repeat(300);
		hypr.setClients([{ ...recorded[3], title: long }]);
		await r.page.click('#pane-window button');
		await r.page.waitForFunction(() => document.querySelectorAll('#pane-window label').length === 2, { timeout: 5000 });
		assert.deepEqual(await r.ev(() => { const b = document.querySelector('#pane-window > div'); return [b.scrollWidth <= b.clientWidth, document.documentElement.scrollWidth <= innerWidth]; }), [true, true]);
		// it cannot be captured (a workspace that is not shown): the message names it by the start of its title and stays inside its box
		fs.writeFileSync(mode, 'no-T');
		await r.page.click('#pane-window label:nth-of-type(2) input');
		await r.ask('and that one');
		assert.equal(await pictures(), 0);
		assert.deepEqual(await r.ev(() => { const t = document.getElementById('toast'); return [t.textContent, t.scrollWidth <= t.clientWidth]; }),
			[`No picture was sent: the window "${long.slice(0, 59)}…" is on a workspace that is not shown; nothing was sent`, true]);
		hypr.setClients(recorded);
		assert.deepEqual(r.errors, []);
	} finally { await server.stop(); }
	// without Hyprland the list is empty and says so
	const plain = await serverWith('nohypr', {});
	try { assert.deepEqual(await (await plain.api('/api/sys/windows')).json(), { hyprland: false, windows: [] }); } finally { await plain.stop(); }
});
