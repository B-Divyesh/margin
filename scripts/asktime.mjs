/**
 * asktime.mjs - time from POST /ask to the first event of the turn, with the stand-in Claude.
 *
 *   MARGIN_BIN=target/debug/margin node scripts/asktime.mjs [RUNS]        default 30 runs per case
 *
 * The first event (turn_start) is pushed by the request handler after it has built the message, so
 * the time covers everything the server does before Claude is involved. Run it with two binaries
 * to compare two versions of the server. The project it opens has 300 files in 30 directories.
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startServer, FIXTURES } from '../test/e2e/harness.js';
import { events, openDoc, post } from '../test/e2e/api.js';

const runs = Number(process.argv[2] || 30);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-asktime-'));
const proj = path.join(dir, 'shop-project');
fs.mkdirSync(path.join(proj, '.git/refs/heads'), { recursive: true }); fs.mkdirSync(path.join(proj, 'shop')); fs.mkdirSync(path.join(proj, 'docs'));
fs.writeFileSync(path.join(proj, '.git/HEAD'), 'ref: refs/heads/main\n');
fs.writeFileSync(path.join(proj, 'shop/cart.py'), 'import math\n\ndef cart_total(items):\n    return sum(i.price * i.qty for i in items)\n');
fs.writeFileSync(path.join(proj, 'shop/address.py'), 'def validate_address(a):\n    return bool(a)\n');
for (let d = 0; d < 30; d++) { fs.mkdirSync(path.join(proj, `pkg${d}`)); for (let f = 0; f < 10; f++) fs.writeFileSync(path.join(proj, `pkg${d}/mod${f}.py`), `def fn_${d}_${f}(x):\n    return x\n`); }
fs.copyFileSync(path.join(FIXTURES, 'prd.md'), path.join(proj, 'docs/prd.md'));

const server = await startServer({ dir: path.join(dir, 'srv'), env: { SHELL: '/bin/sh' } });
const stats = a => { const s = [...a].sort((x, y) => x - y); return `median ${s[s.length >> 1].toFixed(2)} ms, min ${s[0].toFixed(2)}, max ${s[s.length - 1].toFixed(2)} (${s.length} runs)`; };
try {
	const { id } = await openDoc(server, path.join(proj, 'docs/prd.md'), [{ id: 'b1', tag: 'p', text: 'The total is computed by cart_total() in shop/cart.py.', section: 'Checkout' }]);
	const stream = await events(server, id);
	const one = async extra => {
		const turn = 't' + Math.random().toString(36).slice(2, 9);
		const t0 = performance.now();
		const sent = post(server, `/api/doc/${id}/ask`, { turn, question: 'why is that', focus: { block: { id: 'b1', tag: 'p', text: 'The total is computed by cart_total().' }, source: 'click', confidence: 0.95 }, ...extra });
		const first = await stream.wait(e => e.turn === turn);
		const op = await stream.wait(e => e.turn === turn && e.type === 'start');
		await sent; await stream.wait(e => e.turn === turn && e.type === 'turn_end');
		return [first.at - t0, op.at - t0];
	};
	await one({});                                                          // the first question starts the stand-in process: not timed
	for (const [name, extra] of [['pane closed', {}], ['pane open, a file shown', { work: { file: 'shop/cart.py', top: 1, bottom: 4 } }]]) {
		await one(extra);
		const a = [], b = [];
		for (let i = 0; i < runs; i++) { const [x, y] = await one(extra); a.push(x); b.push(y); }
		console.log(`${name}: POST /ask to first event: ${stats(a)}`);
		console.log(`${name}: POST /ask to first op:    ${stats(b)}`);
	}
	stream.close();
} finally { await server.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
