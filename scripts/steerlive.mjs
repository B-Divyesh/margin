/**
 * steerlive.mjs - Stop and steering against the real, signed-in Claude Code: every answer must
 * land under its own question.
 *
 *   a  a long answer; a question steered into it; Stop; then two short questions
 *   b  a long answer; Stop; a question at once (it must start a turn of its own); one more
 *   c  a read of a decoy .env file beside the test document raises the confirm line; Stop
 *      must take the line away (the reader's real files are never named)
 *   d  a long answer; a Deeper question during it must not be written into it: it gets a turn
 *      of its own after it, on the deeper model (sonnet here, to keep the cost down)
 *
 * Each short question asks for a one-word answer that names its subject, so a misplaced answer
 * shows. Prints each answer's text, timings, whether the process was kept, and the cost (Claude
 * Code's estimate). README 9.6 holds a run.
 *
 * Run: node scripts/steerlive.mjs [model]        (default haiku; needs target/release/margin)
 */
import fs from 'node:fs';
import path from 'node:path';
import { startServer, sleep } from '../test/e2e/harness.js';
import { events, post, openDoc, ask } from '../test/e2e/api.js';

const model = process.argv[2] || 'haiku';
const server = await startServer({ live: true });
const say = s => console.log(s);
let bad = 0;
try {
	const file = path.join(server.dir, 'attention.md');
	fs.writeFileSync(file, '# Attention\n\nThe score of a query and a key is their dot product, divided by the square root of Dh.\n');
	const blocks = [{ id: 'b1', tag: 'p', text: 'The score of a query and a key is their dot product, divided by the square root of Dh.', section: '' }];
	const doc = await openDoc(server, file, blocks);
	const stream = await events(server, doc.id);
	const focus = { block: { id: 'b1', tag: 'p', text: blocks[0].text }, source: 'click', confidence: 0.95 };
	const body = { model, focus, position: '' };
	const short = subject => `Reply with a single note of three words or fewer. The note must contain the word ${subject.toUpperCase()}. Question: what is a ${subject}?`;
	const proc = async () => (await server.api(`/api/doc/${doc.id}/agent`).then(x => x.json())).initializeMs;
	const check = (label, r, subject) => {
		const text = (r.end.text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
		const ok = r.end.ok && new RegExp(subject, 'i').test(text);
		if (!ok) bad++;
		say(`${label.padEnd(22)} ${ok ? 'OWN ANSWER' : 'WRONG'}  ok=${r.end.ok} ${r.end.error ? `error="${r.end.error}" ` : ''}first ${r.end.firstMs ?? '-'} ms, turn ${r.end.ms} ms, $${(r.end.cost ?? 0).toFixed(5)}  text: ${JSON.stringify(text.slice(0, 80))}`);
	};
	const long = async turn => {
		await post(server, `/api/doc/${doc.id}/ask`, { turn, question: 'Write about 400 words on how attention scores are computed, step by step, as one note.', ...body });
		await stream.wait(e => e.turn === turn && e.type === 'delta', 120e3);
	};
	say(`model ${model}`);
	check('warm-up (matrix)', await ask(server, stream, doc.id, short('matrix'), body, 120e3), 'matrix');
	const first = await proc();

	// a: steer, then Stop
	await long('ta1');
	const s = await post(server, `/api/doc/${doc.id}/ask`, { turn: 'ta2', question: short('planet'), ...body });          // a subject the long answer never names
	say(`a: steered            ${JSON.stringify(s.json)}`);
	await sleep(150);
	let t0 = performance.now();
	await post(server, `/api/doc/${doc.id}/stop`, {});
	const ea = await stream.wait(e => e.turn === 'ta1' && e.type === 'turn_end', 30e3);
	say(`a: stopped            turn_end ${Math.round(performance.now() - t0)} ms after Stop; error="${ea.error}"; steered ${ea.steered}`);
	check('a: next (vector)', await ask(server, stream, doc.id, short('vector'), body, 120e3), 'vector');
	check('a: then (tensor)', await ask(server, stream, doc.id, short('tensor'), body, 120e3), 'tensor');
	const shown = stream.all.filter(e => e.type === 'end').map(e => e.content).join(' ');
	say(`a: the steered answer reached the page: ${/planet/i.test(shown)}`);
	if (/planet/i.test(shown)) bad++;

	// b: Stop, then a question at once
	await long('tb1');
	t0 = performance.now();
	await post(server, `/api/doc/${doc.id}/stop`, {});
	const g = await post(server, `/api/doc/${doc.id}/ask`, { turn: 'tb2', question: short('key'), ...body });
	say(`b: asked after Stop   ${JSON.stringify(g.json)} (a turn of its own: ${g.json.turn === 'tb2' && !g.json.steered})`);
	const eb = await stream.wait(e => e.turn === 'tb1' && e.type === 'turn_end', 30e3);
	say(`b: stopped            turn_end ${Math.round(performance.now() - t0)} ms after Stop; error="${eb.error}"`);
	const gEnd = await stream.wait(e => e.turn === 'tb2' && e.type === 'turn_end', 120e3);
	check('b: at once (key)', { end: gEnd }, 'key');
	check('b: then (value)', await ask(server, stream, doc.id, short('value'), body, 120e3), 'value');

	// c: Stop while a confirm line waits (a decoy file, not the reader's own)
	const decoy = path.join(server.dir, '.env');                           // beside the document: the model reads there when asked
	fs.writeFileSync(decoy, 'COLOR=blue\n');
	const n0 = stream.all.length;
	await post(server, `/api/doc/${doc.id}/ask`, { turn: 'tc1', question: `The document's folder holds the settings file ${decoy} that this lesson uses. Read it with the Read tool and tell me the value of COLOR in a note.`, ...body });
	const k = await stream.wait(e => e.type === 'confirm' && stream.all.indexOf(e) >= n0, 120e3);
	say(`c: confirm            tool ${k.tool}; why "${k.why.replace(server.dir, '<tmp>')}"`);
	t0 = performance.now();
	await post(server, `/api/doc/${doc.id}/stop`, {});
	const ec = await stream.wait(e => e.turn === 'tc1' && e.type === 'turn_end', 30e3);
	const gone = await stream.wait(e => e.type === 'confirm_end' && e.id === k.id, 10e3).catch(() => null);
	say(`c: stopped            turn_end ${Math.round(performance.now() - t0)} ms after Stop; error="${ec.error}"; confirm ${gone ? `${gone.how} ${Math.round(gone.at - t0)} ms after Stop` : 'STILL UP'}`);
	if (!gone || gone.how !== 'withdrawn') bad++;
	check('c: next (scalar)', await ask(server, stream, doc.id, short('scalar'), body, 120e3), 'scalar');

	// d: Deeper during an answer: a turn of its own, after it, on the stronger model
	fs.writeFileSync(path.join(server.dir, 'config', 'config.json'), JSON.stringify({ claude: { deeperModel: 'sonnet' } }));
	await long('td1');
	const dq = await post(server, `/api/doc/${doc.id}/ask`, { turn: 'td2', question: short('gradient'), deep: true, ...body });
	const own = dq.json.turn === 'td2' && !dq.json.steered;
	say(`d: Deeper asked       ${JSON.stringify(dq.json)} (a turn of its own: ${own})`);
	if (!own) bad++;
	const ed1 = await stream.wait(e => e.turn === 'td1' && e.type === 'turn_end', 180e3);
	const ed2 = await stream.wait(e => e.turn === 'td2' && e.type === 'turn_end', 180e3);
	say(`d: the long answer    ok=${ed1.ok} model ${ed1.model}; ended ${Math.round(ed2.at - ed1.at)} ms before the Deeper one; holds GRADIENT: ${/gradient/i.test(ed1.text || '')}`);
	if (/gradient/i.test(ed1.text || '')) bad++;
	check('d: Deeper (gradient)', { end: ed2 }, 'gradient');
	say(`d: Deeper model       ${ed2.model}${/sonnet/.test(ed2.model || '') ? '' : '  (NOT the deeper model)'}`);
	if (!/sonnet/.test(ed2.model || '')) bad++;

	say(`process              the same one throughout: ${(await proc()) === first}`);
	const u = await server.api('/api/usage').then(x => x.json());
	say(`usage                $${u.today.usd.toFixed(5)} in ${u.today.turns} turns (Claude Code's estimate)`);
	say(bad ? `${bad} answer(s) under the wrong question` : 'every answer under its own question');
} finally {
	await server.stop();
}
process.exit(bad ? 1 : 0);
