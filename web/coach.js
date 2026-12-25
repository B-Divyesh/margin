/**
 * coach.js - the coach's side of the Code tab: what Claude does in the workspace, and what Margin
 * does there without asking Claude.
 *
 *   tier 0  local        the passage the caret's code belongs to (strip, line 1), looked up by the
 *                        server without a Claude call; the document follows the code
 *   tier 1  coach turn   POST coach at a pause, after a save, after a failed command, or on Hint.
 *                        lib/coach.js decides when; the answer is nothing, or a hint under the code,
 *                        a link to a passage, a short note in the document
 *   tier 2  asked        <open> <propose> <hint> <goto> in an answer the reader asked for
 *                        (app.js hands them over: hook onOp)
 *
 *   ┌ code ──────────────────────────────────────────────┐
 *   │  12 ● grads[i] = acts[i] @ d          (gutter dot)  │   the caret line and the text are never
 *   ├ proposal (only while one waits) ─── Keep · Discard ─┤   drawn over: everything of the coach is
 *   ├ § 2. The backward pass     … More Show me Walk Hint ─┤   in rows under the code
 *   │ line 12  Compare the shapes on both sides …       × │
 *   └─────────────────────────────────────────────────────┘
 *
 * Never: the caret moved, the keyboard taken, the file saved, a command run, a toast, a timed
 * animation. A proposal changes the text only when the reader presses Keep.
 */
import { CoachPolicy, Attention, configFor, gazeSide, placeOf, changeSince, codeWindow, planProposal } from './lib/coach.js';

const MODS = ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'];

export function initCoach(app, E) {
	const { W, ta, body, gutter, stripBox, strip, code, q, el, LH, base, dirty, insert, openFile, newBuffer, showLink, goLine, moveMark, codePane, sysEl, quietly } = E;
	const $ = id => document.getElementById(id);
	const json = (method, b) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
	const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	const plain = html => { const d = document.createElement('textarea'); d.innerHTML = String(html).replace(/<[^>]+>/g, ''); return d.value.replace(/\s+/g, ' ').trim(); };
	const C = {
		skew: 0,                               // a test moves the clock forward here; nothing else reads the time
		docId: null, server: { enabled: true }, over: {}, cfg: configFor('calm'), P: null, A: new Attention(),
		turn: null, held: null, hint: null, past: [], props: new Map(), snaps: new Map(), snap: { text: '', t: 0 },
		passage: null, passKey: null, passTimer: 0, followed: null, followAt: -1e12, docScrollAt: -1e12, docDown: false,
		go: null, noSend: new Set(), notes: [], heldNote: null, pending: [], log: [], logAt: 0, failAsked: false, seq: 0, sig: '',
	};
	const now = () => Date.now() + C.skew;
	const mode = () => (['calm', 'eager', 'off'].includes(app.settings.coach) ? app.settings.coach : 'calm');
	const codeShown = () => !!app.sideOpen && app.pane === 'code';
	const oneBehind = () => $('stage').dataset.dock === 'one' && $('stage').dataset.front === 'side';          // one part at a time, and the document is the hidden one
	/** caret() - the line and column the reader is at: the caret once it was put into this file, else the marked lines, else the top of the view. */
	const caret = () => {
		if (!W.caretSeen) return { line: W.mark?.start || Math.floor(body.scrollTop / LH) + 1, col: 1 };
		const pre = W.text.slice(0, ta.selectionStart); return { line: pre.split('\n').length, col: pre.length - pre.lastIndexOf('\n') };
	};

	// ------------------------------------------------------------------------------ the rows under the code
	const row = el('div', 'ed-coach'); row.setAttribute('aria-live', 'off');
	row.innerHTML = '<button class="ed-passage" hidden></button><button class="ed-back" hidden title="Scroll the document back to where it was">back</button><span class="ed-gap"></span><span class="ed-busy" hidden title="The coach is reading your code">…</span>'
		+ '<span class="ed-acts" hidden><button class="chip ed-more" title="Explain why, in a few sentences">More</button><button class="chip ed-show" title="Show the code as a proposal you can keep or discard">Show<span class="wide"> me</span></button><button class="chip ed-walk" title="Go through it in the document, step by step">Walk<span class="wide"> me through</span></button></span>'
		+ '<button class="chip ed-hintbtn" title="A hint for the line you are on">Hint</button><label class="ed-set"><span class="wide">Coach</span><select class="ed-quiet" aria-label="Coach"></select></label>';
	const hintEl = el('div', 'ed-hint'); hintEl.hidden = true; hintEl.setAttribute('role', 'status');
	hintEl.innerHTML = '<button class="ed-line"></button><span class="t"></span><button class="ghost ed-hint-x" title="Dismiss the hint" aria-label="Dismiss the hint">×</button>';
	stripBox.prepend(row, hintEl);
	// A press on a button of these rows leaves the keyboard where it is: the reader goes on typing after Hint or ×.
	for (const box of [row, hintEl]) box.addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
	const prop = el('div', 'ed-prop'); prop.hidden = true; prop.setAttribute('role', 'group'); prop.setAttribute('aria-label', 'Proposal');
	prop.innerHTML = '<div class="ed-prop-head"><span class="k">Proposed</span><span class="lab"></span><span class="where"></span><button class="chip ed-keep" title="Put it into the text. Nothing is saved; Ctrl+Z takes it back.">Keep</button><button class="chip ed-discard" title="Drop the proposal. Your text is as it was.">Discard</button></div><pre class="ed-prop-diff" tabindex="0"></pre>';
	code.insertBefore(prop, stripBox);
	const cmarks = el('div', 'ed-cmarks'); cmarks.setAttribute('aria-hidden', 'true'); q('.ed-marks').after(cmarks);
	const sel = row.querySelector('.ed-quiet'), passBtn = row.querySelector('.ed-passage'), backBtn = row.querySelector('.ed-back');
	const busy = on => { row.querySelector('.ed-busy').hidden = !on; };
	/** fit() - a row appeared or went under the code: the line the reader types on stays in view. The caret itself is not touched. */
	const fit = () => { if (document.activeElement !== ta) return; const y = (caret().line - 1) * LH + 4; if (y + LH > body.scrollTop + body.clientHeight) body.scrollTop = y + 2 * LH - body.clientHeight; };
	/** whenIdle() - do it now, or while the reader types in the editor, at the next pause: nothing appears mid-word. */
	const whenIdle = fn => { const w = where(); if (w.typing && w.surface === 'editor') C.pending.push(fn); else fn(); };

	// ---- the coach's state: always shown, and set here or in Settings
	function drawState() {
		const t = now(), quiet = C.P ? C.P.quiet(t) : 0, off = C.server.enabled === false, m = mode(), state = off ? 'cfg' : quiet && m !== 'off' ? 'quiet' : m;
		const opts = off ? [['cfg', 'off (config.json)']] : [...(state === 'quiet' ? [['quiet', `quiet until ${clock(quiet - C.skew)}`]] : []), ['calm', 'calm'], ['eager', 'eager'], ['off', 'off'], ['q5', 'quiet for 5 min'], ['q30', 'quiet for 30 min']];
		const sig = JSON.stringify([opts, state]); if (sig === C.sig) return; C.sig = sig;
		sel.textContent = ''; for (const [v, text] of opts) { const o = el('option', '', text); o.value = v; sel.appendChild(o); }
		sel.value = state; sel.disabled = off; row.dataset.coach = off ? 'off' : state;
		sel.title = off ? 'The coach is switched off in config.json (coach.enabled). Hint asks your own Claude session instead.'
			: state === 'off' ? 'The coach is off: Claude looks at your code only when you press Hint or ask.'
			: state === 'quiet' ? 'The coach is quiet until then. Hint still works.'
			: `The coach is on (${m}): at a pause, after a save or a failed command it may put one line here. Mostly it says nothing.`;
	}
	function apply() {
		C.cfg = configFor(mode() === 'eager' ? 'eager' : 'calm', C.server, C.over);
		if (C.P) C.P.c = { ...C.P.c, ...C.cfg };
		Object.assign(C.A.c, { typingMs: C.cfg.typingMs, awayMs: C.cfg.awayMs });
		if (app.guide) app.guide.backMs = C.cfg.backMs;
		if (mode() === 'off') app.view?.markBlock('at', null);
		C.sig = ''; drawState(); drawLog();
	}
	sel.addEventListener('change', () => {
		const v = sel.value, t = now();
		if (v === 'q5' || v === 'q30') C.P?.snooze(t, (v === 'q5' ? 5 : 30) * 60000);
		else if (v !== 'quiet') { C.P?.snooze(t, 0); if (C.P) C.P.quietUntil = -1e12; app.settings.coach = v; app.store.set('settings', app.settings); if (v === 'off') stopTurn(); }
		apply();
	});

	// ------------------------------------------------------------------------------ tier 0: the passage of this code
	/** lookUp() - ask the server which passage the caret's code belongs to. No Claude call: text search on the server. */
	async function lookUp() {
		const file = W.file, id = C.docId; if (!file || !id || !codeShown()) return;
		const line = caret().line, key = file + '\n' + line; if (key === C.passKey && W.text === C.passText) return;
		C.passKey = key; C.passText = W.text;
		const from = Math.max(1, line - 200), lines = W.text.split('\n').slice(from - 1, from + 399);
		const r = await app.postJson(`/api/doc/${id}/work/passage`, { file, caret: line, from, lines }).catch(() => null);
		if (!r || id !== C.docId || file !== W.file) return;
		C.passage = r.passage && app.view.block(r.passage.block) ? r.passage : null;
		app.view.markBlock('at', C.passage && mode() !== 'off' ? C.passage.block : null);          // a thin outline, no scroll: the scroll has its own rule
		drawPassage(); follow();
	}
	const lookSoon = (ms = C.cfg.passageMs) => { clearTimeout(C.passTimer); C.passTimer = setTimeout(lookUp, ms); };
	function drawPassage() {
		const g = C.go, p = g || C.passage, blk = p && app.view.block(p.block);
		passBtn.hidden = !blk; backBtn.hidden = !app.guide?.state.went;
		if (!blk) return;
		const words = (blk.text || '').replace(/\s+/g, ' ').trim(), name = p.section || blk.section || '';
		passBtn.textContent = ''; passBtn.appendChild(el('span', 'name', (g ? '→ ' : '') + (name ? `§ ${name}` : `“${words.slice(0, 40)}${words.length > 40 ? '…' : ''}”`)));
		if (!g && p.how) passBtn.appendChild(el('span', 'how wide', ` · ${p.how}`));
		passBtn.title = g ? 'The coach points at this passage. Click to show it in the document.' : `The passage this code belongs to${p.how ? ` (${p.how})` : ''}. Click to show it in the document.`;
		passBtn.classList.toggle('go', !!g); passBtn.dataset.block = p.block;
	}
	/** toPassage() - the reader pressed the link: the document shows the passage and offers the way back. */
	function toPassage() {
		const p = C.go || C.passage; if (!p) return;
		if (C.go || p.block === C.hint?.block) outcome('accepted');
		C.go = null; C.followed = p.block; C.followAt = now();
		if (oneBehind()) $('one-strip').click();          // one part at a time: the document comes to the front
		app.guide.go(p.block, p.phrase); drawPassage(); setTimeout(drawPassage, 100);
	}
	passBtn.addEventListener('click', toPassage);
	backBtn.addEventListener('click', () => { document.querySelector('#guide .g-back')?.click(); drawPassage(); });
	/**
	 * follow() - the document follows the code: while the reader works in the Workspace, the passage of the
	 * caret's code is brought into view. At most one scroll in followGapMs, never within followHoldMs of a scroll
	 * of the document by hand, never while the reader is in the document, never with the coach off. A passage
	 * that is in view already needs no scroll and uses up no time.
	 */
	function follow() {
		const p = C.passage, t = now(); if (!p || p.block === C.followed || mode() === 'off' || oneBehind() || app.guide?.open) return;
		const w = where(); if (w.side !== 'side' || w.away) return;
		const q = app.view.block(p.block)?.el.getBoundingClientRect();
		if (q && q.top >= 0 && q.bottom <= app.view.win.innerHeight) { C.followed = p.block; return; }
		if (t - C.followAt < C.cfg.followGapMs || t - C.docScrollAt < C.cfg.followHoldMs) return;
		C.followed = p.block; C.followAt = t;
		app.view.reveal(p.block);
	}

	// ------------------------------------------------------------------------------ a hint: line 2 of the strip, and a dot at its line
	/** outcome() - what the reader did with the hint on screen; told once, to the policy (back-off) and to the server (its log, the next turn). */
	function outcome(what) {
		const h = C.hint; if (!h || h.outcome) return;
		h.outcome = what; h.at = now();
		if (!h.coach) return;
		app.postJson(`/api/doc/${C.docId}/coach/outcome`, { hint: h.id, outcome: what }).then(() => loadLog()).catch(() => {});
		if (h.event !== 'asked') { C.P?.outcome(now(), what); drawState(); }          // a hint the reader asked for costs no back-off
	}
	function dropHint(what) {
		const h = C.hint; if (!h) return;
		if (what) outcome(what);
		C.past.unshift({ t: h.t, line: h.line, level: h.level, outcome: h.outcome || 'shown', text: h.text }); C.past.length = Math.min(C.past.length, 4);
		C.hint = null; drawHint();
	}
	/** showHint() - @h: {id, file, line, level, block, text, coach: from a coach turn, event}. One hint at a time: a new one replaces the old. */
	function showHint(h) {
		if (C.hint) dropHint('ignored');
		h.t = h.at = now(); C.hint = h; anchorHint(); drawHint();
		if (!codeShown()) codePane.badge(true);          // the tab is behind another, or the pane is closed: a ring on it
	}
	/** anchorHint() - tie the hint to its line of the text on screen, so that it follows the line while the reader types above it. */
	function anchorHint() {
		const h = C.hint; if (!h || h.range || h.file !== W.file || !h.line) return;
		const lines = W.text.split('\n'), n = Math.min(h.line, lines.length);
		h.range = { start: n, end: n, anchor: lines[n - 1].trim() }; h.lineText = lines[n - 1];
	}
	function drawHint() {
		const h = C.hint, was = hintEl.hidden; hintEl.hidden = !h; row.querySelector('.ed-acts').hidden = !h; gutter.querySelector('.ed-gdot')?.remove();
		if (!h) { if (!was) fit(); return; }
		const here = h.file === W.file, line = here && h.range ? h.range.start : h.line, b = hintEl.querySelector('.ed-line'), t = hintEl.querySelector('.t');
		b.hidden = !h.file || (here && !line); b.textContent = here ? `line ${line}` : `${base(h.file)}${line ? ':' + line : ''}`; b.title = here ? 'Go to this line' : `Show ${h.file} in the editor`;
		t.textContent = t.title = h.text; hintEl.classList.toggle('l2', h.level >= 2); hintEl.classList.toggle('open', !!h.open); fit();          // one row or two: the caret's line stays in view
		if (here && line) { const d = el('i', 'ed-gdot'); d.style.top = 4 + (line - 1) * LH + (LH - 7) / 2 + 'px'; gutter.appendChild(d); }
	}
	hintEl.querySelector('.ed-line').addEventListener('click', async () => {
		const h = C.hint; if (!h) return; outcome('accepted');
		if (h.file !== W.file && !(await openFile(h.file))) return;
		anchorHint(); drawHint(); if (h.range || h.line) goLine(h.range?.start || h.line);
	});
	hintEl.querySelector('.t').addEventListener('click', () => { const h = C.hint; if (!h) return; outcome('accepted'); h.open = !h.open; drawHint(); });
	hintEl.querySelector('.ed-hint-x').addEventListener('click', () => dropHint('dismissed'));
	/** ask() - a question to the reader's own Claude session, about the passage this code belongs to. */
	function ask(text, block) {
		const b = app.view.block(block) || app.view.block(C.passage?.block);
		app.ask(text, { own: false, ...(b ? { focus: { block: b, source: 'code', confidence: 1 } } : {}) });          // the page wrote it: not the reader's words
	}
	/** more() - the buttons of a hint are questions: More (why, level 2), Show me (a proposal), Walk me through (steps in the document). */
	function more(kind) {
		const h = C.hint; if (!h) return; outcome('accepted');
		const said = `The coach said about line ${h.range?.start || h.line || caret().line} of ${h.file}: “${h.text}”`;
		ask(kind === 'more' ? `${said} Explain why, in two or three sentences. Answer with one hint of level 2 for that line.`
			: kind === 'show' ? `${said} Show me the code as a proposal that I can keep or discard (the propose tag), for that place in the file.`
			: `${said} Walk me through it in the document, step by step (step tags), with the lines of code each step is about.`, h.block);
	}
	row.querySelector('.ed-more').addEventListener('click', () => more('more'));
	row.querySelector('.ed-show').addEventListener('click', () => more('show'));
	row.querySelector('.ed-walk').addEventListener('click', () => more('walk'));
	/** hintNow() - the Hint button and Alt+H: a coach turn the reader asked for, outside every budget. */
	function hintNow() {
		if (!app.doc) return;
		if (!codeShown()) app.showPane('code');
		if (!W.file) { strip.add({ id: 'coach', kind: 'notice', text: 'Open a file first: a hint is about a line of code.', ms: 5000, file: null }); return; }
		if (C.server.enabled === false || C.noSend.has(W.file)) { ask(`Give me one hint for line ${caret().line} of ${W.file}: one sentence that says what to look at, not the answer. Answer with one hint for that line.`); return; }
		request('asked');
	}
	row.querySelector('.ed-hintbtn').addEventListener('click', hintNow);

	// ------------------------------------------------------------------------------ a proposal: shown under the code, in the text only after Keep
	/** seeLine() - scroll the code so that line @n is in view, unless the reader is typing there. The caret stays where it is. */
	function seeLine(n) {
		const w = where(); if (!n || (w.typing && w.surface === 'editor')) return;
		const y = (n - 1) * LH + 4, h = body.clientHeight;
		if (y < body.scrollTop + LH || y + LH > body.scrollTop + h) body.scrollTop = Math.max(0, y - Math.max(LH, h - 2 * LH));
	}
	/** planNow() - what Keep would do to the text as it is now, or null when the lines the proposal replaces are no longer as they were. */
	function planNow(p) {
		const r = p.range;
		if (p.del?.length) { const plan = planProposal(W.text, { replace: `${r.start}-${r.start + p.del.length - 1}`, code: p.code }); return plan && plan.del.join('\n') === p.del.join('\n') ? plan : null; }
		return planProposal(W.text, { at: r ? String(r.start) : p.at, code: p.code });
	}
	/** anchorProp() - tie a proposal to the lines of the text on screen that it names. */
	function anchorProp(p) {
		if (p.anchored || p.file !== W.file) return;
		p.anchored = true;
		const plan = planProposal(W.text, p), lines = W.text.split('\n');
		if (!plan) { p.bad = true; return; }
		p.del = plan.del;
		if (plan.del.length || /^\d+$/.test(p.at)) p.range = { start: plan.start, end: Math.max(plan.start, plan.end), anchor: (lines[plan.start - 1] || '').trim() };
	}
	function drawProp() {
		const p = C.props.get(W.file), was = prop.hidden; cmarks.textContent = ''; prop.hidden = !p;
		if (was !== prop.hidden) fit();
		if (!p) return;
		anchorProp(p);
		const plan = p.bad ? null : planNow(p), n = p.code.replace(/\n$/, '').split('\n').length;
		prop.querySelector('.lab').textContent = p.label || `${n} line${n === 1 ? '' : 's'}`;
		const where = !plan ? (p.bad ? 'the lines it names are not in this file' : 'the lines it replaces have changed since: discard it, or ask again')
			: plan.del.length ? `in place of line${plan.end > plan.start ? `s ${plan.start}–${plan.end}` : ` ${plan.start}`}` : plan.to >= W.text.length ? 'at the end' : `before line ${plan.start}`;
		const w = prop.querySelector('.where'); w.textContent = `${where} of ${base(p.file)}${p.cut ? ' · incomplete: the answer was stopped' : ''} · not in your text until you press Keep`; w.title = w.textContent;
		w.classList.toggle('warn', !plan || p.cut);
		const pre = prop.querySelector('pre'), rows = plan ? plan.rows : p.code.replace(/\n$/, '').split('\n').map(l => ['+', l]);
		if (pre.shown !== p || pre.rows !== rows.length) {          // drawn once: the reader may have scrolled it
			pre.shown = p; pre.rows = rows.length; pre.textContent = '';
			for (const [sign, text] of rows) pre.appendChild(el('span', sign === '+' ? 'add' : sign === '-' ? 'del' : '', `${sign} ${text}`));
		}
		prop.querySelector('.ed-keep').disabled = !plan;
		if (p.see && plan && body.clientHeight) { p.see = false; requestAnimationFrame(() => seeLine(plan.start)); }
		if (plan) { const m = el('div', 'ed-pmark ' + (plan.del.length ? 'del' : 'ins')); m.style.top = (plan.start - 1) * LH + 4 + 'px'; if (plan.del.length) m.style.height = plan.del.length * LH + 'px'; cmarks.appendChild(m); }
	}
	/** keep() - the reader pressed Keep: one edit, which one Ctrl+Z takes back. Nothing is saved and nothing is run. */
	function keep() {
		const p = C.props.get(W.file), plan = p && !p.bad && planNow(p); if (!plan) return;
		C.props.delete(W.file);
		ta.focus({ preventScroll: true }); ta.setSelectionRange(plan.from, plan.to);
		if (!insert(plan.insert)) { ta.setRangeText(plan.insert, plan.from, plan.to, 'end'); ta.dispatchEvent(new Event('input', { bubbles: true })); }
		drawProp();
		const y = (plan.start - 1) * LH; if (y < body.scrollTop || y > body.scrollTop + body.clientHeight - 3 * LH) body.scrollTop = Math.max(0, y - body.clientHeight * 0.3);
		strip.add({ id: 'coach', kind: 'notice', text: 'Kept. It is not saved yet: Ctrl+S saves, Ctrl+Z takes it back.', ms: 6000 });
	}
	prop.querySelector('.ed-keep').addEventListener('click', keep);
	prop.querySelector('.ed-discard').addEventListener('click', () => { C.props.delete(W.file); drawProp(); });
	/** settled() - the pane was closed or empty and has just been shown: wait until it has loaded the file it opens by itself, so that ours comes after. */
	const settled = () => new Promise(res => { const t0 = Date.now(), go = () => (W.file || Date.now() - t0 > 1500 ? res() : setTimeout(go, 40)); setTimeout(go, 40); });
	/** bring() - show @file in the editor for an answer, unless the reader's hands are in the editor. A file that is not on disk yet (@fresh) becomes an empty unsaved buffer. */
	async function bring(file, fresh) {
		const idle = !app.sideOpen || !W.file;
		if (!codeShown()) quietly(() => app.showPane('code'));
		if (idle) await settled();
		if (file === W.file) return true;
		if (document.activeElement === ta || document.activeElement === q('.ed-open')) return false;
		if (fresh) { const r = await app.api(`/api/doc/${C.docId}/work/file?stat=1&path=${encodeURIComponent(file)}`).catch(() => null); if (r?.status === 404) { newBuffer(file); return true; } }
		return openFile(file, true);
	}
	/** propose() - a <propose> of an answer: @op {attrs: {file, at, replace, label}, content, truncated}. */
	async function propose(op) {
		const a = op.attrs || {}, file = a.file || W.file; if (!file) return;
		const p = { file, at: String(a.at || 'end'), replace: a.replace || '', label: a.label || '', code: String(op.content || ''), cut: !!op.truncated };
		C.props.set(file, p); p.see = true;          // its place is brought into view once, when the code is on screen
		if (await bring(file, p.at === 'new')) { strip.remove('prop-' + file); drawProp(); return; }
		// The reader is typing in another file: the proposal waits there, one click away.
		strip.add({ id: 'prop-' + file, kind: 'coach', file: null, text: `A proposal for ${file}${p.label ? `: ${p.label}` : ''}`, actions: [{ label: 'Show', title: 'Show the file and the proposal', run: () => openFile(file) }] });
	}
	/** open() - an <open> of an answer the reader asked for: the pane, the tab, the file and its lines. The keyboard stays where it is. */
	async function open(a) {
		const tab = ['code', 'term', 'sys'].includes(a.tab) ? a.tab : 'code', idle = !app.sideOpen || !W.file;
		if (!app.sideOpen || app.pane !== tab) app.showPane(tab);          // asked for: remembered for this document like a press of the button
		if (tab !== 'code' || !a.file) return;
		if (idle) await settled();
		const line = +a.line || 0, hands = document.activeElement === ta;          // under the reader's hands the file is offered, not changed
		if (line) await showLink({ file: a.file, start: line, end: Math.max(line, +a.end || line), why: 'opened for you', source: 'claude' }, [], hands);
		else await openFile(a.file, hands);
	}
	/** directHint() - a <hint> of an answer the reader asked for. */
	async function directHint(op) {
		const a = op.attrs || {}, file = a.file || W.file;
		if (file && (!app.sideOpen || !W.file)) await bring(file); else if (!codeShown()) quietly(() => app.showPane('code'));
		showHint({ id: op.id, file: file || '', line: +a.line || 0, level: +a.level || 1, block: a.block || op.block || '', text: plain(op.content), coach: false });
	}

	// ------------------------------------------------------------------------------ tier 1: coach turns
	/** unsaid() - a turn ended before it said anything: what had changed before it still counts as changed for the next one. */
	function unsaid(turn) {
		C.turn = null; C.P?.cancel(); busy(false);
		if (turn.snap && turn.file === W.file) { C.snap = turn.snap; C.snaps.set(turn.file, turn.snap); C.P?.lines(changeSince(C.snap.text, W.text).lines); }
	}
	function stopTurn() {
		if (!C.turn) return;
		unsaid(C.turn);
		if (C.docId) app.postJson(`/api/doc/${C.docId}/coach/stop`, {}).catch(() => {});
	}
	/** request() - one coach turn: what the reader is doing, a window of the text on screen around the caret, what changed since the last turn. */
	async function request(event) {
		const P = C.P, id = C.docId; if (!P || !id || !W.file) return;
		const t = now(), c = caret(), w = where(), file = W.file, turn = 'c' + Math.random().toString(36).slice(2, 10) + (++C.seq).toString(36);
		const ch = changeSince(C.snap.text, W.text);
		const hints = [...(C.hint ? [{ ...C.hint, outcome: C.hint.outcome || 'shown' }] : []), ...C.past].slice(0, 4).map(h => ({ ageMs: Math.max(0, t - h.t), line: h.range?.start || h.line, level: h.level, outcome: h.outcome, text: h.text }));
		const msg = {
			event, turn, attention: { surface: w.surface || w.side || 'doc', reading: app.view.focus?.id || '', idleMs: Math.max(0, Math.round(t - P.lastKey)) },
			file: { path: file, caret: c, unsaved: dirty(), language: W.lang, lines: W.text.split('\n').length }, code: codeWindow(W.text, c.line),
			change: { sinceMs: Math.max(0, t - C.snap.t), hunks: ch.hunks.slice(0, 12).map(h => ({ line: h.line, del: h.del.slice(0, 20), add: h.add.slice(0, 20) })) }, hints,
		};
		if (event === 'fail' && W.outTail) msg.terminal = { command: '', tail: W.outTail.split('\n').slice(-40).join('\n') };
		// The passage found for this caret line goes along; one found for another line does not (the server then looks it up itself).
		if (C.passage && C.passKey === file + '\n' + c.line && C.passText === W.text) msg.passage = { block: C.passage.block, how: C.passage.how || '' };
		if (event === 'asked') { C.held = null; P.asked(t); } else P.request(t, event);          // asked: the server ends a turn in flight itself
		if (event === 'fail') C.failAsked = true;
		const snap = C.snap; C.snap = { text: W.text, t }; C.snaps.set(file, C.snap);
		C.turn = { id: turn, event, t, file, ops: [], snap }; busy(true);
		let r = null; try { r = await app.api(`/api/doc/${id}/coach`, json('POST', msg)); } catch { /* the server is gone: the turn is given up below */ }
		if (r?.status === 200 || C.turn?.id !== turn) return;          // started: its events follow on the document's stream
		const j = r ? await r.json().catch(() => ({})) : {};
		C.turn = null; busy(false); C.snap = snap; C.snaps.set(file, snap);
		if (event === 'asked') P.cancel(); else P.refused();
		if (r?.status === 204 || j.reason === 'outside') C.noSend.add(file);          // a settings file, or a file outside the workspace: never sent unasked
		else if (r?.status === 403) { C.server = { ...C.server, enabled: false }; apply(); }
		else P.defer(t, (Number(j.wait) || 15) * 1000);
		if (event === 'asked') { if (r?.status === 403 || r?.status === 204) hintNow(); else strip.add({ id: 'coach', kind: 'notice', text: `No hint now: ${j.error || 'the coach is busy'}`, ms: 5000 }); }
	}
	function place(ops, turn) {
		for (const op of ops) {
			const a = op.attrs || {};
			if (op.tag === 'hint') showHint({ id: op.id, file: a.file || turn.file, line: +a.line || 0, level: +a.level || 1, block: a.block || '', text: plain(op.content), coach: true, event: turn.event });
			else if (op.tag === 'goto') {
				const t = now(), w = where();
				if (placeOf({ tag: 'goto', block: a.block }, { coach: true, side: oneBehind() ? null : w.side, scrollOk: t - C.docScrollAt >= C.cfg.followHoldMs }).place === 'reveal') { C.followed = a.block; C.followAt = t; app.guide.go(a.block, a.phrase); }
				else C.go = { block: a.block, phrase: a.phrase, t };
				drawPassage(); setTimeout(drawPassage, 100);
			}
			else if (op.tag === 'note') note(op, turn);
		}
	}
	/** note() - a note of a coach turn goes after its passage, but not at the passage the reader is reading: there it waits until the mark has moved on. */
	function note(op, turn) {
		const t = now(), after = op.attrs?.after; if (!app.view.block(after)) return;
		C.notes = C.notes.filter(x => t - x < 3600000); if (C.notes.length >= C.cfg.notesPerHour) return;
		if (placeOf({ tag: 'note', block: after }, { reading: reading() }).place === 'held') { C.heldNote = { op, turn, t }; return; }
		C.notes.push(t);
		const edit = { id: 'e' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4), t: Date.now(), turn: turn.id, tag: 'note', attrs: { after }, anchor: app.view.anchorFor(after), question: 'From the coach, while you were writing code', source: 'coach', content: op.content };
		if (!app.view.apply(edit, { quiet: true })) return;
		app.postJson(`/api/doc/${C.docId}/edits`, edit).catch(() => {}); app.refreshCounts?.();
	}
	/** reading() - the passage the reader's mark is on and its neighbours, while the reader is in the document; else nothing. */
	function reading() {
		if (where().side === 'side') return [];
		const i = app.view.blocks.findIndex(b => b.id === app.view.focus?.id);
		return i < 0 ? [] : [i - 1, i, i + 1].map(k => app.view.blocks[k]?.id).filter(Boolean);
	}
	function onCoach(ev) {
		const turn = C.turn; if (!turn || ev.turn !== turn.id) return;          // a turn that was stopped or replaced: whatever it says is not shown
		if (ev.type === 'op') { turn.ops.push(ev); return; }
		if (ev.type !== 'turn_end') return;
		C.turn = null; busy(false); setTimeout(loadLog, 150);
		if (!ev.ok) { C.turn = turn; unsaid(turn); if (turn.event === 'asked') strip.add({ id: 'coach', kind: 'notice', text: `No hint: ${ev.error || 'no answer'}`, ms: 5000 }); return; }
		const res = C.P.reply(now(), turn.ops.length ? 'hint' : 'none');
		C.last = { turn: turn.id, event: turn.event, res };
		if (res === 'show') place(turn.ops, turn);
		else if (res === 'hold') C.held = { ops: turn.ops, turn };
		else if (res === 'none' && turn.event === 'asked') strip.add({ id: 'coach', kind: 'notice', text: 'Nothing to add for this line.', ms: 5000 });
	}

	/** tick() - twice a second: what is due by time alone. */
	function tick() {
		if (!app.doc || !C.P) return;
		const t = now(), P = C.P;
		const g = app.gaze, frame = $('doc').getBoundingClientRect();          // gaze tells the halves apart only side by side, and only with a small error
		C.A.gaze(g && Date.now() - g.t < 1500 && $('stage').dataset.dock === 'right' && app.sideOpen ? gazeSide({ x: g.x, sigma: g.sigma }, frame.width) : null, t);
		const h = C.hint; if (h && t - h.at > C.cfg.hintMs) dropHint(h.outcome ? null : 'ignored');
		if (C.go && t - C.go.t > C.cfg.linkMs) { C.go = null; drawPassage(); }
		if (C.heldNote && (t - C.heldNote.t > 600000 || !reading().includes(C.heldNote.op.attrs.after))) { const n = C.heldNote; C.heldNote = null; if (t - n.t <= 600000) note(n.op, n.turn); }
		if (C.held) { const r = P.retry(t); if (r !== 'hold') { const held = C.held; C.held = null; if (r === 'show') place(held.ops, held.turn); } }
		if (C.pending.length) { const w = where(); if (!(w.typing && w.surface === 'editor')) for (const fn of C.pending.splice(0)) fn(); }
		if (C.turn && t - C.turn.t > C.cfg.replyTimeoutMs + 2000) stopTurn();
		if (backBtn.hidden === !!app.guide?.state.went) drawPassage();
		follow(); drawState();
		if (app.sideOpen && app.pane === 'sys' && Date.now() - C.logAt > 4000) loadLog();
		if (mode() === 'off' || C.server.enabled === false || C.turn || !app.sideOpen || !W.file || C.noSend.has(W.file) || document.hidden) return;
		const d = P.due(t); C.due = d;
		if (d.event) request(d.event);
	}
	setInterval(tick, 250);

	// ------------------------------------------------------------------------------ where the reader is working
	/** where() - where the reader is working now. The keyboard is where the page says it is: in the frame of the document, or in no field at all, it is the document's. */
	const where = () => { const a = document.activeElement; C.A.note('focus', !a || a === document.body || a === $('doc') ? 'doc' : surfaceOf(a), now()); return C.A.where(now()); };
	const surfaceOf = t => (!t?.closest ? 'doc' : t.closest('.ws-code') ? 'editor' : t.closest('.ws-term') ? 'term' : t.closest('#side') ? 'side' : t.closest('#ask-input') ? 'ask' : 'doc');
	function key(surface) {
		const t = now(); C.A.note('key', surface, t); C.P?.input(surface === 'side' ? 'pointer' : 'key:' + surface, t);
		if (surface === 'editor' && C.turn && C.turn.event !== 'asked' && C.turn.event !== 'fail') stopTurn();          // the reader types on: what the coach would say is about text that is gone
	}
	let moved = 0;
	const pointer = (surface, always) => { const t = now(); if (!always && t - moved < 250) return; moved = t; C.A.note('pointer', surface, t); C.P?.input('pointer', t); };
	document.addEventListener('keydown', e => { if (MODS.includes(e.key)) return; const s = surfaceOf(e.target); if (s !== 'term') key(s); }, true);          // the terminal reports its own keys (term())
	document.addEventListener('pointermove', e => pointer(e.target.closest?.('#side') ? 'side' : 'doc'), { capture: true, passive: true });
	document.addEventListener('pointerdown', e => pointer(e.target.closest?.('#side') ? 'side' : 'doc', true), { capture: true, passive: true });
	$('side').addEventListener('wheel', () => { const t = now(); C.A.note('scroll', 'side', t); C.P?.input('scroll', t); }, { passive: true });
	document.addEventListener('visibilitychange', () => { const k = document.hidden ? 'hidden' : 'visible'; C.A.note(k, null, now()); C.P?.input(k, now()); });
	document.addEventListener('selectionchange', () => { if (document.activeElement === ta) lookSoon(); });
	const wired = new WeakSet();
	/** wire() - the document's frame: its keys, its pointer and a scroll by its scrollbar are the reader in the document. */
	function wire() {
		const d = app.view.dom, w = app.view.win; if (!d || wired.has(d)) return; wired.add(d);
		d.addEventListener('keydown', e => { if (!MODS.includes(e.key)) key('doc'); }, true);
		d.addEventListener('pointermove', () => pointer('doc'), { capture: true, passive: true });
		d.addEventListener('pointerdown', () => { C.docDown = true; pointer('doc', true); }, { capture: true, passive: true });
		for (const type of ['pointerup', 'pointercancel']) d.addEventListener(type, () => { C.docDown = false; }, { capture: true, passive: true });
	}
	const byHand = () => { const t = now(); C.docScrollAt = t; C.A.note('scroll', 'doc', t); C.P?.input('scroll', t); };

	// ------------------------------------------------------------------------------ the Machine tab: what the coach did
	const logBox = el('div', 'sys-coach'); sysEl.insertBefore(logBox, sysEl.querySelector('.sys-plugins'));
	async function loadLog() {
		const id = C.docId; if (!id) return;
		C.logAt = Date.now();
		const r = await app.getJson(`/api/doc/${id}/coach/log?n=20`).catch(() => null); if (!r || id !== C.docId) return;
		const first = !C.loaded; C.loaded = true; C.log = r.turns || [];
		C.server = r.state || C.server; C.over = r.state?.policy || {};
		if (first) apply(); else { drawState(); drawLog(); }
	}
	function drawLog() {
		logBox.textContent = ''; if (!C.docId) return;
		const s = C.server;
		logBox.appendChild(el('div', 'sys-head', 'Coach'));
		logBox.appendChild(el('div', 'sys-coach-state', s.enabled === false ? 'off in config.json (coach.enabled)' : `${mode()} · ${s.usedThisHour ?? 0} of ${s.maxPerHour ?? '?'} turns used this hour · model ${s.model || 'default'}`));
		if (!C.log.length) { logBox.appendChild(el('div', 'sys-coach-none', 'No coach turn for this document yet.')); return; }
		for (const t of [...C.log].reverse()) {
			const r = el('div', 'sys-turn');
			r.appendChild(el('span', 'k', `${clock(t.t)} ${t.event || ''}`));
			const said = t.ok === false ? `stopped (${t.error || 'no answer'})` : t.none || !(t.kept || []).length ? 'nothing' : plain(t.reply || '').slice(0, 160);
			const v = el('span', 'v', `${t.file ? `${base(t.file)}${t.line ? ':' + t.line : ''}  ` : ''}${said}`); v.title = said; r.appendChild(v);
			r.appendChild(el('span', 'o', t.outcome || ''));
			logBox.appendChild(r);
		}
	}

	let api = null;
	app.coach = {
		C, now, tick, hint: hintNow, where,
		/** reset() - forget this document's coach history (tests): as if the document had just been opened. */
		reset() { api.doc(app.doc); api.file(); },
		get P() { return C.P; }, get A() { return C.A; },
		/** advance() - move the coach's clock forward (tests): waits, gaps and budgets pass without waiting for them. */
		advance(ms) { C.skew += ms; tick(); },
	};

	return api = {
		// ---- called by workspace.js
		/** doc() - another document: nothing of the last one stays, and the server says what the coach may do. */
		doc(d) {
			if (C.turn && C.docId) app.postJson(`/api/doc/${C.docId}/coach/stop`, {}).catch(() => {});
			clearTimeout(C.passTimer);
			Object.assign(C, { docId: d.id, P: new CoachPolicy(C.cfg), A: new Attention({ typingMs: C.cfg.typingMs, awayMs: C.cfg.awayMs }), turn: null, held: null, hint: null, past: [], passage: null, passKey: null, followed: null, followAt: -1e12, docScrollAt: -1e12, go: null, heldNote: null, pending: [], notes: [], log: [], loaded: false, failAsked: false, last: null, due: null, snap: { text: '', t: now() } });
			C.props.clear(); C.snaps.clear(); C.noSend.clear(); busy(false); app.view.markBlock('at', null);
			drawHint(); drawProp(); drawPassage(); drawState(); drawLog(); wire(); loadLog();
		},
		/** file() - the editor shows another file (or the same one, loaded again). */
		file() {
			C.snap = C.snaps.get(W.file) || { text: W.text, t: now() }; C.snaps.set(W.file, C.snap);
			C.P?.lines(changeSince(C.snap.text, W.text).lines);
			C.passage = null; C.passKey = null; drawPassage();
			if (C.props.has(W.file)) strip.remove('prop-' + W.file);
			anchorHint(); drawHint(); drawProp(); lookSoon(0);
		},
		/** input() - the text changed under the reader's hands. @before: the text before. */
		input(before) {
			C.P?.lines(changeSince(C.snap.text, W.text).lines);
			const h = C.hint, p = C.props.get(W.file);
			if (h?.range && h.file === W.file) { moveMark(before, h.range); if (W.text.split('\n')[h.range.start - 1] !== h.lineText) dropHint(now() - h.t <= C.cfg.acceptMs ? 'accepted' : 'ignored'); }
			if (p?.range) moveMark(before, p.range);
			lookSoon();
		},
		/** paint() - the editor drew its text again: the dot and the proposal's mark are put back at their lines. */
		paint() { if (C.hint) drawHint(); if (C.props.has(W.file)) drawProp(); },
		saved() { C.P?.input('save', now()); },
		/** term() - the terminal: a key, Enter (a command starts), or output that reads like a failure. */
		term(kind) {
			const t = now();
			if (kind === 'fail') { if (!C.failAsked) C.P?.input('fail', t); return; }          // output: each piece of it starts the wait for quiet again
			C.A.note('key', 'term', t); C.P?.input('key:term', t);
			if (kind === 'enter') { C.failAsked = false; C.P?.input('ok', t); }                 // a new command: a failure before it is history
		},
		// ---- the hooks of an extension (app.js)
		ext: {
			onEvent(ev) { if (ev.kind === 'coach') onCoach(ev); },
			onOp(op) {
				if (op.tag === 'open') open(op.attrs || {});
				else if (op.tag === 'propose') whenIdle(() => propose(op));
				else if (op.tag === 'hint') whenIdle(() => directHint(op));
				else if (op.tag === 'goto') { C.followed = op.attrs?.block; C.followAt = now(); setTimeout(drawPassage, 100); }
			},
			/** onStep() - a step of a walk names lines of code: they are marked in the editor if the Code tab is in front and the reader's hands are not in it. */
			onStep(s, o = {}) {
				if (!s?.file) return;
				if (o.show) app.showPane('code'); else if (!codeShown() || document.activeElement === ta) return;
				showLink({ file: s.file, start: +s.start || 1, end: Math.max(+s.start || 1, +s.end || 0), why: `step ${o.n}${s.title ? ': ' + s.title : ''}`, source: 'claude' }, [], !o.show);
			},
			onAsk(off, send) { if (!send) return; C.P?.input('ask', now()); if (C.turn) unsaid(C.turn); drawState(); },          // the server ends a coach turn when a question comes
			onTurnEnd() { C.P?.input('answered', now()); },
			onManualScroll: byHand,
			onScroll() { if (C.docDown) byHand(); },          // the scrollbar, dragged
			onFocus() { if (C.heldNote) tick(); },
			onEscape(e) { if (C.hint && e.target.closest?.('.ed-strip')) { dropHint('dismissed'); return true; } return false; },
			onSettings() { apply(); },
			onLayout() { if (codeShown()) lookSoon(300); },
		},
	};
}
