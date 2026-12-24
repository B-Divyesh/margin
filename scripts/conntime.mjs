/**
 * conntime.mjs - time the Connections steps (README 7.11, 9.6). Prints numbers only.
 *
 *   node scripts/conntime.mjs [--repos 30] [--real-clone owner/name]
 *
 * Builds a temporary tree: --repos git repositories under projectRoots, documents that sit in
 * one, link one, or link a repository that is not there. GitHub is a stand-in server in this
 * process and gh a script, as in test/e2e/connections.test.js. --real-clone clones a public
 * GitHub repository for real (git, partial clone) into the temporary tree, through Margin.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { startServer } from '../test/e2e/harness.js';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const N = +arg('--repos', 30), real = arg('--real-clone', '');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'margin-conntime-')));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: 'pipe' });
const roots = path.join(dir, 'code');
for (let i = 0; i < N; i++) {
	const at = path.join(roots, `group${i % 4}`, `repo${i}`);
	fs.mkdirSync(path.join(at, 'src'), { recursive: true });
	fs.writeFileSync(path.join(at, 'src/main.rs'), 'fn main() {}\n'.repeat(5));
	git(at, 'init', '-q'); git(at, 'add', '-A'); git(at, 'commit', '-q', '-m', 'x'); git(at, 'remote', 'add', 'origin', `https://github.com/acme/repo${i}.git`);
}
fs.mkdirSync(path.join(roots, 'group0/repo0/docs'));
fs.writeFileSync(path.join(roots, 'group0/repo0/docs/inside.md'), '# Inside\n\nThe entry point is src/main.rs.\n');
fs.mkdirSync(path.join(dir, 'notes'));
fs.writeFileSync(path.join(dir, 'notes/linked.md'), `# Linked\n\nSee https://github.com/acme/repo${N - 1}/blob/main/src/main.rs#L2-L3 and https://github.com/acme/repo${N - 1}/issues/1.\n`);
fs.writeFileSync(path.join(dir, 'notes/remote.md'), `# Remote\n\nBuilt on https://github.com/${real || 'acme/elsewhere'}.\n`);
fs.mkdirSync(path.join(dir, 'bin'));
fs.writeFileSync(path.join(dir, 'bin/gh'), '#!/bin/sh\nif [ "$1" = auth ]; then echo gho_conntimeFakeToken0123456789; exit 0; fi\nexit 1\n', { mode: 0o755 });
// the stand-in GitHub: answers as fast as it can, so the numbers are Margin's own
const api = await new Promise(f => { const s = http.createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => {
	res.setHeader('Content-Type', 'application/json');
	if (req.url === '/graphql') return res.end(JSON.stringify({ data: { repository: { nameWithOwner: 'acme/x', url: 'https://github.com/acme/x', defaultBranchRef: { name: 'main', target: { statusCheckRollup: { state: 'SUCCESS' } } }, branch: null, openIssues: { totalCount: 1 }, openPRs: { totalCount: 0 }, issues: { nodes: [{ number: 1, title: 'x', state: 'OPEN', updatedAt: '2026-12-01T00:00:00Z', url: 'https://github.com/acme/x/issues/1', author: { login: 'a' }, comments: { totalCount: 0 }, labels: { nodes: [] } }] }, pullRequests: { nodes: [] } } } }));
	if (req.headers['if-none-match'] === '"r1"') { res.statusCode = 304; return res.end(); }
	res.setHeader('ETag', '"r1"'); res.end(JSON.stringify({ workflow_runs: [] }));
}); }); s.listen(0, '127.0.0.1', () => f(s)); });
fs.mkdirSync(path.join(dir, 'srv/config'), { recursive: true });
fs.writeFileSync(path.join(dir, 'srv/config/config.json'), JSON.stringify({ projectRoots: [roots], connections: { cloneDir: path.join(dir, 'clones'), cloneWith: 'git' } }));
const env = { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, GH_TOKEN: '', GITHUB_TOKEN: '', MARGIN_GITHUB_API: `http://127.0.0.1:${api.address().port}`, MARGIN_MCP_LIST_CMD: 'true' };
const server = await startServer({ dir: path.join(dir, 'srv'), env });
const post = (p, b) => server.api(p, { method: 'POST', body: JSON.stringify(b) }).then(r => r.json());
const get = p => server.api(p).then(r => r.json());
const med = xs => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const line = (label, v) => console.log(label.padEnd(52), v);

console.log(`${N} repositories under projectRoots`);
for (const [name, file] of [['inside a repository', path.join(roots, 'group0/repo0/docs/inside.md')], ['links a checkout under projectRoots', path.join(dir, 'notes/linked.md')], ['links a repository not on this machine', path.join(dir, 'notes/remote.md')]]) {
	const ms = [], wall = [];
	let d;
	for (let i = 0; i < 6; i++) { const a = performance.now(); d = await post('/api/open', { path: file }); wall.push(performance.now() - a); ms.push(d.doc.connections.ms); }
	const c = d.doc.connections;
	line(`resolve: ${name}`, `${ms[0].toFixed(2)} ms (server, once per document; the first also builds the index); open over HTTP: first ${wall[0].toFixed(1)} ms, then median ${med(wall.slice(1)).toFixed(1)} ms`);
	line('  workspace / offer', `${c.primary ? path.basename(c.primary.root) : '-'} / ${c.offer ? c.offer.repo : '-'}; ${c.reposSeen} checkouts seen`);
	if (name.startsWith('inside')) {
		const id = d.doc.id, xs = [];
		for (let i = 0; i < 3; i++) { await new Promise(r => setTimeout(r, 3100)); xs.push((await get(`/api/doc/${id}/connections/status`)).ms); }
		line('  git status (porcelain v2)', `${xs.join(', ')} ms`);
	}
	if (name.startsWith('links a checkout')) {
		const id = d.doc.id;
		let a = performance.now(); const p = await get(`/api/doc/${id}/github?refresh=1`); const first = performance.now() - a;
		a = performance.now(); await get(`/api/doc/${id}/github`); const cached = performance.now() - a;
		a = performance.now(); await get(`/api/doc/${id}/github?refresh=1`); const again = performance.now() - a;
		line('  GitHub panel (stand-in API, token from gh)', `first ${first.toFixed(1)} ms (server ${p.ms} ms), cached ${cached.toFixed(1)} ms, refresh with ETag ${again.toFixed(1)} ms`);
	}
	if (name.startsWith('links a repository') && real) {
		const id = d.doc.id, key = c.offer.key, a = performance.now();
		const r = await post(`/api/doc/${id}/connections/clone`, { key });
		if (!r.started) { line('  clone', JSON.stringify(r)); continue; }
		const dest = r.dest;
		for (;;) { await new Promise(f => setTimeout(f, 100)); const s = await get(`/api/doc/${id}/connections`); if (s.primary?.root === dest) break; if (performance.now() - a > 120e3) { line('  clone', 'gave up after 120 s'); break; } }
		const size = execFileSync('du', ['-sk', dest]).toString().split('\t')[0];
		line(`  real partial clone of ${real} (git, blob:none)`, `${((performance.now() - a) / 1000).toFixed(2)} s until the workspace is rooted there; ${(size / 1024).toFixed(1)} MB on disk`);
	}
}
await server.stop(); api.close();
fs.rmSync(dir, { recursive: true, force: true });
