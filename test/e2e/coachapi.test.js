/**
 * coachapi.test.js - the server side of the workspace Claude can open, drive and coach in.
 *
 * No browser: the tests speak the wire format the page will speak (test/e2e/api.js) and read
 * what the stand-in for Claude (test/mock-claude.js) was started with and was sent.
 *
 * Run: MARGIN_BIN=$PWD/target/debug/margin node --test --test-concurrency=1 test/e2e/coachapi.test.js
 * MARGIN_COACH_EXAMPLES=<file> writes the worked examples of README sections 7.8 and 7.9 from this run.
 * MARGIN_E2E_LIVE=1 also runs the two tests named "live" against the real Claude Code, on the
 * reader's account; they are skipped otherwise.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, sleep } from './harness.js';
import { events, post, openDoc, ask } from './api.js';

const CODE = `import numpy as np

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
const LESSON = `# Backpropagation by hand

## 1. The forward pass

Run \`01_mlp.py\`, then read \`02_attn.py\`. The forward pass multiplies by each weight matrix.

## 2. The backward pass

The gradient of a weight matrix is the input transposed times the error; backward() walks the layers in reverse.
`;
const BLOCKS = [
	{ id: 'b1', tag: 'h2', text: '1. The forward pass', section: '1. The forward pass' },
	{ id: 'b2', tag: 'p', text: 'Run 01_mlp.py, then read 02_attn.py. The forward pass multiplies by each weight matrix.', section: '1. The forward pass' },
	{ id: 'b3', tag: 'h2', text: '2. The backward pass', section: '2. The backward pass' },
	{ id: 'b4', tag: 'p', text: 'The gradient of a weight matrix is the input transposed times the error; backward() walks the layers in reverse.', section: '2. The backward pass' },
];

/** course() - a folder of lesson files with a document that names them, two levels under the temporary directory. */
function course(dir) {
	const root = path.join(dir, 'course');
	fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
	fs.writeFileSync(path.join(root, '01_mlp.py'), CODE);
	fs.writeFileSync(path.join(root, '02_attn.py'), 'import numpy as np\n');
	fs.writeFileSync(path.join(root, 'settings.toml'), 'api_key = "not-a-real-key-0000000000"\n');
	fs.writeFileSync(path.join(root, 'docs/lesson.md'), LESSON);
	return { root, lesson: path.join(root, 'docs/lesson.md') };
}

/**
 * boot() - a server with its own configuration, the course opened, the event stream connected.
 * @live: start the real `claude` instead of the stand-in (only the tests named "live").
 */
async function boot(config = {}, env = {}, live = false) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-coach-'));
	fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'config/config.json'), JSON.stringify({ claude: { prewarm: false }, ...config, ...(config.claude ? { claude: { prewarm: false, ...config.claude } } : {}) }));
	const server = await startServer({ dir, env, live });
	const c = course(dir);
	const doc = await openDoc(server, c.lesson, BLOCKS);
	const stream = await events(server, doc.id);
	return { server, dir, ...c, id: doc.id, work: doc.work, stream, stop: async () => { stream.close(); await server.stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

/** body() - what the page sends for a coach turn: the code around the caret, with @edit applied to the caret line. */
function body(event, o = {}) {
	const lines = CODE.split('\n').slice(0, -1);
	const caret = o.caret ?? 12;
	if (o.edit !== undefined) lines[caret - 1] = o.edit;
	return {
		event, attention: { surface: 'editor', idleMs: 8200 },
		file: { path: o.file ?? '01_mlp.py', caret: { line: caret, col: 9 }, unsaved: true, language: 'python', lines: lines.length },
		code: { from: 1, lines },
		change: { sinceMs: 41000, hunks: [{ line: caret, del: [], add: [lines[caret - 1]] }] },
		...o.more,
	};
}

/** coach() - ask for a coach turn and wait for its end. Return: {res, start, end, ops}. */
async function coach(s, event, o = {}) {
	const n = s.stream.all.length;
	const res = await post(s.server, `/api/doc/${s.id}/coach`, body(event, o));
	if (res.status !== 200) return { res };
	const turn = res.json.turn;
	const end = await s.stream.wait(e => e.kind === 'coach' && e.turn === turn && e.type === 'turn_end', o.ms ?? 15e3);
	const evs = s.stream.since(n).filter(e => e.turn === turn);
	return { res, turn, end, start: evs.find(e => e.type === 'turn_start'), ops: evs.filter(e => e.type === 'op'), evs };
}
const coachRuns = s => s.server.mockLog().filter(l => l.coach);
const strip = e => { const { at, ...rest } = e; return rest; };

let s;
const examples = {};
before(async () => { s = await boot({ coach: { minGapSeconds: 0, maxPerHour: 60 } }); });
after(async () => {
	if (process.env.MARGIN_COACH_EXAMPLES) fs.writeFileSync(process.env.MARGIN_COACH_EXAMPLES, JSON.stringify(examples, null, '\t').replaceAll(s.dir, '~/tmp') + '\n');
	await s.stop();
});

test('a folder of lesson files is the workspace, and every question carries one line about it', async () => {
	assert.equal(s.work.mode, 'project');
	assert.equal(s.work.project.root, s.root);
	assert.equal(s.work.project.git, false);
	const r = await ask(s.server, s.stream, s.id, 'why is there a bias');
	assert.equal(r.end.ok, true);
	const turn = s.server.mockLog().filter(l => l.turn).at(-1).turn;
	const line = /<workspace-state [^>]*\/>/.exec(turn)[0];
	assert.equal(line, `<workspace-state root="${s.root}" kind="folder" pane="closed" files="01_mlp.py 02_attn.py settings.toml @scratch/scratch.py"/>`);
	assert.match(turn, /^<document [^\n]*\/>\n<workspace-state /, 'right after the document line');
	assert.ok(!turn.includes('<workspace>'), 'the long workspace section is sent only with the pane open');
	examples.state = line.replace(s.root, '~/course');
	// Once the reader has a scratch file, Claude is told where it is and may read it; before that, neither.
	const dirs = () => s.server.mockLog().filter(l => l.argv).at(-1)?.argv.filter((x, i, v) => v[i - 1] === '--add-dir') || [];
	const scratch = path.join(s.server.dir, 'data/work', s.id);
	assert.equal(dirs().includes(scratch), false);
	fs.mkdirSync(scratch, { recursive: true }); fs.writeFileSync(path.join(scratch, 'scratch.py'), 'Z = 1\n');
	assert.equal((await ask(s.server, s.stream, s.id, 'what is in my scratch file')).end.ok, true);
	assert.ok(s.server.mockLog().filter(l => l.turn).at(-1).turn.includes(` scratch="${scratch}"/>`));
	assert.equal(dirs().includes(scratch), true);
	fs.rmSync(scratch, { recursive: true });
});

test('asked to open the editor, Claude opens it: the page gets an <open> op', async () => {
	const r = await ask(s.server, s.stream, s.id, 'open the editor so we can work on this together');
	assert.deepEqual(r.ops.map(o => [o.tag, o.content]), [['open', '']]);
	const start = r.events.find(e => e.type === 'start');
	assert.deepEqual(start.attrs, { tab: 'code', file: '01_mlp.py', line: '3', end: '6' });
	assert.equal(r.end.ok, true);
	examples.open = r.events.filter(e => e.type === 'start' || e.type === 'end').map(strip);

	const t = await ask(s.server, s.stream, s.id, 'open the terminal');
	assert.deepEqual(t.events.find(e => e.type === 'start').attrs, { tab: 'term' });

	// the pane open on another file: the line says so, and Claude opens what the reader named
	const f = await ask(s.server, s.stream, s.id, 'open file=02_attn.py', { pane: { open: true, tab: 'term', file: '01_mlp.py' } });
	assert.equal(f.events.find(e => e.type === 'start').attrs.file, '02_attn.py');
	assert.match(s.server.mockLog().filter(l => l.turn).at(-1).turn, / pane="open" tab="term" file="01_mlp\.py" files="/);
});

test('the system prompt names the workspace tags and the rule to open', async () => {
	const argv = s.server.mockLog().find(l => l.argv?.includes('stream-json')).argv;
	const sys = argv[argv.indexOf('--system-prompt') + 1];
	assert.match(sys, /^You are the writing hand of Margin/);
	for (const tag of ['<open ', '<propose ', '<hint ', '<goto ', '<step ', '<none']) assert.ok(sys.includes(tag), tag);
	assert.match(sys, /do it with <open\/>\. Never answer that you cannot/);
	assert.ok(!/only (ever )?edit the document|cannot open/i.test(sys));
});

test('an op that names a file outside the workspace is dropped; the rest of the reply goes on', async () => {
	const r = await ask(s.server, s.stream, s.id, 'open outside the project');
	const dropped = r.events.filter(e => e.type === 'dropped');
	assert.deepEqual(dropped.map(d => [d.tag, d.why]), [['open', 'outside the workspace'], ['propose', 'outside the workspace']]);
	const ids = dropped.map(d => d.id);
	assert.equal(r.events.filter(e => ids.includes(e.id) && e.type !== 'dropped').length, 0, 'no start, delta or end of a dropped op');
	assert.ok(!JSON.stringify(r.events.filter(e => e.type !== 'turn_end')).includes('* * * * *'), 'the code of the dropped proposal is no op for the page');
	assert.deepEqual(r.ops.map(o => o.tag), ['note']);
	assert.match(r.ops[0].content, /outside the workspace/);
	assert.equal(r.end.ok, true);
	assert.match(s.server.log(), /dropped <open> from a reply: "\.\.\/\.\.\/etc\/passwd" is outside the workspace/);
	assert.match(s.server.log(), /dropped <propose> from a reply: "\/etc\/cron\.d\/margin" is outside the workspace/);
	examples.dropped = dropped.map(strip)[0];
});

test('the other workspace tags reach the page as Claude wrote them', async () => {
	const p = await ask(s.server, s.stream, s.id, 'propose a starter for it');
	assert.deepEqual(p.events.find(e => e.type === 'start').attrs, { file: '01_mlp.py', at: 'end', label: 'starter for total()' });
	assert.equal(p.ops[0].content, 'def total(a, b):\n    if a < b and b > 0:\n        return "</note> and <hint> stay as typed"\n    return a + b\n', 'code is taken as typed');
	assert.deepEqual(p.ops.map(o => o.tag), ['propose']);
	examples.propose = p.events.filter(e => e.type === 'start' || e.type === 'end').map(strip);

	const h = await ask(s.server, s.stream, s.id, 'give me a hint');
	assert.deepEqual([h.ops[0].tag, h.ops[0].content, h.events.find(e => e.type === 'start').attrs], ['hint', 'Compare this line with the passage.', { file: '01_mlp.py', line: '3', level: '1', block: 'b1' }]);

	const g = await ask(s.server, s.stream, s.id, 'goto the passage');
	assert.deepEqual(g.ops.map(o => o.tag), ['goto', 'note'], 'a <goto> written without "/" does not swallow what follows');

	const w = await ask(s.server, s.stream, s.id, 'walk me through it');
	assert.deepEqual(w.ops.map(o => [o.tag, o.content]), [['step', 'First, the inputs.'], ['step', 'Then the sum.'], ['step', 'Last, the result.']]);
	assert.deepEqual(w.events.filter(e => e.type === 'start')[0].attrs, { block: 'b1', file: '01_mlp.py', start: '1', end: '2', title: 'Mock walk' });

	const n = await ask(s.server, s.stream, s.id, 'say nothing');
	assert.deepEqual(n.ops.map(o => o.tag), ['none']);
	assert.equal(n.events.find(e => e.type === 'start').attrs.why, 'the context already answers it');
});

test('clean code: a coach turn runs and shows nothing', async () => {
	const r = await coach(s, 'pause', { edit: '        grads.append(acts[i].T @ d)' });
	assert.equal(r.res.status, 200);
	assert.equal(r.res.json.started, true);
	assert.deepEqual(strip(r.start), { kind: 'coach', type: 'turn_start', turn: r.turn, event: 'pause' });
	assert.equal(r.ops.length, 0, 'no visible op');
	assert.deepEqual([r.end.ok, r.end.none, r.end.ops, r.end.dropped], [true, true, [], []]);
	assert.ok(r.end.ms >= 0 && r.end.chars > 300 && r.end.chars <= 3000, `message of ${r.end.chars} characters`);
	examples.none = [strip(r.start), strip(r.end)];
});

test('a coach turn is one short Claude call: no tools, the small model, no cache, the store directory', async () => {
	const run = s.server.mockLog().filter(l => l.argv && !l.argv.includes('stream-json')).at(-1);
	const arg = name => run.argv[run.argv.indexOf(name) + 1];
	assert.equal(arg('--tools'), '');
	assert.equal(arg('--model'), 'haiku');
	assert.equal(arg('--effort'), 'low');
	assert.equal(arg('--setting-sources'), '', 'no settings file, hook or CLAUDE.md is loaded');
	assert.equal(arg('--permission-mode'), 'dontAsk');
	assert.ok(run.argv.includes('--no-session-persistence'));
	assert.match(arg('--system-prompt'), /^You are the coach of Margin/);
	assert.equal(run.env.DISABLE_PROMPT_CACHING, '1');
	assert.equal(run.cwd, path.join(s.dir, 'data/docs', s.id), 'not the project: nothing of it is loaded');

	const msg = coachRuns(s).at(-1).coach;
	assert.match(msg, /^<coach event="pause" idle="8 s" turns="1 of 60 this hour"/);
	assert.match(msg, /<file path="01_mlp\.py" lines="13" caret="12:9" unsaved="yes" language="python"\/>/);
	assert.match(msg, /\n>  12          grads\.append\(acts\[i\]\.T @ d\)\n/, 'the caret line is marked');
	assert.match(msg, /<passage block="b4" section="2\. The backward pass" found-by="names backward\(\)">\nThe gradient of a weight matrix/, 'the passage is looked up on the server');
	assert.ok(!msg.includes(s.dir), 'no absolute path of the reader');
	assert.ok(msg.length <= 3000);
	examples.message = msg;

	// the session of direct questions gets the same flag
	const session = s.server.mockLog().find(l => l.argv?.includes('stream-json')).argv;
	assert.equal(session[session.indexOf('--setting-sources') + 1], '');
});

test('a marker in the code: one hint on that line, cut at 140 characters', async () => {
	const r = await coach(s, 'pause', { edit: '        grads.append(acts[i] @ d)  # MOCK_HINT' });
	assert.equal(r.ops.length, 1);
	const op = r.ops[0];
	assert.deepEqual([op.kind, op.type, op.tag, op.id, op.event], ['coach', 'op', 'hint', `${r.turn}-1`, 'pause']);
	assert.deepEqual(op.attrs, { file: '01_mlp.py', line: '12', level: '1', block: 'b4' });
	assert.equal([...op.content].length, 140);
	assert.equal(op.cut, true);
	assert.equal(op.content, 'Compare the shapes on both sides of the product on this line with the formula in the comment above it: the rows of the first must match the…');
	assert.deepEqual([r.end.ok, r.end.none, r.end.ops], [true, false, ['hint']]);
	examples.hint = [strip(op), strip(r.end)];

	// the next turn is told about it, and the stand-in then goes one level up
	const again = await coach(s, 'pause', { edit: '        grads.append(acts[i] @ d)  # MOCK_HINT' });
	assert.match(coachRuns(s).at(-1).coach, /<hints>\n\[\d+ s ago, line 12, level 1, shown\] Compare the shapes/);
	assert.equal(again.ops[0].attrs.level, '2');
});

test('tags a coach turn may not use are dropped', async () => {
	const r = await coach(s, 'save', { edit: '        grads.append(acts[i] @ d)  # MOCK_EXTRA' });
	assert.deepEqual(r.ops.map(o => [o.tag, o.content]), [['hint', 'Look at the right-hand side of this line.']]);
	assert.deepEqual(r.end.dropped, [
		{ tag: 'open', why: 'not a coach tag' }, { tag: 'propose', why: 'not a coach tag' }, { tag: 'run', why: 'not a coach tag' },
		{ tag: 'step', why: 'not a coach tag' }, { tag: 'hint', why: 'one a turn' },
	]);
	assert.ok(!JSON.stringify(r.evs).includes('rm -rf'), 'nothing of a dropped op reaches the page');
	assert.match(s.server.log(), new RegExp(`coach turn ${r.turn}: dropped <run> \\(not a coach tag\\)`));
	examples.dropped_coach = strip(r.end);

	// a goto and a note are coach tags; their block must exist
	const g = await coach(s, 'pause', { edit: '        grads.append(acts[i] @ d)  # MOCK_GOTO' });
	assert.deepEqual(g.ops.map(o => [o.tag, o.attrs.block ?? o.attrs.after]), [['hint', 'b4'], ['goto', 'b4']]);
	const n = await coach(s, 'pause', { edit: '        grads.append(acts[i] @ d)  # MOCK_NOTE' });
	assert.deepEqual(n.ops.map(o => [o.tag, o.attrs.after, o.content]), [['note', 'b4', '<p>The sum runs over the rows, <b>not</b> the columns.</p>']]);
	const b = await coach(s, 'pause', { edit: '        grads.append(acts[i] @ d)  # MOCK_BADBLOCK' });
	assert.deepEqual(b.end.dropped, [{ tag: 'goto', why: 'unknown block' }, { tag: 'note', why: 'unknown block' }]);
	assert.deepEqual(b.ops.map(o => [o.tag, o.attrs]), [['hint', { file: '01_mlp.py', line: '12', level: '1' }]], 'the hint stays, without the block it named');
	// a reply without tags shows nothing
	const c = await coach(s, 'pause', { edit: '        grads.append(acts[i] @ d)  # MOCK_CHAT' });
	assert.deepEqual([c.ops.length, c.end.ok, c.end.none], [0, true, false]);
});

test('a failed run: the terminal output goes with the turn, credentials hidden', async () => {
	const more = { terminal: { command: 'python 01_mlp.py', tail: 'Traceback (most recent call last):\n  File "01_mlp.py", line 12, in backward\nValueError: matmul: shapes (4,3) and (4,2)\nAPI_TOKEN=abcdef0123456789abcdef' } };
	const r = await coach(s, 'fail', { edit: '        grads.append(acts[i] @ d)  # sk-ant-REDACTME0123456789abcdef', more });
	const msg = coachRuns(s).at(-1).coach;
	assert.match(msg, /<terminal failed="yes" command="python 01_mlp\.py">\n/);
	assert.match(msg, /ValueError: matmul: shapes \(4,3\) and \(4,2\)/);
	assert.ok(!msg.includes('abcdef0123456789abcdef'), 'a value after a key name is hidden in terminal output');
	assert.ok(!msg.includes('REDACTME0123456789'), 'a word that looks like a key is hidden in the code');
	assert.deepEqual(r.ops.map(o => [o.tag, o.attrs.line]), [['hint', '12']]);
	// without a failure the terminal is not sent
	await coach(s, 'pause', { edit: '        grads.append(acts[i].T @ d)', more });
	assert.ok(!coachRuns(s).at(-1).coach.includes('<terminal'));
});

test('a direct question kills the coach turn in flight', async () => {
	const n = s.stream.all.length;
	const res = await post(s.server, `/api/doc/${s.id}/coach`, body('pause', { edit: '        x = 1  # MOCK_SLOW' }));
	assert.equal(res.status, 200);
	await sleep(250);                                                    // the stand-in is running and waits 5 s
	const busy = await post(s.server, `/api/doc/${s.id}/coach`, body('pause'));
	assert.deepEqual([busy.status, busy.json.reason], [429, 'busy'], 'one coach process per document');
	const t0 = performance.now();
	const r = await ask(s.server, s.stream, s.id, 'why is there a bias');
	const end = await s.stream.wait(e => e.kind === 'coach' && e.turn === res.json.turn && e.type === 'turn_end', 3e3);
	assert.deepEqual([end.ok, end.error, end.ops], [false, 'stopped: question', []]);
	assert.ok(end.at - t0 < 1500, `the turn ended ${Math.round(end.at - t0)} ms after the question, not after the stand-in's 5 s`);
	assert.equal(r.end.ok, true, 'the question is answered');
	assert.equal(s.stream.since(n).filter(e => e.kind === 'coach' && e.type === 'op').length, 0);
	await sleep(150);
	assert.equal(s.server.mockLog().filter(l => l.killed).length, 1, 'the process was sent SIGTERM');
	examples.stopped = strip(end);
});

test('while Claude answers a question no coach turn starts by itself', async () => {
	const turn = 'tslow1';
	await post(s.server, `/api/doc/${s.id}/ask`, { turn, question: 'slow answer', focus: { block: { id: 'b2', tag: 'p', text: 'A passage.' }, source: 'click', confidence: 0.95 } });
	await s.stream.wait(e => e.turn === turn && e.type === 'delta', 5e3);
	const before = coachRuns(s).length;
	const r = await post(s.server, `/api/doc/${s.id}/coach`, body('pause'));
	assert.deepEqual([r.status, r.json.reason, r.json.wait], [429, 'question', 2]);
	assert.equal(coachRuns(s).length, before);
	await post(s.server, `/api/doc/${s.id}/stop`, {});
	await s.stream.wait(e => e.turn === turn && e.type === 'turn_end', 5e3);
	assert.equal((await coach(s, 'pause')).res.status, 200, 'and afterwards it does');
});

test('POST /coach/stop ends the turn; a Hint request replaces a turn in flight', async () => {
	let res = await post(s.server, `/api/doc/${s.id}/coach`, body('pause', { edit: '        x = 1  # MOCK_SLOW' }));
	await sleep(200);
	const st = await post(s.server, `/api/doc/${s.id}/coach/stop`, {});
	assert.deepEqual([st.status, st.json], [200, { stopped: true }]);
	let end = await s.stream.wait(e => e.kind === 'coach' && e.turn === res.json.turn && e.type === 'turn_end', 3e3);
	assert.equal(end.error, 'stopped: stop');
	assert.deepEqual((await post(s.server, `/api/doc/${s.id}/coach/stop`, {})).json, { stopped: false });

	res = await post(s.server, `/api/doc/${s.id}/coach`, body('pause', { edit: '        x = 1  # MOCK_SLOW' }));
	await sleep(200);
	const same = await post(s.server, `/api/doc/${s.id}/coach`, { ...body('asked'), turn: res.json.turn });
	assert.deepEqual([same.status, same.json.reason], [409, 'turn'], 'the id of the running turn cannot be used again');
	const asked = await post(s.server, `/api/doc/${s.id}/coach`, { ...body('asked', { edit: '        grads.append(acts[i] @ d)' }), turn: 'chint1' });
	assert.deepEqual([asked.status, asked.json], [200, { turn: 'chint1', started: true, replaced: res.json.turn }]);
	end = await s.stream.wait(e => e.kind === 'coach' && e.turn === res.json.turn && e.type === 'turn_end', 3e3);
	assert.equal(end.error, 'stopped: replaced');
	const hint = await s.stream.wait(e => e.kind === 'coach' && e.turn === 'chint1' && e.type === 'op', 5e3);
	assert.deepEqual([hint.tag, hint.id, hint.event, hint.content], ['hint', 'chint1-1', 'asked', 'Start from what this line must produce.']);
	await s.stream.wait(e => e.kind === 'coach' && e.turn === 'chint1' && e.type === 'turn_end', 5e3);
});

test('a file that holds settings never starts a turn', async () => {
	const before = coachRuns(s).length;
	for (const [event, file] of [['pause', 'settings.toml'], ['asked', '.env'], ['save', 'deploy/credentials.py']]) {
		const res = await post(s.server, `/api/doc/${s.id}/coach`, body(event, { file }));
		assert.equal(res.status, 204, file);
		assert.equal(res.headers.get('x-margin-reason'), 'settings file: never sent without being asked');
		assert.equal(res.text, '');
	}
	await sleep(100);
	assert.equal(coachRuns(s).length, before, 'Claude was not started');
	// a file outside the workspace, a body the server cannot use
	assert.deepEqual([(await post(s.server, `/api/doc/${s.id}/coach`, body('pause', { file: '../other/a.py' }))).status, (await post(s.server, `/api/doc/${s.id}/coach`, body('pause', { file: '/etc/passwd' }))).json.reason], [403, 'outside']);
	assert.equal((await post(s.server, `/api/doc/${s.id}/coach`, body('typing'))).status, 400);
	assert.equal((await post(s.server, `/api/doc/${s.id}/coach`, { event: 'pause', file: { path: '01_mlp.py' } })).status, 400);
	assert.equal((await post(s.server, '/api/doc/nosuchdoc/coach', body('pause'))).status, 404);
});

test('what became of a hint is logged with its turn; the log holds no code beyond the reply', async () => {
	const r = await coach(s, 'pause', { edit: '        grads.append(acts[i] @ d)  # MOCK_HINT' });
	const hint = r.ops[0].id;
	const out = await post(s.server, `/api/doc/${s.id}/coach/outcome`, { hint, outcome: 'accepted' });
	assert.deepEqual([out.status, out.json], [200, { ok: true, known: true }]);
	assert.equal((await post(s.server, `/api/doc/${s.id}/coach/outcome`, { hint, outcome: 'liked' })).status, 400);
	assert.equal((await post(s.server, `/api/doc/${s.id}/coach/outcome`, { outcome: 'ignored' })).status, 400);

	const log = await (await s.server.api(`/api/doc/${s.id}/coach/log?n=3`)).json();
	assert.equal(log.turns.length, 3);
	const last = log.turns.at(-1);
	assert.deepEqual([last.turn, last.event, last.ok, last.kept, last.dropped, last.none, last.outcome, last.file, last.line, last.model], [r.turn, 'pause', true, ['hint'], [], false, 'accepted', '01_mlp.py', 12, 'haiku']);
	assert.match(last.reply, /^<hint file="01_mlp\.py" line="12" level="[12]" block="b4">Compare the shapes/);
	assert.ok(last.chars > 300 && last.ms >= 0 && last.t > 1.7e12 && last.passage.block === 'b4');
	assert.deepEqual(Object.keys(last).sort(), ['chars', 'dropped', 'event', 'file', 'kept', 'leftOut', 'line', 'model', 'ms', 'none', 'ok', 'outcome', 'outcomeAt', 'passage', 'reply', 't', 'turn']);
	assert.deepEqual([log.state.enabled, log.state.model, log.state.maxPerHour, log.state.minGapSeconds, log.state.timeoutSeconds, log.state.running, log.state.settingSources], [true, 'haiku', 60, 0, 20, null, '']);
	assert.ok(log.state.usedThisHour >= 10);
	examples.log = last;

	// on disk: one JSON line a turn, private, and none of the code that was sent
	const file = path.join(s.dir, 'data/docs', s.id, 'coach.log');
	const text = fs.readFileSync(file, 'utf8');
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	for (const l of text.trim().split('\n')) JSON.parse(l);
	assert.ok(!text.includes('np.tanh') && !text.includes('reversed(range'), 'the code window is not logged');
	// the next turn is told the outcome
	await coach(s, 'pause', { edit: '        grads.append(acts[i] @ d)  # MOCK_HINT' });
	assert.match(coachRuns(s).at(-1).coach, /level [12], accepted\] Compare the shapes/);
	// the stopped turns are in the log too
	const all = await (await s.server.api(`/api/doc/${s.id}/coach/log?n=500`)).json();
	assert.ok(all.turns.some(t => t.ok === false && t.error === 'stopped: question'));
});

test('which passage a place in the code belongs to: answered locally', async () => {
	const lines = CODE.split('\n');
	const at = async (caret, file = '01_mlp.py') => (await post(s.server, `/api/doc/${s.id}/work/passage`, { file, caret, from: 1, lines })).json.passage;
	assert.deepEqual(await at(12), { block: 'b4', section: '2. The backward pass', how: 'names backward()', step: 2, others: [] });
	assert.deepEqual(await at(1), { block: 'b2', section: '1. The forward pass', how: 'names 01_mlp.py', step: 4, others: [] });
	assert.equal(await at(1, 'unnamed.py'), null);
	assert.equal((await post(s.server, `/api/doc/${s.id}/work/passage`, { caret: 3 })).status, 400);
	const before = s.server.mockLog().length;
	const t0 = performance.now();
	for (let i = 0; i < 50; i++) await at(12);
	const ms = (performance.now() - t0) / 50;
	assert.ok(ms < 20, `${ms.toFixed(2)} ms a lookup over HTTP`);
	assert.equal(s.server.mockLog().length, before, 'Claude is not started for it');
	examples.passage = await at(12);
});

test('ceilings: the gap between turns, the number per hour, the switch', async () => {
	// defaults: 15 s between two turns of a document
	let c = await boot();
	try {
		assert.equal((await coach(c, 'pause')).res.status, 200);
		const r = await post(c.server, `/api/doc/${c.id}/coach`, body('pause'));
		assert.equal(r.status, 429);
		assert.equal(r.json.reason, 'gap');
		assert.ok(r.json.wait >= 13 && r.json.wait <= 15, `wait ${r.json.wait} s`);
		assert.equal(r.headers.get('retry-after'), String(r.json.wait));
		examples.gap = r.json;
		// the reader pressed Hint: outside the gap
		const h = await coach(c, 'asked');
		assert.deepEqual([h.res.status, h.ops.map(o => o.tag)], [200, ['hint']]);
		assert.equal(coachRuns(c).length, 2);
	} finally { await c.stop(); }

	// two an hour
	c = await boot({ coach: { minGapSeconds: 0, maxPerHour: 2 } });
	try {
		assert.equal((await coach(c, 'pause')).res.status, 200);
		assert.equal((await coach(c, 'save')).res.status, 200);
		const r = await post(c.server, `/api/doc/${c.id}/coach`, body('pause'));
		assert.deepEqual([r.status, r.json.reason], [429, 'hour']);
		assert.ok(r.json.wait > 3590 && r.json.wait <= 3600, `wait ${r.json.wait} s`);
		examples.hour = r.json;
		assert.equal((await coach(c, 'asked')).res.status, 200, 'the Hint key is outside the number');
		assert.match(coachRuns(c).at(-1).coach, /^<coach event="asked" [^>]*turns="2 of 2 this hour"/);
		assert.equal(coachRuns(c).length, 3);
	} finally { await c.stop(); }

	// switched off: nothing starts, asked or not
	c = await boot({ coach: { enabled: false } });
	try {
		for (const event of ['pause', 'asked']) {
			const r = await post(c.server, `/api/doc/${c.id}/coach`, body(event));
			assert.deepEqual([r.status, r.json.reason], [403, 'off']);
		}
		examples.off = (await post(c.server, `/api/doc/${c.id}/coach`, body('pause'))).json;
		assert.equal(coachRuns(c).length, 0);
		// direct questions and the workspace tags still work
		assert.deepEqual((await ask(c.server, c.stream, c.id, 'open the editor')).ops.map(o => o.tag), ['open']);
	} finally { await c.stop(); }
});

test('a coach turn that takes too long is given up', async () => {
	const c = await boot({ coach: { timeoutSeconds: 1 } });
	try {
		const r = await coach(c, 'pause', { edit: '        x = 1  # MOCK_SLOW' });
		assert.deepEqual([r.end.ok, r.end.error, r.ops.length], [false, 'Claude took too long', 0]);
		assert.ok(r.end.ms >= 1000 && r.end.ms < 2500, `${r.end.ms} ms`);
	} finally { await c.stop(); }
});

test('settings sources: the flag follows the configuration', async () => {
	const flagOf = l => l.argv.includes('--setting-sources') ? l.argv[l.argv.indexOf('--setting-sources') + 1] : undefined;
	let c = await boot({ claude: { settingSources: 'user' } });
	try {
		await ask(c.server, c.stream, c.id, 'why is there a bias');
		await coach(c, 'pause');
		assert.deepEqual(c.server.mockLog().filter(l => l.argv).map(flagOf), ['user', 'user']);
	} finally { await c.stop(); }
	c = await boot({ claude: { settingSources: null } });
	try {
		await ask(c.server, c.stream, c.id, 'why is there a bias');
		await coach(c, 'pause');
		assert.deepEqual(c.server.mockLog().filter(l => l.argv).map(flagOf), [undefined, undefined], 'null leaves the flag out');
	} finally { await c.stop(); }
});

test('settings sources: a sign-in that needs the settings files is retried once without the flag', async () => {
	// first use is a direct question
	let c = await boot({}, { MOCK_CLAUDE_NEEDS_SETTINGS: '1' });
	const withFlag = l => l.argv.includes('--setting-sources');
	try {
		const r = await ask(c.server, c.stream, c.id, 'why is there a bias');
		assert.equal(r.end.ok, true, JSON.stringify(r.end));
		assert.deepEqual(r.ops.map(o => o.tag), ['note']);
		assert.deepEqual(c.server.mockLog().filter(l => l.argv).map(withFlag), [true, false], 'started with the flag, then once more without');
		assert.match(c.server.log(), /Claude Code did not start with --setting-sources \(Not logged in · Please run \/login\)\. Starting it without the flag for the rest of this run/);
		// remembered for the life of the server: the coach turn does not try the flag again
		const h = await coach(c, 'pause', { edit: '        grads.append(acts[i] @ d)  # MOCK_HINT' });
		assert.equal(h.ops.length, 1);
		assert.deepEqual(c.server.mockLog().filter(l => l.argv).map(withFlag), [true, false, false]);
		assert.equal((c.server.log().match(/did not start with --setting-sources/g) || []).length, 1, 'said once');
		assert.equal((await (await c.server.api(`/api/doc/${c.id}/coach/log`)).json()).state.settingSources, null);
	} finally { await c.stop(); }

	// first use is a coach turn
	c = await boot({}, { MOCK_CLAUDE_NEEDS_SETTINGS: '1' });
	try {
		const h = await coach(c, 'pause', { edit: '        grads.append(acts[i] @ d)  # MOCK_HINT' });
		assert.deepEqual([h.end.ok, h.ops.length], [true, 1]);
		assert.deepEqual(c.server.mockLog().filter(l => l.argv).map(withFlag), [true, false]);
		const r = await ask(c.server, c.stream, c.id, 'why is there a bias');
		assert.equal(r.end.ok, true);
		assert.deepEqual(c.server.mockLog().filter(l => l.argv).map(withFlag), [true, false, false]);
	} finally { await c.stop(); }

	// a Claude Code that does not know the flag
	c = await boot({}, { MOCK_CLAUDE_OLD_CLI: '1' });
	try {
		const r = await ask(c.server, c.stream, c.id, 'why is there a bias');
		assert.equal(r.end.ok, true, JSON.stringify(r.end));
		assert.deepEqual(c.server.mockLog().filter(l => l.argv).map(withFlag), [true, false]);
		assert.match(c.server.log(), /did not start with --setting-sources \(.*unknown option/);
	} finally { await c.stop(); }
});

test('a second document of the same directory works in the same folder', async () => {
	const part2 = path.join(s.root, 'docs/part2.md');
	fs.writeFileSync(part2, '# Part 2\n\nThis part continues with attention and names no file.\n');
	const d = await openDoc(s.server, part2, []);
	assert.deepEqual([d.work.mode, d.work.project.root], ['project', s.root]);
	assert.match(JSON.stringify(d.work.reasons), /other documents of this directory work in this folder/);
});

// ------------------------------------------------------------------------------------ the real service
// Skipped unless MARGIN_E2E_LIVE=1. A model's reply varies, so these assert what the protocol
// promises and print what came back for a person to read.
const LIVE = !!process.env.MARGIN_E2E_LIVE;

test('live: asked to open the editor, Claude replies with <open>', { skip: !LIVE }, async () => {
	const c = await boot({}, {}, true);
	try {
		const r = await ask(c.server, c.stream, c.id, 'Open the editor so we can work on backward() together.', {}, 90e3);
		console.log('live reply:', r.end.text);
		assert.equal(r.end.ok, true, JSON.stringify(r.end));
		const open = r.events.find(e => e.type === 'start' && e.tag === 'open');
		assert.ok(open, `no <open> in: ${r.end.text}`);
		assert.ok(!open.attrs.file || ['01_mlp.py', '02_attn.py'].includes(open.attrs.file), `opened ${open.attrs.file}`);
		assert.equal(r.events.filter(e => e.type === 'dropped').length, 0);
	} finally { await c.stop(); }
});

test('live: a coach turn replies with coach tags only, a hint of one line', { skip: !LIVE }, async () => {
	const c = await boot({ coach: { minGapSeconds: 0, timeoutSeconds: 40 } }, {}, true);
	try {
		for (const [name, edit] of [['correct line', '        grads.append(acts[i].T @ d)'], ['wrong line', '        grads.append(acts[i] @ d)']]) {
			const r = await coach(c, 'pause', { edit, ms: 60e3 });
			assert.equal(r.res.status, 200);
			const log = (await (await c.server.api(`/api/doc/${c.id}/coach/log?n=1`)).json()).turns[0];
			console.log(`live coach turn, ${name}: ${r.end.ms} ms, reply: ${log.reply}`);
			assert.equal(r.end.ok, true, JSON.stringify(r.end));
			for (const op of r.ops) assert.ok(['hint', 'goto', 'note'].includes(op.tag), op.tag);
			for (const op of r.ops.filter(o => o.tag === 'hint')) assert.ok([...op.content].length <= 140);
			assert.ok(r.ops.filter(o => o.tag === 'hint').length <= 1);
		}
	} finally { await c.stop(); }
});
