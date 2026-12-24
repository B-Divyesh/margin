/**
 * agentlive.mjs - a short check of the agent layer against the real, signed-in Claude Code.
 *
 * Four tiny turns in one Claude process, on the reader's account: a note, a call of Margin's own
 * search_doc tool, a turn stopped by an interrupt, and one question after it. Prints what each
 * took and what it cost (Claude Code's estimate). README section 9.6 holds a run.
 *
 * Run: node scripts/agentlive.mjs [model]        (default haiku; needs target/release/margin)
 */
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../test/e2e/harness.js';
import { events, post, openDoc, ask } from '../test/e2e/api.js';

const model = process.argv[2] || 'haiku';
const server = await startServer({ live: true });
const out = [];
const say = s => { out.push(s); console.log(s); };
try {
	const dir = path.join(server.dir, 'notes');
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, 'attention.md');
	fs.writeFileSync(file, '# Attention\n\n## 1. Scores\n\nThe score of a query and a key is their dot product, divided by the square root of Dh.\n\n## 2. Gradients\n\nThe gradient of a weight matrix is the input transposed times the error.\n');
	const blocks = [
		{ id: 'b1', tag: 'h2', text: '1. Scores', section: '1. Scores' },
		{ id: 'b2', tag: 'p', text: 'The score of a query and a key is their dot product, divided by the square root of Dh.', section: '1. Scores' },
		{ id: 'b3', tag: 'h2', text: '2. Gradients', section: '2. Gradients' },
		{ id: 'b4', tag: 'p', text: 'The gradient of a weight matrix is the input transposed times the error.', section: '2. Gradients' },
	];
	const doc = await openDoc(server, file, blocks);
	const stream = await events(server, doc.id);
	const focus = { block: { id: 'b2', tag: 'p', text: blocks[1].text }, source: 'click', confidence: 0.95 };
	const line = (name, r) => say(`${name.padEnd(12)} ok=${r.end.ok}${r.end.error ? ` error="${r.end.error}"` : ''}  first text ${r.end.firstMs ?? '-'} ms  turn ${r.end.ms} ms  cost $${(r.end.cost ?? 0).toFixed(5)}  ops ${r.ops.map(o => o.tag).join(',') || '-'}  words ${JSON.stringify(r.end.words)}`);
	say(`model ${model}; one Claude process for all four turns`);

	const r1 = await ask(server, stream, doc.id, 'In one sentence: why divide by the square root of Dh?', { model, focus, position: '1. Scores' }, 120e3);
	line('note', r1);
	const info = await server.api(`/api/doc/${doc.id}/agent`).then(x => x.json());
	say(`initialize   answered in ${info.initializeMs} ms after the process started; tools ${(info.tools || []).filter(t => t.startsWith('mcp__margin__')).length} of Margin's own; agents ${JSON.stringify((info.agents || []).filter(a => String(a).startsWith('margin:')))}; skills ${JSON.stringify((info.skills || []).filter(a => String(a).startsWith('margin:')))}`);

	const r2 = await ask(server, stream, doc.id, 'Use the search_doc tool to find where the document mentions gradients, then answer in one short sentence where that is.', { model, focus, position: '1. Scores' }, 120e3);
	line('tool call', r2);
	const tools = r2.events.filter(e => e.type === 'status' && e.text === 'looking').map(e => e.tool);
	const log = fs.readFileSync(path.join(server.dir, 'data/docs', doc.id, 'agent.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.ms != null);
	say(`             tools used ${JSON.stringify([...new Set(tools)])}; in Margin: ${log.map(l => `${l.tool.replace('mcp__margin__', '')} ${l.ms} ms`).join(', ') || 'none'}`);

	const turn = 'tlive' + Date.now().toString(36);
	await post(server, `/api/doc/${doc.id}/ask`, { turn, question: 'Write about 300 words on how attention scores are computed, with an example.', model, focus, position: '1. Scores' });
	await stream.wait(e => e.turn === turn && e.type === 'delta', 120e3);
	const t0 = performance.now();
	await post(server, `/api/doc/${doc.id}/stop`, {});
	const end = await stream.wait(e => e.turn === turn && e.type === 'turn_end', 30e3);
	say(`interrupt    turn_end ${Math.round(performance.now() - t0)} ms after Stop; error="${end.error}"; partial op kept: ${stream.all.some(e => e.turn === turn && e.type === 'end' && e.truncated)}`);

	const r4 = await ask(server, stream, doc.id, 'In five words: what is a key?', { model, focus, position: '1. Scores' }, 120e3);
	line('after stop', r4);
	const info2 = await server.api(`/api/doc/${doc.id}/agent`).then(x => x.json());
	say(`process      still the first: ${info2.initializeMs === info.initializeMs}; context ${JSON.stringify(info2.context)}`);
	const u = await server.api('/api/usage').then(x => x.json());
	say(`usage        today $${u.today.usd.toFixed(5)} in ${u.today.turns} turns; plan ${JSON.stringify(u.plan)}; paused ${u.paused}`);
} finally {
	await server.stop();
}
