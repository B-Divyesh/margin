/**
 * launch.test.js - the `margin` command as a person or a file manager runs it.
 *
 * The browser is replaced by a script that records how it was called; the address it was given
 * is then opened in the test browser. Hyprland is replaced by a socket that replays a recorded
 * reply (test/lib/hypr.js). No window appears on the desktop and the real compositor is not asked.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startBrowser, FIXTURES, ROOT, sleep } from './harness.js';
import { startHypr } from '../lib/hypr.js';

const BIN = process.env.MARGIN_BIN || path.join(ROOT, 'target/release/margin');
const QUIET = ['--class=margin', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-default-apps', '--disable-background-networking', '--disable-component-update', '--password-store=basic',
	'--disable-features=Translate,MediaRouter,OptimizationHints,SpareRendererForSitePerProcess'];
const NEVER = ['--use-fake-ui-for-media-stream', '--auto-accept-camera-and-microphone-capture', '--remote-debugging', '--no-sandbox', '--disable-web-security', '--disable-gpu', '--incognito', '--kiosk', '--enable-automation'];
const SAMPLE = path.join(FIXTURES, 'sample.html'), PRD = path.join(FIXTURES, 'prd.md'), LESSON = path.join(FIXTURES, 'lesson.md');
let dir, env, browser, hypr, fake, wayland;
const run = (args, o = {}) => spawnSync(BIN, args, { env, encoding: 'utf8', timeout: 15e3, ...o });
/** calls() - the argument list of every start of the stand-in browser, in order. */
const calls = () => { try { return fs.readFileSync(path.join(dir, 'browser.log'), 'utf8').split('----\n').filter(Boolean).map(c => c.trim().split('\n')); } catch { return []; } };
const appUrl = call => call.find(a => a.startsWith('--app=')).slice(6);
const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state/server.json'), 'utf8'));
const config = extra => fs.writeFileSync(path.join(dir, 'config/config.json'), JSON.stringify({ browser: `${fake} --flag-from-config`, ...extra }));
const prefs = () => JSON.parse(fs.readFileSync(path.join(dir, 'data/browser/Default/Preferences'), 'utf8'));
const pagesLine = () => /^pages: +(\d+) connected$/m.exec(run(['status']).stdout)?.[1];
async function until(fn, ms = 3000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return Date.now() - t0; await sleep(40); } return -1; }
/**
 * started() - the calls of the stand-in browser once it has been started @n times in all.
 * The launcher starts it detached and returns; its log is written a moment later, on a busy machine a long
 * moment. So the count is waited for, and a start too many is given 150 ms to show itself.
 */
async function started(n) { await until(() => calls().length >= n, 5000); await sleep(150); return calls(); }
/** show() - open an address in the test browser, as the window the launcher asked for would. */
async function show(url) {
	const page = await browser.newPage();
	await page.goto(url, { waitUntil: 'domcontentloaded' });
	await page.waitForFunction('document.documentElement.dataset.ready === "1"', { timeout: 20e3 });
	return page;
}

before(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-launch-'));
	fs.mkdirSync(path.join(dir, 'config')); fs.mkdirSync(path.join(dir, 'bin')); fs.mkdirSync(path.join(dir, 'empty-rt'));
	fake = path.join(dir, 'bin/brave');                  // named as the browser it stands for: the window class starts with the browser's name
	fs.writeFileSync(fake, `#!/bin/sh\n{ for a in "$@"; do printf '%s\\n' "$a"; done; echo ----; } >> ${path.join(dir, 'browser.log')}\n`, { mode: 0o755 });
	config();
	hypr = await startHypr(path.join(dir, 'rt'));
	env = { ...process.env, MARGIN_DATA_DIR: path.join(dir, 'data'), MARGIN_STATE_DIR: path.join(dir, 'state'), MARGIN_CACHE_DIR: path.join(dir, 'cache'), MARGIN_CONFIG_DIR: path.join(dir, 'config'), MARGIN_PORT: '0',
		MARGIN_CLAUDE_CMD: `node ${path.join(ROOT, 'test/mock-claude.js')}`, XDG_RUNTIME_DIR: hypr.rt, HYPRLAND_INSTANCE_SIGNATURE: 'gone_since_the_compositor_restarted' };
	if (process.env.MARGIN_E2E_DISK) env.MARGIN_WEB_DIR = path.join(ROOT, 'web'); else delete env.MARGIN_WEB_DIR;
	delete env.MARGIN_TOKEN; delete env.MARGIN_NO_BROWSER; delete env.MARGIN_OPENER; delete env.MARGIN_ENGINE; delete env.MARGIN_NATIVE;
	browser = await startBrowser({});
});
after(async () => { await browser?.close(); run(['stop']); await hypr?.stop(); await sleep(200); fs.rmSync(dir, { recursive: true, force: true }); });

let first;                                               // the page of the first window, kept open for the next test

test('margin FILE starts the server in the background and opens a window of its own on the document', async () => {
	assert.match(run(['status']).stdout, /^not running\n/);
	const t0 = Date.now();
	const r = run([SAMPLE]);
	const ms = Date.now() - t0;
	assert.equal(r.status, 0, r.stderr);
	console.log(`launcher returned in ${ms} ms`);
	assert.ok(ms < 3000, `the command returns at once (${ms} ms)`);
	const c = await started(1);
	assert.equal(c.length, 1, 'the browser was started once');
	const m = /^http:\/\/127\.0\.0\.1:(\d+)\/margin\?t=([0-9a-f]{32,})&doc=(\S+)$/.exec(appUrl(c[0]));
	assert.ok(m, `a chromeless window on the local address, at the path that names the window: ${appUrl(c[0]).replace(/t=[0-9a-f]+/, 't=…')}`);
	assert.deepEqual(c[0], ['--flag-from-config', `--user-data-dir=${path.join(dir, 'data/browser')}`, `--app=${m[0]}`, ...QUIET], 'a browser instance of its own: own profile, quiet, one list of disabled features');
	for (const flag of NEVER) assert.ok(!c[0].some(a => a.startsWith(flag)), `${flag} is never passed`);
	assert.equal(decodeURIComponent(m[3]), SAMPLE);
	assert.equal(+m[1], state().port);
	// before the browser started, camera and microphone were allowed for this server's address and no other
	const origin = `http://127.0.0.1:${m[1]},*`;
	assert.deepEqual(prefs().profile.content_settings.exceptions, { media_stream_camera: { [origin]: { setting: 1 } }, media_stream_mic: { [origin]: { setting: 1 } } });
	// the address the browser was given shows the document
	first = await show(m[0]);
	assert.equal(await first.evaluate(() => window.__margin.doc.name), 'sample.html');
	const at = new URL(first.url());
	assert.equal(at.pathname, '/', 'the page lives at /; /margin only names the window');
	assert.ok(!at.search.includes('t='), 'the token is taken out of the address bar');
	const st = run(['status']).stdout;
	assert.match(st, new RegExp(`^running on 127\\.0\\.0\\.1:${m[1]}\n`));
	assert.match(st, /^pages: +1 connected$/m);
	assert.match(st, new RegExp(`^profile: +own, ${path.join(dir, 'data/browser')}, not in use$`, 'm'));
});

test('a document that is already open gets no second window, and the launcher says where it is', async () => {
	const n = calls().length;
	let r = run([SAMPLE]);
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout, `${SAMPLE}: already open on workspace 3\n`, 'the workspace comes from the compositor; the focus is not moved');
	assert.equal((await started(n)).length, n, 'no second window');
	assert.ok(hypr.requests().every(q => q === 'j/clients' || q === 'j/monitors'), `only read-only questions go to the compositor: ${hypr.requests()}`);
	// without a compositor to ask, the answer is shorter
	r = run([SAMPLE], { env: { ...env, XDG_RUNTIME_DIR: path.join(dir, 'empty-rt') } });
	assert.equal(r.stdout, `${SAMPLE}: already open\n`);
	// another document opens beside it; the open one still gets no window
	r = run([SAMPLE, PRD]);
	assert.equal((await started(n + 1)).length, n + 1);
	assert.equal(decodeURIComponent(/&doc=(\S+)/.exec(appUrl(calls()[n]))[1]), PRD);
	// the window closes: the server knows at once, and the same command opens the document again
	await first.close();
	const ms = await until(() => pagesLine() === '0', 2000);
	assert.ok(ms >= 0, 'the server noticed that the page closed');
	console.log(`the server knew ${ms} ms after the window closed (the heartbeat is 20 s)`);
	r = run([SAMPLE]);
	assert.equal(r.stdout, '');
	assert.equal((await started(n + 2)).length, n + 2, 'closed, so it opens again');
});

test('the same server serves every window; relative paths work', async () => {
	const pid = state().pid, n = calls().length;
	const r = run(['fixtures/lesson.md'], { cwd: path.join(ROOT, 'test') });
	assert.equal(r.status, 0, r.stderr);
	const c = await started(n + 1);
	assert.equal(c.length, n + 1);
	assert.equal(decodeURIComponent(/&doc=(\S+)/.exec(appUrl(c[n]))[1]), LESSON, 'the path was made absolute');
	assert.equal(state().pid, pid, 'no second server');
	assert.equal(prefs().profile.content_settings.exceptions.media_stream_camera[`http://127.0.0.1:${state().port},*`].setting, 1);
});

test('several files open one window each; what cannot be opened is said, and the rest still opens', async () => {
	const n = calls().length;
	let r = run([SAMPLE, 'https://example.org/page.html', PRD, '/nonexistent/file.md', SAMPLE]);
	assert.equal(r.status, 1, 'something could not be opened');
	assert.match(r.stderr, /^margin: https:\/\/example\.org\/page\.html: Margin opens local files\. Save the page first, then: margin FILE$/m);
	assert.match(r.stderr, /^margin: \/nonexistent\/file\.md: No such file or directory/m);
	let c = (await started(n + 2)).slice(n);
	assert.deepEqual(c.map(a => decodeURIComponent(/&doc=(\S+)/.exec(appUrl(a))[1])), [SAMPLE, PRD], 'one window per document, in order; a name given twice opens once');
	// a name that starts with a dash needs "--"
	const odd = path.join(dir, '-notes.md');
	fs.writeFileSync(odd, '# Dash\n\nA file whose name starts with a dash.\n');
	r = run(['-notes.md'], { cwd: dir });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /^margin: unknown option -notes\.md/);
	r = run(['--', '-notes.md'], { cwd: dir });
	assert.equal(r.status, 0, r.stderr);
	c = (await started(n + 3)).slice(n);
	assert.equal(c.length, 3);
	assert.equal(decodeURIComponent(/&doc=(\S+)/.exec(appUrl(c[2]))[1]), fs.realpathSync(odd));
});

test('with no file the window opens on the start page; a missing file is an error and opens nothing', async () => {
	const n = calls().length;
	assert.equal(run([]).status, 0);
	assert.match(appUrl((await started(n + 1))[n]), /^http:\/\/127\.0\.0\.1:\d+\/margin\?t=[0-9a-f]+$/);
	const r = run(['/nonexistent/file.md']);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /^margin: \/nonexistent\/file\.md: /);
	assert.equal((await started(n + 1)).length, n + 1, 'no window for a file that does not exist');
	// the start page holds a connection too, so a window on it counts as open
	const page = await show(appUrl(calls()[n]));
	assert.equal(await page.evaluate(() => document.getElementById('welcome').hidden), false);
	assert.equal(pagesLine(), '1');
	await page.close();
	assert.ok(await until(() => pagesLine() === '0', 2000) >= 0);
});

test('a sixth window is refused: with six pages open a browser has no connection left for any of them', async () => {
	const { port, token } = state();
	const held = [];
	for (let i = 0; i < 5; i++) {                           // five pages, each holding its event stream
		const ac = new AbortController();
		const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { 'x-margin-token': token }, signal: ac.signal });
		assert.equal(res.status, 200);
		held.push({ ac, res });                            // the reply is kept too: one that nothing refers to is collected, and that closes its stream
	}
	assert.ok(await until(() => pagesLine() === '5', 2000) >= 0, 'five pages are counted');      // a stream is counted just after its headers are sent
	const n = calls().length;
	const r = run([PRD]);
	assert.equal(r.status, 1);
	assert.match(r.stderr, new RegExp(`^margin: ${PRD}: not opened\\. 5 Margin windows are open, the most one browser can serve; close one first\\.$`, 'm'));
	assert.equal((await started(n)).length, n, 'no window was opened');
	held.pop().ac.abort();
	assert.ok(await until(() => pagesLine() === '4', 2000) >= 0);
	assert.equal(run([PRD]).status, 0, 'with one closed there is room again');
	assert.equal((await started(n + 1)).length, n + 1);
	for (const h of held) h.ac.abort();
	assert.ok(await until(() => pagesLine() === '0', 2000) >= 0);
});

test('window.profile "shared": the window opens in the reader\'s own browser and nothing of that browser is changed', async () => {
	const n = calls().length;
	const before = fs.readFileSync(path.join(dir, 'data/browser/Default/Preferences'), 'utf8');
	config({ window: { profile: 'shared' } });
	const r = run([SAMPLE]);
	assert.equal(r.status, 0, r.stderr);
	const c = (await started(n + 1))[n];
	assert.deepEqual(c, ['--flag-from-config', `--app=${appUrl(c)}`], 'only --app: no class (it would relabel ordinary browser windows), no switch that changes the whole browser');
	assert.match(appUrl(c), /\/margin\?t=[0-9a-f]+&doc=/, 'the same address, so the same window class');
	assert.match(run(['status']).stdout, /^profile: +shared with your browser$/m);
	assert.equal(fs.readFileSync(path.join(dir, 'data/browser/Default/Preferences'), 'utf8'), before);
	config();
});

test('window.grantMedia false: a grant written earlier is taken out again', async () => {
	config({ window: { grantMedia: false } });
	assert.equal(run([SAMPLE]).status, 0);
	assert.deepEqual(prefs().profile.content_settings.exceptions, { media_stream_camera: {}, media_stream_mic: {} });
	config();
	assert.equal(run([SAMPLE]).status, 0);
	assert.equal(Object.keys(prefs().profile.content_settings.exceptions.media_stream_mic).length, 1, 'and written again when the setting returns');
});

test('a server left running by an earlier version still gets a window that works, and the launcher says how to replace it', async () => {
	// stands for that server: it answers the ping, and knows neither the list of pages nor the address /margin
	const asked = [];
	const old = http.createServer((q, res) => {
		asked.push(q.url);
		const ok = q.url === '/api/ping', body = ok ? '{"ok":true,"pid":1,"version":"0.1.0"}' : '{"error":"not found"}';
		res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json', 'Content-Length': body.length }); res.end(body);
	});
	await new Promise(done => old.listen(0, '127.0.0.1', done));
	const d = path.join(dir, 'earlier'), port = old.address().port, token = 'feedc0de'.repeat(6);
	let e;
	try {
		fs.mkdirSync(path.join(d, 'state'), { recursive: true });
		fs.writeFileSync(path.join(d, 'state/server.json'), JSON.stringify({ pid: 4194305, port, token, version: '0.1.0' }));      // a process number no process has
		e = { ...env, MARGIN_STATE_DIR: path.join(d, 'state'), MARGIN_DATA_DIR: path.join(d, 'data') };
		// not spawnSync: this process is the server the launcher talks to
		const margin = args => new Promise(done => { const c = spawn(BIN, args, { env: e }); let out = '', err = ''; c.stdout.on('data', x => { out += x; }); c.stderr.on('data', x => { err += x; }); c.on('exit', status => done({ status, out, err })); });
		const n = calls().length;
		const r = await margin([SAMPLE]);
		assert.equal(r.status, 0, r.err);
		assert.match(r.err, /^margin: the running server is an earlier version; its window opens as before\. `margin stop` ends it, and the next `margin FILE` starts the current one\.$/m);
		const url = new URL(appUrl((await started(n + 1))[n]));
		assert.deepEqual([url.port, url.pathname, url.searchParams.get('t'), url.searchParams.get('doc')], [String(port), '/', token, SAMPLE], 'the address that server answers: at /margin it would show "not found"');
		assert.ok(asked.includes('/api/pages'), 'the launcher asked for what only the current server has');
		assert.match((await margin(['status'])).out, /^pages: +not known: the server is an earlier version; `margin stop`, then open again$/m);
	} finally {
		old.closeAllConnections?.(); old.close();
		if (e) spawnSync(BIN, ['stop'], { env: e });       // had the launcher not taken the stand-in for a server, it would have started one
	}
});

test('margin status names the window class and lists Margin\'s windows as the compositor sees them', async () => {
	const st = run(['status']).stdout;
	assert.match(st, /^class: +brave-127\.0\.0\.1__margin-Default \(expected on Wayland\)$/m);
	assert.equal(run(['--wm-class']).stdout, 'brave-127.0.0.1__margin-Default\n');
	assert.match('brave-127.0.0.1__margin-Default', /^.+-127\.0\.0\.1__margin-.+$/, 'the window rule in the README matches it');
	const windows = st.split('\n').filter(l => l.startsWith('window:'));
	assert.deepEqual(windows, [
		'window:   brave-127.0.0.1__margin-Default  1900x1020  workspace 3  "Sample: a small network · Margin"',
		'window:   brave-127.0.0.1__-Default  1900x1020  workspace 4  "Margin"  (class differs from the expected one)',
	], 'class, size and workspace of each Margin window; a window started by an older launcher is told apart; other programs are not listed');
	assert.ok(hypr.requests().length > 0 && hypr.requests().every(q => q === 'j/clients' || q === 'j/monitors'), 'the instance with a live lock file was asked, read-only');
	// no Hyprland: the same lines without the windows, and no error
	const plain = run(['status'], { env: { ...env, XDG_RUNTIME_DIR: path.join(dir, 'empty-rt') } });
	assert.equal(plain.status, 0);
	assert.equal(plain.stderr, '');
	assert.ok(!/window/.test(plain.stdout.replace(/^class:.*$/m, '')), plain.stdout);
	// no window open: said in one line
	hypr.setClients([]);
	assert.match(run(['status']).stdout, /^windows: +none \(Hyprland\)$/m);
});

test('margin status | head -1: a reader of the output who leaves early gets the first line, and the launcher does not fail', async () => {
	// The shell writes the launcher's exit status to the error stream; the launcher itself must write nothing there.
	const piped = to => spawnSync('sh', ['-c', `{ "$0" status; echo "exit $?" >&2; } | ${to}`, BIN], { env, encoding: 'utf8', timeout: 15e3 });
	const whole = run(['status']).stdout.split('\n');
	assert.ok(whole.length > 4, 'more lines than the one that is read');
	for (let i = 0; i < 3; i++) {                        // which side is faster varies; no order may fail
		const first = piped('head -1');
		assert.equal(first.stdout, whole[0] + '\n', 'the first line arrived');
		assert.equal(first.stderr, 'exit 0\n', 'no "failed printing to stdout", no other complaint, status 0');
		// nobody reads at all: the pipe is closed before the first line is written
		const none = piped('true');
		assert.deepEqual([none.stdout, none.stderr], ['', 'exit 0\n']);
	}
	// the other commands that print: the same
	for (const args of ['--help', '--version', '--wm-class']) {
		const r = spawnSync('sh', ['-c', `{ "$0" ${args}; echo "exit $?" >&2; } | true`, BIN], { env, encoding: 'utf8', timeout: 15e3 });
		assert.equal(r.stderr, 'exit 0\n', args);
	}
	// read to the end, the output is what it was
	assert.equal(spawnSync('sh', ['-c', '"$0" status | cat', BIN], { env, encoding: 'utf8', timeout: 15e3 }).stdout, whole.join('\n'));
});

/** sandbox() - a home of its own for the install script, with its own stand-in browser and no compositor. */
function sandbox(name) {
	const home = path.join(dir, name), data = path.join(home, 'share'), conf = path.join(home, 'config');
	fs.mkdirSync(path.join(data, 'applications'), { recursive: true }); fs.mkdirSync(path.join(conf, 'margin'), { recursive: true });
	fs.writeFileSync(path.join(conf, 'margin/config.json'), JSON.stringify({ browser: fake }));
	const e = { ...process.env, HOME: home, XDG_DATA_HOME: data, XDG_CONFIG_HOME: conf, XDG_BIN_HOME: path.join(home, 'bin'), XDG_DATA_DIRS: path.join(home, 'none'), XDG_CONFIG_DIRS: path.join(home, 'none'), XDG_CURRENT_DESKTOP: '', XDG_RUNTIME_DIR: path.join(dir, 'empty-rt'), MARGIN_BIN: BIN };
	for (const k of ['MARGIN_DATA_DIR', 'MARGIN_STATE_DIR', 'MARGIN_CACHE_DIR', 'MARGIN_CONFIG_DIR', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) delete e[k];
	return {
		home, data, conf, e,
		sh: (...args) => spawnSync('sh', [path.join(ROOT, 'scripts/install.sh'), ...args], { env: e, encoding: 'utf8' }),
		xdg: t => spawnSync('xdg-mime', ['query', 'default', t], { env: e, encoding: 'utf8' }).stdout.trim(),
		gio: t => /: (\S+\.desktop)$/m.exec(spawnSync('gio', ['mime', t], { env: { ...e, LC_ALL: 'C' }, encoding: 'utf8' }).stdout.split('\n')[0])?.[1] || '',
		entry: () => fs.readFileSync(path.join(data, 'applications/margin.desktop'), 'utf8'),
		app: (file, types) => fs.writeFileSync(path.join(data, 'applications', file), `[Desktop Entry]\nType=Application\nName=${file}\nExec=/bin/true %f\nMimeType=${types}\n`),
	};
}
const has = (...tools) => spawnSync('sh', ['-c', tools.map(t => `command -v ${t}`).join(' && ')]).status === 0;

test('the install script adds an Open-with entry without changing what opens a file', { skip: !has('xdg-mime', 'update-desktop-database') }, async () => {
	// a home of its own: "other" is the set default for HTML; nothing opens Markdown or plain text
	const s = sandbox('home');
	s.app('other.desktop', 'text/html;');
	fs.writeFileSync(path.join(s.conf, 'mimeapps.list'), '[Default Applications]\ntext/html=other.desktop\n');
	const list = fs.readFileSync(path.join(s.conf, 'mimeapps.list'), 'utf8');

	let r = s.sh('--link');
	assert.equal(r.status, 0, r.stderr);
	assert.equal(fs.readlinkSync(path.join(s.home, 'bin/margin')), BIN);
	assert.match(s.entry(), /^MimeType=text\/html;$/m, 'HTML has a default that stays, so Margin is listed for it; types that nothing opens are left out');
	assert.match(s.entry(), new RegExp(`^Exec=${path.join(s.home, 'bin/margin')} %f$`, 'm'));
	assert.match(s.entry(), /^StartupWMClass=brave-127\.0\.0\.1__margin-Default$/m, 'the class the compositor reports, not a name no window has');
	assert.match(s.entry(), /^Keywords=markdown;html;text;document;reader;claude;$/m);
	assert.match(r.stdout, /Margin is offered for: text\/html\n/);
	assert.match(r.stdout, /not for text\/markdown: no default is set/); assert.match(r.stdout, /not for application\/xhtml\+xml: no default is set/); assert.match(r.stdout, /not for text\/plain: no default is set/);
	assert.match(r.stdout, /^window: +class brave-127\.0\.0\.1__margin-Default /m);
	assert.equal(s.xdg('text/html'), 'other.desktop', 'the set default stays');
	assert.equal(s.xdg('text/markdown'), '', 'still nothing opens Markdown');
	assert.equal(fs.readFileSync(path.join(s.conf, 'mimeapps.list'), 'utf8'), list, 'the list of defaults was not written to');

	r = s.sh('--link', '--markdown');                    // the reader accepts Margin as what opens Markdown
	assert.match(s.entry(), /^MimeType=text\/html;text\/markdown;text\/x-markdown;$/m);
	assert.equal(s.xdg('text/markdown'), 'margin.desktop');
	assert.equal(s.xdg('text/html'), 'other.desktop');

	// no default is written down, but one program is registered for HTML and so opens it: listing Margin would put
	// Margin first. The program is written down as the default, and Margin is offered beside it.
	fs.writeFileSync(path.join(s.conf, 'mimeapps.list'), '[Default Applications]\n');
	r = s.sh('--link');
	assert.match(s.entry(), /^MimeType=text\/html;$/m);
	assert.match(r.stdout, /text\/html still opens with other\.desktop: written as "text\/html=other\.desktop"/);
	assert.equal(fs.readFileSync(path.join(s.conf, 'mimeapps.list'), 'utf8'), '[Default Applications]\ntext/html=other.desktop\n');
	assert.equal(s.xdg('text/html'), 'other.desktop', 'the other application still opens HTML');

	// nothing opens anything: Margin is installed but listed for no type, and the entry stays valid
	fs.rmSync(path.join(s.data, 'applications/other.desktop'));
	r = s.sh('--link');
	assert.ok(!/MimeType/.test(s.entry()), 'no empty MimeType line');
	assert.match(r.stdout, /Margin is offered for: no file type/);
	assert.equal(s.xdg('text/html'), '', 'and Margin did not become what opens HTML');
	assert.equal(fs.readFileSync(path.join(s.conf, 'mimeapps.list'), 'utf8'), '[Default Applications]\n', 'the line of the earlier run is gone with its reason');

	r = s.sh('--remove');
	assert.equal(r.status, 0);
	assert.equal(fs.existsSync(path.join(s.home, 'bin/margin')), false); assert.equal(fs.existsSync(path.join(s.data, 'applications/margin.desktop')), false);
	assert.equal(s.xdg('text/markdown'), '');
	assert.equal(s.sh('--bogus').status, 2);
});

test('the install script offers Markdown and plain text where an editor opens them, and the editor stays the default', { skip: !has('xdg-mime', 'update-desktop-database', 'gio') }, async () => {
	// the usual desktop: a browser is the set default for HTML; an editor is registered for plain text and, through it,
	// opens Markdown (a kind of plain text) for file managers that ask GIO; no default is written down for either
	const s = sandbox('home2');
	s.app('other.desktop', 'text/html;');
	s.app('zeditor.desktop', 'text/plain;');             // sorts after margin.desktop: the first registered program would otherwise win
	fs.mkdirSync(path.join(s.data, 'mime'));
	fs.writeFileSync(path.join(s.data, 'mime/subclasses'), 'text/markdown text/plain\n');
	fs.writeFileSync(path.join(s.data, 'mime/aliases'), 'text/x-markdown text/markdown\n');
	const listFile = path.join(s.conf, 'mimeapps.list');
	fs.writeFileSync(listFile, '[Default Applications]\ntext/html=other.desktop\n\n[Added Associations]\nimage/png=viewer.desktop;\n');
	const list = fs.readFileSync(listFile, 'utf8');
	spawnSync('update-desktop-database', ['-q', path.join(s.data, 'applications')], { env: s.e });
	const defaults = () => Object.fromEntries(['text/html', 'text/markdown', 'text/x-markdown', 'text/plain'].map(t => [t, [s.gio(t), s.xdg(t)]]));
	const was = defaults();
	assert.deepEqual(was, { 'text/html': ['other.desktop', 'other.desktop'], 'text/markdown': ['zeditor.desktop', ''], 'text/x-markdown': ['zeditor.desktop', ''], 'text/plain': ['zeditor.desktop', 'zeditor.desktop'] }, 'the starting point: GIO follows the parent type, xdg-mime does not');

	let r = s.sh('--link');
	assert.equal(r.status, 0, r.stderr);
	assert.match(s.entry(), /^MimeType=text\/html;text\/markdown;text\/x-markdown;text\/plain;$/m, 'Open with lists Margin for all four');
	assert.match(r.stdout, /Margin is offered for: text\/html text\/markdown text\/x-markdown text\/plain\n/);
	const ed = ['zeditor.desktop', 'zeditor.desktop'];
	assert.deepEqual(defaults(), { 'text/html': ['other.desktop', 'other.desktop'], 'text/markdown': ed, 'text/x-markdown': ed, 'text/plain': ed }, 'double click opens what it opened before, whichever program the file manager asks');
	const pinned = fs.readFileSync(listFile, 'utf8');
	for (const t of ['text/markdown', 'text/x-markdown', 'text/plain']) {
		assert.match(pinned, new RegExp(`^${t.replace('/', '\\/')}=zeditor\\.desktop$`, 'm'));
		assert.match(r.stdout, new RegExp(`${t.replace('/', '\\/')} still opens with zeditor\\.desktop: written as "${t.replace('/', '\\/')}=zeditor\\.desktop" to ${listFile}`));
	}
	assert.match(pinned, /^\[Added Associations\]\nimage\/png=viewer\.desktop;$/m, 'the rest of the file is as it was');

	r = s.sh('--link');                                  // a second install finds its own lines and does not add them twice
	assert.equal(fs.readFileSync(listFile, 'utf8'), pinned);
	assert.deepEqual(defaults()['text/markdown'], ed);

	r = s.sh('--remove');
	assert.equal(r.status, 0, r.stderr);
	assert.equal(fs.readFileSync(listFile, 'utf8'), list, 'removing takes out exactly the lines that were written');
	assert.deepEqual(defaults(), was);

	// a list in which another group already holds the very text that is written, and which ends in blank lines:
	// removing takes the line out of the defaults group and leaves the reader's own line and the blank lines alone
	const twice = '[Added Associations]\ntext/plain=zeditor.desktop\nimage/png=viewer.desktop;\n\n[Default Applications]\ntext/html=other.desktop\n\n\n';
	fs.writeFileSync(listFile, twice);
	assert.equal(s.sh('--link').status, 0);
	assert.equal(fs.readFileSync(listFile, 'utf8'), twice.replace('[Default Applications]\n', '[Default Applications]\ntext/plain=zeditor.desktop\ntext/x-markdown=zeditor.desktop\ntext/markdown=zeditor.desktop\n'));
	assert.equal(s.sh('--remove').status, 0);
	assert.equal(fs.readFileSync(listFile, 'utf8'), twice);
	// a list without a defaults group whose last line has no line end: the group goes below that line, which stays whole
	fs.writeFileSync(listFile, '[Added Associations]\nimage/png=viewer.desktop;');
	assert.equal(s.sh('--link').status, 0);
	assert.equal(fs.readFileSync(listFile, 'utf8'), '[Added Associations]\nimage/png=viewer.desktop;\n[Default Applications]\ntext/plain=zeditor.desktop\ntext/x-markdown=zeditor.desktop\ntext/markdown=zeditor.desktop\ntext/html=other.desktop\n');
	assert.deepEqual(defaults(), { 'text/html': ['other.desktop', 'other.desktop'], 'text/markdown': ed, 'text/x-markdown': ed, 'text/plain': ed });
	assert.equal(s.sh('--remove').status, 0);
	assert.equal(fs.readFileSync(listFile, 'utf8'), '[Added Associations]\nimage/png=viewer.desktop;\n', 'the group that was added is gone with its lines');
	// no list at all: one is made, and removed again
	fs.rmSync(listFile);
	assert.equal(s.sh('--link').status, 0);
	assert.deepEqual(defaults()['text/plain'], ed);
	assert.equal(s.sh('--remove').status, 0);
	assert.equal(fs.existsSync(listFile), false);
});

test('after an update: the running server still finds the eye-tracking files, and an idle one is replaced at the next start', async () => {
	// A checkout with a build of its own, installed with --link: a rebuild replaces the file under the running server.
	const d = path.join(dir, 'update'), bin = path.join(d, 'target/release/margin'), eyes = path.join(d, 'web/vendor/mediapipe'), port = () => JSON.parse(fs.readFileSync(path.join(d, 'state/server.json'), 'utf8'));
	fs.mkdirSync(path.dirname(bin), { recursive: true }); fs.mkdirSync(eyes, { recursive: true }); fs.mkdirSync(path.join(d, 'state'));
	for (const f of ['face_landmarker.task', 'vision_bundle.mjs']) fs.writeFileSync(path.join(eyes, f), 'x');
	const rebuild = () => { fs.rmSync(bin, { force: true }); fs.copyFileSync(BIN, bin); fs.chmodSync(bin, 0o755); };
	const e = { ...env, MARGIN_STATE_DIR: path.join(d, 'state'), MARGIN_DATA_DIR: path.join(d, 'data') }; delete e.MARGIN_EYES_DIR;
	const margin = (...args) => spawnSync(bin, args, { env: e, encoding: 'utf8', timeout: 15e3 });
	const ask = async (s, p) => fetch(`http://127.0.0.1:${s.port}${p}`, { headers: { 'x-margin-token': s.token } });
	let page;
	try {
		rebuild();
		let n = calls().length;
		assert.equal(margin(SAMPLE).status, 0); await started(n + 1);
		const first = port();
		assert.equal((await (await ask(first, '/api/status')).json()).eyes, true);

		rebuild();
		assert.match(fs.readlinkSync(`/proc/${first.pid}/exe`), /\(deleted\)$/, 'the file was replaced under the server');
		assert.equal((await (await ask(first, '/api/status')).json()).eyes, true, 'the server still finds the files');
		assert.equal((await ask(first, '/vendor/mediapipe/vision_bundle.mjs')).status, 200);
		assert.match(margin('status').stdout, /^build: +the server is from another build/m);

		n = calls().length;
		assert.equal(margin(SAMPLE).status, 0);
		const url = appUrl((await started(n + 1))[n]), second = port();
		assert.notEqual(second.pid, first.pid, 'no window was open: the old server was replaced');
		assert.throws(() => process.kill(first.pid, 0), 'and is gone');
		assert.equal(new URL(url).port, String(second.port), 'the window opens on the new one');
		assert.ok(!/^build:/m.test(margin('status').stdout));

		page = await show(url);
		for (let i = 0; i < 100 && !(await (await ask(second, '/api/pages')).json()).pages.length; i++) await sleep(50);      // the window connects a moment after it loads
		assert.equal((await (await ask(second, '/api/pages')).json()).pages.length, 1, 'the window is connected');
		rebuild();
		n = calls().length;
		const r = margin(PRD);
		assert.equal(r.status, 0, r.stderr); await started(n + 1);
		assert.equal(port().pid, second.pid, 'with a window open the server is left alone');
	} finally { await page?.close(); margin('stop'); }
});

/**
 * nativeEnv() - the launcher's environment for the native engine: a stand-in Wayland socket,
 * notify-send and margin-native replaced by scripts that record their calls. @over: more.
 */
async function nativeEnv(over = {}) {
	const bin = path.join(dir, 'bin');
	fs.writeFileSync(path.join(bin, 'notify-send'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${path.join(dir, 'notify.log')}\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(bin, 'margin-native'), `#!/bin/bash\nprintf '%s\\n' "$@" >> ${path.join(dir, 'native.log')}\nprintf R >&"$MARGIN_READY_FD"\n`, { mode: 0o755 });
	const sock = path.join(hypr.rt, 'wayland-margin-test');
	if (!wayland) await new Promise(ok => { wayland = net.createServer().listen(sock, ok); });
	const e = { ...env, PATH: `${bin}:${env.PATH}`, WAYLAND_DISPLAY: 'wayland-margin-test', MARGIN_NATIVE: path.join(bin, 'margin-native'), ...over };
	for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
	return e;
}
const doc = name => { const p = path.join(dir, name); fs.writeFileSync(p, `# ${name}\n\nA document for the native engine.\n`); return p; };
const lines = f => { try { return fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean); } catch { return []; } };

test('--native FILE: margin-native opens the document, the launcher waits for its ready byte, and no browser starts', async () => {
	const n = calls().length, a = doc('native-a.md');
	const r = run(['--native', a], { env: await nativeEnv() });
	assert.equal(r.status, 0, r.stderr);
	assert.deepEqual(lines('native.log'), [a], 'margin-native was given the document');
	assert.equal((await started(n)).length, n, 'no web window');
	// MARGIN_ENGINE chooses it too; --web overrides it
	const b = doc('native-b.md');
	assert.equal(run([b], { env: await nativeEnv({ MARGIN_ENGINE: 'native' }) }).status, 0);
	assert.deepEqual(lines('native.log'), [a, b]);
	const c = doc('native-c.md');
	assert.equal(run(['--web', c], { env: await nativeEnv({ MARGIN_ENGINE: 'native' }) }).status, 0);
	assert.equal(decodeURIComponent(appUrl((await started(n + 1))[n]).split('&doc=')[1]), c, '--web: the browser window');
	assert.equal(lines('native.log').length, 2);
	assert.match(run(['x.md'], { env: await nativeEnv({ MARGIN_ENGINE: 'gpu' }) }).stderr, /MARGIN_ENGINE=gpu: expected auto, native or web/);
});

test('native fallbacks: no display, or margin-native failing before it is ready, open the web window and say why', async () => {
	let n = calls().length;
	// no display: the web window, with the reason printed; margin-native is not started
	const a = doc('fallback-a.md');
	let r = run(['--native', a], { env: await nativeEnv({ WAYLAND_DISPLAY: undefined, DISPLAY: undefined }) });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stderr, /no display to open a native window on .*; opening the web window/);
	assert.equal(decodeURIComponent(appUrl((await started(n + 1))[n]).split('&doc=')[1]), a);
	assert.ok(!lines('native.log').includes(a), 'margin-native was not started');
	n += 1;
	// MARGIN_NATIVE=/bin/false: it exits 1 before ready, and the web window opens at once
	const b = doc('fallback-b.md');
	const t0 = Date.now();
	r = run([b], { env: await nativeEnv({ MARGIN_ENGINE: 'native', MARGIN_NATIVE: '/bin/false' }) });
	assert.equal(r.status, 0, r.stderr);
	assert.ok(Date.now() - t0 < 3000, `at once (${Date.now() - t0} ms)`);
	assert.match(r.stderr, /fallback-b\.md: margin-native ended before its window was ready \(exit status: 1\); opening the web window/);
	assert.equal(decodeURIComponent(appUrl((await started(n + 1))[n]).split('&doc=')[1]), b);
	// no terminal on standard error (a pipe here): the reason went to notify-send as well
	assert.ok(lines('notify.log').some(l => l.includes('fallback-b.md: margin-native ended before its window was ready')), lines('notify.log').join('\n'));
	// auto: quietly the web window when margin-native is missing
	n += 1;
	const c = doc('fallback-c.md');
	r = run([c], { env: await nativeEnv({ MARGIN_ENGINE: 'auto', MARGIN_NATIVE: path.join(dir, 'missing') }) });
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stderr, '');
	assert.equal(decodeURIComponent(appUrl((await started(n + 1))[n]).split('&doc=')[1]), c);
	wayland?.close(); wayland = null;
});

test('margin stop ends the server and removes its record', async () => {
	const { pid } = state();
	assert.match(run(['stop']).stdout, /^stopped/);
	for (let i = 0; i < 50; i++) { try { process.kill(pid, 0); await sleep(40); } catch { break; } }
	assert.throws(() => process.kill(pid, 0), 'the server process is gone');
	assert.equal(fs.existsSync(path.join(dir, 'state/server.json')), false);
	assert.match(run(['status']).stdout, /^not running/);
	assert.match(run(['stop']).stdout, /^not running/);
});
