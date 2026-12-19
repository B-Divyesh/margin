/**
 * launch.test.js - the `margin` command as a person or a file manager runs it.
 *
 * The browser is replaced by a script that records how it was called; the address it was given
 * is then opened in the test browser. No window appears on the desktop.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startBrowser, FIXTURES, ROOT, sleep } from './harness.js';

const BIN = process.env.MARGIN_BIN || path.join(ROOT, 'target/release/margin');
let dir, env, browser;
const run = (args, o = {}) => spawnSync(BIN, args, { env, encoding: 'utf8', timeout: 15e3, ...o });
const calls = () => { try { return fs.readFileSync(path.join(dir, 'browser.log'), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state/server.json'), 'utf8'));

before(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-launch-'));
	fs.mkdirSync(path.join(dir, 'config'));
	const fake = path.join(dir, 'fake-browser.sh');
	fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${path.join(dir, 'browser.log')}\n`, { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'config/config.json'), JSON.stringify({ browser: `${fake} --flag-from-config` }));
	env = { ...process.env, MARGIN_DATA_DIR: path.join(dir, 'data'), MARGIN_STATE_DIR: path.join(dir, 'state'), MARGIN_CACHE_DIR: path.join(dir, 'cache'), MARGIN_CONFIG_DIR: path.join(dir, 'config'), MARGIN_PORT: '0', MARGIN_CLAUDE_CMD: `node ${path.join(ROOT, 'test/mock-claude.js')}` };
	delete env.MARGIN_TOKEN; delete env.MARGIN_WEB_DIR; delete env.MARGIN_NO_BROWSER;
	browser = await startBrowser({});
});
after(async () => { await browser?.close(); run(['stop']); await sleep(200); fs.rmSync(dir, { recursive: true, force: true }); });

test('margin FILE starts the server in the background and opens a window on the document', async () => {
	assert.match(run(['status']).stdout, /^not running/);
	const t0 = Date.now();
	const r = run([path.join(FIXTURES, 'sample.html')]);
	const ms = Date.now() - t0;
	assert.equal(r.status, 0, r.stderr);
	console.log(`launcher returned in ${ms} ms`);
	assert.ok(ms < 3000, `the command returns at once (${ms} ms)`);
	await sleep(150);
	const c = calls();
	assert.equal(c.length, 1, 'the browser was started once');
	const m = /^--flag-from-config --app=(http:\/\/127\.0\.0\.1:(\d+)\/\?t=([0-9a-f]{32,})&doc=(\S+)) --class=margin$/.exec(c[0]);
	assert.ok(m, `a chromeless window on the local address: ${c[0].replace(/t=[0-9a-f]+/, 't=…')}`);
	assert.equal(decodeURIComponent(m[4]), path.join(FIXTURES, 'sample.html'));
	assert.equal(+m[2], state().port);
	assert.match(run(['status']).stdout, new RegExp(`^running on 127\\.0\\.0\\.1:${m[2]}`));
	// the address the browser was given shows the document
	const page = await browser.newPage();
	await page.goto(m[1], { waitUntil: 'domcontentloaded' });
	await page.waitForFunction('document.documentElement.dataset.ready === "1"', { timeout: 20e3 });
	assert.equal(await page.evaluate(() => window.__margin.doc.name), 'sample.html');
	assert.ok(!page.url().includes('t='), 'the token is taken out of the address bar');
	await page.close();
});

test('a second document reuses the running server; relative paths work', async () => {
	const pid = state().pid;
	const r = run(['fixtures/prd.md'], { cwd: path.join(ROOT, 'test') });
	assert.equal(r.status, 0, r.stderr);
	await sleep(150);
	const c = calls();
	assert.equal(c.length, 2);
	assert.equal(decodeURIComponent(/&doc=(\S+)/.exec(c[1])[1]), path.join(FIXTURES, 'prd.md'), 'the path was made absolute');
	assert.equal(state().pid, pid, 'no second server');
});

test('with no file the window opens on the start page; a missing file is an error', async () => {
	assert.equal(run([]).status, 0);
	await sleep(150);
	assert.match(calls()[2], /--app=http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]+ --class=margin$/);
	const r = run(['/nonexistent/file.md']);
	assert.equal(r.status, 1);
	assert.match(r.stderr, /^margin: \/nonexistent\/file\.md: /);
	assert.equal(calls().length, 3, 'no window for a file that does not exist');
});

test('the install script adds an Open-with entry without changing what opens a file', { skip: spawnSync('sh', ['-c', 'command -v xdg-mime && command -v update-desktop-database']).status !== 0 }, async () => {
	// a home of its own: Brave-like "other" is the set default for HTML; Markdown has no default
	const home = path.join(dir, 'home'), data = path.join(home, 'share'), conf = path.join(home, 'config');
	fs.mkdirSync(path.join(data, 'applications'), { recursive: true }); fs.mkdirSync(conf, { recursive: true });
	fs.writeFileSync(path.join(data, 'applications/other.desktop'), '[Desktop Entry]\nType=Application\nName=Other\nExec=/bin/true %f\nMimeType=text/html;\n');
	fs.writeFileSync(path.join(conf, 'mimeapps.list'), '[Default Applications]\ntext/html=other.desktop\n');
	const e = { ...process.env, HOME: home, XDG_DATA_HOME: data, XDG_CONFIG_HOME: conf, XDG_BIN_HOME: path.join(home, 'bin'), XDG_DATA_DIRS: path.join(home, 'none'), XDG_CONFIG_DIRS: path.join(home, 'none'), XDG_CURRENT_DESKTOP: '' };
	const sh = (...args) => spawnSync('sh', [path.join(ROOT, 'scripts/install.sh'), ...args], { env: e, encoding: 'utf8' });
	const def = t => spawnSync('xdg-mime', ['query', 'default', t], { env: e, encoding: 'utf8' }).stdout.trim();
	const entry = () => fs.readFileSync(path.join(data, 'applications/margin.desktop'), 'utf8');
	const list = fs.readFileSync(path.join(conf, 'mimeapps.list'), 'utf8');

	let r = sh('--link');
	assert.equal(r.status, 0, r.stderr);
	assert.equal(fs.readlinkSync(path.join(home, 'bin/margin')), path.join(ROOT, 'target/release/margin'));
	assert.match(entry(), /^MimeType=text\/html;$/m, 'HTML has a default that stays, so Margin is listed for it; types with no default are left out');
	assert.match(entry(), new RegExp(`^Exec=${path.join(home, 'bin/margin')} %f$`, 'm'));
	assert.match(r.stdout, /Margin is offered for: text\/html\n/);
	assert.match(r.stdout, /not for text\/markdown: no default is set/); assert.match(r.stdout, /not for application\/xhtml\+xml: no default is set/);
	assert.equal(def('text/html'), 'other.desktop', 'the set default stays');
	assert.equal(def('text/markdown'), '', 'still no default for Markdown');
	assert.equal(fs.readFileSync(path.join(conf, 'mimeapps.list'), 'utf8'), list, 'the list of defaults was not written to');

	r = sh('--link', '--markdown');                      // the reader accepts Margin as what opens Markdown
	assert.match(entry(), /^MimeType=text\/html;text\/markdown;text\/x-markdown;$/m);
	assert.equal(def('text/markdown'), 'margin.desktop');
	assert.equal(def('text/html'), 'other.desktop');

	// no default set for anything: Margin is installed but listed for no type, and the entry stays valid
	fs.writeFileSync(path.join(conf, 'mimeapps.list'), '[Default Applications]\n');
	r = sh('--link');
	assert.ok(!/MimeType/.test(entry()), 'no empty MimeType line');
	assert.match(r.stdout, /Margin is offered for: no file type/);
	assert.equal(def('text/html'), 'other.desktop', 'the other application still opens HTML');

	r = sh('--remove');
	assert.equal(r.status, 0);
	assert.equal(fs.existsSync(path.join(home, 'bin/margin')), false); assert.equal(fs.existsSync(path.join(data, 'applications/margin.desktop')), false);
	assert.equal(def('text/markdown'), '');
	assert.equal(sh('--bogus').status, 2);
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
