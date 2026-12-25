/**
 * connections.js - the codebases of a document, its GitHub repository and the connectors Claude
 * may use (README 7.11).
 *
 * The chip in the bar names the codebase the workspace is rooted at: name, branch, and a dot for
 * uncommitted changes. A click lists every candidate with its reasons, roots the workspace at
 * another, lets Claude read a second one, and clones a linked repository that is not on this
 * machine. The GitHub tab shows the repository's pull requests, issues, CI and README; an item
 * opens in the tab, and "Ask about this" sends it to Claude with the next question. The
 * Connections tab switches MCP servers and claude.ai connectors on or off for this document.
 * A click on a link to a file of a local checkout opens the file in the editor (Shift+click: the
 * browser).
 */
import { forgeLink, localFile, chipText, itemContext, ciWord, rebaseHref } from '/lib/forge.js';
import { ago } from '/palette.js';

const STATUS_MS = 15000;          // how often the chip looks at git status while the window has focus
const POLL_MS = 1500;             // while `claude mcp list` runs

export function init(app) {
	{ const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = '/connections.css'; document.head.appendChild(css); }
	const $ = id => document.getElementById(id);
	const el = (tag, cls = '', text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
	const btn = (cls, text, title, fn) => { const b = el('button', cls, text); b.type = 'button'; if (title) b.title = title; if (fn) b.addEventListener('click', fn); return b; };
	const put = body => app.getJson(`/api/doc/${C.id}/connections`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
	const wsExt = () => app.extensions.find(x => x.workspace);
	const when = t => { const d = Date.parse(t); return Number.isFinite(d) ? ago(d) : ''; };
	const external = url => { let u; try { u = new URL(url); } catch { return; } if (/^https?:$/.test(u.protocol) && u.origin !== location.origin) app.api('/api/external', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: u.href }) }).catch(() => {}); };
	const RICH = ['p', 'b', 'i', 'em', 'strong', 'code', 'pre', 'sub', 'sup', 'ul', 'ol', 'li', 'br', 'span', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'dl', 'dt', 'dd', 'kbd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'hr', 'a', 'del', 's', 'details', 'summary'];
	const clean = html => window.DOMPurify.sanitize(String(html || ''), { ALLOWED_TAGS: RICH, ALLOWED_ATTR: ['href', 'colspan', 'rowspan'] });
	/** rich() - cleaned HTML into @box, its links read against @base, the page on the forge it came from (a relative one would point into Margin). */
	const rich = (box, html, base) => { box.innerHTML = clean(html); for (const a of box.querySelectorAll('a[href]')) { const h = rebaseHref(a.getAttribute('href'), base); if (h) a.setAttribute('href', h); else a.removeAttribute('href'); } return box; };

	/** C - the state of the document open now. */
	const C = { id: null, conn: null, st: null, clone: null, gh: null, ghKey: '', ghBusy: false, item: null, asked: null, cx: null, cxTimer: 0, stTimer: 0, wantConn: false };

	// ------------------------------------------------------------------------------ the chip and its popover
	const chip = btn('chip', '', '', () => (pop.hidden ? showPop() : hidePop()));
	chip.id = 'cx-chip'; chip.hidden = true;
	chip.setAttribute('aria-haspopup', 'dialog'); chip.setAttribute('aria-expanded', 'false');
	($('ws-chip') || $('doc-title'))?.after(chip);
	const pop = el('div', 'cx-pop'); pop.hidden = true; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Codebases of this document');
	document.body.appendChild(pop);

	function drawChip() {
		const c = C.conn, p = c?.primary && !c.primary.folder ? c.primary : null;
		const ask = !p && !c?.offer ? (c?.candidates || []).find(k => k.ask) : null;
		const t = chipText(p, C.st, C.clone, c?.offer, ask);
		chip.hidden = !t.text;
		// name, branch and dot in spans of their own: a bar short of room shortens the branch, then drops it (connections.css, app.js fitBar() sq0)
		if (t.parts) { chip.textContent = ''; chip.append(el('span', 'cx-n', t.parts.name), el('span', 'cx-b', t.parts.branch), el('span', 'cx-d', t.parts.dot)); }
		else chip.textContent = t.text;
		chip.title = t.title;
		chip.dataset.dirty = t.dirty ? '1' : ''; chip.dataset.offer = !p && (c?.offer || ask) && !C.clone ? '1' : '';
	}
	function hidePop() { if (pop.hidden) return; pop.hidden = true; chip.setAttribute('aria-expanded', 'false'); }
	function showPop() {
		pop.textContent = '';
		const head = el('div', 'cx-pop-head');
		head.append(el('span', 'k', 'Codebases'), btn('ghost cx-close', '×', 'Close', hidePop));
		pop.append(head);
		drawCodebases(pop);
		pop.hidden = false; chip.setAttribute('aria-expanded', 'true');
		const a = chip.getBoundingClientRect();
		pop.style.left = Math.max(8, Math.min(a.left, innerWidth - pop.offsetWidth - 8)) + 'px';
		pop.style.top = Math.min(a.bottom + 6, Math.max(8, innerHeight - pop.offsetHeight - 8)) + 'px';
		pop.querySelector('button:not(.cx-close)')?.focus();
	}
	document.addEventListener('mousedown', e => { if (!pop.hidden && !pop.contains(e.target) && !chip.contains(e.target)) hidePop(); });          // the chip's own click toggles it
	document.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden) { hidePop(); chip.focus(); } });
	addEventListener('resize', hidePop);

	/** drawCodebases() - every candidate with its reasons and what can be done with it, into @box. @tabs: buttons to the two tabs. */
	function drawCodebases(box, tabs = true) {
		const c = C.conn;
		if (!c) { box.append(el('p', 'cx-mute', 'Looking for the codebase …')); return; }
		const cands = c.candidates || [];
		if (!cands.length) box.append(el('p', 'cx-mute', 'This document names no repository, here or on a code forge. The workspace is a scratch directory.'));
		const list = el('ul', 'cx-cands');
		for (const k of cands) {
			const li = el('li', 'cx-cand'); li.dataset.role = k.role; if (k.key) li.dataset.key = k.key; if (k.ask) li.dataset.ask = '1';
			const top = el('div', 'cx-cand-top');
			const name = el('span', 'cx-name', k.name); name.title = k.root || k.web || '';
			top.append(name);
			if (k.branch) top.append(el('span', 'cx-branch', '⎇ ' + k.branch));
			if (k.worktree) top.append(el('span', 'cx-tag', 'worktree'));
			const role = { primary: 'workspace', extra: 'Claude reads it too', remote: 'not on this machine', candidate: k.ask ? 'only if you choose it' : '' }[k.role];
			if (role) top.append(el('span', 'cx-tag cx-role', role));
			top.append(el('span', 'cx-score', `${Math.round(k.score * 10) / 10} pts`));
			li.append(top);
			li.append(el('div', 'cx-where', k.root || k.web || ''));
			if (k.why?.length) { const why = el('ul', 'cx-why'); for (const r of k.why) why.append(el('li', '', r)); li.append(why); }
			const acts = el('div', 'cx-acts');
			if (k.role === 'primary' && C.st?.trusted === false) {
				acts.append(btn('chip cx-trust', 'Show its changes', 'Lets Margin run git status here, with its fsmonitor, hooks, filter drivers and fetching switched off. Kept for this folder.', () => trustRoot(k.root)));
				acts.append(el('span', 'cx-mute', 'Changes are not read: outside your project roots.'));
			}
			if (k.root && k.role !== 'primary') {
				acts.append(btn('chip cx-use', 'Root the workspace here', `Editor, terminal and Claude start in ${k.root}`, () => rootAt(k.root)));
				if (!k.folder) {
					const lab = el('label', 'cx-extra'), cb = el('input'); cb.type = 'checkbox'; cb.checked = k.role === 'extra';
					cb.addEventListener('change', () => put({ extra: { root: k.root, on: cb.checked } }).then(got, e => app.toast(`Not changed: ${e.message}`, 5000)));
					lab.append(cb, document.createTextNode(' Claude may read it too')); lab.title = 'Claude gets this directory with --add-dir, beside the workspace';
					acts.append(lab);
				}
			}
			if (!k.root && k.key) {
				const run = C.clone?.key === k.key ? C.clone : null;
				if (run) {
					const bar = el('div', 'cx-progress'); bar.append(el('span', 'cx-progress-fill')); bar.firstChild.style.width = (run.pct || 0) + '%';
					acts.append(bar, el('span', 'cx-mute cx-phase', `${run.phase || 'Starting'} ${run.pct != null ? run.pct + '%' : ''}`));
				} else {
					acts.append(btn('primary cx-clone', `Clone into ${k.destShown || c.cloneDir}`, `Runs: ${k.command}${k.ghMaybe ? '\n(gh repo clone instead, if gh is signed in: it is asked when you click)' : ''}`, () => cloneRepo(k)));
					if (c.offer?.key === k.key) acts.append(btn('chip cx-dismiss', 'Not now', 'Stop offering this repository for this document', () => put({ dismiss: k.key }).then(got)));
					if (k.command) { const cmd = el('code', 'cx-cmd', k.command); acts.append(cmd); }
				}
			}
			if (acts.childNodes.length) li.append(acts);
			list.append(li);
		}
		box.append(list);
		const foot = el('div', 'cx-foot cx-mute');
		foot.textContent = `Found in ${c.ms != null ? c.ms.toFixed(1) : '?'} ms among ${c.reposSeen ?? 0} checkouts. Clones go to ${c.cloneDir}.`;
		box.append(foot);
		if (!tabs) return;
		const go = el('div', 'cx-acts');
		if (c.github) go.append(btn('chip', 'GitHub tab', `Issues, pull requests and CI of ${c.github.split('/').slice(1).join('/')}`, () => { hidePop(); app.showPane('github', { focus: true }); }));
		go.append(btn('chip', 'Connections tab', 'Codebases and the connectors Claude may use', () => { hidePop(); app.openConnections(); }));
		box.append(go);
	}

	/** got() - a new summary from the server: draw everything that shows it. */
	function got(conn) {
		if (!conn || !app.doc) return;
		C.conn = conn; app.doc.connections = conn;
		drawChip(); app.offerPanes?.(app.doc);
		if (!pop.hidden) showPop();
		drawConnections();
	}
	async function load() { if (C.id) got(await app.getJson(`/api/doc/${C.id}/connections`).catch(() => null)); }
	async function status() {
		const p = C.conn?.primary; if (!C.id || !p?.root || p.folder || document.hidden) return;
		const id = C.id, st = await app.getJson(`/api/doc/${id}/connections/status`).catch(() => null);
		if (id === C.id && st) { const was = C.st?.trusted; C.st = st; drawChip(); if (!pop.hidden && was !== st.trusted) showPop(); }
	}
	function watchStatus() { clearInterval(C.stTimer); C.stTimer = setInterval(() => { if (document.hasFocus()) status(); }, STATUS_MS); }
	addEventListener('focus', () => status());

	/** rootAt() - the reader's choice of codebase: the workspace's correction, which the server remembers for the folder. */
	async function rootAt(root) {
		hidePop();
		const W = wsExt()?.workspace;
		if (W?.correct) await W.correct({ project: root });
		else { try { const w = await app.getJson(`/api/doc/${C.id}/work`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: root }) }); app.doc.work = w; } catch (e) { app.toast(`Not changed: ${e.message}`, 5000); } }
		await load(); C.st = null; status();
	}
	/** trustRoot() - the reader asks for the changes of the workspace's checkout: git status may run there from now on. */
	async function trustRoot(root) {
		try { got(await put({ trust: root })); C.st = null; await status(); if (!pop.hidden) showPop(); }
		catch (e) { app.toast(`Not changed: ${e.message}`, 5000); }
	}
	async function cloneRepo(k) {
		try {
			const r = await app.postJson(`/api/doc/${C.id}/connections/clone`, { key: k.key });
			C.clone = { key: k.key, repo: k.repo, pct: null, phase: r.running ? 'Already cloning' : 'Starting' };
			drawChip(); if (!pop.hidden) showPop(); drawConnections();
			app.toast(`Cloning ${k.repo} into ${r.destShown || r.dest} …`, 4000);
		} catch (e) { app.toast(`Not cloned: ${e.message}`, 7000); }
	}
	function onClone(ev) {
		if (ev.type === 'clone') {
			C.clone = { key: ev.key, repo: ev.key.split('/').slice(1).join('/'), pct: ev.pct, phase: ev.phase };
			drawChip();
			for (const li of document.querySelectorAll(`.cx-cand[data-key="${CSS.escape(ev.key)}"]`)) {
				const fill = li.querySelector('.cx-progress-fill'), ph = li.querySelector('.cx-phase');
				if (fill) fill.style.width = (ev.pct || 0) + '%'; else if (!pop.hidden) showPop(); else drawConnections();
				if (ph) ph.textContent = `${ev.phase} ${ev.pct != null ? ev.pct + '%' : ''}`;
			}
		}
		if (ev.type === 'clone_done') {
			C.clone = null; C.st = null;
			const W = wsExt()?.workspace;
			if (ev.work && W?.apply) W.apply(ev.work); else if (ev.work) app.doc.work = ev.work;
			got(ev.connections); status();
			app.toast(`Cloned ${ev.repo} in ${(ev.ms / 1000).toFixed(1)} s. The workspace is rooted there.`, 6000);
		}
		if (ev.type === 'clone_failed') {
			C.clone = null; drawChip(); if (!pop.hidden) showPop(); drawConnections();
			app.toast(`The clone failed: ${String(ev.error || '').split('\n').pop()}`, 9000);
		}
	}

	// ------------------------------------------------------------------------------ GitHub tab
	const gh = el('div', 'cx-gh');
	const ghPane = app.addPane({
		id: 'github', title: 'GitHub', when: d => !!d?.connections?.github, mount: h => h.appendChild(gh),
		onShow: () => { if (C.item) drawItem(); else if (!C.gh || C.ghKey !== C.conn?.github) loadGh(false); else drawGh(); },
	});
	gh.addEventListener('click', e => { const a = e.target.closest('a[href]'); if (!a) return; e.preventDefault(); external(a.href); });
	async function loadGh(refresh) {
		const key = C.conn?.github; if (!key || !C.id) return;
		C.ghBusy = true; if (!C.gh || C.ghKey !== key) { gh.textContent = ''; gh.append(el('p', 'cx-mute', `Asking GitHub about ${key.split('/').slice(1).join('/')} …`)); }
		else gh.querySelector('.cx-refresh')?.setAttribute('disabled', '');
		const id = C.id;
		try { const p = await app.getJson(`/api/doc/${id}/github${refresh ? '?refresh=1' : ''}`); if (id !== C.id) return; C.gh = p; C.ghKey = key; }
		catch (e) { if (id !== C.id) return; C.gh = { error: e.message, issues: [], prs: [], linked: [], offline: true }; C.ghKey = key; }
		finally { C.ghBusy = false; }
		if (!C.item) drawGh();
		const n = (C.gh.linked || []).length; if (n && app.pane !== 'github') ghPane.badge(n);
	}
	function itemRow(x, repo) {
		const b = btn('cx-item', '', `Open #${x.number} here`, () => openItem(repo, x.number));
		b.dataset.number = x.number;
		const st = String(x.state || '').toLowerCase();
		b.append(el('span', `cx-state cx-${x.draft ? 'draft' : st}`, x.kind === 'pr' ? (x.draft ? 'draft' : st === 'merged' ? 'merged' : st) : st), el('span', 'cx-num', '#' + x.number), el('span', 'cx-title', x.title || ''));
		const meta = [x.author, when(x.updated)].filter(Boolean);
		if (x.ci) meta.push('CI ' + ciWord(x.ci).word);
		if (x.comments) meta.push(`${x.comments} comment${x.comments === 1 ? '' : 's'}`);
		b.append(el('span', 'cx-meta', meta.join(' · ')));
		return b;
	}
	function drawGh() {
		const p = C.gh; gh.textContent = ''; if (!p) return;
		const repo = p.repo || C.conn?.github?.split('/').slice(1).join('/') || '';
		const head = el('div', 'cx-gh-head');
		const name = el('a', 'cx-repo', repo); name.href = p.url || `https://github.com/${repo}`; name.title = 'Open on GitHub, in your browser';
		head.append(name, btn('chip cx-refresh', 'Refresh', 'Ask GitHub again', () => loadGh(true)));
		gh.append(head);
		if (p.description) gh.append(el('p', 'cx-desc', p.description));
		const line = el('div', 'cx-gh-line');
		if (p.branch || p.defaultBranch) {
			const ci = ciWord(p.ci?.state ?? (p.branch ? null : p.defaultCi));
			const b = el('span', `cx-ci cx-${ci.cls}`, `⎇ ${p.branch || p.defaultBranch}: ${ci.word}`);
			b.title = (p.ci?.checks || []).map(c => `${c.name}: ${String(c.state || '').toLowerCase()}`).join('\n') || (p.branchOnGitHub === false ? 'This branch is not on GitHub.' : 'No checks reported for this branch.');
			line.append(b);
		}
		const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
		if (p.counts?.prs != null) line.append(el('span', 'cx-mute', `${n(p.counts.prs, 'open pull request', 'open pull requests')} · ${n(p.counts.issues, 'open issue', 'open issues')}`));
		else if (p.counts?.issuesAndPrs != null) line.append(el('span', 'cx-mute', n(p.counts.issuesAndPrs, 'open issue or pull request', 'open issues and pull requests')));
		gh.append(line);
		const age = p.offline ? `Offline: ${p.age != null ? `the answer of ${p.age < 90 ? p.age + ' s' : ago(Date.now() - p.age * 1000)} ago` : 'nothing saved yet'}${p.error ? ` (${p.error})` : ''}` : p.age ? `Fetched ${p.age < 90 ? p.age + ' s' : ago(Date.now() - p.age * 1000)} ago.` : p.ms != null ? `Fetched in ${p.ms} ms.` : '';
		if (age) gh.append(el('p', p.offline ? 'cx-note cx-warn' : 'cx-mute cx-age', age));
		if (p.auth && !p.auth.signedIn) {
			const n = el('p', 'cx-note');
			n.append(document.createTextNode('Not signed in to GitHub: public data only, 60 requests an hour. To see private repositories and CI, run '), el('code', '', 'gh auth login'), document.createTextNode(' in a terminal, then Refresh.'));
			if (p.auth.note) n.title = p.auth.note;
			gh.append(n);
		}
		const section = (title, items, empty) => {
			const s = el('section', 'cx-sec'); s.append(el('h3', '', title));
			if (!items?.length) s.append(el('p', 'cx-mute', empty)); else for (const x of items) s.append(itemRow(x, repo));
			gh.append(s);
		};
		if (p.linked?.length) section('Linked from this document', p.linked, '');
		section('Pull requests', p.prs, 'No open pull requests.');
		section('Issues', p.issues, 'No open issues.');
		if (p.runs?.length) {
			const s = el('section', 'cx-sec'); s.append(el('h3', '', 'Workflow runs'));
			for (const r of p.runs) { const ci = ciWord(r.conclusion || r.status); const a = el('a', 'cx-run'); a.href = r.url; a.append(el('span', `cx-ci cx-${ci.cls}`, ci.word), el('span', 'cx-title', r.name || ''), el('span', 'cx-meta', [r.branch, r.event, when(r.updated)].filter(Boolean).join(' · '))); s.append(a); }
			gh.append(s);
		}
		if (p.readme?.html) {
			const d = el('details', 'cx-readme'); const s = el('summary', '', `${p.readme.name || 'README'}${p.readme.from === 'checkout' ? ' (from the checkout)' : ''}`);
			const ref = p.branch && p.branchOnGitHub !== false ? p.branch : p.defaultBranch || 'HEAD';
			const body = rich(el('div', 'cx-body'), p.readme.html, p.url ? `${p.url}/blob/${encodeURIComponent(ref)}/` : '');
			d.append(s, body); gh.append(d);
		}
	}
	async function openItem(repo, n) {
		C.item = { repo, number: n, loading: true };
		app.showPane('github'); drawItem();
		const id = C.id;
		try { const it = await app.getJson(`/api/doc/${id}/github/item?number=${n}&repo=${encodeURIComponent(repo)}`); if (id === C.id && C.item?.number === n) { C.item = it; drawItem(); } }
		catch (e) { if (id === C.id && C.item?.number === n) { C.item = { repo, number: n, error: e.message }; drawItem(); } }
	}
	function drawItem() {
		const it = C.item; gh.textContent = ''; if (!it) return drawGh();
		const top = el('div', 'cx-gh-head');
		top.append(btn('chip cx-back', '← List', 'Back to the list', () => { C.item = null; if (C.gh) drawGh(); else loadGh(false); }));
		gh.append(top);
		if (it.loading) { gh.append(el('p', 'cx-mute', `Loading #${it.number} …`)); return; }
		if (it.error) { gh.append(el('p', 'cx-note cx-warn', `#${it.number}: ${it.error}`)); return; }
		const h = el('h2', 'cx-item-title'); h.append(el('span', 'cx-num', `#${it.number} `), document.createTextNode(it.title || '')); gh.append(h);
		const st = String(it.state || '').toLowerCase();
		const meta = el('div', 'cx-gh-line'); meta.append(el('span', `cx-state cx-${it.pr?.draft ? 'draft' : st}`, it.pr?.draft ? 'draft' : st), el('span', 'cx-mute', [it.kind === 'pr' ? 'pull request' : 'issue', it.author, when(it.created)].filter(Boolean).join(' · ')));
		for (const l of it.labels || []) meta.append(el('span', 'cx-tag', l));
		gh.append(meta);
		if (it.pr) {
			const ci = ciWord(it.pr.ci);
			const p = el('p', 'cx-mute', `${it.pr.head} → ${it.pr.base} · +${it.pr.additions} −${it.pr.deletions} in ${it.pr.changedFiles} file${it.pr.changedFiles === 1 ? '' : 's'}${it.pr.review ? ' · review ' + String(it.pr.review).toLowerCase().replace(/_/g, ' ') : ''}`);
			if (it.pr.ci) p.append(' · ', el('span', `cx-ci cx-${ci.cls}`, 'CI ' + ci.word));
			gh.append(p);
			if (it.pr.files?.length) { const ul = el('ul', 'cx-files'); for (const f of it.pr.files.slice(0, 30)) ul.append(el('li', '', `${f.path}  +${f.additions ?? '?'} −${f.deletions ?? '?'}`)); gh.append(ul); }
		}
		const acts = el('div', 'cx-acts');
		acts.append(btn('primary cx-ask', 'Ask about this', `Claude gets #${it.number} with your next question`, () => askAbout(it)));
		const a = el('a', 'chip cx-open', 'Open on GitHub'); a.href = it.url || `https://github.com/${it.repo}/issues/${it.number}`; acts.append(a);
		gh.append(acts);
		const body = rich(el('div', 'cx-body'), it.html || '<p><i>No description.</i></p>', it.url || ''); gh.append(body);
		if (it.comments?.length) {
			const s = el('section', 'cx-sec'); s.append(el('h3', '', `Comments${it.commentCount > it.comments.length ? ` (last ${it.comments.length} of ${it.commentCount})` : ''}`));
			for (const c of it.comments) { const d = el('div', 'cx-comment'); d.append(el('div', 'cx-meta', [c.author, when(c.created)].filter(Boolean).join(' · '))); d.append(rich(el('div', 'cx-body'), c.html, it.url || '')); s.append(d); }
			gh.append(s);
		}
	}
	/** askAbout() - the item goes to Claude with the next question, as an attachment the reader sees (and can take out) in the ask line. */
	function askAbout(it) {
		C.asked = { name: `${it.repo}#${it.number}`, text: itemContext(it) };
		app.refreshExtras?.();
		const box = $('ask-input');
		if (box) {
			if (!box.value.trim()) box.value = it.kind === 'pr' ? `What does pull request #${it.number} change, and does it fit this document?` : `What does issue #${it.number} ask for, and where in the code would it be done?`;
			box.focus(); box.select?.();
		}
		app.toast(`#${it.number} goes to Claude with your next question.`, 3500);
	}

	// ------------------------------------------------------------------------------ Connections tab
	const cx = el('div', 'cx-conn');
	// Offered where there is something to choose: connectors are known, or switched on in Settings (each document then
	// needs its own choice, and showing the tab lists them the first time), or the document has more than one codebase,
	// or the reader asked for the tab (the chip's popover, the toast of a question that found no connector switched on).
	// The row of tabs stays short otherwise.
	app.addPane({ id: 'connections', title: 'Connections', when: d => !!d && (C.wantConn || !!app.server?.agent?.connectors || d.connections?.connectors?.known > 0 || (d.connections?.candidates || []).length > 1),
		mount: h => h.appendChild(cx), onShow: () => { drawConnections(); loadConnectors(false); } });
	/** openConnections() - offer the Connections tab on this document and show it, with focus in it. */
	app.openConnections = () => { C.wantConn = true; app.offerPanes?.(app.doc); app.showPane('connections', { focus: true }); };
	async function loadConnectors(again) {
		clearTimeout(C.cxTimer);
		try { C.cx = await app.getJson('/api/connectors' + (again ? '?refresh=1' : '')); } catch (e) { C.cx = { servers: [], error: e.message }; }
		drawConnections();
		if (C.cx.running) C.cxTimer = setTimeout(() => loadConnectors(false), POLL_MS);
	}
	async function setConnector(name, on) {
		try { got(await put({ connector: { name, on } })); } catch (e) { app.toast(`Not changed: ${e.message}`, 5000); }
	}
	function drawConnections() {
		if (!cx.isConnected) return;
		cx.textContent = '';
		cx.append(el('h3', '', 'Codebases'));
		drawCodebases(cx, false);
		const h = el('div', 'cx-gh-head'); h.append(el('h3', '', 'Connectors'));
		const l = C.cx;
		h.append(btn('chip cx-recheck', l?.running ? 'Checking …' : 'Check again', 'Run `claude mcp list` again (it starts every server once to ask its state)', () => loadConnectors(true)));
		if (l?.running) h.lastChild.disabled = true;
		cx.append(h);
		const eff = C.conn?.connectors || { on: [], off: [], why: [], suggested: [] };
		const p = el('p', 'cx-mute');
		p.textContent = 'The MCP servers and claude.ai connectors Claude may use when it answers about this document. Each is off unless switched on here or by connections.defaults; the choice is kept in this document\'s connections.json.';
		cx.append(p);
		if (!l) { cx.append(el('p', 'cx-mute', 'Loading …')); return; }
		if (l.error) cx.append(el('p', 'cx-note cx-warn', `The last listing failed: ${l.error}`));
		if (!l.servers?.length) { cx.append(el('p', 'cx-mute', l.running ? 'Asking Claude Code for its servers …' : 'Claude Code lists no MCP servers or connectors.')); return; }
		const ul = el('ul', 'cx-servers');
		for (const s of l.servers) {
			const li = el('li', 'cx-server'); li.dataset.name = s.name;
			const lab = el('label'), cb = el('input'); cb.type = 'checkbox'; cb.checked = eff.on.includes(s.name);
			cb.addEventListener('change', () => setConnector(s.name, cb.checked));
			lab.append(cb, el('span', 'cx-name', s.name.replace(/^claude\.ai /, '').replace(/^plugin:[^:]+:/, '')));
			li.append(lab, el('span', 'cx-tag', s.kind === 'mcp' ? s.transport : s.kind), el('span', `cx-status ${s.ok ? 'cx-ok' : 'cx-none'}`, s.status));
			const why = eff.why.find(w => w.name === s.name)?.why || eff.suggested.find(w => w.name === s.name)?.why;
			if (why) li.append(el('div', 'cx-mute cx-why1', eff.suggested.some(w => w.name === s.name) && !cb.checked ? `suggested: ${why}` : why));
			li.title = s.name;
			ul.append(li);
		}
		cx.append(ul);
		cx.append(el('p', 'cx-mute cx-foot', `Listed ${l.age != null ? (l.age < 90 ? l.age + ' s' : ago(Date.now() - l.age * 1000)) + ' ago' : 'never'}${l.ms ? ` in ${(l.ms / 1000).toFixed(1)} s` : ''}. Only names and states are kept, never addresses.`));
	}

	// ------------------------------------------------------------------------------ links in the document
	const hooked = new WeakSet();
	function hookDoc() {
		const w = app.view?.win; if (!w || hooked.has(w)) return;
		hooked.add(w);
		w.addEventListener('click', e => {
			if (e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;          // Shift+click: the browser, as before
			const a = e.target.closest?.('a[href]'); if (!a) return;
			const l = forgeLink(a.href); if (!l || !C.conn) return;
			const at = localFile(l, C.conn.candidates);
			const ext = wsExt();
			if (at && at.cand.role === 'primary' && ext?.onCodeLink) {
				e.preventDefault(); e.stopPropagation();
				ext.onCodeLink({ file: at.file, start: at.start, end: at.end, why: `the document links this file${l.ref ? ' at ' + l.ref : ''}` });
				return;
			}
			const ours = l.host === 'github.com' && (l.key === C.conn.github || (C.conn.items || []).some(i => i.key === l.key && i.number === l.number));
			if ((l.kind === 'issue' || l.kind === 'pr') && ours) { e.preventDefault(); e.stopPropagation(); openItem(`${l.owner}/${l.name}`, l.number); }
		}, true);
	}

	return {
		onDoc(d) {
			Object.assign(C, { id: d.id, conn: d.connections || null, st: null, clone: null, gh: null, ghKey: '', item: null, asked: null, wantConn: false });
			hidePop(); drawChip(); hookDoc(); status(); watchStatus();
			if (app.sideOpen && app.pane === 'github') loadGh(false);
			drawConnections();
		},
		/** onWork() - the workspace was set up again (the reader chose another project): the codebases follow. */
		onWork() { C.st = null; C.gh = null; C.item = null; load().then(() => { status(); if (app.sideOpen && app.pane === 'github') loadGh(false); }); },
		onEvent(ev) { if (ev.kind === 'connections') onClone(ev); },
		/** onStatus() - the server's settings arrived (after the document opened): connectors on in Settings offer the tab. */
		onStatus() { if (app.doc) app.offerPanes?.(app.doc); },
		onAsk() { return C.asked ? { extra: [C.asked] } : null; },
		onTurnEnd() { if (C.asked) { C.asked = null; app.refreshExtras?.(); } },
		connections: C,
	};
}
