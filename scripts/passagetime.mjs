/**
 * passagetime.mjs - how long the server takes to say which passage a place in the code belongs to.
 *
 *   MARGIN_BIN=target/debug/margin node scripts/passagetime.mjs [RUNS]        default 200 per case
 *
 * POST /api/doc/:id/work/passage is answered from the block list and the files alone; Claude is
 * not started (the script checks). The document has 400 blocks, 100 of them code; the file has
 * 60 functions on 600 lines. One case per step of the lookup (src/coach.rs passage()).
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startServer } from '../test/e2e/harness.js';
import { openDoc, post } from '../test/e2e/api.js';

const runs = Number(process.argv[2] || 200);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-passage-'));
const root = path.join(dir, 'course');
fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
const body = k => [`def layer_${k}(x, w, b):`, `    z_${k} = x @ w + b`, `    a_${k} = np.tanh(z_${k})`, `    cache_${k} = (x, w, b, z_${k})`, `    if a_${k}.ndim != 2:`, `        raise ValueError("layer ${k}: two axes wanted")`, `    scale_${k} = 1.0 / a_${k}.shape[0]`, `    out_${k} = a_${k} * scale_${k}`, `    return out_${k}, cache_${k}`, ''];
const code = Array.from({ length: 60 }, (_, k) => body(k)).flat();
fs.writeFileSync(path.join(root, 'model.py'), code.join('\n'));
fs.writeFileSync(path.join(root, 'extra.py'), 'def clip(v):\n    return max(0, v)\n');
fs.writeFileSync(path.join(root, 'docs/lesson.md'), '# Layers\n\nThe layers are in `model.py`; `extra.py` holds helpers.\n');

// 400 blocks in 20 sections: per section a heading, 14 paragraphs, 5 code blocks.
const blocks = [];
for (let sec = 0; sec < 20; sec++) {
	const section = `${sec + 1}. Layers ${sec * 3} to ${sec * 3 + 2}`;
	blocks.push({ id: `h${sec}`, tag: 'h2', text: section, section });
	for (let p = 0; p < 14; p++) {
		const k = sec * 3 + (p % 3);
		// only layers 0 to 39 are named in prose; layers 0 to 19 also have their code in the document
		const text = p === 0 && sec === 0 ? 'The file model.py holds every layer; write them one after the other.' : k < 40 && p < 3 ? `Layer ${k} is written by layer_${k}(): it multiplies, adds the bias and squashes the result, as the formula above says.` : `The activation of a layer is the squashed sum of its weighted inputs; the scale keeps the mean independent of the batch size (paragraph ${p}).`;
		blocks.push({ id: `p${sec}_${p}`, tag: 'p', text, section });
	}
	for (let c = 0; c < 5; c++) {
		const k = sec + c * 20;                                             // each of the layers 0 to 19 appears in one code block of its section
		blocks.push({ id: `c${sec}_${c}`, tag: 'code', text: c === 0 ? body(sec).slice(0, 9).join('\n') : `print(shape_of(batch_${k}))\nassert total_${k} == ${k}`, section });
	}
}

const server = await startServer({ dir: path.join(dir, 'srv') });
const stats = a => { const s = [...a].sort((x, y) => x - y); return `median ${s[s.length >> 1].toFixed(2)} ms, slowest ${s[s.length - 1].toFixed(2)} ms`; };
try {
	const { id, work } = await openDoc(server, path.join(root, 'docs/lesson.md'), blocks);
	if (work.mode !== 'project') throw new Error('the course folder was not taken as the workspace');
	fs.writeFileSync(path.join(server.dir, 'data/docs', id, 'map.json'), JSON.stringify({ links: [{ block: 'p3_5', file: 'extra.py', start: 1, end: 2, why: 'the result is clipped here', anchor: 'def clip(v):' }] }));
	const window = (caret, lines) => ({ from: Math.max(1, caret - 12), lines: lines.slice(Math.max(0, caret - 13), caret + 8) });
	const cases = [
		['1 the code is in the document', { file: 'model.py', caret: 53, ...window(53, code) }, 'c5_0', 1],                 // layer 5, line 3 of it
		['2 a passage names the definition', { file: 'model.py', caret: 304, ...window(304, code) }, 'p10_0', 2],            // layer 30: named, its code is not in the document
		['3 a link of Claude\'s map', { file: 'extra.py', caret: 2, from: 1, lines: ['def clip(v):', '    return max(0, v)'] }, 'p3_5', 3],
		['4 a passage names the file', { file: 'model.py', caret: 554, ...window(554, code) }, 'p0_0', 4],                   // layer 55: named nowhere
		['- nothing found', { file: 'other.py', caret: 1, from: 1, lines: ['x = 1'] }, null, 0],
	];
	console.log(`document: ${blocks.length} blocks (${blocks.filter(b => b.tag === 'code').length} code), block list ${fs.statSync(path.join(server.dir, 'data/docs', id, 'blocks.txt')).size} bytes; file: ${code.length} lines; ${runs} requests per case`);
	for (const [name, q, block, step] of cases) {
		const first = (await post(server, `/api/doc/${id}/work/passage`, q)).json.passage;
		if ((first?.block ?? null) !== block || (first?.step ?? 0) !== step) throw new Error(`${name}: got ${JSON.stringify(first)}`);
		const t = [];
		for (let i = 0; i < runs; i++) { const t0 = performance.now(); await post(server, `/api/doc/${id}/work/passage`, q); t.push(performance.now() - t0); }
		console.log(`${name.padEnd(34)} -> ${String(block).padEnd(6)} ${stats(t)}${first ? `   (${first.how})` : ''}`);
	}
	const t = [];
	for (let i = 0; i < runs; i++) { const t0 = performance.now(); await (await server.api('/api/ping')).json(); t.push(performance.now() - t0); }
	console.log(`${'for scale: GET /api/ping'.padEnd(44)} ${stats(t)}`);
	const started = server.mockLog().length;
	console.log(`Claude processes started: ${started}`);
	if (started) throw new Error('the lookup started Claude');
} finally { await server.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
