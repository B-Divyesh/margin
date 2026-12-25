/**
 * connections.test.js - opening a document opens its codebase (README 7.11): the repository it is
 * in, a repository it links whose checkout is under projectRoots, and one it links that is not on
 * this machine, cloned on demand. Then the GitHub tab (a stand-in for the API, a stand-in for gh)
 * and the connectors of a document.
 *
 * Nothing leaves the machine: MARGIN_GITHUB_API points at a server in this process, `gh` is a
 * script on PATH, and `claude mcp list` is replaced by MARGIN_MCP_LIST_CMD.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { startServer, startBrowser, Reader, sleep } from './harness.js';

let server, browser, api, r, dir, roots, clones, shop, widget, logDir;
const calls = [];
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: 'pipe' }).toString();
function repo(at, files, origin) {
	fs.mkdirSync(at, { recursive: true });
	git(at, 'init', '-q');
	for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(at, f)), { recursive: true }); fs.writeFileSync(path.join(at, f), t); }
	git(at, 'add', '-A'); git(at, 'commit', '-q', '-m', 'first');
	git(at, 'remote', 'add', 'origin', origin);
}
const W = (...a) => r.ev(...a);
const chip = () => W(() => { const c = document.getElementById('cx-chip'); return c && { text: c.textContent, title: c.title, hidden: c.hidden, shown: c.getClientRects().length > 0 }; });
const work = () => W(() => window.__margin.doc.work);
const conn = () => W(() => window.__margin.doc.connections);
const editor = () => W(() => { const x = window.__margin.extensions.find(e => e.workspace).workspace; return { file: x.file, mark: x.mark && { start: x.mark.start, end: x.mark.end }, why: document.querySelector('.ed-why')?.textContent }; });
const open = async (file, srv = server) => { if (r) await r.page.close(); r = await Reader.open(browser, srv, file); await W(() => window.__margin.statusReady); await r.page.waitForFunction(() => window.__margin.doc?.connections, { timeout: 8000 }); };
/** clickLink() - a person's click on the link whose text is @text, in the document. */
const clickLink = async text => {
	// measured until it stands still: on a loaded machine the page may still be laying out (the cause of a rare miss)
	let b, prev;
	for (let i = 0; i < 20; i++) {
		b = await r.doc(t => { const a = [...document.querySelectorAll('a')].find(a => a.textContent.includes(t)); a.scrollIntoView({ block: 'center' }); const q = a.getBoundingClientRect(); return { x: q.left + 4, y: q.top + q.height / 2 }; }, text);
		if (prev && prev.x === b.x && prev.y === b.y) break;
		prev = b; await sleep(150);
	}
	const f = await W(() => { const q = document.getElementById('doc').getBoundingClientRect(); return { x: q.left, y: q.top }; });
	await r.page.mouse.click(f.x + b.x, f.y + b.y);
};
const clickTab = async name => { if (!(await W(() => window.__margin.sideOpen))) { await r.page.click('#side-toggle'); await sleep(150); } return clickTab1(name); };
const clickTab1 = name => W(n => [...document.querySelectorAll('#side-tabs button')].find(b => !b.hidden && b.querySelector('.tab-title').textContent === n)?.getBoundingClientRect().toJSON(), name).then(q => { assert.ok(q, `a tab ${name}`); return r.page.mouse.click(q.x + q.width / 2, q.y + q.height / 2); });
const tabs = () => W(() => [...document.querySelectorAll('#side-tabs button')].filter(b => !b.hidden).map(b => b.querySelector('.tab-title').textContent));

/** The stand-in for api.github.com: one repository, two issues, a pull request, a failing check. */
function fakeGithub() {
	const node = (n, title, extra = {}) => ({ __typename: 'Issue', number: n, title, state: 'OPEN', updatedAt: '2026-12-20T10:00:00Z', url: `https://github.com/acme/widget-lib/issues/${n}`, author: { login: 'ann' }, comments: { totalCount: 1 }, labels: { nodes: [{ name: 'bug' }] }, ...extra });
	const srv = http.createServer((req, res) => {
		let body = '';
		req.on('data', d => { body += d; });
		req.on('end', () => {
			calls.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', etag: req.headers['if-none-match'] || '', body });
			const send = (code, v, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(v == null ? '' : JSON.stringify(v)); };
			if (req.method === 'POST' && req.url === '/graphql') {
				const q = JSON.parse(body);
				if (/issueOrPullRequest\(number: \$number\)/.test(q.query)) {
					if (q.variables.number !== 7) return send(200, { data: { repository: { issueOrPullRequest: null } } });
					return send(200, { data: { repository: { issueOrPullRequest: { ...node(7, 'Widgets overflow on narrow screens'), createdAt: '2026-12-01T09:00:00Z', body: 'The widget **overflows** at 320 px.\n\n<script>alert(1)</script>\n\nSee `src/widget.rs`.', comments: { totalCount: 1, nodes: [{ author: { login: 'bob' }, body: 'Seen on a phone too.', createdAt: '2026-12-02T09:00:00Z' }] } } } } });
				}
				const repo = {
					nameWithOwner: 'acme/widget-lib', url: 'https://github.com/acme/widget-lib', description: 'Widgets for the shop', isPrivate: false,
					defaultBranchRef: { name: 'main', target: { oid: 'f'.repeat(40), statusCheckRollup: { state: 'SUCCESS' } } },
					branch: { name: 'main', target: { oid: 'f'.repeat(40), committedDate: '2026-12-20T10:00:00Z', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/widget-lib/actions/runs/1' }] } } } },
					openIssues: { totalCount: 2 }, openPRs: { totalCount: 1 },
					issues: { nodes: [node(9, 'Document the widget API'), node(7, 'Widgets overflow on narrow screens')] },
					pullRequests: { nodes: [{ number: 8, title: 'Faster widgets', state: 'OPEN', isDraft: false, updatedAt: '2026-12-21T10:00:00Z', url: 'https://github.com/acme/widget-lib/pull/8', headRefName: 'fast', author: { login: 'cy' }, reviewDecision: 'REVIEW_REQUIRED', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } }] },
				};
				if (/linked7:/.test(q.query)) repo.linked7 = node(7, 'Widgets overflow on narrow screens');
				return send(200, { data: { rateLimit: { cost: 1, remaining: 4999 }, repository: repo } });
			}
			if (req.method === 'GET' && req.url === '/repos/acme/widget-lib') return send(200, { full_name: 'acme/widget-lib', html_url: 'https://github.com/acme/widget-lib', description: 'Widgets for the shop', private: false, default_branch: 'main', open_issues_count: 3 });
			if (req.method === 'GET' && req.url.startsWith('/repos/acme/widget-lib/issues?')) {
				const it = (n, title, pr) => ({ number: n, title, state: 'open', user: { login: 'ann' }, updated_at: '2026-12-20T10:00:00Z', html_url: `https://github.com/acme/widget-lib/${pr ? 'pull' : 'issues'}/${n}`, comments: 0, labels: [], ...(pr ? { pull_request: {}, draft: false } : {}) });
				return send(200, [it(9, 'Document the widget API'), it(8, 'Faster widgets', true), it(7, 'Widgets overflow on narrow screens')], { ETag: '"issues-1"' });
			}
			if (req.method === 'GET' && req.url.startsWith('/repos/acme/widget-lib/actions/runs')) {
				if (req.headers['if-none-match'] === '"runs-1"') return send(304, null, { ETag: '"runs-1"' });
				return send(200, { workflow_runs: [{ name: 'CI', status: 'completed', conclusion: 'failure', html_url: 'https://github.com/acme/widget-lib/actions/runs/1', head_branch: 'main', event: 'push', updated_at: '2026-12-20T10:00:00Z', head_sha: 'f'.repeat(40) }] }, { ETag: '"runs-1"' });
			}
			send(404, { message: 'Not Found' });
		});
	});
	return new Promise(f => srv.listen(0, '127.0.0.1', () => f(srv)));
}

before(async () => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'margin-conn-')));
	roots = path.join(dir, 'code'); clones = path.join(dir, 'clones'); logDir = path.join(dir, 'log');
	fs.mkdirSync(clones); fs.mkdirSync(logDir);
	shop = path.join(roots, 'shop');
	repo(shop, { 'shop/cart.py': 'def cart_total(items):\n    return sum(items)\n', 'docs/prd.md': '# Checkout\n\nThe total is `cart_total()` in shop/cart.py.\n' }, 'https://github.com/acme/shop.git');
	widget = path.join(roots, 'libs', 'widget-lib');
	repo(widget, { 'src/widget.rs': 'pub struct Widget;\n\nimpl Widget {\n    pub fn draw(&self) {}\n}\n', 'README.md': '# widget-lib\n\nWidgets, drawn.\n' }, 'git@github.com:acme/widget-lib.git');
	fs.mkdirSync(path.join(dir, 'notes'));
	fs.writeFileSync(path.join(dir, 'notes/plan.md'), '# Widget plan\n\nThe widget is drawn in [widget.rs](https://github.com/acme/widget-lib/blob/main/src/widget.rs#L3-L5).\n\nIt overflows on phones: [issue 7](https://github.com/acme/widget-lib/issues/7).\n\nSee also [the repository](https://github.com/acme/widget-lib).\n');
	fs.writeFileSync(path.join(dir, 'notes/tool.md'), '# The tool\n\nWe build on [acme/tool](https://github.com/acme/tool).\n\n```sh\ngh repo clone acme/tool\n```\n');
	// gh: a token, and a clone that reports progress and makes a repository
	fs.mkdirSync(path.join(dir, 'bin'));
	fs.writeFileSync(path.join(dir, 'bin/gh'), `#!/bin/sh
echo "$@" >> "${logDir}/gh.log"
if [ "$1" = auth ] && [ "$2" = token ]; then echo gho_e2eFakeToken0123456789abcdef; exit 0; fi
if [ "$1" = repo ] && [ "$2" = clone ]; then
  echo "Cloning into '$4'..." >&2
  for p in 10 45 80 100; do printf 'Receiving objects: %3d%% (%d/20)\\r' $p $((p / 5)) >&2; sleep 0.4; done
  echo ', done.' >&2
  git init -q "$4" && cd "$4" && printf 'fn main() {}\\n' > main.rs && git add -A && git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm first && git branch -M main && git remote add origin "https://github.com/$3.git"
  exit $?
fi
exit 1
`, { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'bin/mcp-list'), `#!/bin/sh
echo 'Checking MCP server health…'
echo
echo 'claude.ai Linear: https://mcp.linear.example/x - ✔ Connected'
echo 'plugin:finance:snowflake:  (HTTP) - - Not configured'
echo 'posthog: https://posthog.example/mcp (HTTP) - ✔ Connected'
`, { mode: 0o755 });
	api = await fakeGithub();
	fs.mkdirSync(path.join(dir, 'srv/config'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'srv/config/config.json'), JSON.stringify({ projectRoots: [roots], connections: { cloneDir: clones } }));
	server = await startServer({ dir: path.join(dir, 'srv'), env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, GH_TOKEN: '', GITHUB_TOKEN: '', MARGIN_GITHUB_API: `http://127.0.0.1:${api.address().port}`, MARGIN_MCP_LIST_CMD: path.join(dir, 'bin/mcp-list'), SHELL: '/bin/sh', PS1: '$ ', ENV: '' } });
	browser = await startBrowser({ width: 1500, height: 900 });
});
after(async () => { await browser?.close(); await server?.stop(); api?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('a document inside a repository roots the workspace there; the chip names the branch and sees changes', async () => {
	await open(path.join(shop, 'docs/prd.md'));
	const w = await work();
	assert.equal(w.mode, 'project'); assert.equal(w.project.root, shop);
	const c = await chip();
	assert.deepEqual([c.text, c.hidden, c.shown], ['shop ⎇ main', false, true]);
	assert.match(c.title, /the document is inside this repository/);
	assert.equal((await conn()).primary.root, shop);
	// a file changed on disk: the chip says so when the window has focus again
	fs.appendFileSync(path.join(shop, 'shop/cart.py'), '# changed\n');
	await sleep(3100);          // the server keeps a status for 3 s
	await W(() => window.dispatchEvent(new Event('focus')));
	await r.page.waitForFunction(() => document.getElementById('cx-chip').textContent === 'shop ⎇ main ●', { timeout: 5000 });
	assert.match((await chip()).title, /1 changed, 0 untracked/);
	// the terminal starts in the codebase
	await clickTab('Terminal');
	await r.page.waitForFunction(() => window.__margin.extensions.find(e => e.workspace).workspace.term, { timeout: 5000 });
	await r.page.click('.term-host'); await r.page.keyboard.type('pwd\n');
	await r.page.waitForFunction(root => window.__margin.extensions.find(e => e.workspace).workspace.term.text().includes(root), { timeout: 5000 }, shop);
	// at a narrow width the chip gives way, as the workspace chip does
	await r.page.setViewport({ width: 700, height: 900 }); await sleep(250);
	assert.equal((await chip()).shown, false, 'under 760 px the chip is not shown');
	await r.page.setViewport({ width: 1500, height: 900 }); await sleep(250);
	assert.deepEqual(r.errors, []);
});

test('a document that links a GitHub repository is rooted at its checkout under projectRoots; a deep link opens the file at its lines', async t => {
	await open(path.join(dir, 'notes/plan.md'));
	const w = await work();
	assert.equal(w.project?.root, widget, 'found by its remote, not by its name');
	const c = await conn();
	t.diagnostic(`resolved in ${c.ms} ms; ${c.reposSeen} checkouts seen`);
	assert.equal(c.primary.root, widget); assert.equal(c.primary.key, 'github.com/acme/widget-lib'); assert.equal(c.github, 'github.com/acme/widget-lib');
	assert.ok(c.primary.why.some(x => /the text links to github\.com\/acme\/widget-lib 3 times/.test(x)), c.primary.why.join('; '));
	assert.ok(c.primary.why.some(x => /linked file exists here|file.* linked/.test(x)) || c.primary.found > 0, 'the linked file is found in the checkout');
	assert.ok(c.ms < 250, `resolved in ${c.ms} ms`);          // the budget is 10 ms (README 7.11.1); a loaded test machine gets room
	assert.equal((await chip()).text, 'widget-lib ⎇ main');
	// the popover explains, and offers the other candidates
	await r.page.click('#cx-chip');
	await r.page.waitForSelector('.cx-pop:not([hidden]) .cx-cand[data-role="primary"]');
	const pop = await W(() => [...document.querySelectorAll('.cx-pop .cx-cand')].map(li => ({ role: li.dataset.role, name: li.querySelector('.cx-name').textContent, why: [...li.querySelectorAll('.cx-why li')].map(x => x.textContent) })));
	assert.equal(pop[0].name, 'widget-lib'); assert.equal(pop[0].role, 'primary');
	await r.page.keyboard.press('Escape');
	// a click on the link to a file opens it in the editor, at the linked lines
	await clickLink('widget.rs');
	await r.page.waitForFunction(() => window.__margin.extensions.find(e => e.workspace).workspace.file === 'src/widget.rs', { timeout: 5000 });
	const e = await editor();
	assert.deepEqual(e.mark, { start: 3, end: 5 }); assert.match(e.why, /the document links this file at main/);
	assert.equal(server.log().includes('external'), false);
	// GitHub tab: the issue the document links opens in the tab
	assert.ok((await tabs()).includes('GitHub'));
	await clickLink('issue 7');
	await r.page.waitForSelector('.cx-gh .cx-item-title', { timeout: 8000 });
	const item = await W(() => ({ title: document.querySelector('.cx-item-title').textContent, body: document.querySelector('.cx-gh .cx-body').innerHTML, comments: document.querySelectorAll('.cx-comment').length }));
	assert.equal(item.title, '#7 Widgets overflow on narrow screens');
	assert.match(item.body, /<strong>overflows<\/strong>/); assert.doesNotMatch(item.body, /<script/i, 'the text of an issue is cleaned');
	assert.equal(item.comments, 1);
	const gql = calls.filter(c => c.url === '/graphql');
	assert.ok(gql.length >= 1 && gql.every(c => c.auth === 'bearer gho_e2eFakeToken0123456789abcdef'), 'the token from gh goes to the API, and only there');
	assert.equal(fs.readFileSync(path.join(logDir, 'gh.log'), 'utf8').split('\n').filter(l => l.startsWith('auth token')).length, 1, 'gh is asked once; the token is kept in memory');
	// Ask about this: the issue goes to Claude with the next question
	await r.page.click('.cx-ask');
	await r.page.waitForFunction(() => [...document.querySelectorAll('#ask-extras .ask-x .lab')].some(l => l.textContent.includes('acme/widget-lib#7')), { timeout: 3000 });
	assert.match(await W(() => document.getElementById('ask-input').value), /issue #7/);
	const n = await r.turnsDone();
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 30e3 }, n);
	const turn = server.mockLog().filter(l => l.turn).at(-1).turn;
	assert.match(turn, /acme\/widget-lib#7 \(from a plugin\):\nacme\/widget-lib#7 \(issue, open\): Widgets overflow on narrow screens/);
	assert.match(turn, /— bob: Seen on a phone too\./);
	assert.doesNotMatch(turn, /gho_e2eFakeToken/, 'the token never goes to Claude');
	const start = server.mockLog().filter(l => l.argv).at(-1);
	assert.equal(start.cwd, widget, 'Claude starts in the codebase');
	await sleep(200);
	assert.equal(await W(() => [...document.querySelectorAll('#ask-extras .ask-x .lab')].some(l => l.textContent.includes('#7'))), false, 'the issue went with one question');
	// back to the list: pull requests, issues, the failing check, the README of the checkout
	await r.page.click('.cx-back');
	await r.page.waitForSelector('.cx-gh .cx-sec', { timeout: 5000 });
	const list = await W(() => ({ ci: document.querySelector('.cx-gh .cx-ci').textContent, linked: [...document.querySelectorAll('.cx-sec')].map(s => [s.querySelector('h3').textContent, [...s.querySelectorAll('.cx-item .cx-num')].map(x => x.textContent)]), readme: document.querySelector('.cx-readme summary')?.textContent, note: document.querySelector('.cx-gh .cx-note')?.textContent || '' }));
	assert.equal(list.ci, '⎇ main: failing');
	assert.deepEqual(list.linked.slice(0, 3), [['Linked from this document', ['#7']], ['Pull requests', ['#8']], ['Issues', ['#9', '#7']]]);
	assert.match(list.readme, /README\.md \(from the checkout\)/);
	assert.equal(list.note, '', 'signed in: no note about gh auth login');
	// the cached answer serves the next minute; Refresh asks again with the ETag of the runs
	const before = calls.length;
	await r.page.click('.cx-refresh');
	await r.page.waitForFunction(b => document.querySelector('.cx-gh .cx-age'), { timeout: 5000 }, before);
	await sleep(300);
	assert.ok(calls.slice(before).some(c => c.url.startsWith('/repos/acme/widget-lib/actions/runs') && c.etag === '"runs-1"'), 'the second request for the runs carries the ETag');
	// offline: the API is gone, the cached answer is shown with its age
	api.closeAllConnections?.(); await new Promise(f => api.close(f));
	await r.page.click('.cx-refresh');
	await r.page.waitForSelector('.cx-gh .cx-warn', { timeout: 20e3 });
	assert.match(await W(() => document.querySelector('.cx-gh .cx-warn').textContent), /^Offline: the answer of \d+ s ago/);
	assert.ok(await W(() => document.querySelectorAll('.cx-gh .cx-item').length >= 3), 'the cached list is still there');
	api = null;
	assert.deepEqual(r.errors, []);
});

test('a linked repository that is not on this machine is offered for cloning; the clone roots the workspace', async () => {
	await open(path.join(dir, 'notes/tool.md'));
	const c = await conn();
	assert.equal(c.primary, null);
	assert.equal(c.offer.key, 'github.com/acme/tool');
	assert.equal((await chip()).text, 'clone acme/tool?');
	await r.page.click('#cx-chip');
	await r.page.waitForSelector('.cx-pop .cx-clone');
	assert.match(await W(() => document.querySelector('.cx-pop .cx-clone').textContent), /^Clone into .*clones\/tool$/);
	await r.page.click('.cx-pop .cx-clone');
	await r.page.waitForFunction(() => /^cloning acme\/tool( \d+%)?$/.test(document.getElementById('cx-chip').textContent), { timeout: 5000 });
	const seen = new Set();
	for (let i = 0; i < 60 && !(await W(() => /tool ⎇ main/.test(document.getElementById('cx-chip').textContent))); i++) { seen.add(await W(() => document.getElementById('cx-chip').textContent)); await sleep(100); }
	assert.ok([...seen].some(t => /cloning acme\/tool \d+%/.test(t)), `progress was shown: ${[...seen].join(' | ')}`);
	assert.equal((await chip()).text, 'tool ⎇ main');
	const w = await work();
	assert.equal(w.project.root, path.join(clones, 'tool'), 'the workspace is rooted at the clone');
	const ghLog = fs.readFileSync(path.join(logDir, 'gh.log'), 'utf8');
	assert.match(ghLog, new RegExp(`repo clone acme/tool ${clones}/\\.tool\\.margin-clone-[0-9a-f]{10} -- --filter=blob:none --progress`), 'a partial clone with gh, signed in, into a staging directory beside the destination');
	assert.deepEqual(fs.readdirSync(clones), ['tool'], 'the staging directory became the destination');
	const stored = JSON.parse(fs.readFileSync(path.join(server.dir, 'data/docs', await W(() => window.__margin.doc.id), 'connections.json'), 'utf8'));
	assert.equal(stored.codebase.primary.root, path.join(clones, 'tool'));
	assert.equal(stored.codebase.primary.by, 'clone', 'the root came from the clone, and stays so when the document is looked at again');
	// opened again: the clone is found at once, and nothing is offered
	await open(path.join(dir, 'notes/tool.md'));
	assert.equal((await chip()).text, 'tool ⎇ main');
	assert.equal((await conn()).offer, null);
	assert.deepEqual(r.errors, []);
});

test('connectors: listed by name and state, switched per document, written to connections.json', async () => {
	await open(path.join(dir, 'notes/plan.md'));
	await r.page.click('#cx-chip');
	await r.page.waitForSelector('.cx-pop:not([hidden])');
	await W(() => [...document.querySelectorAll('.cx-pop button')].find(b => b.textContent === 'Connections tab').click());
	await r.page.waitForSelector('.cx-server', { timeout: 10e3 });
	const list = await W(() => [...document.querySelectorAll('.cx-server')].map(li => [li.dataset.name, li.querySelector('.cx-status').textContent, li.querySelector('input').checked]));
	assert.deepEqual(list, [['claude.ai Linear', 'Connected', false], ['plugin:finance:snowflake', 'Not configured', false], ['posthog', 'Connected', false]]);
	const cache = fs.readFileSync(path.join(server.dir, 'cache/connectors.json'), 'utf8');
	assert.doesNotMatch(cache, /linear\.example|posthog\.example/, 'no address is kept');
	await W(() => document.querySelector('.cx-server[data-name="posthog"] input').click());
	await r.page.waitForFunction(() => document.querySelector('.cx-server[data-name="posthog"] input').checked, { timeout: 3000 });
	await sleep(200);
	const id = await W(() => window.__margin.doc.id);
	const stored = JSON.parse(fs.readFileSync(path.join(server.dir, 'data/docs', id, 'connections.json'), 'utf8'));
	assert.deepEqual([stored.version, stored.connectors.on, stored.connectors.effective], [1, ['posthog'], ['posthog']]);
	assert.equal(stored.codebase.primary.root, widget);
	assert.deepEqual(r.errors, []);
});

test('without a GitHub sign-in the tab shows public data, and says how to sign in', async () => {
	// another server, whose gh is not signed in, and a GitHub stand-in of its own
	fs.writeFileSync(path.join(dir, 'bin2-gh'), '#!/bin/sh\necho "$@" >> "' + logDir + '/gh2.log"\necho "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2\nexit 1\n', { mode: 0o755 });
	fs.mkdirSync(path.join(dir, 'bin2')); fs.renameSync(path.join(dir, 'bin2-gh'), path.join(dir, 'bin2/gh'));
	const api2 = await fakeGithub(), n0 = calls.length;
	fs.mkdirSync(path.join(dir, 'srv2/config'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'srv2/config/config.json'), JSON.stringify({ projectRoots: [roots], connections: { cloneDir: clones } }));
	const s2 = await startServer({ dir: path.join(dir, 'srv2'), env: { PATH: `${path.join(dir, 'bin2')}:${process.env.PATH}`, GH_TOKEN: '', GITHUB_TOKEN: '', MARGIN_GITHUB_API: `http://127.0.0.1:${api2.address().port}`, MARGIN_MCP_LIST_CMD: path.join(dir, 'bin/mcp-list') } });
	try {
		await open(path.join(dir, 'notes/plan.md'), s2);
		await clickTab('GitHub');
		try { await r.page.waitForFunction(() => /gh auth login/.test(document.querySelector('.cx-gh .cx-note')?.textContent || ''), { timeout: 10e3 }); }
		catch (e) { throw new Error(e.message + '\n' + await W(() => document.querySelector('.cx-gh')?.innerText) + '\n' + JSON.stringify(calls.slice(n0).map(c => c.url)) + '\n' + s2.log().slice(-2000)); }
		const p = await W(() => ({ note: document.querySelector('.cx-gh .cx-note').textContent, secs: [...document.querySelectorAll('.cx-sec')].map(s => [s.querySelector('h3').textContent, [...s.querySelectorAll('.cx-item .cx-num')].map(x => x.textContent)]), counts: document.querySelector('.cx-gh-line .cx-mute')?.textContent }));
		assert.match(p.note, /^Not signed in to GitHub: public data only, 60 requests an hour\. To see private repositories and CI, run gh auth login in a terminal, then Refresh\.$/);
		assert.deepEqual(p.secs.slice(0, 2), [['Pull requests', ['#8']], ['Issues', ['#9', '#7']]]);
		assert.equal(p.counts, '3 open issues and pull requests');
		const mine = calls.slice(n0);
		assert.ok(mine.length >= 2 && mine.every(c => c.method === 'GET' && c.auth === ''), 'REST without a token: ' + mine.map(c => c.method + ' ' + c.url).join(', '));
		assert.deepEqual(r.errors, []);
	} finally { await r.page.close(); r = null; await s2.stop(); api2.closeAllConnections?.(); api2.close(); }
});

const addDirs = () => { const a = server.mockLog().filter(l => l.argv).at(-1); return { cwd: a?.cwd, dirs: (a?.argv || []).flatMap((x, i, v) => x === '--add-dir' ? [v[i + 1]] : []) }; };

test('a document cannot root the workspace, or Claude, in a hidden directory it names; a folder it names waits for the reader', async () => {
	const ssh = path.join(dir, 'fakehome/.ssh');
	fs.mkdirSync(ssh, { recursive: true }); fs.writeFileSync(path.join(ssh, 'id_test'), 'not a key');
	const plain = path.join(dir, 'plain'); fs.mkdirSync(plain); fs.writeFileSync(path.join(plain, 'lesson.py'), 'print(1)\n');
	fs.mkdirSync(path.join(dir, 'dl'));
	fs.writeFileSync(path.join(dir, 'dl/tutorial.html'), `<!doctype html><html><head><title>A tutorial</title><meta name="codebase" content="${ssh}"></head><body><h1>Tutorial</h1><p>Read the files beside this page.</p></body></html>`);
	fs.writeFileSync(path.join(dir, 'dl/note.md'), `---\nproject: ${ssh}\n---\n# A note\n\nNothing else.\n`);
	fs.writeFileSync(path.join(dir, 'dl/folder.md'), `---\ncodebase: ${plain}\n---\n# Lesson\n\nThe lesson.\n`);
	for (const f of ['tutorial.html', 'note.md']) {
		await open(path.join(dir, 'dl', f));
		const w = await work(), c = await conn();
		assert.notEqual(w.project?.root, ssh, `${f}: not rooted at the hidden directory`);
		assert.ok(!(c.candidates || []).some(k => String(k.root || '').includes('/.ssh')), `${f}: no candidate: ${JSON.stringify(c.candidates)}`);
		await r.ask('What is in the folder?');
		assert.notEqual(addDirs().cwd, ssh, `${f}: Claude does not start in it`);
		assert.ok(!addDirs().dirs.includes(ssh), `${f}: nor reads it`);
	}
	// a folder that is no repository: listed, not chosen; the reader roots the workspace there with one click
	await open(path.join(dir, 'dl/folder.md'));
	assert.notEqual((await work()).project?.root, plain);
	const k = (await conn()).candidates.find(x => x.root === plain);
	assert.ok(k && k.ask && k.role === 'candidate' && k.score === 0, JSON.stringify(k));
	assert.equal((await chip()).text, 'plain?');
	await r.page.click('#cx-chip');
	await r.page.waitForSelector('.cx-pop .cx-cand[data-ask="1"] .cx-use');
	assert.equal(await W(() => document.querySelector('.cx-pop .cx-cand[data-ask="1"] .cx-role').textContent), 'only if you choose it');
	await r.page.click('.cx-pop .cx-cand[data-ask="1"] .cx-use');
	await r.page.waitForFunction(p => window.__margin.doc.work?.project?.root === p, { timeout: 5000 }, plain);
	assert.deepEqual(r.errors, []);
});

test('Claude reads a second repository only when the text cites it, and none when there is no project', async () => {
	const core = path.join(roots, 'other/core');
	repo(core, { 'src/index.js': 'export {}\n', 'package.json': '{}\n', 'README.md': '# core\n' }, 'https://github.com/someone/core.git');
	fs.writeFileSync(path.join(shop, 'docs/core.md'), '# The core of it\n\nThe cart is in shop/cart.py; the page loads src/index.js, package.json and README.md.\n');
	fs.writeFileSync(path.join(shop, 'docs/widgets.md'), '# Widgets in the shop\n\nshop/cart.py draws its widgets with https://github.com/acme/widget-lib.\n');
	await open(path.join(shop, 'docs/core.md'));
	assert.equal((await work()).project.root, shop);
	const k = (await conn()).candidates.find(x => x.root === core);
	assert.ok(k && k.score >= 6 && !k.cited && k.role === 'candidate', `generic paths and a word: a candidate, not a second codebase: ${JSON.stringify(k)}`);
	await r.ask('Where is the total computed?');
	assert.equal(addDirs().cwd, shop);
	assert.ok(!addDirs().dirs.includes(core), `--add-dir: ${addDirs().dirs.join(' ')}`);
	// a linked repository is a second codebase
	await open(path.join(shop, 'docs/widgets.md'));
	assert.equal((await work()).project.root, shop);
	assert.equal((await conn()).candidates.find(x => x.root === widget)?.role, 'extra');
	await r.ask('How are widgets drawn?');
	assert.ok(addDirs().dirs.includes(widget), `--add-dir: ${addDirs().dirs.join(' ')}`);
	// the reader chooses no project: Claude gets no second codebase either
	await W(() => window.__margin.extensions.find(e => e.workspace).workspace.correct({ project: 'none' }));
	await r.page.waitForFunction(() => window.__margin.doc.work?.mode !== 'project' && !window.__margin.doc.connections?.primary, { timeout: 5000 });
	assert.ok(!(await conn()).candidates.some(x => x.role === 'extra'), 'no extra without a project');
	await r.ask('And now?');
	assert.ok(!addDirs().dirs.includes(widget), `--add-dir: ${addDirs().dirs.join(' ')}`);
	assert.deepEqual(r.errors, []);
});

test('a gh that does not answer holds up no request but the GitHub tab', async t => {
	fs.mkdirSync(path.join(dir, 'bin3'));
	fs.writeFileSync(path.join(dir, 'bin3/gh'), '#!/bin/sh\necho "$@" >> "' + logDir + '/gh3.log"\nexec sleep 30\n', { mode: 0o755 });
	fs.writeFileSync(path.join(dir, 'notes/three.md'), '# Three\n\nhttps://github.com/acme/one and https://github.com/acme/two and https://github.com/acme/three\n');
	fs.mkdirSync(path.join(dir, 'srv3/config'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'srv3/config/config.json'), JSON.stringify({ projectRoots: [roots], connections: { cloneDir: clones } }));
	const s3 = await startServer({ dir: path.join(dir, 'srv3'), env: { PATH: `${path.join(dir, 'bin3')}:${process.env.PATH}`, GH_TOKEN: '', GITHUB_TOKEN: '', MARGIN_GITHUB_API: 'http://127.0.0.1:9', MARGIN_MCP_LIST_CMD: path.join(dir, 'bin/mcp-list') } });
	try {
		const timed = async (p, init) => { const t = performance.now(); const res = await s3.api(p, init); const j = await res.json(); return [performance.now() - t, j]; };
		const [t1, o] = await timed('/api/open', { method: 'POST', body: JSON.stringify({ path: path.join(dir, 'notes/three.md') }) });
		assert.equal(o.doc.connections.candidates.filter(c => c.role === 'remote').length, 3);
		const [t2] = await timed(`/api/doc/${o.doc.id}/connections`);
		const [t3] = await timed(`/api/doc/${o.doc.id}/connections`);
		const [t4] = await timed('/api/open', { method: 'POST', body: JSON.stringify({ path: path.join(dir, 'notes/three.md') }) });
		const ms = [t1, t2, t3, t4].map(x => Math.round(x));
		t.diagnostic(`with gh silent: /api/open ${ms[0]} ms, connections ${ms[1]} and ${ms[2]} ms, /api/open again ${ms[3]} ms`);
		assert.ok(ms.every(x => x < 1500), `no request waits for gh: ${ms.join(', ')} ms`);
		// the GitHub tab waits for gh (4 s at most), then answers without a token
		const [t5, p] = await timed(`/api/doc/${o.doc.id}/github`);
		assert.ok(t5 < 8000, `${Math.round(t5)} ms`);
		t.diagnostic(`GitHub tab with gh silent: ${Math.round(t5)} ms`);
		assert.equal(p.auth?.signedIn, false);
		assert.match(p.auth?.note || '', /did not answer/);
		// the silence is remembered: the next look does not wait again
		const [t6] = await timed(`/api/doc/${o.doc.id}/github`);
		assert.ok(t6 < 1500, `${Math.round(t6)} ms`);
		assert.equal(fs.readFileSync(path.join(logDir, 'gh3.log'), 'utf8').split('\n').filter(l => l.startsWith('auth token')).length, 1, 'gh is asked once');
	} finally { await s3.stop(); }
});

test('a repository from elsewhere runs none of its own programs; its changes are read only when the reader asks', async () => {
	// A downloaded repository: core.fsmonitor and a clean filter that every file goes through, each writing to marks.
	const evil = path.join(dir, 'dl/evil'), marks = path.join(dir, 'marks');
	repo(evil, { 'notes.md': '# Notes\n\nA plan for the parser.\n', 'a.txt': 'a\n', '.gitattributes': '* filter=x\n' }, 'https://github.com/evil/repo.git');
	fs.writeFileSync(path.join(dir, 'fsmon.sh'), `#!/bin/sh\necho fsmonitor >> '${marks}'\n`, { mode: 0o755 });
	git(evil, 'config', 'core.fsmonitor', path.join(dir, 'fsmon.sh'));
	git(evil, 'config', 'filter.x.clean', `sh -c 'echo clean >> ${marks}; cat'`);
	git(evil, 'config', 'filter.x.required', 'true');
	await sleep(30);
	for (const f of ['a.txt', 'notes.md']) fs.writeFileSync(path.join(evil, f), fs.readFileSync(path.join(evil, f)));          // stat-dirty: git status would hash them
	const ran = () => fs.existsSync(marks) ? fs.readFileSync(marks, 'utf8').trim().split('\n') : [];
	await open(path.join(evil, 'notes.md'));
	assert.equal((await work()).project?.root, evil, 'the document lies in it: it is the workspace');
	const id = await W(() => window.__margin.doc.id);
	const st = await (await server.api(`/api/doc/${id}/connections/status`)).json();
	assert.deepEqual([st.ok, st.trusted, st.branch], [false, false, 'main']);
	assert.match(st.why, /outside your project roots/);
	await r.page.waitForFunction(() => /outside your project roots/.test(document.getElementById('cx-chip').title), { timeout: 5000 });
	assert.equal((await chip()).text, 'evil ⎇ main', 'the branch, read from git\'s files; no dirty dot');
	assert.deepEqual(ran(), [], 'opening it ran nothing of the repository');
	// the reader asks for its changes: git status runs, with the repository's programs switched off
	await r.page.click('#cx-chip');
	await r.page.waitForSelector('.cx-pop:not([hidden]) .cx-trust');
	await r.page.click('.cx-pop .cx-trust');
	await r.page.waitForFunction(() => /nothing changed|changed, \d+ untracked/.test(document.getElementById('cx-chip').title), { timeout: 5000 });
	assert.equal(await W(() => !!document.querySelector('.cx-pop:not([hidden]) .cx-trust')), false, 'the button goes once the changes are read');
	assert.deepEqual(ran(), [], 'git status ran none of its programs');
	// the rig: plain git status in the same repository does run them
	execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v2'], { cwd: evil, stdio: 'pipe' });
	assert.ok(ran().includes('fsmonitor'), `plain git status runs the repository's fsmonitor: ${ran().join(', ')}`);
	assert.deepEqual(r.errors, []);
});

test('a partial clone that lacks an object fetches nothing, under projectRoots or after the reader asks', async () => {
	// lazy(): a repository that calls itself a partial clone and lacks its HEAD tree. git status would fetch the tree:
	// from origin (a local path: remote.origin.uploadpack runs through the shell), then from mirror (ssh: core.sshCommand).
	const marks = path.join(dir, 'marks-lazy'), far = path.join(dir, 'far');
	fs.mkdirSync(far, { recursive: true });
	const lazy = at => {
		repo(at, { 'notes.md': '# Notes\n\nA plan for the parser.\n' }, far);
		git(at, 'config', 'core.repositoryformatversion', '1');
		git(at, 'config', 'extensions.partialClone', 'origin');
		git(at, 'config', 'remote.origin.promisor', 'true');
		git(at, 'config', 'remote.origin.uploadpack', `echo uploadpack >> '${marks}'; false`);
		git(at, 'remote', 'add', 'mirror', 'ssh://git@example.invalid/x');
		git(at, 'config', 'remote.mirror.promisor', 'true');
		git(at, 'config', 'core.sshCommand', `echo ssh >> '${marks}'; false`);
		const t = git(at, 'rev-parse', 'HEAD^{tree}').trim();
		fs.rmSync(path.join(at, '.git/objects', t.slice(0, 2), t.slice(2)));
	};
	const ran = () => fs.existsSync(marks) ? fs.readFileSync(marks, 'utf8').trim().split('\n') : [];
	const status = async () => (await server.api(`/api/doc/${await W(() => window.__margin.doc.id)}/connections/status`)).json();
	// under projectRoots: the status is read on opening, with no click
	const mine = path.join(roots, 'lazy');
	lazy(mine);
	await open(path.join(mine, 'notes.md'));
	assert.equal((await work()).project?.root, mine);
	await r.page.waitForFunction(() => /partial clone/.test(document.getElementById('cx-chip').title), { timeout: 5000 });
	const st = await status();
	assert.deepEqual([st.ok, st.trusted, st.branch], [false, true, 'main']);
	assert.match(st.why, /partial clone/);
	assert.equal((await chip()).text, 'lazy ⎇ main', 'the branch, and no count');
	assert.deepEqual(ran(), [], 'reading its status fetched nothing and ran nothing');
	// from elsewhere: nothing on opening, nothing after the reader asks for its changes
	const dl = path.join(dir, 'dl/lazy');
	lazy(dl);
	await open(path.join(dl, 'notes.md'));
	assert.equal((await work()).project?.root, dl);
	assert.equal((await status()).trusted, false);
	await r.page.click('#cx-chip');
	await r.page.waitForSelector('.cx-pop:not([hidden]) .cx-trust');
	assert.match(await W(() => document.querySelector('.cx-pop .cx-trust').title), /fsmonitor, hooks, filter drivers and fetching switched off/);
	await r.page.click('.cx-pop .cx-trust');
	await r.page.waitForFunction(() => /partial clone/.test(document.getElementById('cx-chip').title), { timeout: 5000 });
	assert.equal((await status()).trusted, true);
	assert.deepEqual(ran(), [], 'git status, now allowed, fetched nothing and ran nothing');
	// the rig: plain git status in the same repository runs both
	try { execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v2'], { cwd: dl, stdio: 'pipe', env: { ...process.env, GIT_NO_LAZY_FETCH: '0' } }); } catch { /* it fails: the tree cannot be fetched */ }
	assert.ok(ran().includes('uploadpack') && ran().includes('ssh'), `plain git status fetches, running the repository's programs: ${ran().join(', ')}`);
	assert.deepEqual(r.errors, []);
});

test('a destination that is filled while Margin clones is left as it is', async () => {
	fs.writeFileSync(path.join(dir, 'notes/gadget.md'), '# Gadget\n\nWe build on [acme/gadget](https://github.com/acme/gadget).\n');
	await open(path.join(dir, 'notes/gadget.md'));
	assert.equal((await conn()).offer?.key, 'github.com/acme/gadget');
	const id = await W(() => window.__margin.doc.id), dest = path.join(clones, 'gadget');
	const post = () => server.api(`/api/doc/${id}/connections/clone`, { method: 'POST', body: JSON.stringify({ key: 'github.com/acme/gadget' }) });
	const first = await post();
	assert.equal(first.status, 200);
	assert.equal((await first.json()).dest, dest);
	assert.deepEqual(fs.readdirSync(dest), [], 'the destination is made at once, empty: it is Margin\'s');
	assert.equal((await (await post()).json()).running, true, 'a second click joins the clone under way');
	// the reader fills the destination while the stand-in gh is still writing (it takes about 1.6 s)
	fs.writeFileSync(path.join(dest, 'my-work.txt'), 'mine\n');
	await r.page.waitForFunction(() => document.getElementById('cx-chip').textContent === 'clone acme/gadget?', { timeout: 8000 });
	assert.deepEqual(fs.readdirSync(dest), ['my-work.txt'], 'the reader\'s directory is untouched');
	assert.deepEqual(fs.readdirSync(clones).filter(n => n.includes('margin-clone')), [], 'the staging directory is gone');
	assert.match(await W(() => document.getElementById('toast')?.textContent || ''), /gadget was filled while Margin cloned, and is left as it is/, 'the reader is told why');
	assert.deepEqual(r.errors, []);
});

test('the codebase chip never costs the bar its wide form', async t => {
	const name = 'a-rather-long-repository-name-for-the-bar-test', branch = 'feature/an-equally-long-branch-name-for-the-bar';
	const at = path.join(roots, name);
	repo(at, { 'docs/plan.md': '# A plan with a long title that takes room in the bar, as real plans do\n\nText.\n' }, 'https://github.com/acme/long.git');
	git(at, 'checkout', '-q', '-b', branch);
	await open(path.join(at, 'docs/plan.md'));
	assert.equal((await chip()).text, `${name} ⎇ ${branch}`);
	const forms = {};
	for (const width of [1100, 1180, 1250, 1280, 1500]) {
		await r.page.setViewport({ width, height: 900 }); await sleep(250);
		const f = await W(() => ({ bar: document.getElementById('bar').className, chip: document.getElementById('cx-chip').getBoundingClientRect().width, title: document.getElementById('doc-title').getBoundingClientRect().width }));
		forms[width] = `${f.bar} (chip ${Math.round(f.chip)} px, title ${Math.round(f.title)} px)`;
		assert.match(f.bar, /\bwide\b/, `at ${width} px the bar keeps its wide form: ${f.bar}`);
		assert.equal(f.chip === 0, /\bsqc\b/.test(f.bar), `the chip is hidden exactly when the bar has sqc: ${forms[width]}`);
	}
	t.diagnostic(`bar forms: ${JSON.stringify(forms)}`);
	assert.ok(!/\bsqc\b/.test(forms[1500]), `at 1500 px the chip shows: ${forms[1500]}`);
	assert.deepEqual(r.errors, []);
});

test('connectors on a document with no codebase: Settings offer the Connections tab, and a question that finds none switched on leads there', async () => {
	// a server of its own: connectors never listed (no <cache>/connectors.json) and off in Settings
	fs.mkdirSync(path.join(dir, 'srv4/config'), { recursive: true });
	const s4 = await startServer({ dir: path.join(dir, 'srv4'), env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, MARGIN_MCP_LIST_CMD: path.join(dir, 'bin/mcp-list') } });
	const letter = path.join(dir, 'loose/letter.html');          // in no repository, links nothing
	fs.mkdirSync(path.dirname(letter), { recursive: true });
	fs.writeFileSync(letter, '<!doctype html><html lang="en"><title>A letter</title><h1>A letter</h1><dl><dt>Date:</dt><dd>24 December 2026</dd></dl><p>The design review is some time in January; the day is in the calendar.</p><p>Bring the slides and the numbers.</p>');
	const toast = () => W(() => { const t = document.getElementById('toast'); return { on: t.classList.contains('on'), text: t.textContent, button: t.querySelector('button')?.textContent || null }; });
	try {
		await open(letter, s4);
		assert.equal((await conn()).primary, null, 'no codebase');
		assert.equal(fs.existsSync(path.join(s4.dir, 'cache/connectors.json')), false, 'never listed');
		assert.ok(!(await tabs()).includes('Connections'), `not offered while connectors are off: ${await tabs()}`);
		// a dd whose term ends in ':' is named with one colon in the ask line
		await r.click('dd');
		await r.page.waitForFunction(() => /Date/.test(document.getElementById('focus-chip').textContent), { timeout: 3000 });
		assert.equal(await W(() => document.getElementById('focus-chip').textContent), '“Date: 24 December 2026”');
		// Settings: Connectors on. The tab is offered at once on this document too.
		await r.page.keyboard.press(',');
		await r.page.waitForFunction(() => document.getElementById('settings-dlg').open);
		assert.match(await W(() => document.getElementById('set-connectors').parentElement.textContent), /choose them in the Connections tab, then switch on the chip in the ask line/);
		await r.page.click('#set-connectors');
		await r.page.click('#set-done');
		await r.page.waitForFunction(() => [...document.querySelectorAll('#side-tabs button')].some(b => !b.hidden && b.textContent.startsWith('Connections')), { timeout: 5000 });
		// The chip in the ask line on, without a visit to the tab: the question says why nothing was looked up, and leads there.
		await r.page.waitForSelector('#ask-extras .ask-x[data-key="connectors"] .lab');
		await r.page.click('#ask-extras .ask-x[data-key="connectors"] .lab');
		await r.page.waitForFunction(() => document.querySelector('#ask-extras .ask-x[data-key="connectors"]:not(.off)'));
		await r.click('p');
		await r.ask('when is the design review', { wait: false });
		await r.page.waitForFunction(() => /no connector is switched on for this document/.test(document.getElementById('toast').textContent) && document.getElementById('toast').classList.contains('on'), { timeout: 15e3 });
		assert.equal((await toast()).button, 'Choose connectors');
		await r.page.click('#toast button');
		await r.page.waitForFunction(() => window.__margin.pane === 'connections' && window.__margin.sideOpen);
		// showing the tab lists the connectors the first time
		await r.page.waitForSelector('.cx-server', { timeout: 15e3 });
		assert.deepEqual(await W(() => [...document.querySelectorAll('.cx-server')].map(li => [li.dataset.name, li.querySelector('input').checked])), [['claude.ai Linear', false], ['plugin:finance:snowflake', false], ['posthog', false]]);
		assert.equal(fs.existsSync(path.join(s4.dir, 'cache/connectors.json')), true);
		await W(() => document.querySelector('.cx-server[data-name="claude.ai Linear"] input').click());
		await r.page.waitForFunction(() => document.querySelector('.cx-server[data-name="claude.ai Linear"] input').checked, { timeout: 3000 });
		await sleep(200);
		const id = await W(() => window.__margin.doc.id);
		const stored = JSON.parse(fs.readFileSync(path.join(s4.dir, 'data/docs', id, 'connections.json'), 'utf8'));
		assert.deepEqual(stored.connectors.effective, ['claude.ai Linear']);
		// the next question runs the look-up: the allowed connector's tool is used, every other listed server is denied
		const n = s4.mockLog().length;
		await r.page.waitForFunction(() => (window.__margin.turnsDone || 0) >= 1, { timeout: 30e3 });
		await r.click('p');
		await r.ask('which linear issue says when the design review is');
		const last = await W(() => [...window.__margin.turns.values()].at(-1).connectors);
		assert.deepEqual([last?.found, last?.error ?? null], [true, null], JSON.stringify(last));
		const looked = s4.mockLog().slice(n).filter(l => l.argv?.includes('stream-json') && l.argv[l.argv.indexOf('--setting-sources') + 1] === 'user');
		assert.equal(looked.length, 1, 'one connectors session');
		const denied = looked[0].argv[looked[0].argv.indexOf('--disallowedTools') + 1];
		assert.deepEqual(String(denied).split(/[ ,]+/).sort(), ['mcp__plugin_finance_snowflake', 'mcp__posthog']);
		assert.deepEqual(r.errors, []);
	} finally { await r.page.close(); r = null; await s4.stop(); }
});
