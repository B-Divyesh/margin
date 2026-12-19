/**
 * workspace.js - the pane beside the document: code, terminal, machine.
 *
 *   document opens ─▶ doc.work (kind, project, files named)        from the server, a few ms
 *        │
 *        ├─ chip in the toolbar: "spec · shop"
 *        ├─ spec with a project: the pane opens on the first file the text names
 *        └─ reading: focus rests on a passage ─▶ /work/links ─▶ editor shows "probably this" lines
 *                                                               flow card marks the step
 */
import { highlight } from './lib/hl.js';
import { freeMargin } from './lib/place.js';

const LH = 18;                              // editor line height, px
const DWELL_MS = 700;                       // focus must rest this long before the editor follows

export async function init(app) {
	const $ = id => document.getElementById(id);
	const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
	const W = { work: null, file: null, text: '', saved: '', mtime: 0, lang: 'text', link: null, cache: new Map(), buffers: new Map(), flow: null, commands: [], screen: false, term: null, termNext: -1, termQueue: [], watching: false, outTail: '', maps: 0, sysTimer: 0, followTimer: 0, lastBlock: null };
	const doc = () => app.doc?.id;
	const chip = $('ws-chip');

	// ------------------------------------------------------------------------------ code pane
	const code = el('div', 'ws-code');
	code.innerHTML = '<div class="ed-head"><input class="ed-open" type="text" placeholder="open a file…" spellcheck="false" autocomplete="off" list="ed-files" aria-label="Open a file"><datalist id="ed-files"></datalist><span class="ed-why"></span><button class="ghost ed-try" hidden title="Add the code of the passage in focus to this file">Try this code</button><button class="ghost ed-map" hidden title="Ask Claude once which code each passage refers to">Link to code</button><button class="ghost ed-ext" hidden title="Open at this line in your own editor">Open in editor</button><button class="ghost ed-reload" hidden title="Drop your unsaved changes and load the file as it is on disk">Revert</button><button class="ghost ed-save" disabled>Save</button></div><div class="ed-alts"></div><div class="ed-flow" hidden></div><div class="ed-body"><pre class="ed-gutter" aria-hidden="true"></pre><div class="ed-stack"><pre class="ed-hl" aria-hidden="true"></pre><div class="ed-marks" aria-hidden="true"></div><textarea class="ed-text" spellcheck="false" wrap="off" autocapitalize="off" autocomplete="off" aria-label="Code editor"></textarea></div></div>';
	const q = s => code.querySelector(s);
	const ta = q('.ed-text'), hl = q('.ed-hl'), gutter = q('.ed-gutter'), body = q('.ed-body'), marks = q('.ed-marks'), why = q('.ed-why'), saveBtn = q('.ed-save');
	let paintQueued = false;
	const paint = () => {
		paintQueued = false;
		const n = W.text.split('\n').length;
		hl.innerHTML = highlight(W.text, W.lang) + '\n';
		if (gutter.dataset.n !== String(n)) { gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n'); gutter.dataset.n = n; }
		ta.style.height = n * LH + 8 + 'px';
		ta.style.width = Math.max(body.clientWidth - gutter.offsetWidth, hl.scrollWidth + 24) + 'px';
		const dirty = W.text !== W.saved; saveBtn.disabled = !dirty; q('.ed-reload').hidden = !dirty; app.markPane('code', dirty || W.buffers.size > 0);
	};
	const queuePaint = () => { if (!paintQueued) { paintQueued = true; requestAnimationFrame(paint); } };
	ta.addEventListener('input', () => { W.text = ta.value; queuePaint(); });
	ta.addEventListener('keydown', e => {
		if (e.key === 'Tab') { e.preventDefault(); ta.setRangeText('\t', ta.selectionStart, ta.selectionEnd, 'end'); W.text = ta.value; queuePaint(); }
		if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); }
	});
	// A click below the last line puts the cursor at the end, as in any editor.
	body.addEventListener('mousedown', e => { if (e.target === body || e.target.classList.contains('ed-stack')) { e.preventDefault(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } });
	saveBtn.addEventListener('click', () => save());
	async function save() {
		if (!W.file || W.text === W.saved) return;
		try { const r = await app.getJson(`/api/doc/${doc()}/work/file`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: W.file, text: W.text, mtime: W.mtime }) }); W.saved = W.text; W.mtime = r.mtime; queuePaint(); app.toast(`Saved ${W.file}`, 1500); }
		catch (e) { app.toast(`Not saved: ${e.message}. Your text is kept; Reload drops it.`, 6000); }
	}
	q('.ed-reload').addEventListener('click', () => { const f = W.file; W.file = null; W.buffers.delete(f); openFile(f); });
	/**
	 * openFile() - load a file of the workspace into the editor.
	 *
	 * Unsaved text is never dropped and never asked about: it is kept per file and comes back
	 * when the file is shown again. The editor changes file by itself while the reader reads,
	 * so a question at that moment would interrupt the reading.
	 */
	async function openFile(path) {
		if (path === W.file) {
			if (W.text !== W.saved) return true;
			// The same file, unchanged here: take what is on disk now (another editor may have written it).
			const f = await app.getJson(`/api/doc/${doc()}/work/file?path=${encodeURIComponent(path)}`).catch(() => null);
			if (f && f.mtime !== W.mtime && path === W.file && W.text === W.saved) { Object.assign(W, { text: f.text, saved: f.text, mtime: f.mtime }); ta.value = f.text; paint(); }
			return true;
		}
		if (W.file && W.text !== W.saved) W.buffers.set(W.file, { text: W.text, saved: W.saved, mtime: W.mtime, lang: W.lang });
		try {
			const kept = W.buffers.get(path);
			const f = kept ? { path, ...kept } : await app.getJson(`/api/doc/${doc()}/work/file?path=${encodeURIComponent(path)}`);
			W.buffers.delete(path);
			Object.assign(W, { file: f.path, text: f.text, saved: kept ? kept.saved : f.text, mtime: f.mtime, lang: f.lang });
			ta.value = f.text; q('.ed-open').value = f.path; marks.textContent = ''; paint(); body.scrollTop = 0;
			return true;
		} catch (e) { app.toast(`${path}: ${e.message}`, 4000); return false; }
	}
	/** showLink() - bring the lines a passage refers to into view and mark them. */
	async function showLink(link, alts = []) {
		if (!(await openFile(link.file))) return;
		W.link = link;
		marks.textContent = '';
		const m = el('div', 'ed-mark'); m.style.top = (link.start - 1) * LH + 4 + 'px'; m.style.height = (link.end - link.start + 1) * LH + 'px'; marks.appendChild(m);
		body.scrollTo({ top: Math.max(0, (link.start - 1) * LH - body.clientHeight * 0.25), behavior: 'smooth' });
		why.textContent = `probably: ${link.why || 'referred to here'} (lines ${link.start}–${link.end})`;
		const box = q('.ed-alts'); box.textContent = '';
		for (const a of alts.filter(a => a !== link).slice(0, 4)) { const b = el('button', 'chip', `${a.file}:${a.start}`); b.title = a.why || ''; b.addEventListener('click', () => showLink(a, alts)); box.appendChild(b); }
		q('.ed-ext').hidden = !(W.work?.editor && W.work.editor !== 'builtin');
		markFlow();
	}
	q('.ed-open').addEventListener('change', e => { const v = e.target.value.trim(); if (v) { why.textContent = ''; marks.textContent = ''; W.link = null; openFile(v); } });
	q('.ed-ext').addEventListener('click', () => app.postJson(`/api/doc/${doc()}/work/external`, { path: W.file, line: W.link?.start || Math.floor(body.scrollTop / LH) + 1 }).catch(e => app.toast(e.message, 5000)));
	q('.ed-map').addEventListener('click', () => requestMap(true));

	// ------------------------------------------------------------------------------ following the reader
	/** linksFor() - the code a passage refers to. Kept for 4 s only: the server follows files as they change. */
	async function linksFor(blockId) {
		const c = W.cache.get(blockId);
		if (c && (c.pinned || Date.now() - c.t < 4000)) return c.links;
		const r = await app.getJson(`/api/doc/${doc()}/work/links?block=${encodeURIComponent(blockId)}`).catch(() => ({ links: [] }));
		W.cache.set(blockId, { links: r.links, t: Date.now() }); return r.links;
	}
	async function follow(blockId) {
		if (W.work?.mode !== 'project' || blockId === W.lastBlock) return;
		if (document.activeElement === ta) return;          // the reader is typing in the editor: leave it where it is
		W.lastBlock = blockId;
		const links = await linksFor(blockId);
		if (blockId !== W.lastBlock) return;
		W.focusLinks = links;
		if (links.length && app.sideOpen) showLink(links[0], links); else markFlow();
	}
	/**
	 * requestMap() - one background question to Claude: which code does each passage refer to.
	 * @asked: true when the reader pressed the button. Otherwise the server decides: the "follow"
	 *         setting must be on and the hourly limit not reached.
	 */
	async function requestMap(asked) {
		if (W.work?.mode !== 'project') return;
		why.textContent = 'asking Claude which code each passage refers to …'; q('.ed-map').hidden = true;
		try {
			const r = await app.postJson(`/api/doc/${doc()}/work/map`, { auto: !asked });
			if (!r.started && !r.running) { why.textContent = r.reason === 'off' ? 'automatic linking is off' : 'automatic linking paused: hourly limit reached'; q('.ed-map').hidden = false; }
		} catch (e) { why.textContent = e.message; q('.ed-map').hidden = false; }
	}
	// Learning: the code block the reader is on goes into the scratch file, ready to change and run.
	const focusCode = () => { const f = app.view.focus && app.view.block(app.view.focus.id)?.el; const pre = f?.closest('pre') || (f?.matches('pre') ? f : f?.querySelector('pre')); return pre ? pre.textContent.replace(/\n+$/, '') : ''; };
	const showTry = () => { q('.ed-try').hidden = !(W.work?.mode === 'learning' && W.file && focusCode()); };
	q('.ed-try').addEventListener('click', () => {
		const c = focusCode(); if (!c) return;
		W.text = (W.text.trim() ? W.text.replace(/\n*$/, '\n\n') : '') + c + '\n'; ta.value = W.text; paint();
		body.scrollTop = body.scrollHeight; ta.focus(); ta.setSelectionRange(W.text.length, W.text.length);
	});

	// ------------------------------------------------------------------------------ flow card
	const card = el('div'); card.id = 'flow-card'; card.hidden = true; document.body.appendChild(card);
	function drawFlow() {
		const f = W.flow, docked = q('.ed-flow');
		for (const host of [card, docked]) host.textContent = '';
		if (!f?.steps?.length) { card.hidden = true; docked.hidden = true; return; }
		for (const host of [card, docked]) {
			host.appendChild(el('div', 'flow-title', f.title || 'Flow'));
			f.steps.forEach((s, i) => { const b = el('button', 'flow-step'); b.dataset.i = i; b.appendChild(el('span', 'n', String(i + 1))); b.appendChild(el('span', 'l', s.label)); if (s.file) { b.title = `${s.file}:${s.start}`; b.addEventListener('click', () => { app.setSide(true); app.showPane('code'); showLink({ ...s, why: s.label }); }); } else b.disabled = true; host.appendChild(b); });
		}
		placeFlow(); markFlow();
	}
	/** markFlow() - mark the step the reader is at: the lines the editor shows, or with the pane closed the code the passage in focus refers to. */
	function markFlow() {
		const ls = app.sideOpen ? (W.link ? [W.link] : []) : (W.focusLinks || []), steps = W.flow?.steps || [];
		const cur = steps.findIndex(s => ls.some(l => s.file === l.file && s.start <= l.end && s.end >= l.start));
		for (const b of document.querySelectorAll('.flow-step')) b.classList.toggle('on', +b.dataset.i === cur);
	}
	/**
	 * placeFlow() - put the card in the empty margin beside the text column, on the half of the
	 * window the reader is not looking at. With no margin wide enough it is shown docked above the code.
	 */
	function placeFlow() {
		const docked = q('.ed-flow');
		if (!W.flow?.steps?.length || !app.doc) { card.hidden = true; return; }
		const frame = $('doc').getBoundingClientRect(), v = app.view;
		const cols = v.blocks.slice(0, 400).map(b => b.el.getBoundingClientRect()).filter(r => r.width > 0 && r.bottom > 0 && r.top < v.win.innerHeight);
		const left = cols.length ? Math.min(...cols.map(r => r.left)) : 0, right = cols.length ? Math.max(...cols.map(r => r.right)) : frame.width;
		const m = freeMargin({ w: frame.width, h: frame.height }, { x: left, w: right - left }, 230);
		if (!m) { card.hidden = true; docked.hidden = false; return; }
		docked.hidden = true; card.hidden = false;
		// Which half: the one the reader is not in. The card changes half only when the reader's line
		// comes well into its half (past 62 % / 38 % of the height), and at most once in 1.2 s.
		const h = card.offsetHeight || 160, fb = v.focus ? v.block(v.focus.id)?.el.getBoundingClientRect() : null;
		const g = app.gaze && Date.now() - app.gaze.t < 2000 ? app.gaze.y : fb ? fb.top + fb.height / 2 : 0;
		const now = Date.now(), rel = g / frame.height;
		if (!W.cardAt) W.cardAt = rel < 0.5 ? 'bottom' : 'top';
		else if (now - (W.cardMoved || 0) > 1200 && ((W.cardAt === 'bottom' && rel > 0.62) || (W.cardAt === 'top' && rel < 0.38))) { W.cardAt = W.cardAt === 'bottom' ? 'top' : 'bottom'; W.cardMoved = now; }
		const top = W.cardAt === 'bottom' ? frame.height - h - 110 : 14;
		const x = m.side === 'right' ? m.x + Math.min(24, m.w - 222) : m.x + m.w - 222 - Math.min(24, m.w - 222);
		card.style.transform = `translate(${Math.round(frame.left + x)}px,${Math.round(frame.top + Math.max(14, top))}px)`;
	}

	// ------------------------------------------------------------------------------ terminal pane
	const termEl = el('div', 'ws-term');
	termEl.innerHTML = '<div class="term-cmds"></div><div class="term-host"></div>';
	const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
	let sendChain = Promise.resolve(), opening = null;
	const send = data => { sendChain = sendChain.then(() => app.postJson(`/api/doc/${doc()}/term/in`, { data })).catch(() => {}); return sendChain; };
	function openTerm() { if (W.term && W.termNext >= 0) { W.term.fit.fit(); W.term.x.focus(); return Promise.resolve(W.term); } return opening ||= startTerm().finally(() => { opening = null; }); }
	async function startTerm() {
		if (!document.getElementById('xterm-css')) { const l = el('link'); l.id = 'xterm-css'; l.rel = 'stylesheet'; l.href = '/vendor/xterm.css'; document.head.appendChild(l); }
		const [{ Terminal }, { FitAddon }] = await Promise.all([import('/vendor/xterm.mjs'), import('/vendor/xterm-fit.mjs')]);
		const dark = matchMedia('(prefers-color-scheme: dark)').matches;
		const x = new Terminal({ fontSize: 13, fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono') || 'monospace', cursorBlink: false, scrollback: 3000, theme: dark ? { background: '#16151a' } : { background: '#ffffff', foreground: '#1b1b1f', cursor: '#1b1b1f', selectionBackground: '#d9c6ec' } });
		const fit = new FitAddon(); x.loadAddon(fit); x.open(termEl.querySelector('.term-host')); fit.fit();
		W.termNext = -1; W.termQueue = [];
		W.term = { x, fit, text: () => { const b = x.buffer.active, out = []; for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) || ''); return out.join('\n'); } };
		let r;
		try { r = await app.postJson(`/api/doc/${doc()}/term`, { cols: x.cols, rows: x.rows }); } catch (e) { x.dispose(); W.term = null; throw e; }
		// Output is numbered by byte. Write what the server kept, then only chunks that start at or after its end.
		x.write(b64(r.replay)); W.termNext = r.end;
		for (const ev of W.termQueue.splice(0)) termData(ev);
		// Enter starts a command: read its output for failures. Any other key means the reader is typing.
		x.onData(d => { if (/[\r\n]/.test(d)) { W.watching = true; W.outTail = ''; askChip(false); } else W.watching = false; send(d); });
		x.onResize(({ cols, rows }) => app.postJson(`/api/doc/${doc()}/term/size`, { cols, rows }).catch(() => {}));
		x.focus();
		return W.term;
	}
	function termData(ev) {
		if (!W.term) return;
		if (W.termNext < 0) { W.termQueue.push(ev); return; }          // the terminal is still opening
		if (ev.at < W.termNext) return;                                 // already written from the replay
		const bytes = b64(ev.data); W.term.x.write(bytes); W.termNext = ev.at + bytes.length;
		if (W.watching) watchOutput(bytes);
	}
	/**
	 * watchOutput() - notice a command that failed, and offer to ask about it.
	 *
	 * Only output that follows Enter is read, so text the reader is typing does not count.
	 * Nothing is sent anywhere: a chip appears, and a click on it asks the question.
	 */
	const FAILED = /Traceback \(most recent call last\)|\berror(\[E\d+\])?:|\bError:|command not found|No such file or directory|Permission denied|Segmentation fault|CUDA out of memory|out of memory|Killed\b|FAILED\b|panicked at/;
	function watchOutput(bytes) {
		W.outTail = (W.outTail + new TextDecoder().decode(bytes).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, '')).slice(-2000);
		if (FAILED.test(W.outTail)) askChip(true);
	}
	function askChip(on) {
		let b = termEl.querySelector('.term-ask');
		if (!on) { b?.remove(); return; }
		if (b) return;
		b = el('button', 'chip term-ask', 'Ask about this error'); b.title = 'Asks Claude what went wrong; the last lines of the terminal go with the question';
		b.addEventListener('click', () => { askChip(false); app.ask('The last command in my terminal failed. What went wrong, and what should I do next?'); });
		termEl.querySelector('.term-cmds').appendChild(b);
	}
	/** typeCommand() - put a command on the terminal's prompt without running it: the reader presses Enter. */
	async function typeCommand(cmd) { app.setSide(true); app.showPane('term'); await openTerm(); await send(cmd.replace(/[\r\n]+/g, ' ')); W.term.x.focus(); }
	function drawCommands() {
		const box = termEl.querySelector('.term-cmds'); for (const b of box.querySelectorAll('button:not(.term-ask)')) b.remove();
		for (const c of W.commands) { const b = el('button', 'chip', c.label); b.title = `${c.cmd}\n(typed for you; press Enter to run)`; b.addEventListener('click', () => typeCommand(c.cmd)); box.insertBefore(b, box.querySelector('.term-ask')); }
	}

	// ------------------------------------------------------------------------------ machine pane
	const sysEl = el('div', 'ws-sys');
	sysEl.innerHTML = '<div class="sys-rows"></div><div class="sys-note"></div><div class="sys-hosts"></div><label class="row sys-screen"><input type="checkbox"> Let Claude see my screen when I ask (one screenshot per question, taken with the configured command)</label><div class="sys-about"></div>';
	sysEl.querySelector('.sys-screen input').addEventListener('change', e => { W.screen = e.target.checked; });
	const bar = (label, pct, text) => { const r = el('div', 'sys-row'); r.appendChild(el('span', 'k', label)); const b = el('div', 'bar'); const f = el('div', 'fill'); f.style.width = Math.max(0, Math.min(100, pct)) + '%'; b.appendChild(f); r.appendChild(b); r.appendChild(el('span', 'v', text)); return r; };
	async function pollSys() {
		const s = await app.getJson('/api/sys').catch(() => null); if (!s) return;
		W.sys = s;
		const rows = sysEl.querySelector('.sys-rows'); rows.textContent = '';
		rows.appendChild(bar('CPU', s.cpu, `${s.cpu.toFixed(0)} % of ${s.cores} cores`));
		rows.appendChild(bar('Memory', 100 * s.memUsedMB / s.memTotalMB, `${(s.memUsedMB / 1024).toFixed(1)} of ${(s.memTotalMB / 1024).toFixed(1)} GB`));
		for (const g of s.gpu) rows.appendChild(bar('GPU', g.util, `${g.util.toFixed(0)} %  ${g.memUsedMB} of ${g.memTotalMB} MB  ${g.name}`));
		const note = sysEl.querySelector('.sys-note'), hostsBox = sysEl.querySelector('.sys-hosts');
		if (!s.gpu.length) {
			note.textContent = 'No GPU on this machine reports its load. For GPU work, connect to a machine that has one:';
			if (!hostsBox.dataset.done) {
				hostsBox.dataset.done = '1';
				const { hosts } = await app.getJson('/api/sys/hosts').catch(() => ({ hosts: [] }));
				if (!hosts.length) hostsBox.textContent = 'No hosts are configured in ~/.ssh/config.';
				for (const h of hosts) { const b = el('button', 'chip', `ssh ${h}`); b.title = 'Typed into the terminal; press Enter to connect'; b.addEventListener('click', () => typeCommand(`ssh ${h}`)); hostsBox.appendChild(b); }
			}
		} else { note.textContent = ''; hostsBox.textContent = ''; }
	}

	app.addPane({ id: 'code', title: 'Code', mount: host => host.appendChild(code), onShow: () => { queuePaint(); if (!W.file) openFirst(); } });
	app.addPane({ id: 'term', title: 'Terminal', mount: host => host.appendChild(termEl), onShow: () => openTerm().catch(e => app.toast(`Terminal: ${e.message}`, 5000)) });
	app.addPane({ id: 'sys', title: 'Machine', mount: host => host.appendChild(sysEl), onShow: () => { pollSys(); clearInterval(W.sysTimer); W.sysTimer = setInterval(pollSys, 2000); }, onHide: () => clearInterval(W.sysTimer) });

	async function openFirst() {
		const w = W.work; if (!w) return;
		const tree = await app.getJson(`/api/doc/${doc()}/work/tree`).catch(() => ({ files: [] }));
		const list = $('ed-files'); list.textContent = ''; for (const f of tree.files) { const o = el('option'); o.value = f; list.appendChild(o); }
		if (w.mode === 'learning') { if (w.scratch) await openFile(w.scratch); why.textContent = 'scratch file for this document'; showTry(); return; }
		q('.ed-map').hidden = !!w.map;
		const f = app.view.focus && (await linksFor(app.view.focus.id))[0];
		if (f) return showLink(f, await linksFor(app.view.focus.id));
		if (w.refs?.length) return showLink({ file: w.refs[0].path, start: Math.max(1, w.refs[0].line || 1), end: Math.max(1, w.refs[0].line || 1) + 11, why: 'first file the document names' });
	}

	chip.addEventListener('click', () => { app.setSide(!app.sideOpen); });
	const layout = () => { placeFlow(); markFlow(); queuePaint(); if (W.term && termEl.offsetWidth) W.term.fit.fit(); };
	addEventListener('resize', layout);
	function drawChip() {
		const w = W.work, kind = w.kind === 'other' ? 'document' : w.kind;
		chip.textContent = `${kind} · ${w.mode === 'project' ? w.project.name : 'scratch'}`;
		chip.title = `Why: ${w.reasons.join('; ')}.\nClick to open or close the workspace.`;
		chip.dataset.kind = w.kind; chip.dataset.mode = w.mode;
	}
	return {
		onDoc(d) {
			Object.assign(W, { work: d.work || null, file: null, text: '', saved: '', link: null, focusLinks: [], cardAt: null, cache: new Map(), buffers: new Map(), lastBlock: null, flow: d.work?.bundle?.flow || null, commands: d.work?.commands || [] });
			ta.value = ''; marks.textContent = ''; why.textContent = ''; hl.textContent = ''; gutter.textContent = ''; gutter.dataset.n = '';
			const w = W.work;
			chip.hidden = !w; if (!w) return;
			drawChip(); drawFlow(); drawCommands(); q('.ed-try').hidden = true;
			// The terminal belongs to the document: each has its own shell in its own directory.
			if (W.term) { W.term.x.dispose(); termEl.querySelector('.term-host').textContent = ''; W.term = null; W.termNext = -1; }
			W.watching = false; askChip(false);
			// A specification that names a project: open the code beside it, as a reader would next,
			// and have the passages linked when that was never done or the project has moved on since.
			if (w.mode === 'project' && w.kind === 'spec') { app.setSide(true); app.showPane('code'); if (!w.map || w.map.head !== w.project.head) requestMap(false); }
			else if (app.sideOpen && app.pane === 'code') openFirst();          // the pane was left open: show this document's code
			else if (app.sideOpen && app.pane === 'term') openTerm().catch(() => {});
		},
		onEvent(ev) {
			if (ev.kind !== 'work') return;
			if (ev.type === 'term') termData(ev);
			if (ev.type === 'term_end' && W.term) { W.term.x.write('\r\n[the shell ended; reopen the Terminal tab to start another]\r\n'); W.term.x.dispose?.(); termEl.querySelector('.term-host').textContent = ''; W.term = null; W.termNext = -1; }
			if (ev.type === 'map') { W.maps++; W.cache.clear(); W.flow = ev.map.flow; W.commands = ev.commands || []; W.work.map = { links: ev.map.links.length, head: ev.map.head }; if (ev.map.kind !== 'other' && ev.map.kind !== W.work.kind) { W.work.kind = ev.map.kind; W.work.reasons[0] = `Claude read it as ${ev.map.kind}`; drawChip(); } drawFlow(); drawCommands(); why.textContent = `linked ${ev.map.links.length} passage${ev.map.links.length === 1 ? '' : 's'} to code`; q('.ed-map').hidden = true; W.lastBlock = null; if (app.view.focus) follow(app.view.focus.id); }
			if (ev.type === 'map_error') { why.textContent = `linking failed: ${ev.error}`; q('.ed-map').hidden = false; }
		},
		onFocus(b) { clearTimeout(W.followTimer); if (b) W.followTimer = setTimeout(() => follow(b.id), DWELL_MS); placeFlow(); showTry(); },
		onCodeLink(l) { app.setSide(true); app.showPane('code'); const link = { file: l.file, start: l.start, end: l.end, why: l.why || 'Claude pointed here', source: 'claude' }; if (l.block) W.cache.set(l.block, { links: [link, ...(W.cache.get(l.block)?.links || [])], t: Date.now(), pinned: true }); showLink(link); },
		onRun(cmd) { typeCommand(cmd); return true; },
		onAsk() { if (!app.sideOpen || !W.work) return {}; return { work: { file: W.file || '', top: Math.floor(body.scrollTop / LH) + 1, bottom: Math.floor((body.scrollTop + body.clientHeight) / LH) }, screen: W.screen || undefined }; },
		onScroll: () => placeFlow(), onLayout: () => layout(),
		workspace: W,
	};
}
