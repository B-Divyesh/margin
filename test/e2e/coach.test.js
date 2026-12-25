/**
 * coach.test.js - the page side of the coach: what Claude does in the Workspace, what Margin does
 * there by itself, and when a coach turn is asked for.
 *
 * A reader's hands: real clicks and keys in a headless browser, against the stand-in for Claude
 * (test/mock-claude.js). A course is built two levels under a temporary directory: a lesson that
 * names two files, and the files. The waits of the coach are shortened in config.json
 * (coach.policy); the long ones (gaps, budgets, back-off) pass by moving the coach's own clock.
 *
 * Run: MARGIN_BIN=$PWD/target/debug/margin MARGIN_E2E_DISK=1 node --test --test-concurrency=1 test/e2e/coach.test.js
 * COACH_SHOTS=DIR writes pictures of the states.
 * MARGIN_E2E_LIVE=1 also runs the test named "live" against the real Claude Code, on the reader's
 * account; it is skipped otherwise.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, startBrowser, Reader, sleep } from './harness.js';

export const CODE = `import numpy as np

def forward(x, weights):
    acts = [x]
    for w in weights:
        acts.append(np.tanh(acts[-1] @ w))
    return acts

def backward(acts, d):
    grads = []
    for i in reversed(range(len(acts) - 1)):
        grads.append(acts[i] @ d)
    return grads
`;
const FILL = n => Array.from({ length: n }, (_, i) => `Filler paragraph ${i + 1}. The network is a stack of layers; each layer multiplies its input by a matrix and applies a function to the result, and nothing more happens in it.`).join('\n\n');
export const LESSON = `# Backpropagation by hand

## 1. The forward pass

Run \`01_mlp.py\`, then read \`02_attn.py\`. The forward pass multiplies by each weight matrix.

${FILL(14)}

## 2. The backward pass

The gradient of a weight matrix is the input transposed times the error; backward() walks the layers in reverse.

${FILL(6)}
`;
/** course() - a folder of lesson files with a document that names them, two levels under @dir (a folder directly in the temporary directory is refused as a workspace). */
export function course(dir) {
	const root = path.join(dir, 'course');
	fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
	fs.writeFileSync(path.join(root, '01_mlp.py'), CODE);
	fs.writeFileSync(path.join(root, '02_attn.py'), 'import numpy as np\n\ndef attention(q, k, v):\n    return q @ k.T @ v\n');
	fs.writeFileSync(path.join(root, 'docs/lesson.md'), LESSON);
	return { root, lesson: path.join(root, 'docs/lesson.md') };
}
/** The coach's waits for these tests: what a reader waits 15 s for, a test waits 1.2 s for. */
export const POLICY = { typingMs: 400, pauseMs: 1200, failSettleMs: 300, passageMs: 250, backMs: 2500, maxPerHour: 6, maxFailPerHour: 2 };

let server, browser, r, dir, c;
const ev = (...a) => r.ev(...a);
const ws = () => r.ev(() => { const w = window.__margin.extensions.find(e => e.workspace).workspace; return { file: w.file, text: document.querySelector('.ed-text').value, dirty: w.text !== w.saved, open: !!window.__margin.sideOpen, pane: window.__margin.pane }; });
const strip = () => r.ev(() => {
	const v = e => !!e && !e.hidden && e.getClientRects().length > 0, q = s => document.querySelector(s), h = q('.ed-hint');
	return { passage: v(q('.ed-passage')) ? q('.ed-passage').textContent : null, go: q('.ed-passage').classList.contains('go'), back: v(q('.ed-back')), busy: v(q('.ed-busy')), acts: v(q('.ed-acts')), coach: q('.ed-quiet').selectedOptions[0]?.textContent || '', state: q('.ed-coach').dataset.coach,
		hint: v(h) ? { line: h.querySelector('.ed-line').textContent, text: h.querySelector('.t').textContent, l2: h.classList.contains('l2') } : null, dot: q('.ed-gdot') ? Math.round((parseFloat(q('.ed-gdot').style.top) - 4 - 5.5) / 18) + 1 : null,
		notes: [...document.querySelectorAll('.ed-note:not([hidden]) .t')].map(e => e.textContent) };
});
const coach = () => r.ev(() => { const k = window.__margin.coach, P = k.P; return { turn: k.C.turn?.event || null, last: k.C.last || null, due: k.C.due || null, reqs: P.reqs.length, shown: P.shown.length, changed: P.changed, gapMul: P.gapMul, quiet: P.quiet(k.now()) > 0, where: k.where() }; });
const advance = ms => r.ev(ms => window.__margin.coach.advance(ms), ms);
const sent = () => server.mockLog().filter(l => l.coach).map(l => l.coach);
const turns = () => server.mockLog().filter(l => l.turn);
/** waitSent() - wait until the stand-in has been started for @n coach turns in all (it writes its log when it starts). */
const waitSent = async (n, ms = 4000) => { for (const t0 = Date.now(); sent().length < n && Date.now() - t0 < ms;) await sleep(40); assert.equal(sent().length, n, 'coach turns that reached Claude'); };
const rect = sel => r.ev(s => { const e = document.querySelector(s); if (!e || !e.getClientRects().length) return null; const q = e.getBoundingClientRect(); return { x: q.x, y: q.y, w: q.width, h: q.height, b: q.bottom, r: q.right }; }, sel);
const focus = () => r.ev(() => { const a = document.activeElement; return a?.id === 'doc' ? 'doc' : a?.classList.contains('ed-text') ? 'editor' : a?.id || a?.className || a?.tagName; });
const docY = () => r.doc(() => Math.round(window.scrollY));
const edState = () => r.ev(() => { const t = document.querySelector('.ed-text'), b = document.querySelector('.ed-body'); return { caret: t.selectionStart, end: t.selectionEnd, top: b.scrollTop, left: b.scrollLeft }; });
const key = async (mod, k) => { await r.page.keyboard.down(mod); await r.page.keyboard.press(k); await r.page.keyboard.up(mod); };
const until = (fn, what, ms = 6000, ...args) => r.page.waitForFunction(fn, { timeout: ms }, ...args).catch(e => { throw new Error(`waited ${ms} ms for: ${what} (${e.message.split('\n')[0]})`); });
/** lineClick() - click into the code at the end of line @n, as the reader does to put the caret there. */
const lineClick = async n => {
	const p = await r.ev(n => { const b = document.querySelector('.ed-body'), t = document.querySelector('.ed-text'), q = t.getBoundingClientRect(); const y = (n - 1) * 18 + 4 + 9; if (y < b.scrollTop || y > b.scrollTop + b.clientHeight - 18) b.scrollTop = Math.max(0, y - 60); const len = t.value.split('\n')[n - 1].length; return { x: q.left + 8 + Math.min(len, 60) * 7.6 + 30, y: t.getBoundingClientRect().top + y }; }, n);
	await r.page.mouse.click(p.x, p.y); await r.page.keyboard.press('End');
	assert.equal(await r.ev(() => { const t = document.querySelector('.ed-text'); return t.value.slice(0, t.selectionStart).split('\n').length; }), n, `the caret is on line ${n}`);
};
const frame = () => r.ev(() => new Promise(f => requestAnimationFrame(() => requestAnimationFrame(f))));
const type = (text, delay = 5) => r.page.keyboard.type(text, { delay });
const askBox = async q => { const n = await r.turnsDone(); await r.page.click('#ask-input'); await r.page.keyboard.type(q, { delay: 2 }); await r.page.keyboard.press('Enter'); await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 30e3 }, n); await sleep(80); };
const shot = async name => { if (process.env.COACH_SHOTS) { fs.mkdirSync(process.env.COACH_SHOTS, { recursive: true }); await r.page.screenshot({ path: path.join(process.env.COACH_SHOTS, name + '.png') }); } };
const openPath = async p => { if ((await ws()).file === p) return; await r.page.click('.ed-open'); await frame(); await key('Control', 'a'); await key('Control', 'k'); await r.page.keyboard.type(p, { delay: 2 }); await r.page.keyboard.press('Enter'); await until(p => window.__margin.extensions.find(e => e.workspace).workspace.file === p, `the editor on ${p}`, 5000, p); };
/** clean() - the lesson file as it is on disk and in the editor, the Code tab in front, the document at its top, the coach as if the document had just been opened. */
const clean = async () => {
	if (!(await ws()).open || (await ws()).pane !== 'code') await r.page.click('#side-toggle').then(() => sleep(100)).then(async () => { if (!(await ws()).open) await r.page.click('#side-toggle'); if ((await ws()).pane !== 'code') await r.page.click('#side-tabs button:nth-child(1)'); });
	await ev(() => { document.querySelector('.ed-discard')?.click(); document.querySelector('#guide .g-end:not([hidden])')?.click(); });
	await openPath('01_mlp.py');
	if ((await ws()).dirty) { await r.page.click('.ed-reload'); await r.page.click('.ed-reload'); await until(() => { const w = window.__margin.extensions.find(e => e.workspace).workspace; return w.text === w.saved; }, 'the text discarded'); }
	if ((await ws()).text !== CODE) { fs.writeFileSync(path.join(c.root, '01_mlp.py'), CODE); const f = new Date(Date.now() + (++bumps) * 2000); fs.utimesSync(path.join(c.root, '01_mlp.py'), f, f); await until(code => document.querySelector('.ed-text').value === code, 'the file as it was', 8000, CODE); }
	await r.settle(); await r.doc(() => window.scrollTo(0, 0)); await r.settle();          // a scroll still gliding from the test before would go on after this one
	await ev(() => { const k = window.__margin.coach; k.C.skew = 0; k.reset(); });
	await until(() => window.__margin.coach.C.loaded, 'the coach\'s state from the server');
};
let bumps = 0;

before(async () => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-coachpage-'));
	fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'config/config.json'), JSON.stringify({ claude: { prewarm: false }, coach: { minGapSeconds: 0, maxPerHour: 60, policy: POLICY } }));
	server = await startServer({ dir, env: { MOCK_CLAUDE_ONCE_DELAY: '500' } });          // a coach reply takes half a second: long enough to type into
	c = course(dir);
	browser = await startBrowser({ width: 1500, height: 900 });
	r = await Reader.open(browser, server, c.lesson);
});
after(async () => { await browser?.close(); await server?.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

test('a lesson that names a folder of files opens with the editor beside it, on a file the lesson names, and the keyboard stays in the document', async () => {
	await until(() => window.__margin.sideOpen && window.__margin.extensions.find(e => e.workspace).workspace.file, 'the pane opens by itself with a file');
	const w = await ws();
	assert.deepEqual([w.open, w.pane, w.file, w.dirty], [true, 'code', '01_mlp.py', false]);
	assert.equal(await ev(() => window.__margin.doc.work.kind + ' ' + window.__margin.doc.work.mode + ' ' + window.__margin.doc.work.project.git), 'learning project false', 'a lesson whose project is a folder of files');
	assert.notEqual(await focus(), 'editor', 'the keyboard was not taken');
	await r.page.keyboard.press('j');          // a reading key still works: the mark moves in the document
	assert.equal(await ev(() => document.querySelector('.ed-text').value), CODE, 'and typed nothing into the code');
	assert.equal(await ev(() => localStorage.getItem('margin.side.' + window.__margin.doc.id)), null, 'opening by itself is not the reader\'s choice');
	// the strip: one line, always: the coach's state, the Hint button with its key
	const s = await strip();
	assert.deepEqual([s.coach, s.state, s.hint, s.acts, s.busy], ['calm', 'calm', null, false, false]);
	assert.match(await ev(() => document.querySelector('.ed-hintbtn').title), /\(Alt\+H\)$/);
	assert.equal(Math.round((await rect('.ed-strip')).h), 25, 'the empty strip is one line');
	await shot('lesson-open');
});

test('"open the editor" opens the pane when it is closed, on the file and the lines Claude names, without taking the keyboard; unsaved text stays within reach', async () => {
	await r.page.click('#side-toggle');
	assert.equal((await ws()).open, false);
	assert.equal(await ev(() => localStorage.getItem('margin.side.' + window.__margin.doc.id)), 'false', 'the reader closed it: remembered for this document');
	await r.click('p', 0);
	await r.ask('open the editor so we can work on this together');
	// the mark of the <open> itself: the passage's own link may be marked first, and is then replaced
	await until(() => window.__margin.sideOpen && document.querySelector('.ed-mark') && /Claude: opened for you/.test(document.querySelector('.ed-why')?.textContent || '') && document.querySelector('.ed-range')?.textContent.startsWith('lines 3–6'), 'the pane with the lines Claude named', 12e3);
	const w = await ws(), mark = await ev(() => { const m = document.querySelector('.ed-mark'); return [Math.round((parseFloat(m.style.top) - 4) / 18) + 1, Math.round(parseFloat(m.style.height) / 18)]; });
	assert.deepEqual([w.open, w.pane, w.file, mark], [true, 'code', '01_mlp.py', [3, 4]], 'lines 3 to 6');
	assert.match(await ev(() => document.querySelector('.ed-why').textContent), /lines 3–6 · Claude: opened for you/);
	assert.equal(await focus(), 'doc', 'the keyboard is still in the document');
	assert.deepEqual(await r.edits(), [], 'nothing was written into the document');
	assert.equal(await ev(() => document.getElementById('ask-status').textContent), '', 'and the ask line does not call it a failure');
	assert.equal(await ev(() => localStorage.getItem('margin.side.' + window.__margin.doc.id)), 'true', 'asked for: now the reader\'s choice');
	assert.match(turns().at(-1).turn, /<workspace-state [^>]*pane="closed"/, 'Claude was told the pane was closed');
	// with unsaved text in the editor another file is opened all the same, and the text is one click away
	await lineClick(14); await type('# mine');
	const mine = (await ws()).text; assert.equal(mine, CODE + '# mine');
	await askBox('open file=02_attn.py');
	await until(() => window.__margin.extensions.find(e => e.workspace).workspace.file === '02_attn.py', 'the other file');
	assert.notEqual(await focus(), 'editor', 'the keyboard did not go to the editor');
	assert.deepEqual(await ev(() => [...document.querySelectorAll('.ed-files .chip')].map(b => b.textContent)), ['● 01_mlp.py']);
	await r.page.click('.ed-files .chip');
	await until(() => window.__margin.extensions.find(e => e.workspace).workspace.file === '01_mlp.py', 'back');
	assert.equal((await ws()).text, mine, 'byte for byte');
	// the terminal tab, and a path outside the workspace
	await askBox('open the terminal');
	await until(() => window.__margin.pane === 'term', 'the Terminal tab');
	assert.notEqual(await ev(() => document.activeElement?.closest?.('.xterm') ? 'terminal' : 'other'), 'terminal', 'the terminal did not take the keyboard');
	await r.page.click('#side-tabs button:nth-child(1)');
	const before = await ws();
	await askBox('open outside');
	assert.deepEqual([(await ws()).file, (await ws()).text], [before.file, before.text], 'paths outside the workspace change nothing');
	assert.deepEqual((await r.edits()).map(e => e.text), ['Those paths lie outside the workspace.']);
});

test('a proposal waits under the code: the text is untouched until Keep, Discard leaves it byte for byte, one undo takes a Keep back, and nothing is saved', async () => {
	await clean();
	const file = path.join(c.root, '01_mlp.py');
	await lineClick(14); await type('# mine');          // unsaved text of the reader's own
	const before = (await ws()).text, starter = 'def total(a, b):\n    if a < b and b > 0:\n        return "</note> and <hint> stay as typed"\n    return a + b\n';
	assert.equal(before, CODE + '# mine');
	const prop = () => ev(() => { const p = document.querySelector('.ed-prop'); return p.hidden ? null : { label: p.querySelector('.lab').textContent, where: p.querySelector('.where').textContent, rows: [...p.querySelectorAll('pre span')].map(s => s.textContent), keep: !p.querySelector('.ed-keep').disabled, mark: [...document.querySelectorAll('.ed-pmark')].map(m => [m.className.replace('ed-pmark ', ''), Math.round((parseFloat(m.style.top) - 4) / 18) + 1, Math.round((parseFloat(m.style.height) || 0) / 18)]) }; });
	await askBox('propose a starter for this');
	await until(() => !document.querySelector('.ed-prop').hidden, 'the proposal');
	let p = await prop();
	assert.equal((await ws()).text, before, 'the text is as it was');
	assert.deepEqual([p.label, p.where, p.keep], ['starter for total()', 'at the end of 01_mlp.py · not in your text until you press Keep', true]);
	assert.deepEqual(p.rows, starter.trimEnd().split('\n').map(l => '+ ' + l), 'the code as Claude wrote it, tags inside it included');
	assert.deepEqual(p.mark, [['ins', 15, 0]], 'a line in the code says where it would go');
	const body = await rect('.ed-body'), box = await rect('.ed-prop'), st = await rect('.ed-strip');
	assert.ok(box.y >= body.b - 0.5 && box.b <= st.y + 0.5, 'the proposal is a row between the code and the strip: it covers no code');
	assert.notEqual(await focus(), 'editor', 'the keyboard was not taken');
	await shot('proposal');
	await r.page.click('.ed-discard');
	assert.equal(await prop(), null);
	assert.equal((await ws()).text, before, 'Discard: byte for byte');
	assert.equal(fs.readFileSync(file, 'utf8'), CODE, 'and the file on disk was never touched');
	// Keep: one edit, not saved; one undo takes it back
	await askBox('propose a starter for this');
	await until(() => !document.querySelector('.ed-prop').hidden, 'the proposal again');
	await r.page.click('.ed-keep');
	assert.equal((await ws()).text, before + '\n' + starter, 'put in at the end, on lines of its own');
	assert.deepEqual([await prop(), (await ws()).dirty, fs.readFileSync(file, 'utf8')], [null, true, CODE], 'kept, and not saved');
	assert.deepEqual((await strip()).notes, ['Kept. It is not saved yet: Ctrl+S saves, Ctrl+Z takes it back.']);
	await key('Control', 'z');
	assert.equal((await ws()).text, before, 'one undo');
	// a replacement: the reader's lines stay, the change is shown as a diff
	await askBox('propose replace=4-6');
	await until(() => !document.querySelector('.ed-prop').hidden, 'the replacement');
	p = await prop();
	assert.equal((await ws()).text, before);
	assert.deepEqual([p.where, p.mark], ['in place of lines 4–6 of 01_mlp.py · not in your text until you press Keep', [['del', 4, 3]]]);
	assert.deepEqual(p.rows, ['      acts = [x]', '      for w in weights:', '-         acts.append(np.tanh(acts[-1] @ w))', '+         z = acts[-1] @ w', '+         acts.append(np.tanh(z))']);
	// the reader types a line above: the proposal stays on its lines
	await lineClick(1); await r.page.keyboard.press('Home'); await type('# top\n');
	await frame(); p = await prop();
	assert.deepEqual([p.where.split(' of 01_')[0], p.mark, p.keep], ['in place of lines 5–7', [['del', 5, 3]], true]);
	const typed = (await ws()).text;
	await r.page.click('.ed-keep');
	assert.equal((await ws()).text, typed.replace('        acts.append(np.tanh(acts[-1] @ w))', '        z = acts[-1] @ w\n        acts.append(np.tanh(z))'));
	await key('Control', 'z');
	assert.equal((await ws()).text, typed);
	// the reader changes one of those lines: the proposal can no longer be kept as it is
	await askBox('propose replace=5-7');
	await until(() => !document.querySelector('.ed-prop').hidden, 'the replacement');
	await lineClick(6); await type('  # changed');
	await frame(); p = await prop();
	assert.deepEqual([p.keep, p.where.split(' of 01_')[0], p.mark], [false, 'the lines it replaces have changed since: discard it, or ask again', []]);
	const changed = (await ws()).text;
	await r.page.click('.ed-discard');
	assert.equal((await ws()).text, changed);
	assert.equal(fs.readFileSync(file, 'utf8'), CODE, 'nothing was saved by the page');
	assert.equal(server.mockLog().filter(l => l.once).length, 0, 'and no command or background call was made');
});

test('a proposal cut short by Stop is marked incomplete; a proposal for a new file opens an empty buffer that is on disk only after the reader saves', async () => {
	await clean();
	const n = await r.turnsDone();
	await r.page.click('#ask-input'); await type('propose a long one', 2); await r.page.keyboard.press('Enter');
	await sleep(500);
	await r.page.keyboard.press('Escape');          // the reader stops the answer
	await until(n => (window.__margin.turnsDone || 0) > n, 'the turn to end', 8000, n);
	await until(() => !document.querySelector('.ed-prop').hidden, 'what had arrived');
	const cut = await ev(() => ({ where: document.querySelector('.ed-prop .where').textContent, rows: document.querySelectorAll('.ed-prop pre span').length }));
	assert.match(cut.where, /^at the end of 01_mlp\.py · incomplete: the answer was stopped · not in your text/);
	assert.ok(cut.rows > 0 && cut.rows < 80, `${cut.rows} of 80 lines arrived`);
	assert.equal((await ws()).text, CODE);
	await r.page.click('.ed-discard');
	assert.equal((await ws()).text, CODE);
	// a new file
	const made = path.join(c.root, '03_new.py');
	await askBox('propose something new');
	await until(() => window.__margin.extensions.find(e => e.workspace).workspace.file === '03_new.py' && !document.querySelector('.ed-prop').hidden, 'the new buffer with its proposal');
	assert.deepEqual([(await ws()).text, (await ws()).dirty, fs.existsSync(made)], ['', false, false], 'an empty buffer; no file yet');
	assert.match(await ev(() => document.querySelector('.ed-why').textContent), /a new file: not on disk until you save/);
	await r.page.click('.ed-keep');
	assert.deepEqual([(await ws()).text, fs.existsSync(made)], ['import numpy as np\n', false], 'kept, still not on disk');
	await key('Control', 's');
	await until(() => { const w = window.__margin.extensions.find(e => e.workspace).workspace; return w.text === w.saved; }, 'the save');
	assert.equal(fs.readFileSync(made, 'utf8'), 'import numpy as np\n');
	fs.rmSync(made);
});

/** wheelDoc() - the reader turns the wheel over the document. */
const wheelDoc = async dy => { const q = await rect('#doc'); await r.page.mouse.move(q.x + q.w / 2, q.y + q.h / 2, { steps: 3 }); await r.page.mouse.wheel({ deltaY: dy }); await sleep(150); };
/** apart() - two boxes of the page do not overlap. */
const apart = (a, b) => a.b <= b.y + 0.5 || b.b <= a.y + 0.5 || a.r <= b.x + 0.5 || b.r <= a.x + 0.5;
/** caretLine() - the box of the line the caret is on, in page coordinates. */
const caretLine = () => r.ev(() => { const t = document.querySelector('.ed-text'), q = t.getBoundingClientRect(), n = t.value.slice(0, t.selectionStart).split('\n').length; return { x: q.left, y: q.top + (n - 1) * 18 + 4, b: q.top + n * 18 + 4, r: q.right, n }; });
const logged = async () => (await (await server.api(`/api/doc/${await ev(() => window.__margin.doc.id)}/coach/log?n=50`)).json()).turns;

test('Hint asks the coach for one line: it sits under the code with a dot at its line, never over the text or the caret line, and the caret, the scroll and the keyboard stay as they were', async () => {
	await clean();
	await lineClick(12);
	const before = await edState(), n0 = sent().length;
	await key('Alt', 'h');
	await until(() => !document.querySelector('.ed-busy').hidden, 'the quiet mark while the coach reads');
	assert.equal((await strip()).hint, null, 'nothing is shown before the answer');
	await until(() => !document.querySelector('.ed-hint').hidden, 'the hint');
	let s = await strip();
	assert.deepEqual([s.hint, s.dot, s.acts, s.busy], [{ line: 'line 12', text: 'Start from what this line must produce.', l2: false }, 12, true, false]);
	assert.deepEqual([await edState(), await focus()], [before, 'editor'], 'caret, selection, scroll and keyboard as before');
	const hint = await rect('.ed-hint'), body = await rect('.ed-body'), line = await caretLine(), stripBox = await rect('.ed-strip');
	assert.ok(apart(hint, body), 'the hint is not over the text area');
	assert.ok(apart(hint, line) && apart(stripBox, line), 'nor over the line the caret is on');
	assert.ok(Math.round(stripBox.h) <= 49, `the strip is two lines of 24 px and its rule (${stripBox.h} px)`);
	assert.deepEqual([sent().length - n0, /<coach event="(\w+)"/.exec(sent().at(-1))[1]], [1, 'asked']);
	assert.equal(await ev(() => document.getElementById('toast').classList.contains('on')), false, 'no toast');
	await shot('hint');
	// the reader types a line above: the dot and the link follow the line
	await lineClick(1); await r.page.keyboard.press('Home'); await type('# top\n'); await frame();
	s = await strip();
	assert.deepEqual([s.hint.line, s.dot], ['line 13', 13]);
	// "line 13" goes there: accepted
	await r.page.click('.ed-hint .ed-line');
	assert.deepEqual([(await caretLine()).n, await focus()], [13, 'editor']);
	// the reader changes the hinted line: the hint has done its work and goes
	await type(' # ok'); await frame();
	assert.equal((await strip()).hint, null);
	assert.equal((await strip()).dot, null);
	await sleep(200);
	assert.equal((await logged()).at(-1).outcome, 'accepted');
	// ×: dismissed. Esc with the keyboard in the strip: dismissed. The buttons do not take the keyboard from the code.
	await lineClick(5); await r.page.click('.ed-hintbtn');
	assert.equal(await focus(), 'editor', 'a press on Hint leaves the keyboard in the code');
	await until(() => !document.querySelector('.ed-hint').hidden, 'a hint');
	assert.equal((await strip()).hint.line, 'line 5');
	await r.page.click('.ed-hint-x');
	assert.deepEqual([(await strip()).hint, (await strip()).dot, await focus()], [null, null, 'editor']);
	await sleep(200); assert.equal((await logged()).at(-1).outcome, 'dismissed');
	assert.equal((await coach()).gapMul, 1, 'a hint the reader asked for costs no back-off');
	await key('Alt', 'h'); await until(() => !document.querySelector('.ed-hint').hidden, 'a hint');
	await ev(() => document.querySelector('.ed-hintbtn').focus()); await r.page.keyboard.press('Escape');
	assert.equal((await strip()).hint, null, 'Esc with the keyboard in the strip dismisses it');
});

test('the buttons of a hint are questions to the reader\'s own session: More explains why, Show me answers with a proposal, Walk me through with steps', async () => {
	await clean();
	await lineClick(12); await key('Alt', 'h');
	await until(() => !document.querySelector('.ed-hint').hidden, 'the hint');
	let n = await r.turnsDone(), t0 = turns().length;
	await r.page.click('.ed-more');
	await until(n => (window.__margin.turnsDone || 0) > n, 'the answer', 8000, n);
	await until(() => document.querySelector('.ed-hint.l2'), 'the longer hint');
	let s = await strip();
	assert.deepEqual(s.hint, { line: 'line 12', text: 'The passage defines the product by rows: the left side must have as many columns as the right side has rows.', l2: true });
	const q1 = /<question[^>]*>([\s\S]*?)<\/question>/.exec(turns().at(-1).turn)[1];
	assert.match(q1, /The coach said about line 12 of 01_mlp\.py: “Start from what this line must produce\.” Explain why, in two or three sentences\./);
	assert.equal(turns().length - t0, 1, 'one question, to the session of the reader');
	assert.match(turns().at(-1).turn, /<focus[^>]*>\s*\[b\w+\] \(p\) The gradient of a weight matrix/, 'about the passage this code belongs to');
	assert.deepEqual(await r.edits(), (await r.edits()).filter(e => !/Explain why/.test(e.text)), 'nothing was written into the document');
	const full = await rect('.ed-hint'), body = await rect('.ed-body');
	assert.ok(apart(full, body) && apart(full, await caretLine()), 'a hint of several lines is still under the code');
	// Show me
	n = await r.turnsDone();
	await r.page.click('.ed-show');
	await until(n => (window.__margin.turnsDone || 0) > n, 'the answer', 8000, n);
	await until(() => !document.querySelector('.ed-prop').hidden, 'a proposal');
	assert.equal(await ev(() => document.querySelector('.ed-prop .lab').textContent), 'starter for total()');
	assert.equal((await ws()).text, CODE, 'shown, not put in');
	await r.page.click('.ed-discard');
	// Walk me through
	n = await r.turnsDone();
	await r.page.click('.ed-walk');
	await until(n => (window.__margin.turnsDone || 0) > n, 'the answer', 8000, n);
	await until(() => !document.getElementById('guide').hidden, 'the walk');
	assert.match(await ev(() => document.querySelector('#guide .g-n').textContent), /^Step 1 of 3$/);
	await r.page.click('#guide .g-end');
	assert.equal(await ev(() => document.getElementById('guide').hidden), true);
});

test('a goto of a coach turn scrolls the document while the reader types in the editor, and moves neither the caret nor the editor; while the reader is in the document it is a link instead', async () => {
	await clean();
	assert.equal(await docY(), 0);
	// The reader works in backward(): the document has followed there (tier 0). The reader scrolls it back to the top to read on.
	await lineClick(13);
	await until(() => document.getElementById('doc').contentWindow.scrollY > 200, 'the document at the passage of this code');
	await r.settle(); await wheelDoc(-5000); await r.settle();
	assert.equal(await docY(), 0);
	await advance(21000);          // long enough ago that the document may be scrolled again
	// three new lines with the marker in them, then a pause: a coach turn; its reply is a hint and a goto
	await lineClick(13); await type('\n    a = 1\n    b = 2  # MOCK_GOTO\n    c = 3', 20);
	assert.equal(await docY(), 0, 'the same passage: the document does not follow twice');
	const ed = await edState(), n0 = sent().length;
	await until(() => !document.querySelector('.ed-hint').hidden, 'the reply after the pause', 8000);
	assert.equal(sent().length - n0, 1);
	await until(() => document.getElementById('doc').contentWindow.scrollY > 200, 'the document at the passage');
	await r.settle();
	const y = await docY();
	assert.deepEqual([await edState(), await focus()], [ed, 'editor'], 'caret, selection, editor scroll and keyboard as before');
	const at = await r.doc(() => { const e = document.querySelector('.mg-step'), q = e?.getBoundingClientRect(); return e ? { text: e.textContent.slice(0, 24), seen: q.top >= 0 && q.bottom <= innerHeight } : null; });
	assert.deepEqual(at, { text: 'The gradient of a weight', seen: true }, 'the passage is outlined and in view');
	// the way back is offered in the strip (where the reader is) and above the ask line, for a while
	let s = await strip();
	assert.deepEqual([s.back, s.hint.line, s.hint.text], [true, 'line 15', 'Compare this line with the passage.']);
	assert.match(await ev(() => document.querySelector('#guide .g-t').textContent), /^Went to “The gradient of a weight matrix/);
	await r.page.click('.ed-back'); await sleep(100); await r.settle();
	assert.deepEqual([await docY(), (await strip()).back, await ev(() => document.getElementById('guide').hidden), await focus()], [0, false, true, 'editor']);
	// the reader is in the document when the next reply comes: no scroll, a link in the strip
	await r.page.click('.ed-hint-x');
	await ev(() => window.__margin.coach.advance(200000));          // past the gap between turns
	await lineClick(16); await type('\n    d = 4\n    e = 5\n    f = 6', 20);
	const p = await r.rect('h1'); await r.page.mouse.click(p.x + 40, p.y + 10);          // back to reading
	const n1 = sent().length;
	await until(() => document.querySelector('.ed-passage.go'), 'the link', 8000);
	assert.equal(sent().length - n1, 1);
	s = await strip();
	assert.deepEqual([s.passage, s.go, await docY()], ['→ § 2. The backward pass', true, 0], 'the document did not move');
	await r.page.click('.ed-passage'); await r.settle();
	assert.ok(await docY() > 200, 'the link goes there');
	assert.equal((await strip()).go, false);
	// a direct question: the document goes there too, and the way back goes away by itself
	await askBox('goto the definition');
	await until(() => !document.getElementById('guide').hidden, 'the way back');
	assert.equal(await ev(() => !document.querySelector('#guide .g-back').hidden && document.querySelector('#guide .g-next').hidden), true);
	await until(() => document.getElementById('guide').hidden, 'the way back gone after its time', 4000);
	assert.equal(await r.doc(() => !!document.querySelector('.mg-step')), false, 'and the outline with it');
});

test('a walk waits at each step: Right or Enter go on, Left goes back, Esc ends it; a step marks its lines of code without taking the keyboard', async () => {
	await clean();
	await r.doc(() => window.scrollTo(0, 0));
	await r.click('p', 0);
	await r.ask('walk me through this');
	await until(() => !document.getElementById('guide').hidden, 'the walk');
	const walk = () => ev(() => { const g = document.getElementById('guide'), v = e => !e.hidden; return g.hidden ? null : { n: g.querySelector('.g-n').textContent, text: g.querySelector('.g-t').textContent, chip: v(g.querySelector('.g-code')) ? g.querySelector('.g-code').textContent : null, prev: !g.querySelector('.g-prev').disabled, next: !g.querySelector('.g-next').disabled }; });
	const mark = () => ev(() => { const m = document.querySelector('.ed-mark'); return m ? [Math.round((parseFloat(m.style.top) - 4) / 18) + 1, Math.round(parseFloat(m.style.height) / 18), document.querySelector('.ed-why').textContent] : null; });
	const outlined = () => r.doc(() => [...document.querySelectorAll('.mg-step')].map(e => e.textContent.slice(0, 20)));
	assert.deepEqual(await walk(), { n: 'Step 1 of 3', text: 'Mock walk First, the inputs.', chip: '01_mlp.py:1', prev: false, next: true });
	await until(() => /step 1/.test(document.querySelector('.ed-why').textContent), 'the lines of step 1 marked');
	assert.deepEqual(await mark(), [1, 2, 'lines 1–2 · Claude: step 1: Mock walk']);
	assert.equal(await focus(), 'doc');
	const o1 = await outlined(); assert.equal(o1.length, 1);
	await sleep(1500);
	assert.equal((await walk()).n, 'Step 1 of 3', 'it waits: no timer moves it on');
	assert.deepEqual(await r.edits(), (await r.edits()).filter(e => !/inputs|sum|result/.test(e.text)), 'the steps are not written into the document');
	await shot('walk');
	await r.page.keyboard.press('ArrowRight');
	await until(() => document.querySelector('.ed-mark')?.style.top === '40px', 'the lines of step 2 marked');
	assert.deepEqual([(await walk()).n, (await walk()).text, (await walk()).chip, (await mark()).slice(0, 2)], ['Step 2 of 3', 'Then the sum.', '01_mlp.py:3', [3, 2]]);
	assert.deepEqual(await outlined(), ['Run 01_mlp.py, then '], 'the step\'s passage is outlined');
	await r.page.keyboard.press('Enter');
	assert.deepEqual([(await walk()).n, (await walk()).chip, (await walk()).next], ['Step 3 of 3', null, false]);
	await r.page.keyboard.press('ArrowRight');
	assert.equal((await walk()).n, 'Step 3 of 3', 'the last step: Right does nothing');
	await r.page.keyboard.press('ArrowLeft');
	assert.equal((await walk()).n, 'Step 2 of 3');
	assert.equal(await focus(), 'doc', 'the keyboard never went to the editor');
	assert.equal((await ws()).text, CODE);
	await r.page.keyboard.press('Escape');
	assert.deepEqual([await walk(), await outlined()], [null, []], 'Esc ends the walk; its outline is gone');
	// with no walk the keys are what they were
	await r.page.keyboard.press('ArrowRight'); await r.page.keyboard.press('Enter');
	assert.equal(await walk(), null);
	// the buttons do the same
	await r.ask('walk me through this');
	await until(() => !document.getElementById('guide').hidden, 'the walk');
	await r.page.click('#guide .g-next'); assert.equal((await walk()).n, 'Step 2 of 3');
	await r.page.click('#guide .g-prev'); assert.equal((await walk()).n, 'Step 1 of 3');
	await r.page.click('#guide .g-end'); assert.equal(await walk(), null);
});

test('no coach turn while the reader types; one after a pause, with the text on screen and what changed; its <none/> draws nothing; a second pause soon after asks nothing', async () => {
	await clean();
	const n0 = sent().length, edits0 = (await r.edits()).length;
	await lineClick(13);
	// four new lines, typed without a rest: nothing is asked meanwhile
	for (const l of ['\n', 'total = 0', '\n', 'for g in grads:', '\n', '    total += g.sum()', '\n', 'pass'])          // Enter keeps the indentation of the line above
	 { await type(l, 45); assert.equal(sent().length, n0, 'nothing is sent while typing'); }
	assert.deepEqual([(await coach()).reqs, (await coach()).turn], [0, null]);
	assert.ok((await coach()).changed >= 3, 'four lines differ from the text the coach saw last');
	await until(() => window.__margin.coach.P.reqs.length === 1, 'the turn after the pause', 5000);
	await until(() => window.__margin.coach.C.last, 'its reply');
	const msg = sent().at(-1), buffer = (await ws()).text;
	assert.equal(sent().length - n0, 1, 'one request');
	assert.match(msg, /<coach event="pause"/);
	assert.match(msg, /<file path="01_mlp\.py" lines="18" caret="17:13" unsaved="yes" language="python"\/>/);
	assert.match(msg, /<code from="5" to="18">\n    5      for w in weights:\n[\s\S]*\n   16          total \+= g\.sum\(\)\n>  17          pass\n/, 'the code is the text on screen around the caret, unsaved lines included');
	assert.ok(msg.includes('total += g.sum()') && buffer.includes('total += g.sum()') && !fs.readFileSync(path.join(c.root, '01_mlp.py'), 'utf8').includes('total'), 'which is not on disk');
	assert.match(msg, /<change since="the last coach turn, \d+ s ago" lines="4">\n@@ line 14\n\+    total = 0\n\+    for g in grads:\n\+        total \+= g\.sum\(\)\n\+        pass\n<\/change>/, 'and what changed since the last turn');
	assert.match(msg, /<passage block="b\w+" section="2\. The backward pass" found-by="names backward\(\)">/, 'with the passage this code belongs to');
	// <none/>: nothing is drawn anywhere
	const s = await strip();
	assert.deepEqual([(await coach()).last.res, s.hint, s.dot, s.notes, s.go, s.busy, (await r.edits()).length - edits0, await ev(() => document.getElementById('guide').hidden)], ['none', null, null, [], false, false, 0, true]);
	assert.equal(await ev(() => document.getElementById('toast').classList.contains('on')), false);
	// more lines and another pause right away: the gap between turns is not over
	await type('\nx = 1\ny = 2\nz = 3', 20);
	await sleep(2200);
	assert.deepEqual([sent().length - n0, (await coach()).due], [1, { no: 'gap' }], 'no second request');
	// after the gap: one more
	await advance(91000);
	await until(() => window.__margin.coach.P.reqs.length === 2, 'the turn after the gap', 5000);
	await waitSent(n0 + 2);
});

test('the reader types on while the coach is thinking: the turn is stopped and what it would have said is never shown', async () => {
	await clean();
	const n0 = sent().length;
	await lineClick(13); await type('\na = 1\nb = 2  # MOCK_HINT\nc = 3', 20);
	await until(() => window.__margin.coach.C.turn, 'the request after the pause', 5000);
	assert.equal((await strip()).busy, true, 'a quiet mark says the coach is reading');
	await type(' + 1', 20);          // the reply needs half a second; the reader is typing again
	assert.deepEqual([(await coach()).turn, (await strip()).busy], [null, false], 'the turn is given up at the first key');
	await sleep(1200);
	assert.deepEqual([(await strip()).hint, (await strip()).dot, (await coach()).last], [null, null, null], 'nothing was shown');
	const t = (await logged()).at(-1);
	assert.deepEqual([t.ok, t.error], [false, 'stopped: stop'], 'and the server ended the Claude process');
	assert.ok(sent().length - n0 <= 1);
	// the next pause is too soon for another turn; after the gap the hint for the text as it is now is shown
	await sleep(1500);
	assert.equal((await coach()).due.no, 'gap');
	await advance(91000);
	await until(() => !document.querySelector('.ed-hint').hidden, 'the hint', 6000);
	const s = await strip();
	assert.deepEqual([s.hint.line, s.dot, s.hint.text.length, s.hint.text.slice(0, 40), s.hint.text.at(-1)], ['line 15', 15, 140, 'Compare the shapes on both sides of the ', '…'], 'cut to 140 characters by the server');
	assert.equal((await coach()).last.res, 'show');
	assert.equal(await focus(), 'editor');
	// a question from the reader ends a coach turn as well
	await advance(91000);
	await type('\nd = 4\ne = 5\nf = 6', 20);
	await until(() => window.__margin.coach.C.turn, 'the next request', 5000);
	const before = (await coach()).last.turn;
	await askBox('what does this mean');
	await sleep(900);
	assert.deepEqual([(await coach()).turn, (await coach()).last.turn], [null, before], 'its reply is not shown');
	assert.equal((await logged()).at(-1).error, 'stopped: question');
});

test('back-off and budgets, by the coach\'s clock: a dismissed hint doubles the waits, three dismissals give 15 minutes of silence, the hour has its number of turns, and nobody is asked while the reader is away', async () => {
	await clean();
	const n0 = sent().length;
	/** round() - the reader writes three more lines and rests; Return: the request that follows, or why none does. */
	const round = async (text = '\nu = 1\nv = 2  # MOCK_HINT\nw = 3') => { const n = (await coach()).reqs; await ev(() => document.querySelector('.ed-text').focus()); await r.page.keyboard.press('End'); await type(text, 15); await sleep(400); await later(130000); const k = await coach(); return k.reqs > n ? 'asked' : k.due?.no; };
	/** later() - time passes, and the reader moves the pointer over the code: still there, not typing. */
	const later = async ms => { await advance(ms); const q = await rect('.ed-body'); await r.page.mouse.move(q.x + 200 + Math.random() * 60, q.y + 200 + Math.random() * 60, { steps: 2 }); await sleep(350); };
	const shown = async () => { await until(() => !document.querySelector('.ed-hint').hidden, 'the hint', 6000); return (await strip()).hint; };
	await lineClick(13);
	assert.equal(await round(), 'asked');
	assert.equal((await shown()).line, 'line 15');
	await r.page.click('.ed-hint-x');
	assert.deepEqual([(await coach()).gapMul, await ev(() => [window.__margin.coach.P.pauseAfter(), window.__margin.coach.P.gap('pause')])], [2, [2400, 180000]], 'dismissed: twice the pause, twice the gap');
	// 130 s later is inside the doubled gap of 180 s
	assert.equal(await round(), 'gap');
	await later(60000);
	assert.equal((await coach()).reqs, 2, 'and after it the turn is made');
	assert.equal((await shown()).line, 'line 15');
	await r.page.click('.ed-hint-x');
	assert.equal((await coach()).gapMul, 4);
	await later(235000);
	assert.equal(await round(), 'asked');
	await shown();
	await r.page.click('.ed-hint-x');          // the third dismissal in ten minutes
	let s = await strip();
	assert.deepEqual([(await coach()).quiet, s.state], [true, 'quiet']);
	assert.match(s.coach, /^quiet until \d\d:\d\d/);
	assert.equal(await round(), 'quiet');
	await advance(14 * 60000); await sleep(350);
	assert.equal((await strip()).state, 'calm', 'after 15 minutes the coach is back');
	assert.equal((await coach()).quiet, false);
	// an accepted hint takes the back-off back
	await later(600000);
	await shown();
	await r.page.click('.ed-hint .t');
	assert.deepEqual([(await coach()).gapMul, await ev(() => document.querySelector('.ed-hint').classList.contains('open'))], [1, true], 'a click on the hint: accepted, and shown in full');
	assert.equal((await logged()).filter(t => t.outcome).map(t => t.outcome).slice(-4).join(' '), 'dismissed dismissed dismissed accepted');
	// the budget: this test's configuration allows 6 turns at a pause in 60 minutes
	await clean(); await lineClick(13);
	const base = sent().length;
	const got = [];
	for (let i = 0; i < 7; i++) got.push(await round('\np = 1\nq = 2\nr = 3'));
	assert.deepEqual(got, ['asked', 'asked', 'asked', 'asked', 'asked', 'asked', 'hour cap']);
	await waitSent(base + 6);
	// away: nothing is asked of Claude for a reader who is not there
	await type('\naa = 1\nbb = 2\ncc = 3', 15);
	await advance(3600000 + 181000); await sleep(350);
	assert.deepEqual([(await coach()).due.no, sent().length - base], ['away', 6]);
	assert.ok(n0 >= 0);
});

test('after a command fails in the terminal the coach is asked once, with the last lines of the terminal; the hint waits under the code with a ring on the Code tab, and nothing is typed into the terminal', async () => {
	await clean();
	await lineClick(12);
	const n0 = sent().length;
	await r.page.click('#side-tabs button:nth-child(2)');
	await until(() => window.__margin.extensions.find(e => e.workspace).workspace.term?.text().includes('❯') || window.__margin.extensions.find(e => e.workspace).workspace.term?.text().includes('$'), 'a prompt', 8000);
	await type('ls /no/such/dir-for-margin\n', 10);
	await until(() => document.querySelector('#side-tabs button:nth-child(1) .badge'), 'a ring on the Code tab', 8000);
	await waitSent(n0 + 1);
	const msg = sent().at(-1);
	assert.match(msg, /<coach event="fail"/);
	assert.match(msg, /<terminal[^>]*>[\s\S]*No such file or directory[\s\S]*<\/terminal>/);
	const term = await ev(() => window.__margin.extensions.find(e => e.workspace).workspace.term.text());
	assert.equal(term.split('ls /no/such/dir-for-margin').length, 2, 'the command is in the terminal once: the reader\'s own');
	assert.equal(await ev(() => !!document.activeElement?.closest('.xterm')), true, 'the terminal kept the keyboard');
	assert.equal((await ws()).pane, 'term', 'and stayed in front');
	await r.page.click('#side-tabs button:nth-child(1)');
	const s = await strip();
	assert.deepEqual([s.hint, s.dot], [{ line: 'line 12', text: 'The failure is raised on this line.', l2: false }, 12]);
	assert.equal(await ev(() => !!document.querySelector('#side-tabs button:nth-child(1) .badge')), false, 'the ring goes when the tab is shown');
	// the same output drawn again (a prompt) asks nothing more; the next failure is a turn of its own budget
	await sleep(900);
	assert.equal(sent().length - n0, 1);
});

test('Quiet silences the coach for a while and Off for good; Hint works in both; the setting is the same one in Settings', async () => {
	await clean();
	await lineClick(13);
	await r.page.select('.ed-quiet', 'q5');
	let s = await strip();
	assert.equal(s.state, 'quiet'); assert.match(s.coach, /^quiet until \d\d:\d\d/);
	await type('\na = 1\nb = 2\nc = 3', 15); await sleep(2200);
	assert.deepEqual([(await coach()).reqs, (await coach()).due.no], [0, 'quiet']);
	await key('Alt', 'h');
	await until(() => !document.querySelector('.ed-hint').hidden, 'a hint all the same: the reader asked', 6000);
	await r.page.click('.ed-hint-x');
	await advance(5 * 60000 + 1000); await sleep(300);
	assert.equal((await strip()).state, 'calm', 'five minutes later the coach is on again');
	// off: no coach turn, and the document does not move by itself
	await r.page.select('.ed-quiet', 'off');
	assert.deepEqual([(await strip()).state, (await strip()).coach, JSON.parse(await ev(() => localStorage.getItem('margin.settings'))).coach], ['off', 'off', 'off']);
	await r.settle(); await wheelDoc(-9000); await r.settle();
	await advance(25000);
	await lineClick(16); await type('\nd = 4\ne = 5\nf = 6', 15); await sleep(2200);
	assert.deepEqual([(await coach()).reqs, await docY()], [0, 0], 'nothing asked, nothing scrolled');
	assert.match((await strip()).passage, /^§ 2\. The backward pass/, 'the passage is still named');
	await key('Alt', 'h');
	await until(() => !document.querySelector('.ed-hint').hidden, 'Hint still asks', 6000);
	// Settings shows the same setting and changes it
	await r.page.click('#settings');
	await until(() => document.getElementById('settings-dlg').open, 'the dialog');
	assert.equal(await ev(() => document.getElementById('set-coach').value), 'off');
	await r.page.select('#set-coach', 'eager');
	await r.page.click('#settings-dlg .primary, #settings-dlg button[type=submit]');
	s = await strip();
	assert.deepEqual([s.state, s.coach], ['eager', 'eager']);
	assert.deepEqual(await ev(() => { const c = window.__margin.coach.P.c; return [c.minGapMs, c.minGapFailMs, c.maxShownPerHour, c.shownGapMs]; }), [30000, 10000, 60, 30000], 'eager: shorter gaps, budgets up to the server\'s ceiling');
	await r.page.select('.ed-quiet', 'calm');
	assert.equal(JSON.parse(await ev(() => localStorage.getItem('margin.settings'))).coach, 'calm');
});

test('an answer of <none/> to a question draws nothing, and the ask line says so', async () => {
	await clean();
	const before = (await r.edits()).length;
	await r.click('p', 2);
	await r.ask('nothing');
	assert.equal(await ev(() => document.getElementById('ask-status').textContent), 'Nothing to add: the context already answers it');
	assert.equal(await ev(() => document.getElementById('ask-status').className), '', 'not shown as a failure');
	assert.equal((await r.edits()).length, before);
	assert.deepEqual([(await strip()).hint, await ev(() => document.getElementById('guide').hidden), await ev(() => document.querySelector('.ed-prop').hidden)], [null, true, true]);
});

test('the document follows the code: the passage of the caret\'s code comes into view while the reader is in the editor, at most once in ten seconds, not after a scroll by hand, not while the reader reads', async () => {
	await clean();
	const at = () => r.doc(() => { const e = document.querySelector('.mg-at'), q = e?.getBoundingClientRect(); return e ? { text: e.textContent.slice(0, 22), seen: q.top >= 0 && q.bottom <= innerHeight } : null; });
	await lineClick(4);
	await until(() => document.querySelector('.ed-passage')?.textContent.startsWith('§ 1.'), 'the passage of forward()', 15e3);          // more time: on a loaded machine the passage look-up can take seconds
	await until(() => document.getElementById('doc').contentDocument.querySelector('.mg-at'), 'its outline', 15e3);
	assert.deepEqual([await docY(), await at()], [0, { text: 'Run 01_mlp.py, then re', seen: true }], 'already in view: outlined, not scrolled');
	// into backward(): its passage is far down, and the document goes there
	await lineClick(12);
	await until(() => document.querySelector('.ed-passage')?.textContent.startsWith('§ 2.'), 'the passage of backward()', 15e3);
	await until(() => document.getElementById('doc').contentWindow.scrollY > 200, 'the document at the passage', 15e3);
	await r.settle();
	const y2 = await docY();
	assert.deepEqual(await at(), { text: 'The gradient of a weig', seen: true });
	assert.deepEqual([await focus(), (await caretLine()).n], ['editor', 12], 'the reader\'s hands are where they were');
	// back into forward() right away: the passage is named, the document waits
	await lineClick(4);
	await until(() => document.querySelector('.ed-passage')?.textContent.startsWith('§ 1.'), 'the passage of forward()', 15e3);
	await sleep(700);
	assert.equal(await docY(), y2, 'not twice within ten seconds');
	await advance(10000);
	await until(y => document.getElementById('doc').contentWindow.scrollY < y - 100, 'then it follows', 6000, y2);
	await r.settle();
	// the reader scrolls the document by hand: it is left alone for twenty seconds
	await advance(11000);
	await lineClick(12);
	await until(() => document.getElementById('doc').contentWindow.scrollY > 200, 'the document at the passage of backward() again');
	await r.settle(); await wheelDoc(-300); await r.settle();
	const mine = await docY(); assert.ok(mine > 200 && mine < y2);
	await advance(11000);
	await lineClick(4);
	await until(() => document.querySelector('.ed-passage')?.textContent.startsWith('§ 1.'), 'the passage of forward()', 15e3);
	await sleep(700);
	assert.equal(await docY(), mine, 'no scroll within twenty seconds of the reader\'s own');
	await advance(10000);
	await until(y => document.getElementById('doc').contentWindow.scrollY < y - 100, 'then it follows again', 6000, mine);
	await r.settle();
	assert.deepEqual(await at(), { text: 'Run 01_mlp.py, then re', seen: true });
	// the reader goes back to reading: the document stays where the reader puts it
	const p = await r.rect('p', 3);
	await lineClick(12); await r.page.mouse.click(p.x + 40, p.y + 10);          // a look at the code, and back to the text
	await until(() => document.querySelector('.ed-passage')?.textContent.startsWith('§ 2.'), 'the passage of backward()');
	const y = await docY();
	await advance(40000); await sleep(900);
	assert.deepEqual([await docY(), (await coach()).where.side], [y, 'doc'], 'never while the reader is in the document');
});

test('a note of a coach turn is written after its passage without a scroll or a toast; at the passage the reader is reading it waits until the mark has moved on', async () => {
	await clean();
	const notes = async () => (await r.edits()).filter(e => /mg-note/.test(e.cls) && /not the columns/.test(e.text));
	const n0 = (await notes()).length;
	// the reader is in the editor: the note goes after the passage of this code, far down in the document, which does not move
	await lineClick(13);
	await until(() => document.getElementById('doc').contentWindow.scrollY > 200, 'the document at the passage of this code');
	await r.settle(); await wheelDoc(-9000); await r.settle();          // the reader scrolls back up: the document is left alone now
	assert.equal(await docY(), 0);
	await type('\na = 1\nb = 2  # MOCK_NOTE\nc = 3', 20);
	await until(() => window.__margin.coach.C.last?.res === 'show', 'the reply', 6000);
	await until(() => document.getElementById('doc').contentDocument.querySelector('.mg-note b'), 'the note in the document', 4000);
	const mine = (await notes()).at(-1), y0 = await docY();
	assert.deepEqual([(await notes()).length, mine.text, mine.shown, await r.doc(id => document.querySelector(`[data-mg="${id}"]`)?.textContent.slice(0, 24), mine.prev), y0], [n0 + 1, 'The sum runs over the rows, not the columns.', true, 'The gradient of a weight', 0], 'after its passage, as marked-up text; the document did not move');
	assert.deepEqual([await focus(), await ev(() => document.getElementById('toast').classList.contains('on')), (await strip()).hint], ['editor', false, null], 'no toast, no hint, the keyboard in the code');
	const stored = (await (await server.api(`/api/doc/${await ev(() => window.__margin.coach.C.docId)}/edits`)).json()).edits.filter(e => e.source === 'coach');
	assert.deepEqual([stored.length, stored.at(-1).question, stored.at(-1).attrs.after], [1, 'From the coach, while you were writing code', mine.prev], 'stored with the document\'s edits, and it says where it came from');
	// the reader reads that very passage when the next note comes: it is not put under their eyes
	await advance(200000);
	const before = (await r.edits()).length, sel = `[data-mg="${mine.prev}"]`;
	await r.click(sel);          // the reader's mark is on the passage
	const q = await r.rect(sel);
	await lineClick(16); await type('\nd = 4\ne = 5\nf = 6', 20);
	await r.page.mouse.click(q.x + 40, q.y + 10);          // three lines written, and back to the passage
	await until(() => window.__margin.coach.C.heldNote, 'the note held back', 6000);
	await sleep(700);
	assert.equal((await r.edits()).length, before, 'nothing written yet');
	const far = await r.doc(id => [...document.querySelectorAll('[data-mg]')].findIndex(e => e.dataset.mg === id) + 4, mine.prev);
	await r.click('[data-mg]', far);          // the mark moves on
	await until(() => window.__margin.coach.C.heldNote === null && window.__margin.coach.C.notes.length === 2, 'the note placed', 4000);
	assert.equal((await r.edits()).length, before + 1);
	// two notes an hour: a third is not written
	await advance(200000);
	await lineClick(19); await type('\ng = 7\nh = 8\ni = 9', 20);
	await until(k => window.__margin.coach.P.reqs.length > k, 'a third turn', 6000, 2);
	await until(() => !window.__margin.coach.C.turn, 'its reply'); await sleep(300);
	assert.equal((await r.edits()).length, before + 1, 'at most two notes an hour');
});

test('the Machine tab lists what the coach did: when, after what, what it said or "nothing", and what the reader did with it', async () => {
	await clean();
	await lineClick(13); await type('\na = 1\nb = 2\nc = 3', 20);          // a pause on code with nothing wrong in it
	await until(() => window.__margin.coach.C.last?.res === 'none', 'a turn that says nothing', 6000);
	await lineClick(12); await key('Alt', 'h');
	await until(() => !document.querySelector('.ed-hint').hidden, 'a hint');
	await r.page.click('.ed-hint-x');
	await r.page.click('#side-tabs button:nth-child(3)');
	await until(() => /dismissed/.test(document.querySelector('.sys-coach .sys-turn .o')?.textContent || ''), 'the log with the outcome', 8000);
	const log = await ev(() => ({ head: document.querySelector('.sys-coach .sys-head').textContent, state: document.querySelector('.sys-coach-state').textContent, rows: [...document.querySelectorAll('.sys-coach .sys-turn')].map(t => [...t.children].map(c => c.textContent)) }));
	assert.equal(log.head, 'Coach');
	assert.match(log.state, /^calm · \d+ of 60 turns used this hour · model haiku$/);
	assert.ok(log.rows.length >= 2 && log.rows.length <= 20, `${log.rows.length} turns listed`);
	assert.match(log.rows[0][0], /^\d\d:\d\d asked$/);
	assert.deepEqual(log.rows[0].slice(1), ['01_mlp.py:12  Start from what this line must produce.', 'dismissed'], 'the newest first');
	assert.match(log.rows[1][0], /^\d\d:\d\d pause$/);
	assert.deepEqual(log.rows[1].slice(1), ['01_mlp.py:16  nothing', ''], 'a turn that said nothing is listed as such');
	await r.page.click('#side-tabs button:nth-child(1)');
});

test('with the coach switched off in config.json the strip says so, no coach turn is made, and Hint asks the reader\'s own session', async () => {
	const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-coachoff-'));
	fs.mkdirSync(path.join(d2, 'config'), { recursive: true });
	fs.writeFileSync(path.join(d2, 'config/config.json'), JSON.stringify({ claude: { prewarm: false }, coach: { enabled: false, policy: POLICY } }));
	const s2 = await startServer({ dir: d2 }), c2 = course(d2), keep = [r, server];
	try {
		r = await Reader.open(browser, s2, c2.lesson); server = s2;
		await until(() => window.__margin.extensions.find(e => e.workspace).workspace.file && window.__margin.coach.C.loaded, 'the pane and the coach\'s state');
		const s = await strip();
		assert.deepEqual([s.state, s.coach, await ev(() => document.querySelector('.ed-quiet').disabled)], ['off', 'off (config.json)', true]);
		await lineClick(13); await type('\na = 1\nb = 2\nc = 3', 15); await sleep(2300);
		assert.equal(sent().length, 0, 'no coach turn');
		const n = await r.turnsDone();
		await key('Alt', 'h');
		await until(n => (window.__margin.turnsDone || 0) > n, 'an answer from the reader\'s session', 8000, n);
		await until(() => !document.querySelector('.ed-hint').hidden, 'the hint');
		assert.deepEqual([(await strip()).hint.text, sent().length, turns().length], ['Compare this line with the passage.', 0, 1]);
		assert.match(turns()[0].turn, /<question>Give me one hint for line 16 of 01_mlp\.py/);
		await r.page.close();
	} finally { [r, server] = keep; await s2.stop(); fs.rmSync(d2, { recursive: true, force: true }); }
});

test('at 944 x 504, one part at a time: the pane does not open by itself, and the strip holds the whole hint and hides no code', async () => {
	const b2 = await startBrowser({ width: 944, height: 504 }), keep = r;
	const long = Array.from({ length: 60 }, (_, i) => `v${i + 1} = ${i + 1}`).join('\n') + '\n';
	fs.writeFileSync(path.join(c.root, '03_long.py'), long);
	try {
		r = await Reader.open(b2, server, c.lesson);
		await sleep(900);
		assert.deepEqual(await ev(() => [document.getElementById('stage').dataset.dock, !!window.__margin.sideOpen, document.getElementById('stage').dataset.front || 'doc']), ['one', false, 'doc'], 'a lesson, but no room: the document stays');
		await r.click('p', 0); await r.page.keyboard.press('w');
		await until(() => window.__margin.sideOpen && window.__margin.extensions.find(e => e.workspace).workspace.file, 'the pane, asked for');
		await until(() => window.__margin.coach.C.loaded, 'the coach\'s state');
		const pane = await rect('#side');
		assert.equal(Math.round((await rect('.ed-strip')).h), 25, 'one line without a hint');
		await lineClick(12); await type('  # MOCK_HINT');
		await key('Alt', 'h');
		await until(() => !document.querySelector('.ed-hint').hidden, 'the hint', 6000);
		const st = await rect('.ed-strip'), hint = await rect('.ed-hint'), body = await rect('.ed-body'), line = await caretLine();
		assert.ok(Math.round(st.h) <= 64, `the passage line and a hint of two rows at most (${st.h} px)`);
		assert.ok(apart(hint, body) && apart(st, line) && line.b <= body.b + 0.5, 'the hint is under the code and the caret line is in view');
		assert.ok(st.b <= pane.b + 0.5 && st.r <= pane.r + 0.5, 'inside the pane');
		const fits = await ev(() => ['.ed-coach', '.ed-hint'].map(s => { const e = document.querySelector(s); return e.scrollWidth <= e.clientWidth; }));
		assert.deepEqual(fits, [true, true], 'neither line is wider than the pane');
		assert.ok((await rect('.ed-quiet')).r <= pane.r && (await rect('.ed-hint-x')).r <= pane.r, 'the controls at the right end are in reach');
		const t = await ev(() => { const e = document.querySelector('.ed-hint .t'); return { text: e.textContent, title: e.title, whole: e.scrollHeight <= e.clientHeight + 1 }; });
		assert.deepEqual([t.text.length, t.title, t.whole], [140, t.text, true], 'the longest hint can be read whole, without a click');
		await shot('strip-hint-944x504');
		// a long file, the caret on the last line in view: the hint's line appears, the caret's line stays in view
		await r.page.click('.ed-hint-x');
		await r.page.click('.ed-open'); await frame(); await key('Control', 'a'); await key('Control', 'k'); await type('03_long.py\n', 2);
		await until(() => window.__margin.extensions.find(e => e.workspace).workspace.file === '03_long.py', 'the long file');
		const last = await ev(() => { const b = document.querySelector('.ed-body'); return Math.floor((b.scrollTop + b.clientHeight - 4) / 18); });
		await lineClick(last);
		const top0 = (await edState()).top, c0 = (await edState()).caret;
		await key('Alt', 'h');
		await until(() => !document.querySelector('.ed-hint').hidden, 'the hint', 6000);
		const l2 = await caretLine(), b2r = await rect('.ed-body');
		assert.ok(l2.y >= b2r.y && l2.b <= b2r.b + 0.5, `line ${l2.n} is still in view (${l2.b} of ${b2r.b})`);
		assert.equal((await edState()).caret, c0, 'the caret was not moved');
		assert.ok((await edState()).top >= top0);
		// a proposal for a place that is out of view, asked from the document: the code scrolls to the place, the caret stays
		await r.page.click('.ed-hint-x');
		await key('Alt', 'ArrowLeft');
		await askBox('propose the next lines');
		await until(() => window.__margin.coach.C.props.size === 1, 'the proposal');
		await r.page.click('#one-strip');
		await until(() => !document.querySelector('.ed-prop').hidden && document.querySelector('.ed-pmark'), 'its row and its mark');
		await frame();
		const m = await rect('.ed-pmark'), b3 = await rect('.ed-body');
		assert.match(await ev(() => document.querySelector('.ed-prop .where').textContent), /^at the end of 03_long\.py/);
		assert.ok(m.y >= b3.y && m.b <= b3.b + 1, `the place of the proposal is in view (${m.y} in ${b3.y}..${b3.b})`);
		assert.equal((await edState()).caret, c0, 'the caret stayed');
		await shot('proposal-944x504');
		await r.page.click('.ed-discard');
		assert.deepEqual(r.errors, []);
	} finally { await b2.close(); r = keep; fs.rmSync(path.join(c.root, '03_long.py'), { force: true }); }
});

test('no error was logged by the page', () => { assert.deepEqual(r.errors, []); });

test('live: asked to open the editor, the real Claude opens it and does not say it cannot; a coach turn on clean code shows nothing', { skip: !process.env.MARGIN_E2E_LIVE && 'set MARGIN_E2E_LIVE=1 to run against the real Claude Code (the reader\'s account)' }, async () => {
	const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-coachlive-'));
	fs.mkdirSync(path.join(d3, 'config'), { recursive: true });
	fs.writeFileSync(path.join(d3, 'config/config.json'), JSON.stringify({ coach: { minGapSeconds: 0, policy: { pauseMs: 3000 } } }));
	const s3 = await startServer({ dir: d3, live: true }), c3 = course(d3), keep = [r, server];
	try {
		r = await Reader.open(browser, s3, c3.lesson, { timeout: 60e3 }); server = s3;
		await until(() => window.__margin.sideOpen, 'the pane', 20e3);
		await r.page.click('#side-toggle');
		await r.click('p', 0);
		await r.ask('open the editor so we can work on this together', { timeout: 180e3 });
		await until(() => window.__margin.sideOpen && window.__margin.pane === 'code', 'the pane opened by Claude', 10e3);
		for (const e of await r.edits()) assert.doesNotMatch(e.text, /\b(cannot|can't|unable|not able)\b[^.]*\b(open|editor|workspace)/i, 'no note that says it cannot');
		// Three reachable, correct lines after `grads = []`, a pause, one coach turn. (Lines typed after the function's
		// return are unreachable, and the real model says so: seen on 2026-12-20, which is the coach working.)
		await lineClick(10); await type("\n# one gradient per layer, last layer first\nn = len(acts) - 1\nassert n >= 1, 'need at least one layer'", 30);
		const caret = await r.page.evaluate(() => document.querySelector('.ed-text').selectionStart);
		await until(() => window.__margin.coach.C.last, 'the coach turn', 90e3);
		const s = await strip();
		assert.equal((await coach()).last.event, 'pause', 'the pause asked for the turn');
		assert.deepEqual(s.notes, [], 'no note is written into the strip for code with nothing wrong in it');
		// The model's judgement is its own: nothing at all is the usual answer; a single short hint is within the rules.
		assert.ok(s.hint === null || (s.hint.text.length <= 140 && !/\n/.test(s.hint.text)), 'at most one hint of one line: ' + JSON.stringify(s.hint));
		assert.equal(await r.page.evaluate(() => document.querySelector('.ed-text').selectionStart), caret, 'the caret is where the reader left it');
	} finally { [r, server] = keep; await s3.stop(); fs.rmSync(d3, { recursive: true, force: true }); }
});
