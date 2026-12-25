/** forge.test.js - forge links, the codebase chip and what an issue tells Claude (web/lib/forge.js). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { forgeLink, localFile, chipText, itemContext, ciWord } from '../../web/lib/forge.js';

test('a deep link names its repository, file and lines', () => {
	const l = forgeLink('https://github.com/Acme/Shop/blob/main/shop/cart.py#L3-L9');
	assert.deepEqual([l.key, l.kind, l.ref, l.path, l.start, l.end], ['github.com/acme/shop', 'blob', 'main', 'shop/cart.py', 3, 9]);
	assert.deepEqual([forgeLink('https://github.com/a/b/blob/v1/x.rs#L12').start, forgeLink('https://github.com/a/b/blob/v1/x.rs#L12').end], [12, 12]);
	const r = forgeLink('https://raw.githubusercontent.com/acme/lib/v2/src/a.rs');
	assert.deepEqual([r.key, r.kind, r.ref, r.path], ['github.com/acme/lib', 'raw', 'v2', 'src/a.rs']);
	const g = forgeLink('https://gitlab.com/g/p/-/blob/dev/a/b.go#L4');
	assert.deepEqual([g.key, g.kind, g.path, g.start], ['gitlab.com/g/p', 'blob', 'a/b.go', 4]);
	assert.equal(forgeLink('https://github.com/a/b/tree/main/src').kind, 'tree');
});

test('issues, pull requests and what is no repository', () => {
	assert.deepEqual([forgeLink('https://github.com/acme/shop/issues/12').kind, forgeLink('https://github.com/acme/shop/issues/12').number], ['issue', 12]);
	assert.equal(forgeLink('https://github.com/acme/shop/pull/7').kind, 'pr');
	assert.equal(forgeLink('https://gitlab.com/g/p/-/merge_requests/3').kind, 'pr');
	assert.equal(forgeLink('https://github.com/acme/shop').kind, 'repo');
	assert.equal(forgeLink('https://github.com/orgs/acme'), null);
	assert.equal(forgeLink('https://github.com/acme'), null);
	assert.equal(forgeLink('https://example.com/a/b'), null);
	assert.equal(forgeLink('mailto:x@example.invalid'), null);
	assert.equal(forgeLink('not a url'), null);
	assert.notEqual(forgeLink('https://github.com/a/b/blob/main/../../etc/passwd').kind, 'blob', 'the URL parser folds .. away');
	assert.equal(forgeLink('https://github.com/a/b/blob/main/x/..%2Fy'), null, 'an encoded .. in a path is refused');
});

test('a deep link opens in the checkout that holds its repository', () => {
	const cands = [
		{ root: '/c/fork', role: 'candidate', key: 'github.com/me/shop', remotes: [{ name: 'origin', key: 'github.com/me/shop' }, { name: 'upstream', key: 'github.com/acme/shop' }] },
		{ root: '/c/shop', role: 'primary', key: 'github.com/acme/shop', remotes: [{ name: 'origin', key: 'github.com/acme/shop' }] },
		{ root: null, role: 'remote', key: 'github.com/acme/other' },
	];
	const at = localFile(forgeLink('https://github.com/acme/shop/blob/main/a.py#L2-L4'), cands);
	assert.deepEqual([at.cand.root, at.file, at.start, at.end], ['/c/shop', 'a.py', 2, 4]);
	assert.equal(localFile(forgeLink('https://github.com/acme/other/blob/main/a.py'), cands), null, 'not on this machine');
	assert.equal(localFile(forgeLink('https://github.com/acme/shop/issues/1'), cands), null, 'an issue is no file');
	assert.equal(localFile(forgeLink('https://github.com/me/shop/blob/x/b.py'), cands).cand.root, '/c/fork');
	assert.equal(localFile(forgeLink('https://github.com/acme/shop/blob/x/b.py'), cands).start, 1, 'no lines: the top');
});

test('the chip says name, branch and whether anything changed', () => {
	const p = { name: 'shop', root: '/c/shop', branch: 'main', head: 'a1b2c3d4e5f6', why: ['the document is inside this repository'] };
	assert.equal(chipText(p, { branch: 'feature', changed: 0, untracked: 0, ok: true }).text, 'shop ⎇ feature');
	const d = chipText(p, { branch: 'main', changed: 2, untracked: 1, ok: true, upstream: 'origin/main', ahead: 1 });
	assert.equal(d.text, 'shop ⎇ main ●');
	assert.ok(d.dirty);
	assert.match(d.title, /2 changed, 1 untracked/);
	assert.match(d.title, /origin\/main, 1 ahead/);
	assert.match(d.title, /Why: the document is inside/);
	assert.equal(chipText({ ...p, branch: '' }, { branch: '', ok: true }).title.split('\n')[1], 'detached at a1b2c3d4e5f6');
	assert.equal(chipText(null, null, null, { repo: 'acme/tool' }).text, 'clone acme/tool?');
	assert.equal(chipText(null, null, { repo: 'acme/tool', pct: 45, phase: 'Receiving objects' }).text, 'cloning acme/tool 45%');
	assert.equal(chipText(null, null, null, null).text, '');
	const ask = chipText(null, null, null, null, { name: 'plain', root: '/n/plain', why: ['the document\'s header names this directory; it is no git repository, so it is used only when you choose it'] });
	assert.equal(ask.text, 'plain?', 'a directory only the header names waits for the reader');
	assert.match(ask.title, /used only when you choose it/);
	assert.equal(chipText(null, null, null, { repo: 'acme/tool' }, { name: 'plain' }).text, 'clone acme/tool?', 'a clone offer comes first');
	// the parts the chip shortens: the branch first, the dot never
	assert.deepEqual(d.parts, { name: 'shop', branch: ' ⎇ main', dot: ' ●' });
	assert.equal(Object.values(d.parts).join(''), d.text, 'the parts make the text');
	// a checkout outside the project roots: the branch, no dirty dot, and why
	const u = chipText(p, { ok: false, trusted: false, branch: 'main', why: 'Changes are not shown: this folder is outside your project roots.' });
	assert.equal(u.text, 'shop ⎇ main');
	assert.match(u.title, /Changes are not shown: this folder is outside your project roots/);
	assert.doesNotMatch(u.title, /nothing changed/);
	// a trusted checkout whose status could not be read (a partial clone that lacks an object): why, and no count
	const f = chipText(p, { ok: false, trusted: true, branch: 'main', why: 'Changes are not shown: git status failed here.' });
	assert.equal(f.text, 'shop ⎇ main');
	assert.match(f.title, /git status failed here/);
	assert.doesNotMatch(f.title, /nothing changed/);
});

test('an issue tells Claude its head, text and last comments, and no more', () => {
	const it = { repo: 'acme/shop', number: 12, kind: 'pr', state: 'OPEN', title: 'Fix totals', author: 'ann', created: '2026-12-01T10:00:00Z', labels: ['bug'], text: 'The total is wrong.\n\nSee cart.py.',
		pr: { head: 'fix', base: 'main', additions: 4, deletions: 1, changedFiles: 1, review: 'APPROVED', ci: 'SUCCESS', files: [{ path: 'shop/cart.py' }] },
		comments: [{ author: 'bob', text: 'Looks right.' }] };
	const t = itemContext(it);
	assert.match(t, /^acme\/shop#12 \(pull request, open\): Fix totals/);
	assert.match(t, /branch fix into main; \+4 -1 in 1 files; review approved; CI success/);
	assert.match(t, /files: shop\/cart\.py/);
	assert.match(t, /— bob: Looks right\./);
	assert.ok(itemContext({ ...it, text: 'x'.repeat(10000) }).length <= 2800);
	assert.deepEqual(ciWord('FAILURE'), { word: 'failing', cls: 'bad' });
	assert.equal(ciWord(null).word, 'no checks');
	assert.equal(ciWord('IN_PROGRESS').cls, 'wait');
});

test('links in a README or an issue are read against the forge, not against Margin', async () => {
	const { rebaseHref } = await import('../../web/lib/forge.js');
	const base = 'https://github.com/acme/shop/blob/main/';
	assert.equal(rebaseHref('docs/setup.md', base), 'https://github.com/acme/shop/blob/main/docs/setup.md');
	assert.equal(rebaseHref('./CONTRIBUTING.md', base), 'https://github.com/acme/shop/blob/main/CONTRIBUTING.md');
	assert.equal(rebaseHref('/acme/shop/issues/3', base), 'https://github.com/acme/shop/issues/3');
	assert.equal(rebaseHref('https://example.com/x', base), 'https://example.com/x', 'an absolute address stays');
	assert.equal(rebaseHref('mailto:a@example.invalid', base), 'mailto:a@example.invalid');
	assert.equal(rebaseHref('#install', base), '', 'a fragment leads nowhere outside');
	assert.equal(rebaseHref('javascript:alert(1)', base), '');
	assert.equal(rebaseHref('data:text/html,x', base), '');
	assert.equal(rebaseHref('docs/a.md', ''), '', 'no base: a relative link is dropped');
	assert.equal(rebaseHref('', base), '');
});
