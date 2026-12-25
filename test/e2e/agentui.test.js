/**
 * agentui.test.js - the agent layer as the reader meets it: an Expand block, the confirm line
 * (which never takes the keyboard), Deeper, a question asked while an answer is written, the
 * usage chip and the settings.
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
	assert.match(sent, /asked="expand on why \([^)]*\)"/, 'the questions before this one');
	assert.doesNotMatch(sent, /asked="[^"]*what next/, 'not the question the line goes with');
});

const confirmShown = () => r.page.waitForFunction(() => !document.getElementById('confirm-row').hidden, { timeout: 8000 });
const chord = async key => { await r.page.keyboard.down('Alt'); await r.page.keyboard.press(key); await r.page.keyboard.up('Alt'); };

test('the confirm line never takes the keyboard: a follow-up typed while it appears stays whole, and only Alt+N answers', async () => {
	await r.click(P, 4);
	// note when the line appears, and how much of the follow-up was typed by then
	await r.ev(() => {
		const row = document.getElementById('confirm-row');
		window.__seen = null;
		new MutationObserver((_, mo) => { if (!row.hidden) { window.__seen = { typed: document.getElementById('ask-input').value.length, focus: document.activeElement.id }; mo.disconnect(); } }).observe(row, { attributes: true, attributeFilter: ['hidden'] });
	});
	const n0 = server.mockLog().length;
	await r.ask('show me my key, after a pause', { wait: false });
	// The reader goes straight on with a follow-up, 45 ms a key (the review's probe). It holds y, n and Enter-free text.
	const follow = 'why does the code need the key here, and why now, by the way';
	await r.page.keyboard.press('/');
	await r.page.waitForFunction('document.activeElement?.id === "ask-input"');
	await r.page.keyboard.type(follow, { delay: 45 });
	await confirmShown();
	const seen = await r.ev(() => window.__seen);
	assert.ok(seen.typed > 0 && seen.typed < follow.length, `the line appeared while the reader typed (after ${seen.typed} of ${follow.length} characters)`);
	assert.equal(seen.focus, 'ask-input');
	console.log(`# the confirm line appeared after ${seen.typed} of ${follow.length} characters of the follow-up`);
	const now = await r.ev(() => ({ value: document.getElementById('ask-input').value, focus: document.activeElement.id, row: !document.getElementById('confirm-row').hidden, answered: 'answered' in (window.__margin.confirm || {}) }));
	assert.deepEqual(now, { value: follow, focus: 'ask-input', row: true, answered: false }, 'the whole follow-up is in the box, the keys stayed there, the line waits');
	const row = await r.ev(() => ({ text: document.getElementById('confirm-text').textContent, what: document.getElementById('confirm-what').textContent, allow: document.getElementById('confirm-allow').title }));
	assert.match(row.text, /^Allow this\? Claude reads .*id_ed25519, which holds credentials\.$/);
	assert.equal(row.what, 'Read', 'the path is said once, in the question; the tool stands beside it');
	assert.match(row.allow, /\(Alt\+Y\)$/);
	assert.ok(server.mockLog().slice(n0).some(l => l.asked === 'hook_callback'), 'Claude Code asked');
	assert.ok(!server.mockLog().slice(n0).some(l => l.tool === 'Read'), 'and is still waiting: nothing was decided');
	// Alt+N refuses; what was typed is still there, and the keys too
	await r.page.waitForFunction(() => window.__margin.confirm?.armed || document.getElementById('confirm-allow').disabled === false, { timeout: 2000 });
	const before = await r.turnsDone();
	await chord('KeyN');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 8000 }, before);
	assert.equal(await r.ev(() => document.getElementById('confirm-row').hidden), true);
	assert.match((await r.edits()).at(-1).text, /The reader refused/);
	assert.deepEqual(await r.ev(() => ({ value: document.getElementById('ask-input').value, focus: document.activeElement.id })), { value: follow, focus: 'ask-input' }, 'answering by chord leaves the box as it was');
	await r.page.keyboard.down('Control'); await r.page.keyboard.press('KeyU'); await r.page.keyboard.up('Control');          // the reader clears the box (Ctrl+U) and leaves it
	await r.page.keyboard.press('Escape');
	assert.equal(await r.ev(() => document.getElementById('ask-input').value), '');
});

test('the confirm line: Stop takes it back; an answer in its first moments is not taken; a click allows', async () => {
	// Stop while the question stands: the answer ends, and the question goes with it
	await r.click(P, 5);
	await r.ask('show me my key again', { wait: false });
	await confirmShown();
	assert.notEqual(await r.ev(() => document.activeElement.id), 'confirm-allow', 'the line does not take the keys');
	const b1 = await r.turnsDone();
	const t0 = performance.now();
	await r.page.click('#ask-stop');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 8000 }, b1);
	await r.page.waitForFunction(() => document.getElementById('confirm-row').hidden, { timeout: 2000 });
	assert.ok(performance.now() - t0 < 2000, 'gone with the turn');
	assert.equal(await r.ev(() => document.getElementById('ask-stop').hidden), true);
	assert.equal((await r.ev(() => document.getElementById('ask-status').textContent)).trim(), 'stopped');
	// plain keys pressed in the document while the line stands answer nothing; Alt+Y at once is not taken either
	await r.click(P, 5);
	await r.ask('my key once more', { wait: false });
	await confirmShown();
	assert.equal(await r.ev(() => document.activeElement.id), 'doc', 'the keys are in the document');
	await chord('KeyY');
	await r.page.waitForFunction(() => window.__margin.confirmTry > window.__margin.confirm.shownAt, { timeout: 2000 });          // the chord reached the line from the document's frame
	const early = await r.ev(() => window.__margin.confirmTry - window.__margin.confirm.shownAt);
	const b2 = await r.turnsDone();
	await sleep(50);
	const still = await r.ev(() => !document.getElementById('confirm-row').hidden);
	if (early < 590) { assert.equal(still, true, `Alt+Y ${early.toFixed(0)} ms after the line appeared is not taken`); console.log(`# Alt+Y ${early.toFixed(0)} ms after the line appeared: not taken`); }
	if (still) {
		if (early < 500) assert.equal(await r.ev(() => document.getElementById('confirm-allow').disabled), true, 'the buttons wait too');
		for (const k of ['y', 'Enter', 'n']) await r.page.keyboard.press(k);
		await sleep(700);          // armed now
		assert.equal(await r.ev(() => !document.getElementById('confirm-row').hidden), true, 'y, Enter and n answer nothing');
		assert.equal(await r.ev(() => document.getElementById('confirm-allow').disabled), false);
		await r.page.click('#confirm-allow');
	} else console.log(`# Alt+Y came ${early.toFixed(0)} ms after the line: too late to test the first moments on this machine; it allowed`);
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 8000 }, b2);
	assert.match((await r.edits()).at(-1).text, /The key was read/);
	assert.notEqual(await r.ev(() => document.activeElement.id), 'confirm-allow');
	assert.deepEqual(r.errors, []);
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

test('Stop, then a question typed at once: it is answered in a turn of its own, under its own question', async () => {
	await r.click(P, 8);
	const before = await r.turnsDone();
	const n0 = (await r.edits()).length;
	await r.ask('a slow answer', { wait: false });
	await r.frame().waitForFunction(() => document.querySelector('.mg-live')?.textContent.length > 40, { timeout: 8000 });
	await r.page.click('#ask-stop');
	await r.ask('what is a key', { wait: false });
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) >= n + 2, { timeout: 15e3 }, before);
	const turns = await r.ev(() => [...window.__margin.turns.values()].slice(-2).map(t => ({ q: t.question, ok: t.result.ok, error: t.result.error })));
	assert.deepEqual(turns, [{ q: 'a slow answer', ok: false, error: 'stopped' }, { q: 'what is a key', ok: true, error: null }]);
	const edits = (await r.edits()).slice(n0);
	assert.match(edits.at(-1).text, /Mock answer to what is a key/);
	assert.ok(!edits.some(e => /Mock answer to a slow/.test(e.text)));
	assert.equal(await r.ev(() => document.getElementById('ask-stop').hidden), true, 'nothing runs: no Stop button');
	assert.deepEqual(r.errors, []);
});

test('Stop while a Deeper question and another wait behind an answer: all three end, the answer stops growing at once', async () => {
	await r.click(P, 9);
	const before = await r.turnsDone();
	const n0 = (await r.edits()).length, n = server.mockLog().length;
	await r.ask('a slow answer', { wait: false });
	await r.frame().waitForFunction(() => document.querySelector('.mg-live')?.textContent.length > 40, { timeout: 8000 });
	await r.page.keyboard.press('/');
	await r.page.waitForFunction('document.activeElement && document.activeElement.id === "ask-input"');
	await r.page.keyboard.type('go deeper on this', { delay: 2 });
	await r.page.keyboard.down('Shift'); await r.page.keyboard.press('Enter'); await r.page.keyboard.up('Shift');          // Deeper: a turn of its own, waiting
	await r.ask('and the bias as well', { wait: false });
	await r.page.waitForFunction(() => [...window.__margin.turns.values()].filter(t => !t.result).length === 3, { timeout: 5000 });
	await r.page.click('#ask-stop');
	const t0 = performance.now();
	await r.page.waitForFunction(k => (window.__margin.turnsDone || 0) >= k + 3, { timeout: 5000 }, before);
	const ms = performance.now() - t0;
	const turns = await r.ev(() => [...window.__margin.turns.values()].slice(-3).map(t => ({ q: t.question, error: t.result.error })));
	assert.deepEqual(turns, ['a slow answer', 'go deeper on this', 'and the bias as well'].map(q => ({ q, error: 'stopped' })));
	assert.ok(ms < 1500, `all three ended ${ms.toFixed(0)} ms after Stop`);
	const edits = (await r.edits()).slice(n0);
	assert.ok(edits.every(e => (e.text.match(/arrives slowly/g) || []).length < 12), 'the slow answer was cut, not written to its end');
	assert.ok(!edits.some(e => /Mock answer to (go deeper|and the bias)/.test(e.text)), 'neither waiting question was answered');
	assert.ok(!server.mockLog().slice(n).some(l => l.turn?.includes('go deeper on this') || l.turn?.includes('and the bias as well') || l.control === 'set_model'), 'neither reached Claude');
	assert.equal(await r.ev(() => document.getElementById('ask-stop').hidden), true);
	assert.deepEqual(r.errors, []);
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
