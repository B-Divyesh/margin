/**
 * stopsteer.test.js - Stop and steering keep every answer under its own question.
 *
 * Claude Code takes a question written into a running turn at the turn's next step. Stopped
 * before that step, the question is still queued: Claude Code 2.1.358 cancels it when the
 * interrupt carries cancel_queued; a CLI that does not would answer it later, into whatever turn
 * reads next. Each case runs against three stand-ins (test/mock-claude.js):
 *
 *   current     names the messages a result answers, sends command_lifecycle, cancels queued ones
 *   no-cancel   names and frames, but ignores cancel_queued (the queued question runs afterwards)
 *   legacy      names nothing, no frames, no cancel_queued
 *
 * No browser. Run: node --test --test-concurrency=1 test/e2e/stopsteer.test.js
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, sleep } from './harness.js';
import { events, post, openDoc, ask } from './api.js';

const BLOCKS = [{ id: 'b1', tag: 'p', text: 'Attention scores are dot products of queries and keys.', section: '' }];
const FOCUS = { block: { id: 'b1', tag: 'p', text: BLOCKS[0].text }, source: 'click', confidence: 0.95 };
const MODES = { current: {}, 'no-cancel': { MOCK_CLAUDE_NO_CANCEL: '1' }, legacy: { MOCK_CLAUDE_LEGACY: '1' } };
const servers = [];
after(async () => { for (const s of servers) await s.stop(); });

/** setup() - a server with the stand-in in @mode, one open document, its event stream. */
async function setup(mode) {
	const server = await startServer({ env: MODES[mode] });
	servers.push(server);
	const file = path.join(server.dir, 'lesson.md');
	fs.writeFileSync(file, '# Lesson\n\n' + BLOCKS[0].text + '\n');
	const doc = await openDoc(server, file, BLOCKS);
	const stream = await events(server, doc.id);
	const q = (question, extra) => ask(server, stream, doc.id, question, { focus: FOCUS, ...extra });
	const notes = r => r.ops.filter(o => o.tag === 'note').map(o => o.content);
	return { server, doc, stream, q, notes, starts: () => server.mockLog().filter(l => l.argv?.includes('stream-json')).length };
}

for (const mode of Object.keys(MODES)) {
	test(`${mode}: steer, then Stop; every later answer belongs to its own question`, async () => {
		const { server, doc, stream, q, notes } = await setup(mode);
		await q('warm up');
		const turn = 'tslowA';
		await post(server, `/api/doc/${doc.id}/ask`, { turn, question: 'a slow answer please', focus: FOCUS });
		await stream.wait(e => e.turn === turn && e.type === 'delta');
		const s = await post(server, `/api/doc/${doc.id}/ask`, { turn: 'tB', question: 'what is a query', focus: FOCUS });
		assert.deepEqual(s.json, { turn, steered: true });
		await sleep(100);
		assert.deepEqual((await post(server, `/api/doc/${doc.id}/stop`, {})).json, { stopped: true });
		const end = await stream.wait(e => e.turn === turn && e.type === 'turn_end', 5000);
		assert.equal(end.error, 'stopped');
		const interrupts = server.mockLog().filter(l => l.control === 'interrupt');
		assert.ok(interrupts.length >= 1 && interrupts.every(l => l.cancel_queued === true), 'Stop cancels what is queued');
		// the next two questions: each gets its own answer, and nothing of the steered one shows anywhere
		const d = await q('what is a matrix');
		assert.equal(d.end.ok, true, JSON.stringify(d.end));
		assert.deepEqual(notes(d).map(n => /Mock answer to <b>([^<]*)<\/b>/.exec(n)?.[1]), ['what is a matrix']);
		assert.ok(d.end.ms > 0);
		const e = await q('what is a vector');
		assert.deepEqual(notes(e).map(n => /Mock answer to <b>([^<]*)<\/b>/.exec(n)?.[1]), ['what is a vector']);
		const shown = stream.all.filter(x => x.type === 'end' && x.tag === 'note').map(x => x.content).join('\n');
		assert.ok(!/what is a query/.test(shown), 'the stopped question never reaches the page');
		const answeredB = server.mockLog().some(l => l.turn?.includes('<question>what is a query</question>'));
		if (mode === 'current') assert.ok(!answeredB, 'cancelled before Claude answered it');
	});

	test(`${mode}: Stop, then a question at once; it waits for the stopped turn and gets its own answer`, async () => {
		const { server, doc, stream, q, notes } = await setup(mode);
		const turn = 'tslowF';
		await post(server, `/api/doc/${doc.id}/ask`, { turn, question: 'a slow answer please', focus: FOCUS });
		await stream.wait(e => e.turn === turn && e.type === 'delta');
		const stop = await post(server, `/api/doc/${doc.id}/stop`, {});
		const g = await post(server, `/api/doc/${doc.id}/ask`, { turn: 'tG', question: 'what is a key', focus: FOCUS });          // at once: the stopped turn has not ended yet
		assert.equal(stop.json.stopped, true);
		assert.deepEqual(g.json, { turn: 'tG' }, 'not written into the stopped turn');
		assert.equal((await stream.wait(e => e.turn === turn && e.type === 'turn_end', 5000)).error, 'stopped');
		const gEnd = await stream.wait(e => e.turn === 'tG' && e.type === 'turn_end', 10e3);
		assert.equal(gEnd.ok, true, JSON.stringify(gEnd));
		assert.match(stream.all.find(e => e.turn === 'tG' && e.type === 'end' && e.tag === 'note').content, /Mock answer to <b>what is a key<\/b>/);
		const h = await q('what is a value');
		assert.deepEqual(notes(h).map(n => /Mock answer to <b>([^<]*)<\/b>/.exec(n)?.[1]), ['what is a value']);
	});
}

test('current: no process is restarted for Stop, and a steered question that was answered stays in its turn', async () => {
	const { server, doc, stream, q, starts } = await setup('current');
	await q('warm up');
	const before = starts();
	const turn = 'tslowS';
	await post(server, `/api/doc/${doc.id}/ask`, { turn, question: 'a slow answer about scores', focus: FOCUS });
	await stream.wait(e => e.turn === turn && e.type === 'delta');
	await post(server, `/api/doc/${doc.id}/ask`, { turn: 'tS2', question: 'and keys', focus: FOCUS });
	const end = await stream.wait(e => e.turn === turn && e.type === 'turn_end', 15e3);
	assert.equal(end.ok, true);
	assert.equal(end.steered, 1);
	await post(server, `/api/doc/${doc.id}/stop`, {});
	await q('after');
	assert.equal(starts(), before, 'the same process throughout');
});

test('no-cancel and legacy: a question left queued by Stop ends the process; the next question resumes', async () => {
	for (const mode of ['no-cancel', 'legacy']) {
		const { server, doc, stream, q, starts } = await setup(mode);
		await q('warm up');
		const before = starts();
		await post(server, `/api/doc/${doc.id}/ask`, { turn: 'tslowK', question: 'a slow answer please', focus: FOCUS });
		await stream.wait(e => e.turn === 'tslowK' && e.type === 'delta');
		await post(server, `/api/doc/${doc.id}/ask`, { turn: 'tK2', question: 'a slow answer about keys', focus: FOCUS });
		await sleep(100);
		await post(server, `/api/doc/${doc.id}/stop`, {});
		const end = await stream.wait(e => e.turn === 'tslowK' && e.type === 'turn_end', 5000);
		assert.equal(end.error, 'stopped');
		const r = await q('fresh question');
		assert.match(r.ops[0].content, /Mock answer to <b>fresh question<\/b>/, mode);
		assert.equal(starts(), before + 1, `${mode}: one new process, resumed`);
		const argv = server.mockLog().filter(l => l.argv?.includes('stream-json')).at(-1).argv;
		assert.ok(argv.includes('--resume'), `${mode}: the conversation goes on`);
	}
});
