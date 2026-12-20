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
	assert.equal(Math.round((await rect('.ed-strip')).h), 23, 'the empty strip is one line');
	await shot('lesson-open');
});

test('"open the editor" opens the pane when it is closed, on the file and the lines Claude names, without taking the keyboard; unsaved text stays within reach', async () => {
	await r.page.click('#side-toggle');
	assert.equal((await ws()).open, false);
	assert.equal(await ev(() => localStorage.getItem('margin.side.' + window.__margin.doc.id)), 'false', 'the reader closed it: remembered for this document');
	await r.click('p', 0);
	await r.ask('open the editor so we can work on this together');
	await until(() => window.__margin.sideOpen && document.querySelector('.ed-mark'), 'the pane with marked lines');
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
	assert.ok(Math.round(stripBox.h) <= 46, `the strip is two lines (${stripBox.h} px)`);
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
