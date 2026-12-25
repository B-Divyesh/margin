/**
 * forge.js - pure helpers of the Connections panel: what a link on a code forge points at, the
 * words of the codebase chip, and the text an issue or pull request gives Claude.
 * No DOM, no fetch: the unit tests run them under node.
 */

const FORGES = ['github.com', 'gitlab.com', 'codeberg.org', 'bitbucket.org', 'git.sr.ht'];
/** First path segments on github.com that are not owners. */
const GH_RESERVED = new Set(['orgs', 'settings', 'features', 'sponsors', 'topics', 'marketplace', 'apps', 'login', 'about', 'pricing', 'enterprise', 'collections', 'explore', 'notifications', 'search', 'new', 'issues', 'pulls', 'codespaces', 'trending', 'users', 'site', 'contact', 'security', 'customer-stories', 'readme']);

/**
 * forgeLink() - what a web address on a code forge points at.
 * @href: an absolute address.
 *
 * Return: null for any other address; else {host, owner, name, key, kind, ref, path, start, end,
 * number}. key is "host/owner/name" in lower case, as the server writes it. kind is one of repo,
 * blob, tree, raw, issue, pr. start and end are line numbers of a #L3-L9 fragment, or 0.
 */
export function forgeLink(href) {
	let u;
	try { u = new URL(href); } catch { return null; }
	if (!/^https?:$/.test(u.protocol)) return null;
	let host = u.hostname.toLowerCase().replace(/^www\./, '');
	const raw = host === 'raw.githubusercontent.com';
	if (raw) host = 'github.com';
	if (!FORGES.includes(host)) return null;
	const seg = u.pathname.split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch { return s; } });
	if (seg.length < 2) return null;
	const owner = seg[0].replace(/^~/, ''), name = seg[1].replace(/\.git$/, '');
	if (host === 'github.com' && GH_RESERVED.has(owner.toLowerCase())) return null;
	const out = { host, owner, name, key: `${host}/${owner}/${name}`.toLowerCase(), kind: 'repo', ref: '', path: '', start: 0, end: 0, number: 0 };
	const m = /^#?L(\d+)(?:C\d+)?(?:-L(\d+))?/.exec(u.hash);
	const lines = () => { if (m) { out.start = +m[1]; out.end = +(m[2] || m[1]); if (out.end < out.start) [out.start, out.end] = [out.end, out.start]; } };
	if (raw) {
		if (seg.length < 4) return null;
		Object.assign(out, { kind: 'raw', ref: seg[2], path: seg.slice(3).join('/') });
		return out;
	}
	const at = seg[2] === '-' ? 3 : 2;          // GitLab: /group/proj/-/blob/REF/PATH
	const what = seg[at];
	if (['blob', 'tree', 'raw'].includes(what) && seg.length > at + 1) {
		Object.assign(out, { kind: what, ref: seg[at + 1], path: seg.slice(at + 2).join('/') });
		if (out.path.includes('..')) return null;
		lines();
		return out;
	}
	if (['issues', 'pull', 'pulls', 'merge_requests'].includes(what) && /^\d+$/.test(seg[at + 1] || '')) {
		Object.assign(out, { kind: what === 'issues' ? 'issue' : 'pr', number: +seg[at + 1] });
		return out;
	}
	return out;
}

/**
 * localFile() - the place in a local checkout a deep link points at.
 * @link: from forgeLink().  @cands: the document's codebases (server summary `candidates`).
 *
 * Return: {cand, file, start, end} for a blob or raw link into a checkout this machine holds
 * (its origin or any other remote), else null. The primary codebase is preferred.
 */
export function localFile(link, cands = []) {
	if (!link || !['blob', 'raw'].includes(link.kind) || !link.path) return null;
	const holds = c => c.root && !c.folder && (c.key === link.key || (c.remotes || []).some(r => r.key === link.key));
	const all = cands.filter(holds);
	const cand = all.find(c => c.role === 'primary') || all[0];
	if (!cand) return null;
	return { cand, file: link.path, start: link.start || 1, end: link.end || link.start || 1 };
}

/**
 * chipText() - the words of the codebase chip: "name ⎇ branch ●".
 * @p: the primary codebase.  @st: its git status (branch, changed, untracked, ahead, behind).
 * @clone: a clone under way {repo, pct, phase}.  @offer: a repository to clone.
 * @ask: a directory the document's header names that is used only when the reader chooses it.
 *
 * Return: {text, title, dirty, parts}; text is '' when there is nothing to show. @parts, for a
 * codebase, is {name, branch, dot}: the chip shortens the branch first, then drops it.
 */
export function chipText(p, st, clone, offer, ask) {
	if (clone) return { text: `cloning ${clone.repo}${clone.pct != null ? ` ${clone.pct}%` : ''}`, title: `${clone.phase || 'Cloning'} …`, dirty: false };
	if (!p) {
		if (!offer && ask) return { text: `${ask.name}?`, title: `The document's header names ${ask.root}.\n${(ask.why || []).join('; ')}\nClick to root the workspace there, or to see the other codebases.`, dirty: false };
		if (!offer) return { text: '', title: '', dirty: false };
		return { text: `clone ${offer.repo}?`, title: `The document links ${offer.repo}, which is not on this machine.\nClick to clone it, or to choose another codebase.`, dirty: false };
	}
	const branch = st?.branch || p.branch || '', changed = (st?.changed || 0) + (st?.untracked || 0), dirty = changed > 0;
	const lines = [p.root];
	if (branch) lines.push(`branch ${branch}${st?.upstream ? ` (${st.upstream}${st.ahead ? `, ${st.ahead} ahead` : ''}${st.behind ? `, ${st.behind} behind` : ''})` : ''}`);
	else if (p.head) lines.push(`detached at ${p.head}`);
	if (st && st.ok !== false) lines.push(dirty ? `${st.changed || 0} changed, ${st.untracked || 0} untracked` : 'nothing changed');
	else if (st?.trusted === false && st.why) lines.push(st.why);
	if (p.why?.length) lines.push('Why: ' + p.why.join('; '));
	lines.push('Click to switch codebase, add another, or clone one.');
	return { text: `${p.name}${branch ? ' ⎇ ' + branch : ''}${dirty ? ' ●' : ''}`, title: lines.join('\n'), dirty, parts: { name: p.name, branch: branch ? ' ⎇ ' + branch : '', dot: dirty ? ' ●' : '' } };
}

/**
 * itemContext() - what Claude is told of an issue or pull request: its head, its text and its
 * last comments, at most @max characters. Nothing else of GitHub goes to Claude.
 */
export function itemContext(it, max = 2800) {
	const kind = it.kind === 'pr' ? 'pull request' : 'issue';
	const head = [`${it.repo}#${it.number} (${kind}, ${String(it.state || '').toLowerCase()}): ${it.title}`, `by ${it.author || 'unknown'}${it.created ? ', opened ' + String(it.created).slice(0, 10) : ''}`];
	if (it.labels?.length) head.push('labels: ' + it.labels.join(', '));
	if (it.pr) head.push(`branch ${it.pr.head} into ${it.pr.base}; +${it.pr.additions} -${it.pr.deletions} in ${it.pr.changedFiles} files${it.pr.review ? '; review ' + String(it.pr.review).toLowerCase() : ''}${it.pr.ci ? '; CI ' + String(it.pr.ci).toLowerCase() : ''}`);
	if (it.pr?.files?.length) head.push('files: ' + it.pr.files.slice(0, 20).map(f => f.path).join(', '));
	let text = head.join('\n') + '\n\n' + String(it.text || '').trim();
	const comments = (it.comments || []).slice(-4).map(c => `— ${c.author || '?'}: ${String(c.text || '').trim().replace(/\s+/g, ' ').slice(0, 500)}`);
	if (comments.length) text += '\n\nLast comments:\n' + comments.join('\n');
	return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/** ciWord() - a check state in a word and a class: success → passing/ok. */
export function ciWord(state) {
	const s = String(state || '').toUpperCase();
	if (['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(s)) return { word: 'passing', cls: 'ok' };
	if (['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(s)) return { word: 'failing', cls: 'bad' };
	if (['PENDING', 'EXPECTED', 'IN_PROGRESS', 'QUEUED', 'WAITING', 'REQUESTED'].includes(s)) return { word: 'running', cls: 'wait' };
	return { word: s ? s.toLowerCase() : 'no checks', cls: 'none' };
}

/**
 * rebaseHref() - where a link in a README, an issue or a comment points, read against the page
 * it came from on the forge, never against Margin's own address.
 * @raw: the href as written.  @base: the address relative links are read against, such as
 *       https://github.com/o/n/blob/main/ for a README.
 *
 * Return: an absolute http, https or mailto address; '' for a link that leads nowhere outside
 * (a fragment, javascript: or data:, or a relative link with no @base).
 */
export function rebaseHref(raw, base) {
	const h = String(raw ?? '').trim();
	if (!h || h.startsWith('#')) return '';
	try {
		const u = base ? new URL(h, base) : new URL(h);
		return /^(https?|mailto):$/.test(u.protocol) ? u.href : '';
	} catch { return ''; }
}
