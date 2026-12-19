/**
 * worktime.mjs - time the workspace's local steps on real documents. Prints numbers only.
 *
 *   node scripts/worktime.mjs path/to/README.md [more documents]
 *
 * Each document should lie inside a git repository. Nothing is sent to Claude.
 */
import { startServer } from '../test/e2e/harness.js';
const server = await startServer({});
const t = async (label, fn, n = 1) => { const xs = []; let last; for (let i = 0; i < n; i++) { const a = performance.now(); last = await fn(); xs.push(performance.now() - a); } xs.sort((a, b) => a - b); console.log(label.padEnd(44), `median ${xs[Math.floor(xs.length / 2)].toFixed(1)} ms  (min ${xs[0].toFixed(1)}, max ${xs[xs.length - 1].toFixed(1)}, n=${n})`); return last; };
const post = (p, b) => server.api(p, { method: 'POST', body: JSON.stringify(b) }).then(r => r.json());
const get = p => server.api(p).then(r => r.json());
for (const file of process.argv.slice(2)) {
	const d = await t('open + classify + find project', () => post('/api/open', { path: file }));
	const id = d.doc.id, w = d.doc.work;
	console.log('  kind', w.kind, '| mode', w.mode, '| files named that exist', w.refs.length);
	const tree = await t('index: first build (files + definitions)', () => get(`/api/doc/${id}/work/tree`));
	console.log('  files indexed', tree.files.length);
	await new Promise(r => setTimeout(r, 3100));
	await t('index: refresh, nothing changed', async () => { await new Promise(r => setTimeout(r, 3050)); const a = performance.now(); await get(`/api/doc/${id}/work/tree`); return performance.now() - a; }, 1).then(x => console.log('  refresh alone'.padEnd(44), x.toFixed(1), 'ms'));
	const fs = await import('node:fs');
	const paras = fs.readFileSync(file, 'utf8').split(/\n\s*\n/).map(x => x.trim()).filter(x => x.length > 20).slice(0, 400);
	await post(`/api/doc/${id}/blocks`, { blocks: paras.map((text, i) => ({ id: 'b' + i, tag: 'p', text, section: '' })) });
	const blocks = paras.map((_, i) => 'b' + i);
	let withLinks = 0; const xs = [];
	for (const b of blocks.slice(0, 120)) { const a = performance.now(); const r = await get(`/api/doc/${id}/work/links?block=${b}`); xs.push(performance.now() - a); if (r.links.length) withLinks++; }
	xs.sort((a, b) => a - b);
	console.log('links for a passage'.padEnd(44), `median ${xs[Math.floor(xs.length / 2)].toFixed(1)} ms, p95 ${xs[Math.floor(xs.length * 0.95)].toFixed(1)} ms over ${xs.length} passages; ${withLinks} have code links`);
	await t('machine state (/api/sys)', () => get('/api/sys'), 5);
}
await server.stop();
