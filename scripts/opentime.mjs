/**
 * opentime.mjs - how long a document takes to open, from the address to "ready", and how much of
 * that is the wait for the bundled faces (DocView.load()).
 *
 *   node scripts/opentime.mjs [RUNS] [BINARY ...]       default 4 runs; default binary target/release/margin
 *
 * Three Markdown files: a generated one of 1.1 MB (64 sections of prose, lists, code and a table),
 * the repository's README and the requirements fixture. The binaries take turns, file by file, so
 * that a busy machine slows each of them alike. Each binary has its own server and browser; the
 * first run of each warms the browser's cache and is not counted. Prints the median of the runs.
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startServer, startBrowser, Reader, ROOT, FIXTURES } from '../test/e2e/harness.js';

const runs = Number(process.argv[2] || 4);
const bins = process.argv.slice(3).length ? process.argv.slice(3) : [path.join(ROOT, 'target/release/margin')];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-open-'));

// The 1.1 MB file: the same section 64 times over, each with its own number, so no two passages are alike.
const section = i => `## ${i + 1}. Section ${i + 1}\n\n` + Array.from({ length: 30 }, (_, p) =>
	`Paragraph ${p + 1} of section ${i + 1} sets out *one* idea with a \`name_${i}_${p}\` in it and goes on long enough to wrap over several lines of the column, as prose in a design document does; it ends with a number, ${i * 31 + p}.\n\n`).join('')
	+ Array.from({ length: 8 }, (_, k) => `- item ${k + 1} of the list in section ${i + 1}, with **bold** words\n`).join('')
	+ '\n```python\n' + Array.from({ length: 12 }, (_, k) => `def step_${i}_${k}(x):\n    return x * ${k} + ${i}\n`).join('') + '```\n\n'
	+ '| column | value |\n|---|---|\n' + Array.from({ length: 6 }, (_, k) => `| row ${k} | ${i * k} |\n`).join('') + '\n';
const big = path.join(dir, 'big.md');
let text = '# A long document\n\n'; for (let i = 0; text.length < 1.1e6; i++) text += section(i);
fs.writeFileSync(big, text);
const files = [[big, `generated, ${(fs.statSync(big).size / 1e6).toFixed(2)} MB`], [path.join(ROOT, 'README.md'), `README.md, ${Math.round(fs.statSync(path.join(ROOT, 'README.md')).size / 1e3)} kB`], [path.join(FIXTURES, 'prd.md'), `prd.md, ${(fs.statSync(path.join(FIXTURES, 'prd.md')).size / 1e3).toFixed(1)} kB`]];

const median = a => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const sides = [];
for (const bin of bins) { process.env.MARGIN_BIN = bin; delete process.env.MARGIN_E2E_DISK; sides.push({ bin, server: await startServer(), browser: await startBrowser({ width: 1280, height: 800 }) }); }
/** once() - open @file with side @s; return [ms to ready, ms waited for the faces or null]. */
async function once(s, file) {
	const t0 = performance.now();
	const r = await Reader.open(s.browser, s.server, file, { timeout: 60e3 });
	const ms = performance.now() - t0;
	const wait = await r.ev(() => window.__margin.view?.fontWait ?? null);
	await r.page.close();
	return [ms, wait];
}
console.log(`program output: ${runs} runs after one warm-up, median ms\n`);
console.log('file'.padEnd(24) + bins.map(b => path.basename(path.dirname(path.dirname(b))) + '/' + path.basename(b)).map(n => `${'ready ' + n}`.padStart(30) + '   faces').join(''));
for (const [file, label] of files) {
	const res = sides.map(() => ({ ready: [], wait: [] }));
	for (let i = 0; i <= runs; i++) for (const [k, s] of sides.entries()) { const [ms, w] = await once(s, file); if (i) { res[k].ready.push(ms); if (w != null) res[k].wait.push(w); } }
	console.log(label.padEnd(24) + res.map(x => `${median(x.ready).toFixed(0)}`.padStart(30) + (x.wait.length ? `${median(x.wait).toFixed(0)}`.padStart(8) : '       -')).join(''));
}
for (const s of sides) { await s.browser.close(); await s.server.stop(); }
fs.rmSync(dir, { recursive: true, force: true });
