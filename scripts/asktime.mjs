/**
 * asktime.mjs - time from POST /ask to the first event of the turn, with the stand-in Claude.
 *
 *   node scripts/asktime.mjs RUNS BINARY [BINARY ...]      default: 100 runs, $MARGIN_BIN
 *
 * The first event (turn_start) is pushed by the request handler after it has built the message, so
 * the time covers everything the server does before Claude is involved. With several binaries
 * every run asks each server in turn, so that load on the machine falls on all of them alike:
 * this is how two versions of the server are compared. The project has 300 files in 30 directories.
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startServer, FIXTURES } from '../test/e2e/harness.js';
import { events, openDoc, post } from '../test/e2e/api.js';

const runs = Number(process.argv[2] || 100);
const bins = process.argv.slice(3).length ? process.argv.slice(3) : [process.env.MARGIN_BIN || 'target/debug/margin'];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-asktime-'));
const proj = path.join(dir, 'shop-project');
fs.mkdirSync(path.join(proj, '.git/refs/heads'), { recursive: true }); fs.mkdirSync(path.join(proj, 'shop')); fs.mkdirSync(path.join(proj, 'docs'));
fs.writeFileSync(path.join(proj, '.git/HEAD'), 'ref: refs/heads/main\n');
fs.writeFileSync(path.join(proj, 'shop/cart.py'), 'import math\n\ndef cart_total(items):\n    return sum(i.price * i.qty for i in items)\n');
fs.writeFileSync(path.join(proj, 'shop/address.py'), 'def validate_address(a):\n    return bool(a)\n');
for (let d = 0; d < 30; d++) { fs.mkdirSync(path.join(proj, `pkg${d}`)); for (let f = 0; f < 10; f++) fs.writeFileSync(path.join(proj, `pkg${d}/mod${f}.py`), `def fn_${d}_${f}(x):\n    return x\n`); }
fs.copyFileSync(path.join(FIXTURES, 'prd.md'), path.join(proj, 'docs/prd.md'));

const stats = a => { const s = [...a].sort((x, y) => x - y); return `median ${s[s.length >> 1].toFixed(2)} ms, fastest ${s[0].toFixed(2)}, slowest ${s[s.length - 1].toFixed(2)}`; };
const sides = [];
try {
	for (const [n, bin] of bins.entries()) {
		process.env.MARGIN_BIN = path.resolve(bin);
		const server = await startServer({ dir: path.join(dir, `srv${n}`), env: { SHELL: '/bin/sh' } });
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
		await one({});                                                      // the first question starts the stand-in process: not timed
		sides.push({ bin, server, stream, one, event: [], op: [] });
	}
	console.log(`${runs} questions to each server, asked in turn; times in ms from POST /ask`);
	for (const [name, extra] of [['pane closed', {}], ['pane open, a file shown', { work: { file: 'shop/cart.py', top: 1, bottom: 4 } }]]) {
		for (const s of sides) { await s.one(extra); s.event = []; s.op = []; }
		for (let i = 0; i < runs; i++) for (const s of sides) { const [x, y] = await s.one(extra); s.event.push(x); s.op.push(y); }
		for (const s of sides) {
			console.log(`${name}, ${s.bin}`);
			console.log(`    to the first event: ${stats(s.event)}`);
			console.log(`    to the first op:    ${stats(s.op)}`);
		}
	}
} finally {
	for (const s of sides) { s.stream.close(); await s.server.stop(); }
	fs.rmSync(dir, { recursive: true, force: true });
}
