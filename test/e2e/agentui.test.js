/**
 * agentui.test.js - the agent layer as the reader meets it: an Expand block, the confirm line,
 * Deeper, a question asked while an answer is written, the usage chip and the settings.
 *
 * Real gestures: the mouse clicks, keys are pressed one at a time. Claude is the stand-in
 * (test/mock-claude.js), which speaks the control protocol.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from './harness.js';

const SAMPLE = path.join(FIXTURES, 'sample.html');
const P = 'main p[data-mg]';
let server, browser, r;

before(async () => {
	server = await startServer();
	browser = await startBrowser();
	r = await Reader.open(browser, server, SAMPLE);
});
after(async () => { await browser?.close(); await server?.stop(); });

const expandState = () => r.doc(() => [...document.querySelectorAll('details.mg-expand')].map(d => ({ open: d.open, summary: d.querySelector('summary').textContent, bodyShown: d.querySelector('.mg-body').checkVisibility() })));

test('an Expand block is written closed after the note; opened once, it stays open', async () => {
	await r.click(P, 2);
	await r.ask('expand on why');
	const ex = await expandState();
	assert.deepEqual(ex, [{ open: false, summary: 'Expand: why √Dh', bodyShown: false }]);
	const kinds = await r.doc(() => [...document.querySelectorAll('[data-edit]')].map(e => e.matches('details') ? 'expand' : 'note'));
	assert.deepEqual(kinds, ['note', 'expand'], 'the note first, the Expand after it');
	await r.click('details.mg-expand > summary');
	assert.deepEqual((await expandState())[0], { open: true, summary: 'Expand: why √Dh', bodyShown: true });
	await sleep(300);
	await r.page.reload({ waitUntil: 'domcontentloaded' });
	await r.page.waitForFunction('document.documentElement.dataset.ready === "1"');
	assert.equal((await expandState())[0].open, true, 'remembered after a reload');
	// the next question carries what this reader opened
	await r.click(P, 3);
	await r.ask('what next');
	const sent = server.mockLog().filter(l => l.turn).at(-1).turn;
	assert.match(sent, /<reader [^\n]*opened-expands="why √Dh \(1\. Neuron\)"/);
	assert.match(sent, /asked="what next \([^)]*\); expand on why/);
});

test('an action on credentials stops at a one-key question: Esc refuses, Enter allows', async () => {
	await r.click(P, 4);
	await r.ask('show me my key', { wait: false });
	await r.page.waitForFunction(() => !document.getElementById('confirm-row').hidden, { timeout: 8000 });
	const row = await r.ev(() => ({ text: document.getElementById('confirm-text').textContent, what: document.getElementById('confirm-what').textContent, focus: document.activeElement.id }));
	assert.match(row.text, /^Allow this\? Claude reads .*id_ed25519, which holds credentials\.$/);
	assert.match(row.what, /\.ssh\/id_ed25519$/);
	assert.equal(row.focus, 'confirm-allow', 'the keys go to the question at once');
	const before = await r.turnsDone();
	await r.page.keyboard.press('Escape');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 8000 }, before);
	assert.equal(await r.ev(() => document.getElementById('confirm-row').hidden), true);
	assert.match((await r.edits()).at(-1).text, /The reader refused/);
	await r.click(P, 5);
	await r.ask('my key once more', { wait: false });
	await r.page.waitForFunction(() => !document.getElementById('confirm-row').hidden, { timeout: 8000 });
	const b2 = await r.turnsDone();
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 8000 }, b2);
	assert.match((await r.edits()).at(-1).text, /The key was read/);
});

test('Deeper asks the stronger model for one turn, in the same process', async () => {
	await r.click(P, 6);
	const before = await r.turnsDone();
	const n = server.mockLog().length;
	await r.page.click('#ask-deep');
	await r.page.waitForFunction(k => (window.__margin.turnsDone || 0) > k, { timeout: 10e3 }, before);
	const log = server.mockLog().slice(n);
	assert.deepEqual(log.filter(l => l.control === 'set_model').map(l => l.model ?? null), ['opus', null]);
	assert.match(log.find(l => l.turn).turn, /<question>Go deeper: start at the step the earlier note skipped, then a worked example with small numbers\.<\/question>/);
	assert.equal(server.mockLog().filter(l => l.argv?.includes('stream-json')).length, 1, 'one process all along');
});

test('a question typed while an answer is written goes into that answer', async () => {
	await r.click(P, 7);
	const before = await r.turnsDone();
	const n0 = (await r.edits()).length;
	await r.ask('a slow answer', { wait: false });
	await r.frame().waitForFunction(() => document.querySelector('.mg-live')?.textContent.length > 40, { timeout: 8000 });
	await r.ask('and also the keys', { wait: false });
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 15e3 }, before);
	await sleep(300);
	assert.equal(await r.turnsDone(), before + 1, 'one turn');
	const edits = await r.edits();
	assert.equal(edits.length, n0 + 2);
	assert.match(edits.at(-1).text, /Mock answer to and also the keys/);
	assert.ok(server.mockLog().some(l => l.steer?.includes('<question>and also the keys</question>')));
});

test('the usage chip shows today\'s cost; Settings keep the reader\'s level and the agent switches', async () => {
	const chip = await r.ev(() => ({ hidden: document.getElementById('usage-chip').hidden, text: document.getElementById('usage-chip').textContent, title: document.getElementById('usage-chip').title }));
	assert.equal(chip.hidden, false);
	assert.match(chip.text, /^\$\d+\.\d\d today$/);
	assert.match(chip.title, /Today: about \$0\.0\d+ in \d+ turns/);
	assert.match(chip.title, /Plan: 10 % of the seven-day window\. Background work pauses at 70 %/);
	await r.page.keyboard.press(',');
	await r.page.waitForFunction(() => document.getElementById('settings-dlg').open);
	await r.page.waitForFunction(() => /Sent with each question: <reader /.test(document.getElementById('set-reader').textContent));
	assert.equal(await r.ev(() => document.getElementById('set-confirm').checked), true);
	assert.equal(await r.ev(() => document.getElementById('set-connectors').checked), false);
	await r.page.click('#set-know');
	await r.page.keyboard.type('school maths and Python', { delay: 2 });
	await r.page.click('#set-ceiling');
	await r.page.keyboard.press('End');
	for (let i = 0; i < 3; i++) await r.page.keyboard.press('Backspace');
	await r.page.keyboard.type('50');
	await r.page.click('#set-connectors');
	await r.page.click('#set-done');
	await sleep(300);
	const st = await server.api('/api/status').then(x => x.json());
	assert.equal(st.agent.ceilingPercent, 50);
	assert.equal(st.agent.connectors, true);
	assert.equal((await server.api('/api/reader').then(x => x.json())).stated, 'school maths and Python');
	// a connectors switch appears in the ask line, per document
	await r.page.waitForFunction(() => [...document.querySelectorAll('#ask-extras .ask-x')].some(c => c.dataset.key === 'connectors'));
	assert.deepEqual(r.errors, []);
});
