/**
 * workspace.js - the pane beside the document: code, terminal, machine.
 *
 *   document opens ─▶ doc.work (kind, project, files named)        from the server, a few ms
 *        │
 *        ├─ chip in the toolbar: "spec · shop"; a click explains it and lets the reader correct it
 *        ├─ spec with a project: the pane opens on the first file the text names
 *        └─ reading: focus rests on a passage ─▶ /work/links ─▶ editor shows and marks its lines
 *                                                               flow marks the step
 *
 *   Code tab            row 1  path | lines and reason | unsaved mark | Discard | Save       30 px
 *                       row 2  flow steps › alternatives › files with unsaved text | status   28 px
 *                       bar    only when the file changed on disk under unsaved text
 *                       code   text area over a coloured layer
 *                       strip  line 1: the passage this code belongs to, Hint, the coach's state (coach.js)
 *                              line 2: a hint, while there is one; then the editor's notices (W.strip)
 *
 * The editor never loses text: what is typed is kept as a draft in the page's storage per document
 * and file until it is saved or discarded, and Claude is told the text on screen, not the file on disk.
 */
import { highlight } from './lib/hl.js';
import { freeMargin } from './lib/place.js';
import { cleanHtml, cleanSvg } from './doc.js';
import { initCoach } from './coach.js';
import { TOKENS } from './lib/tokens.js';

const LH = TOKENS.type.editor[2];           // editor line height, px
const DWELL_MS = 700;                       // focus must rest this long before the editor follows
const DRAFT_MS = 500;                       // typing rests this long before the draft is written
const STAT_MS = 2000;                       // how often the file on screen is compared with the disk
const ERROR_Q = 'The last command in my terminal failed. What went wrong, and what should I do next?';

export async function init(app) {
	const $ = id => document.getElementById(id);
	const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
	const W = { work: null, docId: null, file: null, text: '', saved: '', mtime: 0, lang: 'text', link: null, mark: null, conflict: null, cache: new Map(), drafts: new Map(), flow: null, flowOver: false, commands: [], screen: false, term: null, termNext: -1, termQueue: [], termFocus: false, watching: false, fromPassage: false, outTail: '', maps: 0, sysTimer: 0, statTimer: 0, followTimer: 0, lastBlock: null, opens: 0, caretSeen: false, sideWas: false };
	let coach = null;                          // the coach's side of the editor (coach.js); set at the end of init()
	const chip = $('ws-chip');
	const base = p => String(p || '').split('/').pop();
	const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
	const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
	const fileUrl = (path, more = '') => `/api/doc/${W.docId}/work/file?${more}path=${encodeURIComponent(path)}`;

	// ------------------------------------------------------------------------------ code pane
	const code = el('div', 'ws-code');
	code.innerHTML = '<div class="ed-head"><input class="ed-open" type="text" placeholder="open a file…" spellcheck="false" autocomplete="off" list="ed-files" aria-label="Open a file"><datalist id="ed-files"></datalist><span class="ed-why"><b class="ed-range"></b><span class="ed-reason"></span></span><span class="ed-dirty" hidden title="This file has unsaved changes. They are kept as a draft until you save or discard them.">●<span class="wide"> unsaved</span></span><button class="ghost ed-reload" hidden title="Drop your unsaved changes and load the file as it is on disk">Discard<span class="wide"> changes</span></button><button class="ghost ed-save" disabled title="Save (Ctrl+S)">Save</button></div>'
		+ '<div class="ed-row2"><div class="ed-trail"><span class="ed-flow"></span><span class="ed-alts"></span><span class="ed-files"></span></div><span class="ed-status" role="status"></span><button class="ghost ed-try" hidden title="Add the code of the passage in focus to the scratch file">Try<span class="wide"> this code</span></button><button class="ghost ed-map" hidden title="Ask Claude once which code each passage refers to">Link<span class="wide"> to code</span></button><button class="ghost ed-ext" hidden title="Open at this line in your own editor"><span class="wide">Open in </span>editor</button></div>'
		+ '<div class="ed-conflict" hidden role="alert"><span class="msg"></span><button class="chip ed-mine" title="Write your text over the file on disk">Keep mine (overwrite)</button><button class="chip ed-take" title="Drop your text and load the file as it is on disk">Take theirs (reload)</button><button class="chip ed-both" title="Show the text on disk under yours, read-only">Show both</button></div>'
		+ '<div class="ed-body" data-empty="No code is linked to this passage. Type a path above, or press Link to code."><pre class="ed-gutter" aria-hidden="true"></pre><div class="ed-stack"><pre class="ed-hl" aria-hidden="true"></pre><div class="ed-marks" aria-hidden="true"></div><textarea class="ed-text" spellcheck="false" wrap="off" autocapitalize="off" autocomplete="off" aria-label="Code editor"></textarea></div></div>'
		+ '<div class="ed-theirs" hidden><div class="cap">On disk now (read-only)</div><pre tabindex="0"></pre></div><div class="ed-strip" aria-live="polite"><div class="ed-notes"></div></div>';
	const q = s => code.querySelector(s);
	const ta = q('.ed-text'), hl = q('.ed-hl'), gutter = q('.ed-gutter'), body = q('.ed-body'), marks = q('.ed-marks'), saveBtn = q('.ed-save'), reloadBtn = q('.ed-reload');
	const dirty = () => W.file != null && W.text !== W.saved;
	/** handsOn() - the reader is working in the editor: the keyboard is in the text or in the file box, or the text is unsaved and @file is another file. */
	const handsOn = file => document.activeElement === ta || document.activeElement === q('.ed-open') || (dirty() && file !== undefined && file !== W.file);
	let paintQueued = false, statusTimer = 0;
	const paint = () => {
		paintQueued = false;
		const n = W.text.split('\n').length;
		hl.innerHTML = highlight(W.text, W.lang) + '\n';
		if (gutter.dataset.n !== String(n)) { gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n'); gutter.dataset.n = n; }
		ta.style.height = n * LH + 8 + 'px';
		ta.style.width = Math.max(body.clientWidth - gutter.offsetWidth, hl.scrollWidth + 24) + 'px';
		const d = dirty(), others = [...W.drafts.keys()].filter(f => f !== W.file);
		saveBtn.disabled = !d; reloadBtn.hidden = q('.ed-dirty').hidden = !d; body.classList.toggle('empty', !W.file);
		if (!d) disarm();
		app.markPane('code', d || others.length > 0, 'Unsaved: ' + [...(d ? [W.file] : []), ...others].join(', '));
		drawMark(); coach?.paint();
	};
	const queuePaint = () => { if (!paintQueued) { paintQueued = true; requestAnimationFrame(paint); } };
	/** say() - progress and results at the right of row 2; @ms: clear it again after this long. */
	const say = (text, ms) => { const s = q('.ed-status'); clearTimeout(statusTimer); s.textContent = s.title = text; if (ms) statusTimer = setTimeout(() => { s.textContent = s.title = ''; }, ms); };
	/** setWhy() - why these lines are shown. Only a guess is called "probably". */
	const setWhy = text => { q('.ed-reason').textContent = text || ''; drawMark(); };
	const reasonOf = l => l.guess ? `probably: ${l.why}` : l.source === 'claude' ? `Claude: ${l.why || 'referred to here'}` : l.why || 'referred to here';

	// ---- the strip under the code: notices of the editor itself, and whatever another module adds
	const stripBox = q('.ed-strip'), stripEl = q('.ed-notes'); let stripN = 0;          // the coach's lines stand above the notices, in the same box (coach.js)
	const strip = W.strip = {
		/**
		 * add() - put a line into the strip under the code.
		 * @o: {kind, text, line, actions: [{label, title, run(id)}], id, ms, file}
		 *     kind    a word that styles the line: 'notice', 'warn', or the caller's own
		 *     line    a line of the file: shown as a link that goes there
		 *     id      a line with the same id is replaced
		 *     ms      remove the line by itself after this long
		 *     file    the file the line is about (default: the one shown); it is hidden while another file is shown
		 * Return: the id.
		 */
		add({ kind = 'notice', text, line, actions = [], id = 's' + ++stripN, ms, file = W.file }) {
			strip.remove(id);
			const row = el('div', `ed-note ${kind}`); row.dataset.id = id; row.dataset.kind = kind; if (file != null) row.dataset.file = file;
			if (line) { const b = el('button', 'ed-line', `line ${line}`); b.title = 'Go to this line'; b.addEventListener('click', () => goLine(line)); row.appendChild(b); }
			row.appendChild(el('span', 't', text));
			for (const a of actions) { const b = el('button', 'chip', a.label); if (a.title) b.title = a.title; b.addEventListener('click', () => a.run?.(id)); row.appendChild(b); }
			const x = el('button', 'ghost ed-note-x', '×'); x.title = 'Dismiss'; x.setAttribute('aria-label', 'Dismiss'); x.addEventListener('click', () => strip.remove(id)); row.appendChild(x);
			stripEl.appendChild(row); stripBox.scrollTop = stripBox.scrollHeight;
			if (ms) setTimeout(() => { if (row.isConnected) row.remove(); }, ms);
			return id;
		},
		remove(id) { for (const r of stripEl.children) if (r.dataset.id === String(id)) { r.remove(); break; } },
		/** clear() - remove every line, or with @kind only the lines of that kind. */
		clear(kind) { for (const r of [...stripEl.children]) if (!kind || r.dataset.kind === kind) r.remove(); },
	};
	const goLine = n => { const at = W.text.split('\n').slice(0, n - 1).join('\n').length + (n > 1 ? 1 : 0); body.scrollTop = Math.max(0, (n - 1) * LH - body.clientHeight * 0.3); ta.focus({ preventScroll: true }); ta.setSelectionRange(at, at); };

	// ---- drafts: unsaved text outlives a change of file, a change of document, and the window
	let draftTimer = 0;
	const draftKey = path => `draft.${W.docId}.${path}`;
	/** keepDraft() - write the unsaved text of the file on screen into the page's storage now, or drop its draft when nothing is unsaved. */
	function keepDraft() {
		clearTimeout(draftTimer);
		if (!W.file || !W.docId) return;
		if (!dirty()) { dropDraft(W.file); return; }
		const d = { text: W.text, mtime: W.mtime, t: Date.now() };
		W.drafts.set(W.file, d);
		try { app.store.set(draftKey(W.file), d); }
		catch { strip.add({ id: 'draft-full', kind: 'warn', text: 'This text could not be kept as a draft: the page storage is full. Save it.' }); }          // still kept in memory until the window closes
	}
	function dropDraft(path) { W.drafts.delete(path); try { localStorage.removeItem('margin.' + draftKey(path)); } catch { /* storage unavailable: nothing was stored */ } }
	function loadDrafts() {
		W.drafts = new Map();
		const pre = `margin.draft.${W.docId}.`;
		try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (!k.startsWith(pre)) continue; const d = app.store.get(k.slice(7), null); if (d && typeof d.text === 'string') W.drafts.set(k.slice(pre.length), d); } } catch { /* no storage: drafts last as long as the page */ }
	}
	addEventListener('pagehide', keepDraft);
	document.addEventListener('visibilitychange', () => { if (document.hidden) keepDraft(); });
	/** drawFiles() - the other files that hold unsaved text, one chip each: the text is never out of reach. */
	function drawFiles() {
		const box = q('.ed-files'); box.textContent = '';
		for (const f of W.drafts.keys()) { if (f === W.file) continue; const b = el('button', 'chip unsaved', '● ' + base(f)); b.title = `${f} holds unsaved text. Click to show it.`; b.addEventListener('click', () => { W.link = null; openFile(f); }); box.appendChild(b); }
	}

	// ---- typing
	const insert = text => document.execCommand('insertText', false, text);          // the browser's own editing command: its undo history stays whole
	/** indentUnit() - one step of indentation as this file writes it: a tab, or its number of spaces. */
	const indentUnit = () => { const m = /^(\t| +)\S/m.exec(W.text); return m ? (m[1][0] === '\t' ? '\t' : m[1].slice(0, 8)) : /(^|\/)(GNUm|M|m)akefile$|\.(mk|go)$/.test(W.file || '') ? '\t' : '    '; };
	// The browser keeps one undo history for every text field of the window. An undo pressed in one field
	// (the ask line, the file box) must not rewrite another (the code): a step that lands in a field other
	// than the one the key was pressed in is taken back at once, and the keyboard returns to where it was.
	let undoKey = null;
	document.addEventListener('keydown', e => { const k = e.key.toLowerCase(); if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === 'z' || k === 'y')) undoKey = { el: document.activeElement, t: performance.now() }; }, true);
	const foreignUndo = e => {
		if (!/^history/.test(e.inputType || '') || !undoKey || undoKey.el === e.target || performance.now() - undoKey.t > 1000) return;
		const back = undoKey.el, cmd = e.inputType === 'historyUndo' ? 'redo' : 'undo'; undoKey = null;
		queueMicrotask(() => { document.execCommand(cmd); back?.focus?.({ preventScroll: true }); });          // before the next key can arrive
	};
	ta.addEventListener('input', foreignUndo); q('.ed-open').addEventListener('input', foreignUndo);
	ta.addEventListener('input', () => { const before = W.text; W.text = ta.value; moveMark(before); coach?.input(before); drawMark(); queuePaint(); clearTimeout(draftTimer); draftTimer = setTimeout(() => { keepDraft(); drawFiles(); }, DRAFT_MS); app.refreshExtras?.(); });
	ta.addEventListener('focus', () => { W.caretSeen = true; });
	ta.addEventListener('keydown', e => {
		if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); save(); return; }
		if (e.ctrlKey || e.metaKey || e.altKey) return;          // keys with modifiers belong to the browser and to the window (Alt+Left leaves the editor)
		const a = ta.selectionStart, b = ta.selectionEnd, v = ta.value, from = v.lastIndexOf('\n', a - 1) + 1;
		if (e.key === 'Enter' && !e.shiftKey) { const ind = /^[ \t]*/.exec(v.slice(from, a))[0]; if (ind) { e.preventDefault(); insert('\n' + ind); } return; }          // a new line starts where this one does
		if (e.key !== 'Tab') return;
		e.preventDefault();
		const unit = indentUnit();
		if (!e.shiftKey && !v.slice(a, b).includes('\n')) { insert(unit === '\t' ? '\t' : ' '.repeat(unit.length - (a - from) % unit.length)); return; }
		// Shift+Tab, or Tab over several lines: the lines are replaced in one step, so one undo takes it back.
		let to = v.indexOf('\n', b > a && v[b - 1] === '\n' ? b - 1 : b); if (to < 0) to = v.length;
		const old = v.slice(from, to), strip1 = new RegExp(`^(\\t| {1,${unit === '\t' ? 4 : unit.length}})`);
		const out = old.split('\n').map(l => e.shiftKey ? l.replace(strip1, '') : l ? unit + l : l).join('\n');
		if (out === old) return;
		ta.setSelectionRange(from, to); insert(out);
		if (a === b) { const at = Math.max(from, a - (old.length - out.length)); ta.setSelectionRange(at, at); } else ta.setSelectionRange(from, from + out.length);
	});
	// A click below the last line puts the cursor at the end, as in any editor.
	body.addEventListener('mousedown', e => { if (W.file && (e.target === body || e.target.classList.contains('ed-stack'))) { e.preventDefault(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } });
	body.addEventListener('scroll', () => app.refreshExtras?.(), { passive: true });
	saveBtn.addEventListener('click', () => save());

	// ---- saving, and a file that changed on disk
	/**
	 * save() - write the text on screen to its file.
	 * @force: write even though the file changed on disk since it was loaded (the reader chose "Keep mine").
	 * Return: true when the file was written.
	 */
	async function save(force) {
		if (!W.file || (!dirty() && !force)) return false;
		const file = W.file, text = W.text;
		let r, j = {};
		try { r = await app.api(`/api/doc/${W.docId}/work/file`, json('PUT', { path: file, text, mtime: W.mtime, force: !!force })); j = await r.json().catch(() => ({})); }
		catch (e) { strip.add({ id: 'save', kind: 'warn', text: `Not saved: ${e.message}. Your text is kept.` }); return false; }
		if (file !== W.file) { if (r.ok && W.drafts.get(file)?.text === text) { dropDraft(file); drawFiles(); queuePaint(); } return r.ok; }          // the editor moved on meanwhile
		if (r.status === 409) { setConflict({}); return false; }
		if (!r.ok) { strip.add({ id: 'save', kind: 'warn', text: `Not saved: ${j.error || 'HTTP ' + r.status}. Your text is kept.` }); return false; }
		W.saved = text; W.mtime = j.mtime; setConflict(null); strip.remove('save'); strip.remove('draft');
		if (W.text === text) dropDraft(file); else keepDraft();
		drawFiles(); queuePaint(); say(`saved ${base(file)}`, 2500); app.refreshExtras?.(); coach?.saved();
		return true;
	}
	// Discard asks once: the first press arms the button, the second within 4 s drops the text.
	let armTimer = 0;
	const disarm = () => { clearTimeout(armTimer); if (reloadBtn.classList.contains('armed')) { reloadBtn.classList.remove('armed'); reloadBtn.firstChild.textContent = 'Discard'; } };
	reloadBtn.addEventListener('click', () => {
		if (!reloadBtn.classList.contains('armed')) { reloadBtn.classList.add('armed'); reloadBtn.firstChild.textContent = 'Really discard'; armTimer = setTimeout(disarm, 4000); return; }
		disarm(); reload();
	});
	/** reload() - take the file as it is on disk, in place: the scroll position stays, the mark follows its line. @note: say so in the strip. */
	async function reload(note) {
		const file = W.file; if (!file) return;
		let f; try { f = await app.getJson(fileUrl(file)); } catch (e) { strip.add({ id: 'save', kind: 'warn', text: `${base(file)}: ${e.message}` }); return; }
		if (file !== W.file) return;
		const top = body.scrollTop, at = ta.selectionStart;
		dropDraft(file); Object.assign(W, { text: f.text, saved: f.text, mtime: f.mtime });
		ta.value = f.text; if (document.activeElement === ta) ta.setSelectionRange(Math.min(at, f.text.length), Math.min(at, f.text.length));
		findMark(); setConflict(null); strip.remove('draft'); strip.remove('save'); drawFiles(); paint(); body.scrollTop = top; app.refreshExtras?.();
		if (note) strip.add({ id: 'reloaded', kind: 'notice', text: `${base(file)} changed on disk and was reloaded.`, ms: 5000 });
	}
	/** setConflict() - the bar that stays while the disk and the editor disagree. @c: null, {} (changed on disk) or {gone: true}. */
	function setConflict(c) {
		W.conflict = c; const bar = q('.ed-conflict'); bar.hidden = !c;
		if (!c) { showTheirs(false); return; }
		bar.querySelector('.msg').textContent = c.gone ? `${base(W.file)} was removed on disk. Your text is still here.` : `${base(W.file)} changed on disk, and you have unsaved text.`;
		q('.ed-mine').textContent = c.gone ? 'Keep mine (write it again)' : 'Keep mine (overwrite)';
		q('.ed-take').hidden = q('.ed-both').hidden = !!c.gone;
	}
	async function showTheirs(on) {
		const box = q('.ed-theirs');
		if (on) { try { const f = await app.getJson(fileUrl(W.file)); box.querySelector('pre').textContent = f.text; W.theirsMtime = f.mtime; } catch (e) { box.querySelector('pre').textContent = `(${e.message})`; } }
		box.hidden = !on; q('.ed-both').textContent = on ? 'Hide theirs' : 'Show both';
	}
	// The bar goes away with the choice; the keyboard goes back to the text it was about.
	q('.ed-mine').addEventListener('click', async () => { await save(true); ta.focus({ preventScroll: true }); });
	q('.ed-take').addEventListener('click', async () => { await reload(); ta.focus({ preventScroll: true }); });
	q('.ed-both').addEventListener('click', () => showTheirs(q('.ed-theirs').hidden));
	/**
	 * checkDisk() - compare the file on screen with the disk (its modification time only).
	 * Nothing unsaved: the new text is loaded in place. Unsaved text: the bar offers the ways forward.
	 */
	async function checkDisk() {
		const file = W.file; if (!file || W.checking) return;
		W.checking = true;
		const r = await app.api(fileUrl(file, 'stat=1&')).catch(() => null);
		W.checking = false;
		if (!r || file !== W.file) return;
		if (r.status === 404) { if (!W.conflict && W.mtime) setConflict({ gone: true }); return; }
		if (!r.ok) return;
		const { mtime } = await r.json();
		if (mtime === W.mtime) { if (W.conflict?.gone) setConflict(null); return; }
		if (!dirty()) return reload(true);
		if (!W.conflict || W.conflict.gone) setConflict({});
		else if (!q('.ed-theirs').hidden && mtime !== W.theirsMtime) showTheirs(true);
	}
	const watchDisk = () => { if (app.sideOpen && app.pane === 'code' && !document.hidden) checkDisk(); };

	/**
	 * openFile() - load a file of the workspace into the editor.
	 *
	 * The text being left is kept as a draft if it is unsaved, and a file that has a draft comes back
	 * with it, marked unsaved. Nothing is asked: the editor changes file while the reader reads, and a
	 * question at that moment would interrupt the reading.
	 * @auto: Margin is following the reader (not a click or a typed path): the editor then never moves
	 *        under the reader's hands, and unsaved text is never taken out of view.
	 *
	 * Return: true when the editor shows the file.
	 */
	async function openFile(path, auto) {
		if (path === W.file) { if (!dirty()) await checkDisk(); return true; }          // the same file, unchanged here: take what is on disk now
		if (auto && handsOn()) return false;
		keepDraft();
		const seq = ++W.opens;
		let f; try { f = await app.getJson(fileUrl(path)); } catch (e) { strip.add({ id: 'open', kind: 'warn', text: `${path}: ${e.message}`, ms: 6000, file: null }); return false; }
		if (seq !== W.opens) return false;                // a later request won
		if (auto && handsOn()) return false;              // the reader began to type while the file was on its way
		keepDraft();                                      // whatever was typed meanwhile stays with the file being left
		const d = W.drafts.get(f.path), back = !!d && d.text !== f.text;
		if (d && !back) dropDraft(f.path);
		Object.assign(W, { file: f.path, text: back ? d.text : f.text, saved: f.text, mtime: back && d.mtime ? d.mtime : f.mtime, lang: f.lang, link: null, mark: null, caretSeen: false, seen: null });
		ta.value = W.text; q('.ed-open').value = f.path; showEnd(); setConflict(null); setWhy('');
		for (const r of [...stripEl.children]) { if (r.dataset.kind === 'notice' || r.dataset.id === 'save') r.remove(); else if (r.dataset.file) r.hidden = r.dataset.file !== f.path; }
		drawFiles(); paint(); body.scrollTop = 0;
		if (back) {
			strip.add({ id: 'draft', kind: 'notice', text: `Your unsaved text from ${clock(d.t || Date.now())} is back in ${base(f.path)}. It is not saved yet.` });
			if (d.mtime && d.mtime !== f.mtime) setConflict({});          // the file moved on while the draft waited
		}
		app.refreshExtras?.(); coach?.file();
		return true;
	}
	/**
	 * newBuffer() - an empty, unsaved buffer for a file that is not on disk yet (a proposal for a new file).
	 * Nothing is written: the file comes to be when the reader saves.
	 */
	function newBuffer(path) {
		keepDraft(); W.opens++;
		const d = W.drafts.get(path), ext = (/\.(\w+)$/.exec(path) || [])[1] || '';
		const lang = { py: 'python', rs: 'rust', js: 'javascript', mjs: 'javascript', ts: 'javascript', go: 'go', c: 'c', h: 'c', cpp: 'c', sh: 'shell', json: 'json', md: 'markdown' }[ext] || 'text';
		Object.assign(W, { file: path, text: d ? d.text : '', saved: '', mtime: 0, lang, link: null, mark: null, caretSeen: false, seen: null });
		ta.value = W.text; q('.ed-open').value = path; showEnd(); setConflict(null); setWhy('a new file: not on disk until you save');
		for (const r of [...stripEl.children]) { if (r.dataset.kind === 'notice' || r.dataset.id === 'save' || r.dataset.id === 'open') r.remove(); else if (r.dataset.file) r.hidden = r.dataset.file !== path; }
		drawFiles(); paint(); body.scrollTop = 0; app.refreshExtras?.(); coach?.file();
	}

	// ---- the marked lines: they stay on their code while the reader types
	/** setMark() - mark lines @start..@end. The text of the first line is remembered so the mark can be found again. */
	function setMark(start, end) {
		const lines = W.text.split('\n'), n = Math.max(1, lines.length - (lines.at(-1) === '' ? 1 : 0));          // the empty line after the last line break is not a line of code
		start = clamp(start, 1, n); W.mark = { start, end: clamp(end, start, n), anchor: lines[start - 1].trim() }; drawMark();
	}
	function drawMark() {
		marks.textContent = '';
		const m = W.mark, why = q('.ed-why'), reason = q('.ed-reason').textContent;
		if (m) { const d = el('div', W.link?.guess && !W.link.line ? 'ed-mark guess' : 'ed-mark'); d.style.top = (m.start - 1) * LH + 4 + 'px'; d.style.height = (m.end - m.start + 1) * LH + 'px'; marks.appendChild(d); }
		q('.ed-range').textContent = m ? `lines ${m.start}–${m.end}${reason ? ' · ' : ''}` : '';
		why.title = why.textContent;
	}
	/** findMark() - after the text was replaced as a whole: the mark goes to the nearest line with its first line's text, or away. */
	function findMark() {
		const m = W.mark; if (!m) return;
		const lines = W.text.split('\n'), len = m.end - m.start;
		let best = 0;
		if (lines[m.start - 1]?.trim() === m.anchor) best = m.start;
		else if (m.anchor) lines.forEach((l, i) => { if (l.trim() === m.anchor && (!best || Math.abs(i + 1 - m.start) < Math.abs(best - m.start))) best = i + 1; });
		W.mark = best ? { start: best, end: Math.min(lines.length, best + len), anchor: m.anchor } : null;
	}
	/**
	 * moveMark() - keep the mark on its lines after an edit.
	 * @before: the text before the edit.
	 * @m: the range to move, {start, end, anchor}: the mark, or a range of the coach's (a hinted line, the lines of a proposal).
	 *
	 * By position first: lines added or removed above the mark shift it; inside it, they stretch or shrink
	 * it. Then by text: the first line is looked for where the count puts it, and no further away than the
	 * edit can have moved it (a line typed in front of it and split off with Enter moves it down by one).
	 * A first line the reader has changed is not found by text; the position holds.
	 */
	function moveMark(before, m = W.mark) {
		if (!m) return;
		const now = W.text, lines = now.split('\n'), d = lines.length - before.split('\n').length, s0 = m.start, len = m.end - m.start;
		if (d) {
			let i = 0; const n = Math.min(before.length, now.length); while (i < n && before.charCodeAt(i) === now.charCodeAt(i)) i++;          // where the edit begins
			let line = 1; for (let k = now.indexOf('\n'); k >= 0 && k < i; k = now.indexOf('\n', k + 1)) line++;
			if (line < m.start || (line === m.start && d > 0 && (i === 0 || now[i - 1] === '\n'))) { m.start += d; m.end += d; }
			else if (line <= m.end) m.end += d;
		}
		m.start = clamp(m.start, 1, lines.length);
		if (m.anchor && lines[m.start - 1].trim() !== m.anchor) {
			let at = 0;
			for (let k = 1; k <= Math.abs(d) + 1 && !at; k++) for (const j of [m.start - k, m.start + k]) if (lines[j - 1]?.trim() === m.anchor) { at = j; break; }
			if (at) { m.end = at - s0 === d ? at + len : m.end + at - m.start; m.start = at; }
		}
		m.end = clamp(m.end, m.start, lines.length);
	}

	/** showLink() - bring the lines a passage refers to into view and mark them. @auto: see openFile(); the link is then offered in the header instead. */
	async function showLink(link, alts = [], auto = false) {
		if (!(await openFile(link.file, auto))) { if (auto && handsOn(link.file)) { W.offer = { link, all: alts }; drawAlts([]); markFlow(); } return; }
		W.link = link; W.offer = null;
		// Line numbers come from the file on disk. With unsaved text the lines may have moved: look for the first one by its text.
		const anchor = (W.saved.split('\n')[link.start - 1] || '').trim();
		setMark(link.start, link.end);
		if (dirty() && anchor && W.mark.anchor !== anchor) { W.mark.anchor = anchor; findMark(); if (!W.mark) setMark(link.start, link.end); }
		body.scrollTo({ top: Math.max(0, (W.mark.start - 1) * LH - body.clientHeight * 0.25), behavior: 'smooth' });
		setWhy(reasonOf(link));
		drawAlts(alts.filter(a => a !== link).slice(0, 4), alts);
		q('.ed-ext').hidden = !(W.work?.editor && W.work.editor !== 'builtin');
		markFlow(); app.refreshExtras?.();
	}
	/** drawAlts() - the other places a passage may refer to, one click away. An offer (see follow()) comes first. */
	function drawAlts(list, all = list) {
		const box = q('.ed-alts'); box.textContent = '';
		if (W.offer) { const o = W.offer, b = el('button', 'chip offer', `${base(o.link.file)}:${o.link.start}`); b.title = `The passage in focus refers to ${o.link.file}, line ${o.link.start} (${reasonOf(o.link)}). The editor stays where you are working: click to go there.`; b.addEventListener('click', () => showLink(o.link, o.all)); box.appendChild(b); }
		for (const a of list) { const b = el('button', 'chip', `${a.file}:${a.start}`); b.title = reasonOf(a); b.addEventListener('click', () => showLink(a, all)); box.appendChild(b); }
	}
	// Like an address bar: on entering the box the path is selected, so that typing replaces it.
	q('.ed-open').addEventListener('focus', e => requestAnimationFrame(() => { if (document.activeElement === e.target) e.target.select(); }));
	// Enter opens what was typed. Leaving the box, or picking a name from its list, opens a file of the
	// project; half a path is not an order: the box shows the open file again.
	const openBox = q('.ed-open');
	/** showEnd() - a path longer than the box shows its end, where the file's name is. */
	function showEnd() { if (document.activeElement !== openBox) requestAnimationFrame(() => { openBox.scrollLeft = openBox.scrollWidth; }); }
	openBox.addEventListener('blur', showEnd); new ResizeObserver(showEnd).observe(openBox);
	const openTyped = () => { const v = openBox.value.trim(); if (!v || v === W.file) { openBox.value = W.file || ''; return; } W.link = null; W.offer = null; drawAlts([]); openFile(v); };
	openBox.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); openTyped(); } });
	openBox.addEventListener('change', () => { if (W.files?.has(openBox.value.trim())) openTyped(); else if (document.activeElement !== openBox) openBox.value = W.file || ''; });
	q('.ed-ext').addEventListener('click', () => app.postJson(`/api/doc/${W.docId}/work/external`, { path: W.file, line: W.mark?.start || Math.floor(body.scrollTop / LH) + 1 }).catch(e => strip.add({ kind: 'warn', text: e.message, ms: 6000 })));
	q('.ed-map').addEventListener('click', () => requestMap(true));

	// ------------------------------------------------------------------------------ following the reader
	/** linksFor() - the code a passage refers to. Kept for 4 s only: the server follows files as they change. */
	async function linksFor(blockId) {
		const c = W.cache.get(blockId);
		if (c && (c.pinned || Date.now() - c.t < 4000)) return c.links;
		const r = await app.getJson(`/api/doc/${W.docId}/work/links?block=${encodeURIComponent(blockId)}`).catch(() => ({ links: [] }));
		W.cache.set(blockId, { links: r.links, t: Date.now() }); return r.links;
	}
	async function follow(blockId) {
		if (W.work?.mode !== 'project' || blockId === W.lastBlock) return;
		W.lastBlock = blockId;
		const links = await linksFor(blockId);
		if (blockId !== W.lastBlock) return;
		W.focusLinks = links;
		if (!links.length || !app.sideOpen) { markFlow(); return; }
		// The editor never moves under the reader's hands, and unsaved text is never taken out of view:
		// the passage's code is offered as a link in the header instead.
		if (handsOn(links[0].file)) { W.offer = { link: links[0], all: links }; drawAlts([]); markFlow(); return; }
		showLink(links[0], links, true);
	}
	/**
	 * requestMap() - one background question to Claude: which code does each passage refer to.
	 * @asked: true when the reader pressed the button. Otherwise the server decides: the "follow"
	 *         setting must be on and the hourly limit not reached.
	 */
	async function requestMap(asked) {
		if (W.work?.mode !== 'project') return;
		say('asking Claude which code each passage refers to …'); q('.ed-map').hidden = true;
		try {
			const r = await app.postJson(`/api/doc/${W.docId}/work/map`, { auto: !asked });
			if (!r.started && !r.running) { say(r.reason === 'off' ? 'automatic linking is off' : 'automatic linking paused: hourly limit reached'); q('.ed-map').hidden = false; }
		} catch (e) { say(e.message); q('.ed-map').hidden = false; }
	}
	// The code block the reader is on goes into the scratch file, ready to change and run. In a project the
	// scratch file lives outside it ("@scratch/…"): trying something does not touch the project's files.
	const focusCode = () => { const f = app.view.focus && app.view.block(app.view.focus.id)?.el; const pre = f?.closest('pre') || (f?.matches('pre') ? f : f?.querySelector('pre')); return pre ? pre.textContent.replace(/\n+$/, '') : ''; };
	const showTry = () => { q('.ed-try').hidden = !(W.work?.scratch && focusCode()); };
	q('.ed-try').addEventListener('click', async () => {
		const c = focusCode(); if (!c || !W.work?.scratch) return;
		if (!(await openFile(W.work.scratch))) return;
		W.link = null; W.mark = null; setWhy('scratch file for this document');
		const v = ta.value, blank = !v.trim(), gap = blank ? '' : '\n'.repeat(Math.max(0, 2 - /\n*$/.exec(v)[0].length));
		ta.focus(); ta.setSelectionRange(blank ? 0 : v.length, v.length); insert(gap + c + '\n');
		body.scrollTop = body.scrollHeight;
	});

	// ------------------------------------------------------------------------------ flow
	// The steps are in row 2 of the Code tab. Beside the document they are a card in the empty margin, at a
	// fixed place, which the reader can put away; without a margin, a small tab at the corner opens them.
	const card = el('div'); card.id = 'flow-card'; card.hidden = true; document.body.appendChild(card);
	const steps = () => W.flow?.steps || [];
	const stepButton = (s, i) => { const b = el('button', 'flow-step'); b.dataset.i = i; b.appendChild(el('span', 'n', String(i + 1))); b.appendChild(el('span', 'l', s.label)); if (s.file) { b.title = `Show the code (opens the Workspace): ${s.file}:${s.start}`; b.addEventListener('click', () => { app.showPane('code'); showLink({ ...s, why: s.label, source: 'flow' }); }); } else { b.disabled = true; b.title = 'No code is linked to this step'; } return b; };
	function drawFlow() {
		const crumbs = q('.ed-flow'); crumbs.textContent = ''; card.textContent = '';
		if (!steps().length) { card.hidden = true; return; }
		crumbs.title = W.flow.title || 'Flow';
		steps().forEach((s, i) => crumbs.appendChild(stepButton(s, i)));
		const cap = el('div', 'flow-cap'), title = el('button', 'flow-title'), x = el('button', 'flow-x', '×'), list = el('div', 'flow-list');
		title.addEventListener('click', toggleFlow); x.addEventListener('click', toggleFlow);
		x.title = 'Put the flow away (f)'; x.setAttribute('aria-label', x.title);
		cap.append(title, x); steps().forEach((s, i) => list.appendChild(stepButton(s, i))); card.append(cap, list);
		placeFlow(); markFlow();
	}
	const flowAway = () => app.store.get('flow.' + W.docId, 'open') === 'tab';
	/** toggleFlow() - put the card away or bring it back. Beside a margin the choice is kept for the document. */
	function toggleFlow() {
		if (!steps().length) return;
		if (card.dataset.margin) app.store.set('flow.' + W.docId, flowAway() ? 'open' : 'tab'); else W.flowOver = !W.flowOver;
		placeFlow(); markFlow();
	}
	/** markFlow() - mark the step the reader is at: the lines the editor shows, or with the pane closed the code the passage in focus refers to. */
	function markFlow() {
		const ls = app.sideOpen ? (W.link ? [W.link] : []) : (W.focusLinks || []), all = steps();
		const cur = all.findIndex(s => ls.some(l => s.file === l.file && s.start <= l.end && s.end >= l.start));
		for (const b of document.querySelectorAll('.flow-step')) b.classList.toggle('on', +b.dataset.i === cur);
		const t = card.querySelector('.flow-title'); if (!t) return;
		const away = card.classList.contains('tab'), text = away && cur >= 0 ? `Flow ${cur + 1}/${all.length}` : `Flow, ${all.length} step${all.length === 1 ? '' : 's'}`;
		// The tab is placed by its width (placeFlow()): another text is another width, so the tab is placed again.
		// Without that a tab that grew, "Flow 2/3" to "Flow, 3 steps", stood over the right edge of the window.
		if (t.textContent !== text) { t.textContent = text; if (away) placeFlow(); }
		t.title = `${W.flow.title || 'The main path this document is about'}. ${away ? 'Click to show the steps (f).' : 'A step shows its code in the Workspace.'}`;
	}
	/**
	 * placeFlow() - the card's place: the top of the empty margin beside the text column, always the
	 * same spot. Put away it is a small tab there. With no margin of 230 px it is only the tab, at the
	 * top right corner of the document; opened from there it lies over the text until put away again.
	 * With the pane open and no margin it is not shown: the steps are in the Code tab.
	 */
	function placeFlow() {
		if (!steps().length || !app.doc || $('doc').hidden) { card.hidden = true; return; }
		const frame = $('doc').getBoundingClientRect(), v = app.view;
		const cols = v.blocks.slice(0, 400).map(b => b.el.getBoundingClientRect()).filter(r => r.width > 0 && r.bottom > 0 && r.top < v.win.innerHeight);
		const left = cols.length ? Math.min(...cols.map(r => r.left)) : 0, right = cols.length ? Math.max(...cols.map(r => r.right)) : frame.width;
		const m = freeMargin({ w: frame.width, h: frame.height }, { x: left, w: right - left }, 230);
		if (!m && app.sideOpen) { card.hidden = true; return; }
		const away = m ? flowAway() : !W.flowOver;
		card.hidden = false; card.classList.toggle('tab', away); card.classList.toggle('over', !m && !away);
		if (m) card.dataset.margin = m.side; else delete card.dataset.margin;
		const w = card.offsetWidth, gap = m ? Math.min(24, m.w - 222) : 0;
		const x = !m ? frame.width - w - 18 : m.side === 'right' ? m.x + gap : m.x + m.w - w - gap;
		card.style.transform = `translate(${Math.round(frame.left + x)}px,${Math.round(frame.top + (m ? 14 : 8))}px)`;
	}

	// ------------------------------------------------------------------------------ terminal pane
	const termEl = el('div', 'ws-term');
	termEl.innerHTML = '<div class="term-cmds"></div><div class="term-host"></div><div class="term-bar" hidden role="status"><span class="msg">The last command failed.</span><button class="chip term-ask" title="Asks Claude what went wrong; the last lines of the terminal go with the question. The answer appears here, under the terminal.">Ask Claude</button><button class="ghost term-x" title="Dismiss" aria-label="Dismiss">×</button></div>'
		+ '<div class="term-answer" hidden><div class="term-answer-head"><span class="k">Claude, about the failed command</span><button class="ghost term-keep" disabled title="Keep this answer as a note in the document, after the passage in focus">Add to document</button><button class="ghost term-answer-x" title="Close the answer" aria-label="Close the answer">×</button></div><div class="term-answer-body" aria-live="polite" tabindex="0"></div></div>';
	const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
	const host = termEl.querySelector('.term-host');
	let sendChain = Promise.resolve(), opening = null;
	const send = data => { sendChain = sendChain.then(() => app.postJson(`/api/doc/${W.docId}/term/in`, { data })).catch(() => {}); return sendChain; };
	const fitTerm = () => { if (W.term && host.offsetWidth && host.offsetHeight) W.term.fit.fit(); };
	new ResizeObserver(() => requestAnimationFrame(fitTerm)).observe(host);          // the splitter, the window, a bar that appears: the terminal keeps to its box
	/** openTerm() - start or show the terminal. @focus: also give it the keyboard (the reader asked for the terminal, not Margin). */
	function openTerm(focus) {
		if (focus) W.termFocus = true;
		if (!app.doc) return Promise.resolve(null);
		if (W.term && W.termNext >= 0) { fitTerm(); if (W.termFocus) { W.termFocus = false; W.term.x.focus(); } return Promise.resolve(W.term); }
		return opening ||= startTerm().finally(() => { opening = null; });
	}
	async function startTerm() {
		if (!document.getElementById('xterm-css')) { const l = el('link'); l.id = 'xterm-css'; l.rel = 'stylesheet'; l.href = '/vendor/xterm.css'; document.head.appendChild(l); }
		const [, size] = TOKENS.type.editor, face = `${size}px ${TOKENS.font.mono}`;
		// xterm measures its cell once, when it opens: the face has to be there by then, or the cells are the
		// fallback's and the text is set in one face on the grid of another.
		const [{ Terminal }, { FitAddon }] = await Promise.all([import('/vendor/xterm.mjs'), import('/vendor/xterm-fit.mjs'), document.fonts.load(face).catch(() => {}), document.fonts.load(`700 ${face}`).catch(() => {})]);
		// minimumContrastRatio: a program's own colours (ls, git, a test runner) are made dark or light enough for the ground.
		const x = new Terminal({ fontSize: size, fontFamily: TOKENS.font.mono, cursorBlink: false, scrollback: 3000, minimumContrastRatio: 4.5, theme: termTheme() });
		host.style.background = x.options.theme.background;              // the box's padding in the terminal's colour, not the pane's
		const fit = new FitAddon(); x.loadAddon(fit); x.open(host); fit.fit();
		// Keys that move between the parts of the window pass through: Alt+Left, Alt+Right, F6, Ctrl+Shift+letter
		// (Ctrl+Shift+C copies the selection on the way). Every other key, readline's included, goes to the shell.
		x.attachCustomKeyEventHandler(e => {
			if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyC' && x.hasSelection()) { navigator.clipboard?.writeText(x.getSelection()).catch(() => {}); e.preventDefault(); }
			return !((e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) || e.key === 'F6' || (e.ctrlKey && e.shiftKey && /^Key[A-Z]$/.test(e.code)));
		});
		W.termNext = -1; W.termQueue = [];
		W.term = { x, fit, text: () => { const b = x.buffer.active, out = []; for (let i = 0; i < b.length; i++) out.push(b.getLine(i)?.translateToString(true) || ''); return out.join('\n'); }, lines: () => x.buffer.active.baseY + x.buffer.active.cursorY + 1 };
		let r;
		try { r = await app.postJson(`/api/doc/${W.docId}/term`, { cols: x.cols, rows: x.rows }); } catch (e) { x.dispose(); W.term = null; throw e; }
		// Output is numbered by byte. Write what the server kept, then only chunks that start at or after its end.
		x.write(b64(r.replay)); W.termNext = r.end;
		for (const ev of W.termQueue.splice(0)) termData(ev);
		// Enter starts a command: read its output for failures. Any other key means the reader is typing.
		x.onData(d => { if (/[\r\n]/.test(d)) { W.watching = true; W.outTail = ''; W.failedFromPassage = W.fromPassage; W.fromPassage = false; failBar(false); } else W.watching = false; coach?.term(/[\r\n]/.test(d) ? 'enter' : 'key'); send(d); });
		x.onResize(({ cols, rows }) => app.postJson(`/api/doc/${W.docId}/term/size`, { cols, rows }).catch(() => {}));
		if (W.termFocus) { W.termFocus = false; x.focus(); }
		app.refreshExtras?.();
		return W.term;
	}
	/**
	 * termTheme() - the terminal's colours: the tokens of the scheme the shell shows. The shell takes its scheme
	 * from the page it frames (followScheme() in app.js), or else from the system; the editor beside the terminal
	 * is on the same ground. Return: an xterm theme.
	 */
	function termTheme() {
		const scheme = document.documentElement.style.colorScheme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
		const c = TOKENS.color[scheme === 'dark' ? 'dark' : 'light'];
		return { background: c.canvas, foreground: c.ink, cursor: c.ink, cursorAccent: c.canvas, selectionBackground: `${c.accent}40`,       // the editor's selection: the accent at 25 %
			red: c.bad, green: c.ok, yellow: c.warn, blue: c['syn-fn'], magenta: c.accent, brightBlack: c.ink3 };
	}
	const retheme = () => { if (!W.term) return; const t = termTheme(); if (t.background !== W.term.x.options.theme.background) { W.term.x.options.theme = t; host.style.background = t.background; } };
	new MutationObserver(retheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
	matchMedia('(prefers-color-scheme: dark)').addEventListener('change', retheme);
	function termData(ev) {
		if (!W.term) return;
		if (W.termNext < 0) { W.termQueue.push(ev); return; }          // the terminal is still opening
		if (ev.at < W.termNext) return;                                 // already written from the replay
		const bytes = b64(ev.data); W.term.x.write(bytes); W.termNext = ev.at + bytes.length;
		if (W.watching) watchOutput(bytes);
		app.refreshExtras?.();
	}
	/**
	 * watchOutput() - notice a command that failed, and offer to ask about it.
	 *
	 * Only output that follows Enter is read, so text the reader is typing does not count.
	 * Nothing is sent anywhere: a bar appears under the terminal, and a click on it asks the question.
	 */
	const FAILED = /Traceback \(most recent call last\)|\berror(\[E\d+\])?:|\bError:|command not found|No such file or directory|Permission denied|Segmentation fault|CUDA out of memory|out of memory|Killed\b|FAILED\b|panicked at/;
	function watchOutput(bytes) {
		W.outTail = (W.outTail + new TextDecoder().decode(bytes).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, '')).slice(-2000);
		if (FAILED.test(W.outTail)) { failBar(true); coach?.term('fail'); }
	}
	const failBar = on => { termEl.querySelector('.term-bar').hidden = !on; };
	termEl.querySelector('.term-x').addEventListener('click', () => { W.watching = false; failBar(false); });          // output that follows (the prompt drawn again) does not bring the bar back
	// The answer belongs to the terminal: it is shown under it. Only a command that came from a passage
	// (a note's "Put in terminal") is answered in the document, beside the note that suggested it.
	const answer = { box: termEl.querySelector('.term-answer'), body: termEl.querySelector('.term-answer-body'), ops: new Map(), html: '', turn: null };
	termEl.querySelector('.term-ask').addEventListener('click', () => {
		W.watching = false; failBar(false);
		if (W.failedFromPassage) { app.ask(ERROR_Q, { own: false }); return; }
		answer.ops = new Map(); answer.html = ''; answer.turn = null; answer.box.hidden = false; answer.body.textContent = 'asking …'; termEl.querySelector('.term-keep').disabled = true;
		app.ask(ERROR_Q, { origin: 'terminal' });
	});
	termEl.querySelector('.term-answer-x').addEventListener('click', () => { answer.box.hidden = true; W.term?.x.focus(); });
	function drawAnswer() {
		const parts = [];
		for (const o of answer.ops.values()) {
			if (['note', 'rewrite', 'ask'].includes(o.tag)) parts.push(cleanHtml(o.text));
			else if (o.tag === 'gloss') parts.push(`<p><b>${cleanHtml(o.attrs?.phrase || '')}</b>: ${cleanHtml(o.text)}</p>`);
			else if (o.tag === 'draw' && o.done) parts.push(cleanSvg(o.text));
			else if (o.tag === 'point' && o.done) parts.push(`<p>${cleanHtml(o.text)}</p>`);
		}
		answer.html = parts.join('');
		answer.body.innerHTML = answer.html || '<p class="muted">writing …</p>';
		for (const o of answer.ops.values()) {
			if (!o.done) continue;
			if (o.tag === 'run') { const b = el('button', 'chip term-run', o.text.trim()); b.title = 'Typed onto the prompt; press Enter to run'; b.addEventListener('click', () => typeCommand(o.text.trim())); answer.body.appendChild(b); }
			if (o.tag === 'codelink') { const b = el('button', 'chip', `${o.attrs.file}:${o.attrs.start || 1}`); b.title = 'Show this code in the Code tab'; b.addEventListener('click', () => { app.showPane('code'); showLink({ file: o.attrs.file, start: +o.attrs.start || 1, end: +o.attrs.end || +o.attrs.start || 1, why: o.text.trim(), source: 'claude' }); }); answer.body.appendChild(b); }
		}
	}
	termEl.querySelector('.term-keep').addEventListener('click', e => {
		const t = answer.turn; if (!t || !answer.html) return;
		const edit = { id: 'e' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4), t: Date.now(), turn: app.lastTurn, tag: 'note', attrs: {}, anchor: app.view.anchorFor(app.view.focus?.id || t.focusId), question: t.question, content: answer.html };
		if (!app.view.apply(edit)) { app.toast('Could not place the note in the document.'); return; }
		app.postJson(`/api/doc/${W.docId}/edits`, edit).catch(err => app.toast('Could not save the note: ' + err.message));
		e.target.disabled = true; e.target.textContent = 'Added to document'; app.refreshCounts?.();
	});
	/** typeCommand() - put a command on the terminal's prompt without running it: the reader presses Enter. */
	async function typeCommand(cmd, fromPassage) { app.showPane('term'); await openTerm(true); await send(cmd.replace(/[\r\n]+/g, ' ')); W.fromPassage = !!fromPassage; W.term?.x.focus(); }
	function drawCommands() {
		const box = termEl.querySelector('.term-cmds'); box.textContent = '';
		for (const c of W.commands) {
			const shown = c.show || c.cmd, b = el('button', 'chip', shown.length > 28 ? shown.slice(0, 27) + '…' : shown);
			b.title = `${c.cmd}\n${c.label ? c.label + '. ' : ''}Typed for you; press Enter to run.`;
			// The command that runs the scratch file runs what is on disk: save what the reader sees first.
			b.addEventListener('click', async () => { if (c.scratch && W.file === W.work?.scratch && dirty()) await save(); typeCommand(c.cmd); });
			box.appendChild(b);
		}
	}

	// ------------------------------------------------------------------------------ machine pane
	const sysEl = el('div', 'ws-sys');
	sysEl.innerHTML = '<div class="sys-rows"></div><div class="sys-note"></div><div class="sys-hosts"></div><div class="sys-doc"></div><div class="sys-plugins"></div>';
	const bar = (label, pct, text) => { const r = el('div', 'sys-row'); r.appendChild(el('span', 'k', label)); const b = el('div', 'bar'); const f = el('div', 'fill'); f.style.width = Math.max(0, Math.min(100, pct)) + '%'; b.appendChild(f); r.appendChild(b); r.appendChild(el('span', 'v', text)); return r; };
	/** drawPlugins() - the reader's plugins and what went wrong in them, by name. */
	function drawPlugins() {
		const box = sysEl.querySelector('.sys-plugins'); box.textContent = '';
		if (!app.plugins?.length) return;
		box.appendChild(el('div', 'sys-head', 'Plugins'));
		for (const p of app.plugins) {
			const fails = Object.entries(p.failures);
			const row = el('div', 'sys-plugin' + (p.state === 'failed' || fails.length ? ' bad' : ''));
			row.appendChild(el('span', 'k', p.name));
			row.appendChild(el('span', 'v', p.state === 'failed' ? `did not start: ${p.error}` : fails.length ? fails.map(([h, m]) => `${h} failed: ${m}`).join('; ') : 'loaded'));
			box.appendChild(row);
		}
	}
	async function pollSys() {
		drawPlugins();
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

	const codePane = app.addPane({ id: 'code', title: 'Code', pad: false, mount: h => h.appendChild(code), focus: () => ta.focus({ preventScroll: true }),
		onShow: () => { queuePaint(); if (!W.file) openFirst(); else checkDisk(); clearInterval(W.statTimer); W.statTimer = setInterval(watchDisk, STAT_MS); app.refreshExtras?.(); }, onHide: () => clearInterval(W.statTimer) });
	app.addPane({ id: 'term', title: 'Terminal', pad: false, mount: h => h.appendChild(termEl), focus: () => openTerm(true),
		onShow: how => openTerm(how.click || how.focus).catch(e => app.toast(`Terminal: ${e.message}`, 5000)) });
	app.addPane({ id: 'sys', title: 'Machine', pad: false, mount: h => h.appendChild(sysEl), onShow: () => { pollSys(); clearInterval(W.sysTimer); W.sysTimer = setInterval(pollSys, 2000); }, onHide: () => clearInterval(W.sysTimer) });

	async function openFirst() {
		const w = W.work; if (!w) return;
		// Each answer below may arrive after another document was opened: its files (the scratch file's name) are not this one's.
		const gone = () => w !== W.work;
		const tree = await app.getJson(`/api/doc/${W.docId}/work/tree`).catch(() => ({ files: [] }));
		if (gone()) return;
		const list = $('ed-files'); list.textContent = ''; W.files = new Set(tree.files); for (const f of tree.files) { const o = el('option'); o.value = f; list.appendChild(o); }
		q('.ed-map').hidden = w.mode !== 'project' || !!w.map; showTry();
		// Unsaved text from last time comes first: the reader was in the middle of it.
		const drafted = [...W.drafts.entries()].sort((a, b) => (b[1].t || 0) - (a[1].t || 0))[0]?.[0];
		if (drafted && await openFile(drafted)) return;
		if (gone()) return;
		if (w.mode === 'learning') { if (w.scratch && await openFile(w.scratch) && !gone()) setWhy('scratch file for this document'); return; }
		const f = app.view.focus && (await linksFor(app.view.focus.id))[0];
		if (gone()) return;
		if (f) return showLink(f, await linksFor(app.view.focus.id));
		if (w.refs?.length) return showLink({ file: w.refs[0].path, start: Math.max(1, w.refs[0].line || 1), end: Math.max(1, w.refs[0].line || 1) + 11, line: w.refs[0].line || 0, why: 'the first file the document names', guess: true });
	}

	// ------------------------------------------------------------------------------ what Margin took the document for
	// The chip states it; a click explains it and lets the reader correct it. The Workspace button is the only toggle.
	const pop = el('div', 'ws-pop'); pop.hidden = true; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'What Margin takes this document for'); document.body.appendChild(pop);
	const hidePop = () => { if (pop.hidden) return; pop.hidden = true; chip.setAttribute('aria-expanded', 'false'); };
	function showPop(anchor = chip) {
		const w = W.work; if (!w) return;
		pop.textContent = '';
		const row = (label, control) => { const l = el('label', 'ws-pop-row'); l.appendChild(el('span', 'k', label)); l.appendChild(control); pop.appendChild(l); };
		const kind = el('select', 'ws-kind'); for (const [v, t] of [['spec', 'spec'], ['learning', 'learning'], ['reference', 'reference'], ['ops', 'ops'], ['other', 'document']]) { const o = el('option', '', t); o.value = v; kind.appendChild(o); }
		kind.value = w.kind;
		const cands = [...(w.candidates || [])]; if (w.project && !cands.some(c => c.root === w.project.root)) cands.unshift({ root: w.project.root, name: w.project.name });
		const proj = el('select', 'ws-project'); for (const c of cands) { const o = el('option', '', c.name); o.value = c.root; o.title = c.root; proj.appendChild(o); }
		{ const o = el('option', '', 'none (scratch directory)'); o.value = 'none'; proj.appendChild(o); }
		proj.value = w.project ? w.project.root : 'none';
		row('Kind', kind); row('Project', proj);
		pop.appendChild(el('div', 'k', 'Why'));
		const why = el('ul', 'ws-pop-why'); for (const r of w.reasons) why.appendChild(el('li', '', r)); pop.appendChild(why);
		const acts = el('div', 'ws-pop-acts');
		if (w.mode === 'project') { const b = el('button', 'chip ws-pop-map', 'Link to code'); b.title = 'Ask Claude once which code each passage refers to'; b.addEventListener('click', () => { hidePop(); app.showPane('code'); requestMap(true); }); acts.appendChild(b); }
		if (w.kindBy === 'reader' || w.reasons.some(r => /^you chose/.test(r))) { const b = el('button', 'chip ws-pop-reset', 'Use Margin\'s guess'); b.addEventListener('click', () => correct({ kind: null, project: null })); acts.appendChild(b); }
		pop.appendChild(acts);
		kind.addEventListener('change', () => correct({ kind: kind.value }));
		proj.addEventListener('change', () => correct({ project: proj.value }));
		pop.hidden = false; chip.setAttribute('aria-expanded', 'true');
		const a = anchor.getBoundingClientRect();
		pop.style.left = clamp(a.left, 8, Math.max(8, innerWidth - pop.offsetWidth - 8)) + 'px'; pop.style.top = Math.min(a.bottom + 6, Math.max(8, innerHeight - pop.offsetHeight - 8)) + 'px';
		kind.focus();
	}
	/** correct() - store the reader's correction for this document and set the workspace up again from it. */
	async function correct(fix) {
		try { apply(await app.getJson(`/api/doc/${W.docId}/work`, json('PUT', fix))); }
		catch (e) { app.toast(`Not changed: ${e.message}`, 5000); }
	}
	/** apply() - take a new workspace of this document into use (a correction, a clone); extensions with onWork(doc) hear of it. */
	function apply(w) {
		hidePop(); app.doc.work = w; keepDraft(); app.offerPanes?.(app.doc); setUp(app.doc, true);
		for (const x of app.extensions) { try { x.onWork?.(app.doc); } catch (e) { console.warn('onWork failed', e); } }
	}
	Object.assign(W, { correct, apply });          // for connections.js: the codebase chip switches the project
	chip.setAttribute('aria-haspopup', 'dialog'); chip.setAttribute('aria-expanded', 'false');
	chip.addEventListener('click', () => { if (pop.hidden) showPop(); else hidePop(); });
	document.addEventListener('mousedown', e => { if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('#ws-chip, .sys-doc')) hidePop(); });
	document.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden) { hidePop(); chip.focus(); } });
	sysEl.querySelector('.sys-doc').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { if (pop.hidden) showPop(b); else hidePop(); } });

	const layout = () => { hidePop(); placeFlow(); markFlow(); queuePaint(); fitTerm(); };
	addEventListener('resize', layout);
	new ResizeObserver(() => requestAnimationFrame(() => { placeFlow(); markFlow(); })).observe($('doc'));          // the card's place follows the document's box: the window, the splitter, the pane
	function drawChip() {
		const w = W.work, kind = w.kind === 'other' ? 'document' : w.kind;
		chip.textContent = `${kind} · ${w.mode === 'project' ? w.project.name : 'scratch'}`;
		chip.title = `Why: ${w.reasons.join('; ')}.\nClick to see this and to correct it.`;
		chip.dataset.kind = w.kind; chip.dataset.mode = w.mode;
		const box = sysEl.querySelector('.sys-doc'); box.textContent = '';
		box.appendChild(el('span', 'k', 'This document'));
		const b = el('button', 'chip', chip.textContent); b.title = chip.title; box.appendChild(b);
	}

	// ---- the pane opens by itself only where the reader has room and has not said no
	const sideChoice = () => app.store.get('side.' + W.docId, null);          // true: the reader opened it for this document; false: closed it
	const roomy = () => { const d = $('stage').dataset.dock; return d ? d !== 'one' : !(innerWidth < 1100 && innerHeight < 700); };
	let byMargin = false;
	const quietly = fn => { byMargin = true; try { fn(); } finally { byMargin = false; W.sideWas = !!app.sideOpen; } };
	/** noteSide() - remember, per document, that the reader opened or closed the pane. What Margin does itself is not a choice. */
	function noteSide() {
		if (!app.doc || !!app.sideOpen === W.sideWas) return;
		W.sideWas = !!app.sideOpen;
		if (byMargin) return;
		// Start-up puts the pane back as it was left in the last document; not for a document where the reader closed it.
		if (document.documentElement.dataset.ready !== '1') { if (app.sideOpen && sideChoice() === false) quietly(() => app.setSide(false)); return; }
		app.store.set('side.' + W.docId, !!app.sideOpen);
	}

	/** setUp() - take a document's workspace into use. @again: the same document, after the reader corrected kind or project. */
	function setUp(d, again) {
		clearTimeout(draftTimer);
		W.opens++;                                        // a file of the document before, still on its way, is not shown under this one
		Object.assign(W, { work: d.work || null, docId: d.id, file: null, text: '', saved: '', mtime: 0, link: null, mark: null, offer: null, conflict: null, focusLinks: [], cache: new Map(), lastBlock: null, flowOver: false, screen: false, flow: d.work?.bundle?.flow || null, commands: d.work?.commands || [] });
		ta.value = ''; hl.textContent = ''; gutter.textContent = ''; gutter.dataset.n = ''; q('.ed-open').value = '';
		setWhy(''); say(''); setConflict(null); strip.clear(); drawAlts([]); hidePop(); loadDrafts(); drawFiles(); paint();
		coach?.doc(d);
		const w = W.work;
		chip.hidden = !w; if (!w) { drawFlow(); return; }
		drawChip(); drawFlow(); drawCommands(); showTry();
		// The terminal belongs to the document: each has its own shell in its own directory.
		if (W.term) { W.term.x.dispose(); host.textContent = ''; W.term = null; W.termNext = -1; }
		W.watching = false; failBar(false); answer.box.hidden = true;
		if (W.drafts.size) app.markPane('code', true, 'Unsaved: ' + [...W.drafts.keys()].join(', '));
		app.view.win?.addEventListener('mousedown', hidePop);          // a click in the document closes the popover too
		const choice = sideChoice(), spec = w.mode === 'project' && w.kind === 'spec';
		// A document to work along with: a specification or a lesson that names a project, or any document whose
		// project is a folder of the files it names (a course). The code opens beside it, as a reader would next,
		// unless the reader closed the pane for this document or the window shows one pane at a time. A pane the
		// reader opened for this document comes back; one the reader closed stays closed. The keyboard stays in
		// the document. The passages are linked when that was never done or the project has moved on since.
		const along = w.mode === 'project' && (w.kind === 'spec' || w.kind === 'learning' || w.project?.git === false);
		let fresh = false;                                // a pane shown just now loads its content itself (onShow)
		if (again) { /* the same document: the pane stays as it is */ }
		else if (choice === false) { if (app.sideOpen) quietly(() => app.setSide(false)); }
		else if (along && (choice === true || roomy())) { quietly(() => app.showPane('code')); fresh = true; }
		else if (choice === true && !app.sideOpen) { quietly(() => app.showPane(app.pane || app.store.get('pane', 'code'))); fresh = true; }
		if (!fresh && app.sideOpen) { if (app.pane === 'code') openFirst(); else if (app.pane === 'term') openTerm().catch(() => {}); }
		if (spec && (!w.map || w.map.head !== w.project.head)) requestMap(false);
		W.sideWas = !!app.sideOpen;
		app.refreshExtras?.();
	}
	coach = initCoach(app, { W, ta, body, gutter, marks, stripBox, strip, code, q, el, LH, base, dirty, insert, openFile, newBuffer, showLink, goLine, moveMark, codePane, sysEl, quietly, termText: () => W.term?.text() || '' });
	app.extensions.push(coach.ext);
	return {
		onDoc(d) { keepDraft(); setUp(d); },
		onEvent(ev) {
			if (ev.kind !== 'work') return;
			if (ev.type === 'term') termData(ev);
			if (ev.type === 'term_end' && W.term) { W.term.x.write('\r\n[the shell ended; reopen the Terminal tab to start another]\r\n'); W.term.x.dispose?.(); host.textContent = ''; W.term = null; W.termNext = -1; }
			if (ev.type === 'map') { W.maps++; W.cache.clear(); W.flow = ev.map.flow; W.commands = ev.commands || []; W.work.map = { links: ev.map.links.length, head: ev.map.head }; if (ev.map.kind !== 'other' && ev.map.kind !== W.work.kind && W.work.kindBy !== 'reader') { W.work.kind = ev.map.kind; W.work.reasons[0] = `Claude read it as ${ev.map.kind}`; drawChip(); } drawFlow(); drawCommands(); if (ev.map.links.length) say(`linked ${ev.map.links.length} passage${ev.map.links.length === 1 ? '' : 's'} to code`, 8000); else say(''); q('.ed-map').hidden = true; W.lastBlock = null; if (app.view.focus) follow(app.view.focus.id); }
			if (ev.type === 'map_error') { say(`linking failed: ${ev.error}`); q('.ed-map').hidden = false; }
		},
		onFocus(b) { clearTimeout(W.followTimer); if (b) W.followTimer = setTimeout(() => follow(b.id), DWELL_MS); showTry(); },
		onCodeLink(l) { quietly(() => app.showPane('code')); const link = { file: l.file, start: l.start, end: l.end, why: l.why || 'pointed here', source: 'claude' }; if (l.block) W.cache.set(l.block, { links: [link, ...(W.cache.get(l.block)?.links || [])], t: Date.now(), pinned: true }); showLink(link); },
		onRun(cmd) { typeCommand(cmd, true); return true; },
		/**
		 * onAsk() - what the workspace adds to a question, and the chips that say so in the ask line.
		 * The editor's part is the text on screen: with unsaved changes the lines come from the buffer.
		 * @off: keys the reader left out of this question ('editor', 'terminal').
		 */
		onAsk(off = new Set()) {
			// The state of the pane goes with every question, closed as well. Without it the server takes the pane for
			// open when a work part is sent and for closed when none is, which is wrong once the reader leaves a part out.
			const pane = { open: !!app.sideOpen };
			if (['code', 'term', 'sys'].includes(app.pane)) pane.tab = app.pane;
			if (W.file) pane.file = W.file;
			if (!W.work) return { pane };
			const out = { pane }, chips = [], work = { term: false };
			if (app.sideOpen && W.file) {
				// The lines on screen; while another tab covers the editor, the lines it showed last.
				if (body.clientHeight) W.seen = { top: Math.floor(body.scrollTop / LH) + 1, bottom: Math.floor((body.scrollTop + body.clientHeight) / LH) };
				const lines = W.text.split('\n'); if (lines.length > 1 && lines.at(-1) === '') lines.pop();          // the empty line after the last line break is not a line of the file
				const top = clamp(W.seen?.top || 1, 1, lines.length), bottom = clamp(W.seen?.bottom || 40, top, Math.min(lines.length, top + 79));
				chips.push({ key: 'editor', label: `${base(W.file)} ${top}-${bottom}`, title: `lines ${top} to ${bottom} of ${W.file} as the editor shows them${dirty() ? ', unsaved text included' : ''}` });
				if (!off.has('editor')) { Object.assign(work, { file: W.file, top, bottom }); if (W.caretSeen) work.caret = W.text.slice(0, ta.selectionStart).split('\n').length; if (dirty()) Object.assign(work, { unsaved: true, total: lines.length, text: lines.slice(top - 1, bottom).map(l => l.slice(0, 200)).join('\n') }); }
			}
			const n = app.sideOpen && W.term && W.termNext >= 0 ? Math.min(40, W.term.lines()) : 0;
			if (n) { chips.push({ key: 'terminal', label: `terminal ${n} line${n === 1 ? '' : 's'}`, title: `the last ${n} line${n === 1 ? '' : 's'} of the terminal` }); if (!off.has('terminal')) delete work.term; }
			if (work.file || work.term !== false) out.work = work;          // with it go the project's name and the machine's load
			if (W.work.screen) chips.push({ key: 'screen', label: 'screen', title: 'one picture of your screen, taken when you ask', on: W.screen, set: on => { W.screen = on; } });
			if (W.screen) out.screen = true;
			out.chips = chips;
			return out;
		},
		/** onTurn() - the events of a question asked from the terminal: its answer is drawn under the terminal. */
		onTurn(ev, turn) {
			if (turn.origin !== 'terminal') return;
			if (ev.type === 'start') answer.ops.set(ev.id, { tag: ev.tag, attrs: ev.attrs || {}, text: '', done: false });
			const o = answer.ops.get(ev.id); if (!o) return;
			if (ev.type === 'delta') o.text += ev.text;
			if (ev.type === 'end') { o.text = ev.content; o.done = true; }
			drawAnswer();
		},
		onTurnEnd(turn) {
			if (turn.origin !== 'terminal') return;
			answer.turn = turn;
			const r = turn.result || {};
			if (!r.ok) { answer.body.textContent = r.error === 'stopped' ? 'Stopped.' : `Claude: ${r.error || 'no answer'}`; return; }
			if (!answer.ops.size && r.stray) answer.ops.set('stray', { tag: 'note', attrs: {}, text: r.stray, done: true });
			drawAnswer();
			if (!answer.html && !answer.body.querySelector('button')) answer.body.textContent = 'No answer came back. Ask again from the ask line.';
			const keep = termEl.querySelector('.term-keep'); keep.disabled = !answer.html; keep.textContent = 'Add to document';
		},
		onKey(e) { if (e.key === 'f' && steps().length) toggleFlow(); },
		onScroll: () => placeFlow(), onLayout: () => { noteSide(); layout(); app.refreshExtras?.(); },
		workspace: W,
	};
}
