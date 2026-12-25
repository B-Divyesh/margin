/**
 * app.js - the reader: opens documents, sends questions, applies the streamed edits.
 *
 *   reader ── POST /api/doc/:id/ask {question, focus, nearby, ...} ──▶ server ──▶ claude
 *   reader ◀── SSE /api/doc/:id/events  {kind:'claude', type:start|delta|end|turn_end} ──
 *
 * Each op that arrives is rendered into the document while it streams (doc.js), stored when it
 * completes, and read aloud if audio is on.
 */
import { DocView } from '/doc.js';
import { mountScene, SCENE_STYLE } from '/scene.js';
import { Pointer, POINTER_STYLE } from '/draw.js';
import { initWalk } from '/walk.js';
import { initVersions, VERSION_STYLE } from '/versions.js';
import { Voice } from '/voice.js';
import { normalize as normFilter, nextChange } from '/lib/timefilter.js';
import { Keys, readline, isTextField } from '/keys.js';
import { Palette, Picker, pathMode, tilde, elide, ago } from '/palette.js';
import { rank } from '/lib/fuzzy.js';

const $ = id => document.getElementById(id);
const api = (path, init) => fetch(path, { credentials: 'same-origin', ...init });
const getJson = async (path, init) => { const r = await api(path, init); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`); return j; };
const postJson = (path, body, method = 'POST') => getJson(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const rid = p => p + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const store = { get: (k, d) => { try { return JSON.parse(localStorage.getItem('margin.' + k)) ?? d; } catch { return d; } }, set: (k, v) => localStorage.setItem('margin.' + k, JSON.stringify(v)) };

const app = {
	doc: null, turns: new Map(), status: null, es: null, extensions: [],
	settings: { model: '', effort: 'low', eyeScroll: 'on', gazeDot: false, ...store.get('settings', {}) },
	gaze: null,                 // set by the gaze extension: latest {x, y, t, sigma, inDoc}
};
window.__margin = app;        // inspection and tests

/** calm() - the reader asked the system for less motion: a scripted scroll jumps instead of gliding. */
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const glide = () => (calm() ? 'instant' : 'smooth');
/** focusDoc() - give the keyboard to the document, where the single keys work; with none open, to the path box. */
function focusDoc() {
	if (!app.doc) $('open-path').focus();
	else if ($('doc').offsetParent) view.win.focus();
	else document.activeElement?.blur?.();          // the Workspace is in front of the document (one-at-a-time layout): the page takes the keys
}

// ---------------------------------------------------------------------------------- ui bits

let toastTimer = 0;
/**
 * toast() - a short message at the top of the window.
 * @action: {label, run}: a button after the text; the toast then takes clicks until it goes.
 */
export function toast(text, ms = 3200, action = null) {
	const t = $('toast'); t.textContent = text;
	// Under the rows at the top of the window, whatever they are: the bar, and the strip that names the hidden part when
	// one part shows at a time. At a fixed height the message lay over the strip's lower edge.
	t.style.top = `${Math.round(Math.max(...['bar', 'one-strip'].map(id => $(id).getBoundingClientRect().bottom))) + 12}px`;
	if (action) { const b = document.createElement('button'); b.type = 'button'; b.textContent = action.label; b.addEventListener('click', () => { t.classList.remove('on', 'act'); action.run(); }); t.append(' ', b); }
	t.classList.toggle('act', !!action); t.classList.add('on');
	clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on', 'act'), ms);
}
let statusTimer = 0;
export function status(text, cls = '', ms = 0) {
	const s = $('ask-status'); clearTimeout(statusTimer);
	s.hidden = !text; s.textContent = s.title = text || ''; s.className = cls;      // the row may cut a long text short; the tooltip has all of it
	if (text && (ms || cls === 'bad')) statusTimer = setTimeout(() => status(''), ms || 6000);
}

const voice = new Voice(api, { status, toast });
const view = new DocView($('doc'), {
	extraStyle: SCENE_STYLE + POINTER_STYLE + VERSION_STYLE,
	onFocus: (b, source) => { updateChip(); notePlace(); for (const x of app.extensions) x.onFocus?.(b, source); },
	onSelection: () => updateChip(),
	onScroll: () => { scheduleChip(); notePlace(); for (const x of app.extensions) x.onScroll?.(); },
	onManualScroll: () => { readerMoved(); for (const x of app.extensions) x.onManualScroll?.(); },
	onPointerMove: () => scheduleChip(),
	onKey: e => onKey(e),
	onRemove: id => removeEdit(id),
	// An Expand block opened for the first time: it stays open, and the reader model learns what this reader wanted.
	onExpand: (edit, o = {}) => {
		if (!app.doc) return;
		if (!o.unsaved) fetch(`/api/doc/${app.doc.id}/edits/${encodeURIComponent(edit.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ opened: true }) }).catch(() => {});
		postJson(`/api/doc/${app.doc.id}/reader`, { event: 'expand', title: edit.attrs?.title || '', section: view.context(edit.anchor?.block)?.position || '' }).catch(() => {});
	},
	onMenu: m => { const r = $('doc').getBoundingClientRect(); versions.menu({ ...m, x: m.x + r.left, y: m.y + r.top }); },
	onPress: () => versions.shut(),
	onCompare: id => versions.open(id),
	onEdits: () => versions.refresh(),
	onRun: cmd => { const handled = app.extensions.some(x => x.onRun?.(cmd)); if (!handled) { navigator.clipboard?.writeText(cmd); toast('Copied. Open the Workspace terminal to run it.'); } },
	onOpen: rel => openDoc(app.doc.dir + '/' + rel),
	mountScene: (host, content, edit) => { const p = mountScene(host, content, { id: edit.id, speak: text => voice.speak({ text }), autoplay: !!edit.live }); return !!p; },
	onReady: () => {},
});
const pointer = new Pointer(view, { speak: text => voice.speak({ text }), avoid: () => gazeAvoid() });
const versions = app.versions = initVersions(app);      // the menu of a passage, and its versions side by side
const guide = app.guide = initWalk(app);          // the row above the ask line: a walk in steps, the way back after a goto
Object.assign(app, { view, voice, pointer, guide, api, getJson, postJson, toast, status, store, ask, calm, focusDoc, refreshFocus: () => scheduleChip(), talking: () => talk.recording });

function gazeAvoid() {
	const g = app.gaze; if (!g || Date.now() - g.t > 1500 || !g.inDoc) return [];
	const w = view.win.innerWidth; return [{ x: 0, y: g.y - 70, w, h: 140, weight: 3 }];
}

// ---------------------------------------------------------------------------------- focus chip

let chipTimer = 0;
const scheduleChip = () => { if (!chipTimer) chipTimer = setTimeout(() => { chipTimer = 0; updateChip(); }, 250); };
let marking = null;          // {id, until}: a passage a key marked, while the scroll that brings it into view is under way
function updateChip() {
	if (!app.doc) return;
	let f = view.pickFocus(app.gaze);
	// pickFocus() takes a marked passage only once it is on screen; until then the reading line must not take the mark back.
	if (marking && performance.now() < marking.until && view.byId.has(marking.id) && f?.source !== 'selection') f = { block: view.byId.get(marking.id), source: 'click' }; else marking = null;
	const chip = $('focus-chip');
	if (!f) { chip.textContent = ''; return; }
	if (f.source !== 'click' && f.source !== 'selection') view.setFocus(f.block.id, f.source === 'gaze' ? 'gaze' : 'auto');
	const sel = view.win.getSelection(); const st = sel && !sel.isCollapsed ? sel.toString().replace(/\s+/g, ' ').trim() : '';
	// A dd's text is its term, ': ' and its words (doc.js; the id comes from it): a term ending in ':' would read "Date:: …".
	const said = st || (f.block.tag === 'dd' ? f.block.text.replace(':: ', ': ') : f.block.text);
	chip.textContent = '“' + said.slice(0, 44).trim() + (said.length > 44 ? '…' : '') + '”';
	chip.title = `Your question will be about this ${f.block.tag === 'code' ? 'code block' : 'passage'} (chosen by ${f.source}). Click a paragraph or select text to change it.`;
}

// ---------------------------------------------------------------------------------- place kept

/**
 * The place is one passage and where it stands: {id, line, rel} says that the point @rel of the
 * way down block @id is at fraction @line of the window height. A passage the reader marked
 * (click, selection, j or k) is taken while its start is on screen; otherwise the passage on
 * the reading line. The place is stored per document and put back when the document is opened
 * again, and when the frame changes size (a tile change, the Workspace opening): the text
 * reflows, the passage stays where the eyes are.
 */
const READ_AT = 0.38;                     // the reading line, as a fraction of the height (doc.js uses the same)
const place = { at: null, w: 0, h: 0, timer: 0 };
function findPlace() {
	const w = view.win, h = w?.innerHeight; if (!app.doc || !h) return null;
	const f = view.focus && ['click', 'selection', 'key'].includes(view.focus.source) ? view.rectOf(view.focus.id) : null;
	if (f?.height && f.top >= 0 && f.top < h) return { id: view.focus.id, line: f.top / h, rel: 0 };
	const b = view.blockAtY(h * READ_AT), r = b && view.rectOf(b.id);
	return r?.height ? { id: b.id, line: READ_AT, rel: (h * READ_AT - r.top) / r.height } : null;
}
function savePlace() {
	if (!app.doc || !place.at) return;
	const w = view.win, max = view.dom.documentElement.scrollHeight - w.innerHeight;
	store.set('pos.' + app.doc.id, { ...place.at, y: max > 0 ? +(w.scrollY / max).toFixed(4) : 0 });
}
/**
 * notePlace() - the reader moved (a scroll, a new mark): take the place again, and store it
 * within half a second. A scroll that comes with a change of the frame's size is not the
 * reader's: the text reflowed, and the observer below puts the old place back.
 */
function notePlace() {
	const w = view.win; if (!app.doc || !w) return;
	if (w.innerWidth !== place.w || w.innerHeight !== place.h) return;
	place.at = findPlace();
	if (!place.timer) place.timer = setTimeout(() => { place.timer = 0; savePlace(); }, 500);
}
/** takePlace() - take the place as it is now, for the size the frame has now. */
function takePlace() { const w = view.win; place.w = w.innerWidth; place.h = w.innerHeight; place.at = findPlace(); }
/**
 * readerMoved() - the reader moved by a key or the wheel. If the frame has changed size and the
 * observer below has not run yet (a page key right after the Workspace opened), the old place
 * is void: the place is where the reader went.
 */
function readerMoved() { const w = view.win; if (app.doc && w && (w.innerWidth !== place.w || w.innerHeight !== place.h)) takePlace(); }
/**
 * putPlace() - scroll so that the place @p is where it was.
 * @exact: the frame has the width it had, so no passage changed its height. Otherwise a reading
 *         line that fell in the gap beside a passage is put on the passage's nearer edge: a point
 *         outside the passage would move with the passage's height.
 * Return: false if its passage is gone.
 */
function putPlace(p, exact = false) {
	const r = p && view.rectOf(p.id); if (!r?.height) return false;
	const rel = exact ? p.rel : Math.min(1, Math.max(0, p.rel));
	const dy = r.top + rel * r.height - p.line * view.win.innerHeight;
	if (Math.abs(dy) >= 1) view.win.scrollBy({ top: dy, behavior: 'instant' });
	return true;
}
function restorePlace() {
	const p = store.get('pos.' + app.doc.id, null); if (!p) return;
	const w = view.win;
	if (!putPlace(p, true) && p.y) w.scrollTo({ top: p.y * (view.dom.documentElement.scrollHeight - w.innerHeight), behavior: 'instant' });      // the passage was rewritten: about as far down
}
new ResizeObserver(() => {
	if (!app.doc || !$('doc').offsetParent) return;
	const w = view.win;
	view.measureHang();                                                     // before the place is put: it can change the width of Claude's boxes
	if (!place.at) { takePlace(); return; }
	const sameWidth = place.w === w.innerWidth;                             // only the height changed: no passage changed its height
	place.w = w.innerWidth; place.h = w.innerHeight;
	putPlace(place.at, sameWidth);
}).observe($('doc'));
addEventListener('pagehide', savePlace);

/**
 * followScheme() - the shell takes the brightness of the page it frames: a light document in
 * the dark scheme gets a light bar, not a dark slab on white paper. The frame itself keeps
 * following the system, so a document with a dark form of its own still shows it.
 */
const ink = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
const rgba = c => { ink.clearRect(0, 0, 1, 1); ink.fillStyle = c; ink.fillRect(0, 0, 1, 1); return ink.getImageData(0, 0, 1, 1).data; };      // any CSS colour, as bytes
const lum = c => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
function followScheme() {
	const root = document.documentElement.style;
	if (!app.doc) { root.colorScheme = ''; return; }
	const d = view.dom, cs = e => view.win.getComputedStyle(e);
	const bg = [cs(d.body).backgroundColor, cs(d.documentElement).backgroundColor].map(rgba).find(c => c[3] > 127);
	// No background of its own: the page is on the browser's canvas, which is light unless the page's text is light.
	root.colorScheme = (bg ? lum(bg) > 0.4 : lum(rgba(cs(d.body).color)) < 0.6) ? 'light' : 'dark';
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => setTimeout(followScheme, 50));

// ---------------------------------------------------------------------------------- asking

/**
 * ask() - send a question about the current focus.
 * @question: text.  @o: {spoken, deep, focus, origin, own} - focus overrides pickFocus(); own: false when
 *            the page wrote the question rather than the reader (it then never backs what Claude records
 *            about the reader).
 */
export /**
 * askExtras() - what extensions add to a question, and the chips in the ask line that say so.
 * @send: false only redraws the chips (nothing is being sent).
 *
 * An extension's onAsk(off, send) returns keys that are merged into the ask body, and may add
 *   extra: [{name, text}]                    text Claude is told with the question; one chip per name
 *   chips: [{key, label, title, on, set}]    attachments of its own. With `set(on)` the chip is a switch the
 *          extension keeps. Without it the x leaves the attachment out of the next question only: the
 *          extension finds its key in @off (a Set) and leaves that part out of what it returns.
 */
function askExtras(send = true) {
	const out = {}, extra = [], chips = [];
	for (const x of app.extensions) { let r; try { r = x.onAsk?.(askOff, send); } catch (e) { console.warn('plugin onAsk failed', e); } if (!r) continue; if (Array.isArray(r.extra)) extra.push(...r.extra); if (Array.isArray(r.chips)) chips.push(...r.chips); delete r.extra; delete r.chips; Object.assign(out, r); }
	for (const e of extra) chips.push({ key: 'extra:' + e.name, label: String(e.name), title: String(e.text || '').slice(0, 400) });
	// Connectors (Settings): a switch per document. On, a separate session looks in the services connected to the Claude account first.
	if (app.server?.agent?.connectors && app.doc) {
		const key = 'connectors.' + app.doc.id, on = !!store.get(key, false);
		chips.push({ key: 'connectors', label: 'Connectors', title: 'mail, calendars and documents connected to your Claude account, searched by a separate session; sending or deleting asks you first', on, set: v => store.set(key, !!v) });
		if (on) out.connectors = true;
	}
	const sent = extra.filter(e => !askOff.has('extra:' + e.name));
	if (sent.length) out.extra = sent;
	if (send) askOff.clear();                 // an x counts for one question
	drawExtras(chips);
	return out;
}
const askOff = new Set();                     // keys of the attachments left out of the next question
let extrasSig = '', extrasTimer = 0;
function drawExtras(chips) {
	let box = $('ask-extras');
	if (!box) { box = document.createElement('span'); box.id = 'ask-extras'; $('focus-chip').after(box); }
	const isOn = c => c.on ?? !askOff.has(c.key);
	const sig = JSON.stringify(chips.map(c => [c.key, c.label, c.title, isOn(c)]));
	if (sig === extrasSig) return;
	extrasSig = sig; box.textContent = '';
	for (const c of chips) {
		const on = isOn(c), chip = document.createElement('span'), lab = document.createElement('button');
		const flip = v => { if (c.set) c.set(v); else if (v) askOff.delete(c.key); else askOff.add(c.key); askExtras(false); };
		chip.className = 'ask-x' + (on ? '' : ' off'); chip.dataset.key = c.key;
		lab.type = 'button'; lab.className = 'lab'; lab.textContent = (on ? '+ ' : '') + c.label;
		lab.title = on ? `Goes to Claude with your question: ${c.title || c.label}` : `Not sent. Click to send ${c.title || c.label} with your question.`;
		lab.addEventListener('click', () => { if (!on) flip(true); });
		chip.appendChild(lab);
		if (on) { const x = document.createElement('button'); x.type = 'button'; x.className = 'x'; x.textContent = '×'; x.title = c.set ? `Stop sending ${c.label}` : `Leave ${c.label} out of the next question`; x.setAttribute('aria-label', x.title); x.addEventListener('click', () => flip(false)); chip.appendChild(x); }
		box.appendChild(chip);
	}
}
// Extensions call this when what they would send has changed (another file, a scroll, a terminal opened).
app.refreshExtras = () => { clearTimeout(extrasTimer); extrasTimer = setTimeout(() => { if (app.doc) askExtras(false); }, 120); };
async function ask(question, o = {}) {
	question = String(question || '').trim();
	if (!question || !app.doc) return;
	const f = o.focus || view.pickFocus(app.gaze);
	if (!f) { status('Nothing to ask about yet.', 'bad'); return; }
	const ctx = view.context(f.block.id);
	const sel = view.win.getSelection();
	const turn = rid('t');
	const running = [...app.turns.values()].some(t => !t.result && !t.origin && !t.stopping);          // a stopped turn takes no more questions: this one starts its own
	app.turns.set(turn, { question, focusId: f.block.id, ops: new Map(), made: [], t0: performance.now(), spoken: !!o.spoken, origin: o.origin || '' });
	if (!running) { pointer.stop(); voice.stopSpeaking(); }
	status(o.spoken ? `“${question.slice(0, 80)}”` : running && o.deep ? 'Deeper: after the answer being written …' : running ? 'adding to the answer …' : 'asking …');
	$('ask-stop').hidden = false; $('ask-send').disabled = true;
	const slim = b => ({ id: b.id, tag: b.tag, text: b.said || b.text });
	try {
		const r = await postJson(`/api/doc/${app.doc.id}/ask`, {
			turn, question, spoken: !!o.spoken, own: o.own !== false && !o.origin,
			focus: { block: ctx.block, source: f.source, confidence: f.confidence, line: f.line || '', alternatives: (f.alternatives || []).map(slim) },
			selection: sel && !sel.isCollapsed ? sel.toString().slice(0, 1500) : '',
			nearby: ctx.nearby, position: ctx.position, edits: ctx.edits,
			model: app.settings.model, effort: app.settings.effort, deep: !!o.deep,          // Deeper: the server picks the stronger model for this turn
			...askExtras(),          // e.g. what the workspace shows
		});
		// Asked while an answer was being written: the question went into that answer (steering). Its edits arrive with that turn.
		if (r?.steered && r.turn !== turn) {
			const mine = app.turns.get(turn), into = app.turns.get(r.turn);
			app.turns.delete(turn);
			if (into) { into.question += ' · ' + question; into.steered = (into.steered || 0) + 1; if (mine?.spoken) into.spoken = true; }
			if (r.deeper === false) status('Added to the answer being written, at its depth: ask Deeper again once it ends.', '', 8000);
		}
	} catch (err) { endTurn(turn, { ok: false, error: String(err.message) }); }
	app.refreshExtras();
}

/**
 * The tags that act on the Workspace or guide the reader through the document. They are not edits:
 * nothing of them is written into the document or stored with it.
 *
 *   open, propose, hint   handed to the extensions (hook onOp; coach.js acts on them)
 *   goto, step            the guide row above the ask line (walk.js)
 *   none                  nothing is drawn; the turn's status says so
 */
const WORK_TAGS = ['open', 'propose', 'hint', 'goto', 'step', 'none'];
function workOp(ev, turn) {
	const a = ev.attrs || {}, block = view.block(a.block) ? a.block : turn.focusId;
	if (ev.tag === 'none') { turn.none = a.why || ''; return; }
	if (ev.tag === 'goto') { if (!guide.go(block, a.phrase)) return; }
	else if (ev.tag === 'step') { if (!guide.step({ block, phrase: a.phrase || '', file: a.file || '', start: +a.start || 0, end: +a.end || +a.start || 0, title: a.title || '', text: ev.content.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() }, ev.turn)) return; }
	turn.acted = (turn.acted || 0) + 1;
	for (const x of app.extensions) x.onOp?.({ tag: ev.tag, attrs: { ...a, block }, content: ev.content, truncated: !!ev.truncated, turn: ev.turn, id: ev.id, block });
}

const TOOL_TEXT = { mcp__margin__search_doc: 'searching the document', mcp__margin__read_block: 'reading a passage', mcp__margin__outline: 'reading the outline', mcp__margin__code_links: 'finding the code', mcp__margin__reader_profile: 'noting what you know', Task: 'asking a helper agent', Skill: 'loading a skill' };
const STATUS_TEXT = {
	looking: ev => (TOOL_TEXT[ev.tool] || `looking at ${ev.detail ? String(ev.detail).split('/').pop() : 'the document'}`) + ' …',
	writing: () => 'writing …', thinking: () => 'thinking …', connected: () => 'asking …',
	connectors: () => 'looking in your connected services …',
	retrying: ev => `retrying${ev.attempt ? ' (' + ev.attempt + ')' : ''} …`,
	limit: () => 'Claude usage limit reached',
};
function onClaude(ev) {
	const turn = app.turns.get(ev.turn); if (!turn) return;
	if (ev.type === 'status') { status(STATUS_TEXT[ev.text]?.(ev) ?? 'asking …', ev.text === 'limit' ? 'bad' : ''); return; }
	if (ev.type === 'steered') { status('added to the answer being written …'); return; }
	if (ev.type === 'context') { app.context = ev.context; drawUsage(); return; }
	// No connector is switched on for this document: the toast leads to the tab where they are chosen.
	if (ev.type === 'connectors') { turn.connectors = ev; if (ev.error) toast('Connectors: ' + ev.error, ev.choose ? 9000 : 5000, ev.choose && app.openConnections ? { label: 'Choose connectors', run: app.openConnections } : null); return; }
	if (turn.origin) { for (const x of app.extensions) x.onTurn?.(ev, turn); return; }          // asked from a pane (o.origin): the pane shows the answer, the document is not written to
	// A path outside the workspace: the server left the op out and says so. Nothing of it reaches the page.
	if (ev.type === 'dropped') { turn.dropped = (turn.dropped || 0) + 1; return; }
	if (WORK_TAGS.includes(ev.tag)) { if (ev.type === 'end') workOp(ev, turn); return; }
	if (ev.type === 'start') {
		const want = ev.attrs.after || ev.attrs.block;
		const anchorId = view.block(want) ? want : turn.focusId;
		const edit = { id: rid('e'), t: Date.now(), turn: ev.turn, tag: ev.tag, attrs: ev.attrs, anchor: view.anchorFor(anchorId), question: turn.question, source: turn.spoken ? 'spoken' : 'typed', live: true };
		const handle = ['point', 'codelink'].includes(ev.tag) ? null : view.begin(edit);
		turn.ops.set(ev.id, { edit, handle, content: '' });
		if (handle?.el && !turn.revealed) { turn.revealed = true; view.reveal(handle.el); }
		return;
	}
	const op = turn.ops.get(ev.id); if (!op) return;
	if (ev.type === 'delta') { op.content += ev.text; op.handle?.update(op.content); return; }
	if (ev.type === 'end') {
		const { edit } = op;
		if (edit.tag === 'point') { pointer.add({ block: edit.anchor.block, phrase: edit.attrs.phrase, caption: ev.content.replace(/<[^>]+>/g, '').trim() }); return; }
		if (edit.tag === 'codelink') { for (const x of app.extensions) x.onCodeLink?.({ block: edit.anchor.block, file: edit.attrs.file, start: +edit.attrs.start || 1, end: +edit.attrs.end || +edit.attrs.start || 1, why: ev.content.trim() }); return; }
		const done = op.handle?.commit(ev.content);
		if (!done) return;
		view.reveal(done.id);                                 // the finished edit may have grown past the bottom of the view
		turn.made.push(done.id);
		const { live, ...stored } = done;
		postJson(`/api/doc/${app.doc.id}/edits`, stored).catch(err => toast('Could not save the edit: ' + err.message));
		if (done.tag === 'note' || done.tag === 'rewrite' || done.tag === 'ask') voice.speak({ html: done.content });
		else if (done.tag === 'gloss') voice.speak({ text: `${done.attrs.phrase}: ${done.content}` });
		refreshCounts();
	}
}

function endTurn(id, r) {
	const turn = app.turns.get(id); if (!turn) return;
	for (const op of turn.ops.values()) if (op.handle && !turn.made.includes(op.edit.id) && !view.edits.get(op.edit.id)?.edit.content) op.handle.cancel();
	if (r.ok && !turn.origin && !turn.made.length && r.stray && ![...turn.ops.values()].length && !turn.acted && !turn.dropped && turn.none == null) {      // Claude ignored the format: show its text as a note
		const edit = { id: rid('e'), t: Date.now(), turn: id, tag: 'note', attrs: {}, anchor: view.anchorFor(turn.focusId), question: turn.question, content: r.stray };
		if (view.apply(edit)) { turn.made.push(edit.id); postJson(`/api/doc/${app.doc.id}/edits`, edit).catch(() => {}); voice.speak({ html: r.stray }); }
	}
	turn.result = r; turn.ms = performance.now() - turn.t0;
	// Another answer may still be written (a question asked right after Stop): its Stop button stays.
	const busy = [...app.turns.values()].some(t => !t.result && !t.origin);
	$('ask-stop').hidden = !busy; $('ask-send').disabled = busy;
	if (!busy && confirms.length) { confirms.length = 0; drawConfirm(); }          // no turn is left to wait for an answer (the server withdraws them too)
	if (r.usage) { app.usage = r.usage; drawUsage(); }
	app.turnsDone = (app.turnsDone || 0) + 1;
	if (!r.ok) status(r.error === 'stopped' ? 'stopped' : /^Claude /.test(r.error || '') ? r.error : `Claude: ${r.error || 'no answer'}`, 'bad');
	else if (turn.dropped && !turn.made.length && !turn.acted) status(`Left out: ${turn.dropped === 1 ? 'a file' : turn.dropped + ' files'} outside the workspace.`, 'bad');
	else if (turn.none != null && !turn.made.length && !turn.acted) status(`Nothing to add${turn.none ? ': ' + turn.none : '.'}`, '', 8000);
	else if (!turn.made.length && !turn.acted && !pointer.busy && !turn.origin) status('No edit was made. Try asking more specifically.', 'bad');
	else { status(''); if (turn.made.length) view.flash(turn.made[0]); }
	refreshCounts();
	app.lastTurn = id;
	for (const x of app.extensions) x.onTurnEnd?.(turn);
}

// Edits removed since the page was loaded, newest last. The store keeps every removed record, so
// bringing one back is one request; nothing is lost when the eight seconds of the toast are over.
const removed = [];

/**
 * removeEdit() - take an edit out of the document and offer to undo it.
 * @editId: the edit; left out, the edit under the focus marker.
 *
 * An edit that is still being written is not removed: Esc stops its answer.
 *
 * Return: true if an edit was removed.
 */
async function removeEdit(editId = view.editAtFocus()) {
	const doc = app.doc?.id;
	if (doc && view.edits.get(editId)?.writing) { toast('This edit is still being written. Esc stops it.'); return false; }
	const edit = doc && view.remove(editId);
	if (!edit) return false;
	removed.push({ doc, edit });
	refreshCounts();
	toast('Edit removed.', 8000, { label: 'Undo (u)', run: undoRemove });
	try { await postJson(`/api/doc/${doc}/edits/${edit.id}`, { removed: true }, 'PATCH'); }
	catch (err) {
		// The store still holds it, so it would be back after a reload: put it back now and say so.
		removed.splice(removed.findIndex(r => r.edit === edit), 1);
		if (app.doc?.id === doc) { view.apply(edit, { quiet: true, restored: true }); refreshCounts(); }
		toast('Could not remove: ' + err.message, 5000);
		return false;
	}
	return true;
}

/**
 * undoRemove() - bring back the edit removed last, with its original time and in its original place.
 * Called again, it brings back the one removed before that.
 *
 * Return: true if an edit was brought back.
 */
async function undoRemove() {
	const doc = app.doc?.id;
	const i = removed.findLastIndex(r => r.doc === doc);                     // a removal in another document is out of reach from here
	if (i < 0) { toast('No removed edit to bring back.'); return false; }
	const [last] = removed.splice(i, 1);
	let edit;
	try { edit = (await postJson(`/api/doc/${doc}/edits/${last.edit.id}`, { removed: false }, 'PATCH')).edit; }
	catch (err) { removed.splice(i, 0, last); toast('Could not bring the edit back: ' + err.message, 5000); return false; }
	if (app.doc?.id !== doc) return false;
	const placed = view.apply(edit, { restored: true });                     // the stored record: its own time and anchor
	refreshCounts();
	if (placed) view.reveal(edit.id);
	toast(placed ? 'Edit restored.' : 'The edit is restored, but its place is not on this page.');
	return placed;
}
Object.assign(app, { removeEdit, undoRemove });
view.hooks.onPeek = () => refreshCounts();            // a passage opened through its tick changes how many edits are hidden

// ---------------------------------------------------------------------------------- edits filter

const bar = $('bar'), pop = $('edits-pop'), editsBtn = $('edits-btn');
const segs = [...document.querySelectorAll('#edits-group .seg [role=radio]')];
let filterTimer = 0, beforeHide = 'all';
function setFilter(patch) {
	const was = app.filter?.mode;
	app.filter = normFilter({ ...app.filter, ...patch });
	if (was && was !== 'none' && app.filter.mode === 'none') beforeHide = was;          // h comes back to it
	if (app.doc) store.set('filter.' + app.doc.id, { ...app.filter, back: beforeHide });
	$('edits-group').dataset.mode = app.filter.mode;
	for (const b of segs) { const on = b.dataset.mode === app.filter.mode; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; }      // one tab stop; the arrows move
	if (document.activeElement !== $('recent-n')) $('recent-n').value = app.filter.amount;
	$('recent-unit').value = app.filter.unit;
	view.setFilter(app.filter);
	refreshCounts();
}
function refreshCounts() {
	if (!app.doc) return;
	const { total, hidden } = view.refreshFilter(), none = app.filter.mode === 'none', shown = total - hidden;
	// Beside the three choices the count says what is hidden; the single button of a narrow bar states the state.
	$('edit-count').textContent = !total ? '' : !hidden ? `${total} edit${total > 1 ? 's' : ''}` : shown ? `${hidden} of ${total} hidden` : `all ${total} hidden`;
	editsBtn.querySelector('.f-long').textContent = none ? 'Edits: hidden' : hidden ? `Edits: ${shown} of ${total}` : total ? `Edits: shown ${total}` : 'Edits: shown';
	editsBtn.querySelector('.f-short').textContent = none ? 'Edits off' : hidden ? `Edits ${shown}/${total}` : total ? `Edits ${total}` : 'Edits';
	editsBtn.setAttribute('aria-label', none ? 'Edits: all hidden' : hidden ? `Edits: ${shown} of ${total} shown` : `Edits: all ${total} shown`);
	clearTimeout(filterTimer);
	const next = nextChange(view.editTimes(), app.filter);
	if (next != null) filterTimer = setTimeout(refreshCounts, Math.min(next + 50, 2 ** 31 - 1));
}
/** hideAll() - the h key: hide everything Claude wrote, or return to what was shown before. */
const hideAll = () => setFilter({ mode: app.filter.mode === 'none' ? beforeHide : 'none' });
/** hideLast() - the l key: choose "Hide last" and put the caret in its number. */
function hideLast() {
	setFilter({ mode: 'recent' });
	if (pop.hasAttribute('popover') && !pop.matches(':popover-open')) pop.showPopover();
	$('recent-n').focus();
}
for (const b of segs) b.addEventListener('click', e => {
	setFilter({ mode: b.dataset.mode });
	if (!pop.matches(':popover-open') || !e.detail) return;
	if (b.dataset.mode === 'recent') $('recent-n').focus(); else pop.hidePopover();      // a choice made with the pointer: the number is next, or the popover is done
});
// The radio pattern: one of the three has the tab stop, the arrows move and choose.
pop.addEventListener('keydown', e => {
	const i = segs.indexOf(e.target); if (i < 0 || e.ctrlKey || e.altKey || e.metaKey) return;
	const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
	const to = e.key === 'Home' ? 0 : e.key === 'End' ? segs.length - 1 : d ? (i + d + segs.length) % segs.length : -1;
	if (to < 0) return;
	e.preventDefault(); e.stopPropagation(); setFilter({ mode: segs[to].dataset.mode }); segs[to].focus();
});
// In a narrow bar the three choices are a popover under one button (the browser opens and closes it: popovertarget).
pop.addEventListener('beforetoggle', e => {
	editsBtn.setAttribute('aria-expanded', String(e.newState === 'open'));
	if (e.newState !== 'open') return;
	const r = editsBtn.getBoundingClientRect();
	Object.assign(pop.style, { top: r.bottom + 4 + 'px', left: Math.max(4, Math.min(r.left, innerWidth - 260)) + 'px' });
});
pop.addEventListener('toggle', e => {
	const open = e.newState === 'open';
	if (open) { pop.style.left = Math.max(4, Math.min(parseFloat(pop.style.left), innerWidth - pop.offsetWidth - 4)) + 'px'; if (!pop.contains(document.activeElement)) segs.find(b => b.tabIndex === 0)?.focus(); }
	else { if (pop.contains(document.activeElement) || document.activeElement === editsBtn) focusDoc(); fitBar(); }
});
const closeEdits = () => { if (pop.matches(':popover-open')) pop.hidePopover(); };
$('recent-n').addEventListener('input', e => { if (e.target.value) setFilter({ amount: e.target.value, mode: 'recent' }); });
// Focusing the number selects it, so typing replaces the old value instead of extending it.
$('recent-n').addEventListener('focus', e => e.target.select());
$('recent-n').addEventListener('mousedown', e => { const n = e.target; if (document.activeElement !== n) { e.preventDefault(); n.focus(); n.select(); } });      // a click must not turn the selection into a caret
$('recent-n').addEventListener('change', e => { e.target.value = app.filter.amount; });
$('recent-n').addEventListener('keydown', e => {
	const unit = e.ctrlKey || e.altKey || e.metaKey ? null : { m: 'min', h: 'hour', d: 'day', w: 'week', M: 'month' }[e.key];
	if (unit) { e.preventDefault(); setFilter({ unit, mode: 'recent' }); }          // 30 then h: the last 30 hours
	else if (e.key === 'Enter') { e.preventDefault(); closeEdits(); focusDoc(); }
});
$('recent-unit').addEventListener('change', e => setFilter({ unit: e.target.value, mode: 'recent' }));

/**
 * fitBar() - the bar is one row at every width: pick the widest form whose controls all fit.
 *
 *   wide   the three choices for Claude's edits stand in the bar (1100 px and wider);
 *          otherwise they are one button with a popover
 *   sq0    the chips beside the title shorten (the codebase chip drops its branch)
 *   sq1    tighter spacing            sq2   "Eyes: paused" reads "Eyes" (the dashed outline says paused)
 *   sq3    the shortest Edits face, no kind chip        sq4   the title may shrink to nothing
 *   sqc    (wide form only) the codebase chip is hidden
 *
 * The title gives way first, but only down to about fourteen characters: below that the next
 * form is tried, and only the last one lets the title go under its six. The wide form is kept
 * with sq0, then sq0 and sq1, then without the codebase chip, before it is given up.
 */
function fitBar() {
	if (pop.matches(':popover-open')) return;                              // changing its form would close it; fitted again when it closes
	const t = $('doc-title'), id = $('doc-id');
	const room = () => bar.scrollWidth <= bar.clientWidth && id.scrollWidth <= id.clientWidth;
	const good = () => room() && (t.scrollWidth <= t.clientWidth || t.clientWidth >= 110);
	bar.classList.remove('sq0', 'sq1', 'sq2', 'sq3', 'sq4', 'sqc');
	const wide = innerWidth >= 1100;
	bar.classList.toggle('wide', wide); pop.toggleAttribute('popover', !wide);
	if (wide && good()) return;
	if (wide) { for (const c of ['sq0', 'sq1', 'sqc']) { bar.classList.add(c); if (good()) return; } bar.classList.remove('wide', 'sq0', 'sq1', 'sqc'); pop.setAttribute('popover', ''); }
	for (const c of ['sq0', 'sq1', 'sq2', 'sq3']) { if (good()) return; bar.classList.add(c); }
	if (!room()) bar.classList.add('sq4');
}
// Not a ResizeObserver on the bar: fitting changes what is in the bar, never its size, and must not call itself.
addEventListener('resize', fitBar);
new MutationObserver(fitBar).observe(bar, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
document.fonts?.ready.then(fitBar);

// ---------------------------------------------------------------------------------- documents

const palette = new Palette();
let home = '', recentDocs = [];
const shownPath = p => tilde(p, home);
const lsPath = prefix => getJson('/api/ls?path=' + encodeURIComponent(prefix)).then(r => { home = r.home || home; return r; });

/**
 * openDoc() - open the document at @path (any form the server takes: ~, $HOME, file://, quoted).
 *
 * Return: true if it opened. A failure is reported where the path was typed: in the palette,
 * under the box of the start screen, or else in the ask line; app.openError keeps it.
 */
export async function openDoc(path) {
	let res;
	try { res = await postJson('/api/open', { path, model: app.settings.model, effort: app.settings.effort }); }
	catch (err) { await openFailed(path, err.message); return false; }
	savePlace();
	app.es?.close(); pointer.stop(); voice.stopSpeaking();
	app.doc = res.doc; app.turns.clear(); app.openError = null; app.opening = true; place.at = null;
	$('welcome').hidden = true; startPick.clear();
	await view.load(res.doc, res.edits);
	document.body.classList.remove('no-doc');
	document.title = res.doc.title + ' · Margin';
	$('doc-title').textContent = res.doc.title; $('doc-title').title = shownPath(res.doc.path);
	$('askbar').hidden = false;
	history.replaceState(null, '', '/?doc=' + encodeURIComponent(res.doc.path));
	const f = store.get('filter.' + res.doc.id, { mode: 'all', amount: 30, unit: 'min' });
	app.filter = normFilter(f); beforeHide = ['all', 'recent'].includes(f.back) ? f.back : 'all';
	setFilter({});
	followScheme();
	restorePlace(); takePlace();
	postJson(`/api/doc/${res.doc.id}/blocks`, { blocks: view.blockList() }).catch(() => {});
	app.es = new EventSource(`/api/doc/${res.doc.id}/events`);
	app.es.onmessage = m => {
		const ev = JSON.parse(m.data);
		if (ev.kind === 'claude') { if (ev.type === 'turn_end') endTurn(ev.turn, ev); else onClaude(ev); }
		else if (ev.kind === 'agent') onAgent(ev);
		else for (const x of app.extensions) x.onEvent?.(ev);
	};
	updateChip(); keys.tips(); fitBar();
	for (const x of app.extensions) x.onDoc?.(res.doc);
	app.opening = false;
	if (!palette.open) focusDoc();
	return true;
}
async function openFailed(path, message) {
	app.openError = { path, message };
	if (palette.open) palette.note(message, true);
	else if (!app.doc) await showWelcome();
	else status(message, 'bad');
}

/** showWelcome() - the start screen: a path box that completes, and the documents read before. */
async function showWelcome() {
	savePlace();
	app.es?.close(); pointer.stop(); voice.stopSpeaking(); closeEdits();
	const had = app.doc; app.doc = null; place.at = null;
	app.es = new EventSource('/api/events');      // one stream per page, here too: its end tells the server that the window closed
	document.body.classList.add('no-doc');
	$('doc').hidden = true; $('askbar').hidden = true; $('welcome').hidden = false;
	$('doc-title').textContent = ''; document.title = 'Margin';
	history.replaceState(null, '', '/');
	followScheme();
	if (had) for (const x of app.extensions) x.onClose?.();
	const box = $('open-path'), err = app.openError; app.openError = null;
	box.value = err ? err.path : ''; startPick.clear();
	$('open-error').textContent = err ? err.message : ''; $('open-error').hidden = !err; box.setAttribute('aria-invalid', String(!!err));
	box.focus(); if (err) box.select();                       // the path stays, selected: typing replaces it, an arrow key edits it
	if (!home) await lsPath('~').catch(() => {});
	const { docs } = await getJson('/api/recent').catch(() => ({ docs: [] }));
	recentDocs = docs;
	const ul = $('recent'); ul.textContent = '';
	docs.forEach((d, i) => {
		const li = document.createElement('li'), b = document.createElement('button');
		const span = (cls, text) => { const s = document.createElement('span'); s.className = cls; s.textContent = text; return s; };
		const n = [d.last ? ago(d.last) : '', d.edits ? `${d.edits} edit${d.edits > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · ');
		const p = span('p', shownPath(d.path)); p.dataset.path = p.title = shownPath(d.path);
		b.append(span('k', i < 9 ? String(i + 1) : ''), span('t', d.title || d.path.split('/').pop()), span('n', n), p);
		b.addEventListener('click', () => openDoc(d.path)); li.appendChild(b); ul.appendChild(li);
	});
	if (!docs.length) { const li = document.createElement('li'); li.className = 'none'; li.textContent = 'Nothing read yet. Type a path above, or start Margin with one: margin notes.md'; ul.appendChild(li); }
	$('recent-h').hidden = !docs.length;
	fitPaths();
}
/** fitPaths() - cut each path of the Recent list in the middle so that it fits its row and the file name stays. */
function fitPaths() {
	const rows = [...document.querySelectorAll('#recent .p')]; if (!rows.length || !rows[0].clientWidth) return;
	const probe = document.createElement('span'); probe.className = 'p'; probe.style.cssText = 'position:absolute;visibility:hidden;width:auto'; probe.textContent = '0'.repeat(40);
	rows[0].parentNode.appendChild(probe); const ch = probe.getBoundingClientRect().width / 40; probe.remove();
	for (const p of rows) p.textContent = elide(p.dataset.path, Math.max(12, Math.floor(p.clientWidth / ch) - 1));
}
new ResizeObserver(fitPaths).observe($('recent'));

// The path box of the start screen completes like a shell; the same mode serves the palette's "open".
const openMode = extra => pathMode({ ls: lsPath, open: path => openDoc(path), ...extra });
const startPick = new Picker($('open-path'), $('open-list'));
startPick.use(openMode({
	mode: {
		hint: '',
		below: () => $('recent').querySelector('button')?.focus(),
		digit: n => { const d = recentDocs[n - 1]; if (d) openDoc(d.path); return !!d; },
	},
}));
$('open-path').addEventListener('input', () => { $('open-error').hidden = true; $('open-path').setAttribute('aria-invalid', 'false'); });
$('open-path').addEventListener('keydown', e => { if (e.key === 'Escape' && !$('open-list').hidden) { e.preventDefault(); startPick.clear(); } });
$('open-path').addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== $('open-path')) startPick.clear(); }, 0));
$('open-form').addEventListener('submit', e => { e.preventDefault(); const p = $('open-path').value.trim(); if (p) openDoc(p); });
// Up and Down walk the Recent list; Up on its first row is the path box again.
$('recent').addEventListener('keydown', e => {
	const rows = [...$('recent').querySelectorAll('button')], i = rows.indexOf(document.activeElement);
	const d = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[e.key]; if (!d || i < 0 || e.ctrlKey || e.altKey || e.metaKey) return;
	e.preventDefault();
	if (i + d < 0) $('open-path').focus(); else rows[Math.min(rows.length - 1, i + d)].focus();
});

/** The three palettes: documents (o), headings (g), commands (: or Ctrl+K). */
function paletteOpen() {
	palette.show(openMode({
		empty: false,
		recent: () => recentDocs.filter(d => d.path !== app.doc?.path).map(d => ({ title: d.title || d.path.split('/').pop(), path: d.path, shown: elide(shownPath(d.path), 48) })),
		open: async path => { if (await openDoc(path)) palette.close(); },
	}));
	getJson('/api/recent').then(r => { recentDocs = r.docs; if (palette.open && !palette.input.value) palette.refresh(); }).catch(() => {});
	if (!home) lsPath('~').catch(() => {});
}
function paletteHeadings() {
	const heads = view.blocks.filter(b => /^h[1-6]$/.test(b.tag) && view.rectOf(b.id)?.height);
	if (!heads.length) { status('This document has no headings.', '', 3000); return; }
	// The section in view: the last heading above the reading line.
	const line = view.win.innerHeight * READ_AT; let here = heads[0];
	for (const h of heads) { if (view.rectOf(h.id).top <= line) here = h; else break; }
	const min = Math.min(...heads.map(h => +h.tag[1]));
	const item = (h, at) => ({ label: '  '.repeat(+h.tag[1] - min) + h.text, at: at?.map(i => i + 2 * (+h.tag[1] - min)), current: !at && h === here, run: () => { mark(h.id); const r = view.rectOf(h.id); view.win.scrollBy({ top: r.top - 60, behavior: glide() }); focusDoc(); } });
	palette.show({
		prompt: 'go to', placeholder: 'heading', hint: `${heads.length} headings · Enter goes there · Esc closes`,
		items: q => (q.trim() ? rank(q, heads, h => h.text, 200).map(r => item(r.item, r.at)) : heads.map(h => item(h))),
	});
}
function paletteCommands() {
	const cmds = keys.table.filter(k => k.run && k.palette !== false && (k.doc === false || app.doc)).map(k => ({ label: k.label, key: k.shown || k.keys[0], run: () => k.run() }));
	if (app.doc) cmds.push({ label: 'Close the document', run: showWelcome });
	palette.show({
		prompt: ':', placeholder: 'command', hint: 'Enter runs · Esc closes',
		items: q => (q.trim() ? rank(q, cmds, c => c.label, 200).map(r => ({ ...r.item, at: r.at })) : cmds),
	});
}
// The keys go back to the document when the palette closes; a command it runs after that may take them (the ask box, a dialog).
palette.onClose = () => focusDoc();
// With a document open the Margin button offers another one; without, it is the start screen already.
$('home').addEventListener('click', () => { if (app.doc) paletteOpen(); else $('open-path').focus(); });

// ---------------------------------------------------------------------------------- keys

// A checkbox, radio button or button takes no text: single-key shortcuts still work after clicking one.
const isTyping = e => { const t = e.target; return !!(t?.closest?.('input:not([type=checkbox],[type=radio],[type=button],[type=range]), textarea, select, [contenteditable=""], [contenteditable="true"], .xterm, dialog')); };

/** compareMarked() - the key v: the versions of the marked passage, or, where it has one, how to get another. */
function compareMarked() {
	if (versions.close()) { focusDoc(); return; }
	const id = view.pickFocus(app.gaze)?.block.id;
	if (!id || !versions.open(id)) status('This passage has one version. Ask for a rewrite, then compare.', '', 4000);
}

/**
 * pageBy() - one page down (@dir 1) or up (-1): 85 % of the height, so two lines carry over.
 * A press while the last one still glides adds to where that one was going.
 */
let pageTo = null, pageAt = 0;
function pageBy(dir) {
	const w = view.win, max = view.dom.documentElement.scrollHeight - w.innerHeight, now = performance.now();
	const from = pageTo != null && now - pageAt < 500 ? pageTo : w.scrollY;
	pageTo = Math.max(0, Math.min(max, from + dir * w.innerHeight * 0.85)); pageAt = now;
	w.scrollTo({ top: pageTo, behavior: glide() });
	readerMoved();
	for (const x of app.extensions) x.onManualScroll?.();
}
/** mark() - make block @id the marked passage, as a click on it does. */
function mark(id) { view.clicked = { id, t: Date.now() }; marking = { id, until: performance.now() + 1500 }; view.setFocus(id, 'click'); updateChip(); }
/** moveMark() - j and k: the mark goes to the next (@d 1) or previous passage; from off screen it starts on the reading line. */
function moveMark(d) {
	const h = view.win.innerHeight, box = b => view.rectOf(b.id);
	const cur = view.focus && view.byId.get(view.focus.id), r = cur && box(cur);
	let to = null;
	if (r?.height && r.bottom > 0 && r.top < h) { for (let i = view.blocks.indexOf(cur) + d; view.blocks[i]; i += d) if (box(view.blocks[i])?.height) { to = view.blocks[i]; break; } }
	else to = view.blockAtY(h * READ_AT) || view.pickFocus(null)?.block;
	if (!to) return;
	mark(to.id); view.reveal(to.id, { smooth: !calm() }); readerMoved();
}
/**
 * gotoEdit() - n and N: the mark and the keyboard go to the next (@d 1) or the previous edit (doc.js: nextEdit()).
 * At the last one the ask line says so; the mark stays.
 */
function gotoEdit(d) {
	if (view.nextEdit(d)) return;
	status(!view.edits.size ? 'No edits in this document yet.' : d > 0 ? 'No edit further down.' : 'No edit further up.', '', 3000);
}
/** removeMarked() - x: remove the edit under the mark: the one n or N went to or the reader clicked, else the newest shown on the marked passage. */
function removeMarked() {
	const id = view.editAtFocus();
	if (id) removeEdit(id); else status('No edit at the marked passage.', '', 3000);
}

const PRESSED_BY_SPACE = 'button, a[href], summary, [role=tab], [role=option]';
const talk = voice.bindTalkKey({
	isTyping: e => isTyping(e) || !!e.target.closest?.(PRESSED_BY_SPACE),
	onTap: (dir = 1) => pageBy(dir),
	onText: text => ask(text, { spoken: true }),
	onStart: () => { app.talkFocus = view.pickFocus(app.gaze); },
});
// Speech goes on only while this window has the keyboard: a held Space must not keep recording into another window.
const lostWindow = () => setTimeout(() => { if (!document.hasFocus() || document.hidden) talk.cancel(); }, 0);
addEventListener('blur', lostWindow); document.addEventListener('visibilitychange', lostWindow);

const press = id => () => { const b = $(id); if (!b.hidden && !b.disabled) b.click(); };
/** The key table (keys.js). Its order is the order of the "?" sheet. */
const keys = new Keys([
	{ keys: ['/'], when: 'reading', label: 'Ask about the marked passage', at: '#ask-input', run: () => { front('doc'); $('ask-input').focus(); } },
	{ keys: ['Enter'], when: 'field', label: 'In the ask box: ask', at: '#ask-send' },
	{ keys: ['Shift+Enter'], when: 'field', label: 'In the ask box: ask for a deeper answer', at: '#ask-deep' },
	{ keys: ['Up'], when: 'field', label: 'In the ask box: earlier questions' },
	{ keys: ['Esc'], when: 'reading', label: 'Leave a box or a comparison; then stop the pointer, the answer, a walk, the voice', at: '#ask-stop' },
	{ keys: [], shown: 'hold Space', when: 'reading', label: 'Talk; release to ask (needs a speech key)' },
	{ keys: ['Space', 'PageDown'], when: 'reading', label: 'Page down', repeat: true, run: () => pageBy(1), palette: false },
	{ keys: ['Shift+Space', 'PageUp', 'b'], when: 'reading', label: 'Page up', repeat: true, run: () => pageBy(-1), palette: false },
	{ keys: ['j'], when: 'reading', label: 'Mark the next passage', repeat: true, run: () => moveMark(1), palette: false },
	{ keys: ['k'], when: 'reading', label: 'Mark the passage before', repeat: true, run: () => moveMark(-1), palette: false },
	{ keys: ['g'], when: 'reading', label: 'Go to a heading', run: paletteHeadings },
	{ keys: ['o'], when: 'reading', label: 'Open a document', doc: false, at: '#home', run: () => (app.doc ? paletteOpen() : $('open-path').focus()) },
	{ keys: [':', 'Ctrl+k'], shown: ':, Ctrl+K', when: 'reading', label: 'Run a command by name', doc: false, run: paletteCommands, palette: false },
	{ keys: ['h'], when: 'reading', label: 'Hide all edits, or show them as before', at: '#edits-group [data-mode="none"]', run: hideAll },
	{ keys: ['l'], when: 'reading', label: 'Hide the edits of the last … (type the number; m h d w M set the unit)', at: '#edits-group [data-mode="recent"], #recent-n, #recent-unit', run: hideLast },
	{ keys: ['n'], when: 'reading', label: 'Go to the next edit', repeat: true, run: () => gotoEdit(1) },
	{ keys: ['N'], when: 'reading', label: 'Go to the edit before', repeat: true, run: () => gotoEdit(-1) },
	{ keys: ['x'], when: 'reading', label: 'Remove the edit at the marked passage', run: removeMarked },
	{ keys: ['u'], when: 'reading', label: 'Undo the last removal', run: undoRemove },
	{ keys: ['v'], when: 'reading', label: 'Compare the versions of the marked passage, before and after', run: compareMarked },
	{ keys: ['Right'], when: 'reading', label: 'In a comparison: the next change', active: () => versions.on && !pointer.busy, run: () => versions.step(1), palette: false },
	{ keys: ['Left'], when: 'reading', label: 'In a comparison: the change before', active: () => versions.on && !pointer.busy, run: () => versions.step(-1), palette: false },
	{ keys: ['a'], when: 'reading', label: 'Read answers aloud: on or off', at: '#audio', run: press('audio') },
	{ keys: ['e'], when: 'reading', label: 'Eye tracking: on or off', at: '#eyes', run: press('eyes') },
	{ keys: ['c'], when: 'reading', label: 'Calibrate the eye tracking (while it is on)', at: '#eyes-cal', run: press('eyes-cal') },
	{ keys: ['w'], when: 'reading', label: 'Workspace: open or close', at: '#side-toggle', run: () => toggleSide() },
	{ keys: ['['], when: 'reading', label: 'Workspace: the tab before', run: () => stepPane(-1) },
	{ keys: [']'], when: 'reading', label: 'Workspace: the next tab', run: () => stepPane(1) },
	{ keys: ['Alt+Right'], when: 'always', label: 'Keys to the Workspace', at: '#one-strip.to-side', run: () => focusSide() },
	{ keys: ['Alt+Left'], when: 'always', label: 'Keys back to the document', at: '#one-strip.to-doc', run: () => { front('doc'); focusDoc(); } },
	{ keys: ['Alt+h'], shown: 'Alt+H', tip: 'Alt+H', when: 'always', label: 'Coach: a hint for the line of code you are on', at: '.ed-hintbtn', run: () => app.coach?.hint() },
	// The confirm line: chords only, so that typing never answers it (onAgent()).
	{ keys: ['Alt+y'], shown: 'Alt+Y', tip: 'Alt+Y', when: 'always', label: 'Allow what Claude asks to do (the line above the ask box)', at: '#confirm-allow', active: () => confirms.length > 0, run: () => answerConfirm(true), palette: false },
	{ keys: ['Alt+n'], shown: 'Alt+N', tip: 'Alt+N', when: 'always', label: 'Refuse what Claude asks to do', at: '#confirm-deny', active: () => confirms.length > 0, run: () => answerConfirm(false), palette: false },
	{ keys: ['Right', 'Enter'], when: 'reading', label: 'In a walk: the next step', active: e => guide.open && !pointer.busy && !(e.key === 'Enter' && e.target.closest?.(PRESSED_BY_SPACE)), run: () => guide.next(), palette: false },
	{ keys: ['Left'], when: 'reading', label: 'In a walk: the step before', active: () => guide.open && !pointer.busy, run: () => guide.prev(), palette: false },
	{ keys: ['Alt+Shift+Left'], when: 'always', label: 'Divider: 5 % less for the document', repeat: true, run: () => nudgeSplit(-5), palette: false },
	{ keys: ['Alt+Shift+Right'], when: 'always', label: 'Divider: 5 % more for the document', at: '#split', repeat: true, run: () => nudgeSplit(5), palette: false },
	{ keys: [','], when: 'reading', label: 'Settings', doc: false, at: '#settings', run: () => openSettings() },
	{ keys: ['?'], when: 'reading', label: 'This list of keys', doc: false, run: () => keys.sheet() },
]);
app.keys = keys;
// A click in the document closes the list of keys too (the frame's pointer events do not reach this page).
const shutSheet = () => keys.sheet(false);
keys.onSheet = on => {
	if (on) view.dom?.addEventListener('pointerdown', shutSheet, true);
	else { view.dom?.removeEventListener('pointerdown', shutSheet, true); focusDoc(); }
};

function onEscape(e) {
	const a = e.view === window ? document.activeElement : null;
	if (pop.matches(':popover-open')) { closeEdits(); focusDoc(); return; }
	// Typed in a field of the Workspace (the code, the file box, a field of a plugin's tab), Esc stops nothing:
	// a habit from another editor must not cut an answer short. (The terminal keeps its keys to itself.)
	if (e.target.closest?.('#side') && isTyping(e)) return;
	// In a box of the bar or the ask line, Esc only leaves the box; the next Esc is the one that stops things.
	if (a?.matches('input, select') && a.closest('#bar, #edits-pop, #askbar')) { focusDoc(); return; }
	if (!app.doc) return;
	for (const x of app.extensions) if (x.onEscape?.(e)) return;          // a part of the Workspace that Esc closes (a hint in the strip)
	if (versions.close()) { focusDoc(); return; }
	if (pointer.busy) pointer.stop();
	else if (!$('ask-stop').hidden) stop();
	else if (guide.end()) { /* the walk is over: its outline and its row are gone */ }
	else if (voice.playing) voice.stopSpeaking();
	else if (a?.closest('#bar, #askbar, #one-strip')) focusDoc();
}
/** onKey() - keys of the page and, passed on by doc.js, of the document's frame. */
function onKey(e) {
	// A full-window screen (calibration, a test recording) has every key while it is up. It listens on this window; a key
	// pressed while the document's frame has the keyboard arrives only here, and is handed on.
	if (app.screen) { if (e.view !== window && e.type === 'keydown') { app.screen(e); if (!e.ctrlKey && !e.metaKey && !e.altKey) e.preventDefault(); } return; }
	if (e.type === 'keyup') { talk.keyup(e); return; }
	if (keys.sheetKey(e) || e.isComposing) return;
	if (keys.take(e, 'always', !!app.doc)) return;
	if (app.doc && talk.keydown(e)) return;
	if (e.key === 'Escape') { onEscape(e); return; }
	if (isTyping(e)) return;
	if (e.code === 'Space' && e.target.closest?.(PRESSED_BY_SPACE)) return;          // Space on a control that has the keyboard presses it
	if (keys.take(e, 'reading', !!app.doc)) return;
	if (!app.doc || e.ctrlKey || e.metaKey || e.altKey) return;
	const w = view.win;
	const scroll = { ArrowDown: 60, ArrowUp: -60 }[e.key];
	if (e.key === 'ArrowRight' && pointer.busy) pointer.skip();
	else if (scroll && e.view === window) { e.preventDefault(); w.scrollBy({ top: scroll }); for (const x of app.extensions) x.onManualScroll?.(); }
	else if ((e.key === 'Home' || e.key === 'End') && e.view === window) { e.preventDefault(); w.scrollTo({ top: e.key === 'Home' ? 0 : view.dom.documentElement.scrollHeight }); }
	else for (const x of app.extensions) x.onKey?.(e);
}
document.addEventListener('keydown', onKey);
document.addEventListener('keyup', onKey);
// Before anything in the page sees the key: the keys that work everywhere (also in the editor and
// the terminal of the Workspace), and the shell's editing keys in the one-line boxes.
addEventListener('keydown', e => {
	if (app.screen) return;                                                  // see onKey()
	if (keys.sheetKey(e)) { e.stopPropagation(); return; }
	if (e.isComposing) return;
	if (keys.take(e, 'always', !!app.doc)) { e.stopPropagation(); return; }
	const t = e.target;
	if (t.matches?.('input')) { if (readline(e)) e.stopPropagation(); }
	// Ctrl+W closes an application window. In a box that takes text it must never do that; what it does there is the box's affair.
	if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'w' && isTyping(e) && !t.closest('.xterm')) e.preventDefault();
}, true);
// A button pressed with the pointer does not keep the keyboard: Space would press it again instead of paging.
document.addEventListener('click', e => {
	const b = e.detail > 0 && e.target.closest?.('#bar button, #askbar button, #one-strip');
	if (b && document.activeElement === b) focusDoc();
});

async function stop() {
	for (const t of app.turns.values()) if (!t.result && !t.origin) t.stopping = true;
	try { await postJson(`/api/doc/${app.doc.id}/stop`, {}); } catch { /* nothing to stop */ }
}
$('ask-stop').addEventListener('click', stop);

/** The ask line. Enter asks and gives the keys back to the document; Up brings earlier questions back. */
const asked = store.get('asked', []); let askedAt = asked.length;
function sendAsk(deep) {
	const box = $('ask-input'), v = box.value.trim();
	box.value = '';
	if (v) { if (asked.at(-1) !== v) { asked.push(v); if (asked.length > 50) asked.shift(); store.set('asked', asked); } }
	askedAt = asked.length;
	ask(v || (deep ? 'Go deeper: start at the step the earlier note skipped, then a worked example with small numbers.' : ''), { deep });
	focusDoc();
}
$('ask-send').addEventListener('click', () => sendAsk(false));
$('ask-deep').addEventListener('click', () => sendAsk(true));
$('ask-input').addEventListener('keydown', e => {
	const box = e.target, k = e.key, ctrl = e.ctrlKey && !e.altKey && !e.metaKey, plain = !e.ctrlKey && !e.altKey && !e.metaKey;
	if (k === 'Enter' && !e.isComposing) { e.preventDefault(); sendAsk(e.shiftKey); return; }
	const d = (plain && k === 'ArrowUp') || (ctrl && k === 'p') ? -1 : (plain && k === 'ArrowDown') || (ctrl && k === 'n') ? 1 : 0;
	if (!d) return;
	e.preventDefault();                                   // also keeps Ctrl+N and Ctrl+P from opening a window or the print dialog
	// Only an empty box, or one still showing a recalled question, walks the history: typed text is never replaced.
	if (box.value && box.value !== asked[askedAt]) return;
	const to = askedAt + d; if (to < 0 || to > asked.length) return;
	askedAt = to; box.value = asked[to] ?? ''; box.setSelectionRange(box.value.length, box.value.length);
});
$('focus-chip').addEventListener('click', () => { const f = view.pickFocus(app.gaze); if (f) view.reveal(f.block.id, { smooth: !calm() }); });

// ---------------------------------------------------------------------------------- toggles

$('audio').addEventListener('click', () => {
	const on = $('audio').getAttribute('aria-pressed') !== 'true';
	if (on && !voice.available) { toast('Audio needs a Mistral API key. See the README, section "Speech".', 5000); return; }
	$('audio').setAttribute('aria-pressed', String(on)); voice.setAudio(on); store.set('audio', on);
	toast(on ? 'Audio on: edits are read aloud.' : 'Audio off: text only.');
});

// side pane: extensions register tabs with app.addPane()
const panes = new Map();
const paneCall = (p, name, ...a) => { try { return p[name]?.(...a); } catch (e) { console.warn(`pane ${p.id}: ${name} failed`, e); } };
/**
 * addPane() - add a tab to the side pane.
 * @o: {id, title, mount(host), onShow(how), onHide(), focus(), when(doc), empty, pad}
 *     when   the tab is offered only for documents for which it returns true (asked when a document opens)
 *     empty  text shown, centred and muted, while the pane holds nothing
 *     pad    false for a pane that lays out its whole area itself; otherwise it gets padding and scrolls
 *     focus  puts keyboard focus on the pane's main control; by default its first control gets it
 *
 * Return: {el, show(how), badge(n), setTitle(text), setEmpty(text)}. badge(3) writes a count after the
 * title, badge(true) a ring, badge(null) removes it; showing the tab removes it too. setEmpty(text)
 * shows the text in place of the content until setEmpty(null).
 */
app.addPane = ({ id, title, mount, onShow, onHide, focus, when, empty, pad = true }) => {
	const tab = document.createElement('button'), label = document.createElement('span'), el = document.createElement('div');
	tab.role = 'tab'; tab.dataset.id = id; tab.tabIndex = -1; tab.setAttribute('aria-selected', 'false'); tab.setAttribute('aria-controls', 'pane-' + id);
	label.className = 'tab-title'; label.textContent = title; tab.appendChild(label);
	el.className = 'pane' + (pad ? ' pane-body' : ''); el.id = 'pane-' + id; el.setAttribute('role', 'tabpanel');
	if (empty) el.dataset.empty = empty;
	$('side-tabs').appendChild(tab); $('side-body').appendChild(el);
	const p = { id, tab, el, mount, onShow, onHide, focus, when, empty, mounted: false };
	panes.set(id, p);
	tab.addEventListener('click', () => app.showPane(id, { click: true }));
	// Left and Right move along the tab row, as in any tab list; only the tab in use is a Tab stop.
	tab.addEventListener('keydown', e => {
		if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
		const open = [...panes.values()].filter(q => !q.tab.hidden), to = open[(open.indexOf(p) + (e.key === 'ArrowRight' ? 1 : open.length - 1)) % open.length];
		e.preventDefault(); app.showPane(to.id); to.tab.focus();
	});
	return {
		el,
		show: how => app.showPane(id, how),
		badge: n => { tab.querySelector('.badge')?.remove(); if (!n || (app.sideOpen && app.pane === id)) return; const b = document.createElement('span'); b.className = 'badge'; if (n !== true) b.textContent = String(n).slice(0, 4); tab.appendChild(b); },
		setTitle: text => { label.textContent = text; },
		setEmpty: text => { el.classList.toggle('is-empty', text != null); if (text != null) el.dataset.empty = text; else if (p.empty) el.dataset.empty = p.empty; else delete el.dataset.empty; },
	};
};
/**
 * showPane() - bring a tab of the side pane forward, opening the pane if needed.
 * @how: {focus: also put keyboard focus into the pane, click: the reader pressed the tab}; passed on to onShow().
 */
app.showPane = (id, how = {}) => {
	let p = panes.get(id);
	if (p?.tab.hidden) p = [...panes.values()].find(q => !q.tab.hidden);          // not offered for this document: the first tab that is
	if (!p) return;
	id = p.id; app.pane = id;                    // set first: setSide() opens a pane only when none is chosen
	if (!app.sideOpen) setSide(true);
	for (const q of panes.values()) { const on = q === p; if (!on && q.el.classList.contains('on')) paneCall(q, 'onHide'); q.el.classList.toggle('on', on); q.tab.setAttribute('aria-selected', String(on)); q.tab.tabIndex = on ? 0 : -1; }
	if (!p.mounted) { p.mounted = true; paneCall(p, 'mount', p.el); }
	p.tab.querySelector('.badge')?.remove();
	p.tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });          // a narrow pane scrolls its tabs: the one shown is in view
	paneCall(p, 'onShow', how); app.pane = id; store.set('pane', id);
	if (how.focus) { if (p.focus) paneCall(p, 'focus'); else p.el.querySelector('button:not(:disabled), input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')?.focus(); }
};
/** markPane() - the mark for unsaved work on a tab (a filled dot); @title names what is unsaved. A badge is a different mark. */
app.markPane = (id, on, title = '') => { const p = panes.get(id); if (!p) return; let d = p.tab.querySelector('.dot'); if (on && !d) { d = document.createElement('span'); d.className = 'dot'; p.tab.appendChild(d); } else if (!on) d?.remove(); if (on) d.title = title; };
/** offerPanes() - a pane with when(): its tab is there only for the documents it is meant for. Asked when a document opens, and again when the reader corrects what the document is. */
app.offerPanes = doc => {
	for (const p of panes.values()) { let ok = true; if (p.when) { try { ok = !!p.when(doc); } catch (e) { console.warn(`pane ${p.id}: when failed`, e); ok = false; } } p.tab.hidden = !ok; }
	const cur = panes.get(app.pane);
	if (!cur?.tab.hidden) return;
	paneCall(cur, 'onHide'); cur.el.classList.remove('on'); app.pane = null;
	if (app.sideOpen) app.showPane(cur.id);
};
app.extensions.push({ onDoc: doc => app.offerPanes(doc) });
/**
 * loadExt() - load one extension module and register what its init() returns.
 *
 * A plugin of the reader's own (served from /plugins/) is handed its own view of `app` with
 * run(command): the bridge to a command the reader listed for this plugin in config.json. Every hook it
 * returns is guarded: one that throws is named once in the console, in a toast and in the Machine tab,
 * and the reader goes on working.
 */
app.refreshCounts = () => refreshCounts();    // for a pane that adds an edit to the document itself
app.plugins = [];                             // the reader's plugins: {name, state: 'loaded' | 'failed', error, failures: {hook: message}}
async function loadExt(mod) {
	if (!mod.startsWith('/plugins/')) { const m = await import(mod); const x = await m.init(app); if (x) app.extensions.push(x); return; }
	const file = mod.slice(9), name = file.replace(/\.js$/, ''), rec = { name: file, state: 'loaded', error: '', failures: {} };
	app.plugins.push(rec);
	const report = (hook, e) => { if (rec.failures[hook]) return; rec.failures[hook] = String(e?.message || e); console.warn(`plugin ${file}: ${hook} failed: ${rec.failures[hook]}`); toast(`Plugin ${file}: ${hook} failed: ${rec.failures[hook]}`, 6000); };
	try {
		const m = await import(mod);
		const x = await m.init(Object.create(app, { run: { value: command => postJson(`/api/plugin/${encodeURIComponent(name)}/run/${encodeURIComponent(command)}`, {}) } }));
		if (!x) return;
		const guarded = {};
		for (const [k, v] of Object.entries(x)) guarded[k] = typeof v !== 'function' ? v : (...a) => { try { const r = v.apply(x, a); r?.catch?.(e => report(k, e)); return r; } catch (e) { report(k, e); } };
		app.extensions.push(guarded);
	} catch (e) { rec.state = 'failed'; rec.error = String(e?.message || e); throw e; }
}
function setSide(on) {
	if (on && !panes.size) { toast('No workspace plugins are loaded.'); return; }
	$('side').hidden = $('split').hidden = !on; $('stage').classList.toggle('split', on);
	$('side-toggle').setAttribute('aria-pressed', String(on)); app.sideOpen = on; store.set('side', on);
	if (on && !app.pane) app.showPane(store.get('pane', null) && panes.has(store.get('pane')) ? store.get('pane') : panes.keys().next().value);
	for (const x of app.extensions) x.onLayout?.();
}
app.setSide = setSide;
$('side-toggle').addEventListener('click', () => setSide(!app.sideOpen));
// ---------------------------------------------------------------------------------- layout

/**
 * Where the Workspace stands follows the size of the window, not a setting (a tiling window
 * manager resizes the window all the time):
 *
 *   data-dock="right"    1100 px and wider: beside the document, a vertical divider
 *   data-dock="bottom"   narrower, 700 px and higher: under the document, a horizontal divider
 *   data-dock="one"      narrower and lower: one of the two at a time; data-front names it, a
 *                        thin strip names the other
 */
const stage = $('stage'), strip = $('one-strip'), split = $('split');
const DOCK = { right: { key: 'docWidth', prop: '--doc-w', min: 25, max: 80, start: 56 }, bottom: { key: 'docHeight', prop: '--pane-h', min: 20, max: 75, start: 45 } };
let booted = false;
/** front() - in the one-at-a-time layout, show the document ('doc') or the Workspace ('side'). */
function front(which) {
	if (stage.dataset.dock !== 'one' || !app.sideOpen) { delete stage.dataset.front; paintStrip(); return; }
	const was = stage.dataset.front;
	stage.dataset.front = which; paintStrip();
	if (was !== which) for (const x of app.extensions) x.onLayout?.();
}
function paintStrip() {
	const one = stage.dataset.dock === 'one' && app.sideOpen, side = stage.dataset.front === 'side';
	strip.hidden = !one; if (!one) return;
	const tab = document.querySelector('#side-tabs [aria-selected="true"]')?.firstChild?.textContent || '';
	strip.className = side ? 'to-doc' : 'to-side';
	strip.textContent = side ? `Document: ${app.doc?.title || ''}` : `Workspace${tab ? ': ' + tab : ''}`;
	strip.title = side ? 'Show the document' : 'Show the Workspace';
	keys.tips();
}
strip.addEventListener('click', () => { if (stage.dataset.front === 'side') { front('doc'); focusDoc(); } else focusSide(); });
function layout() {
	const dock = innerWidth >= 1100 ? 'right' : innerHeight >= 700 ? 'bottom' : 'one', was = stage.dataset.dock;
	stage.dataset.dock = dock;
	if (dock !== 'one') delete stage.dataset.front;
	else if (app.sideOpen && !stage.dataset.front) stage.dataset.front = $('side').contains(document.activeElement) ? 'side' : 'doc';      // whichever has the keyboard stays in view
	paintStrip(); splitAria();
	if (was !== dock) for (const x of app.extensions) x.onLayout?.();
}
new ResizeObserver(layout).observe(stage);
// setSide() adds and removes the class "split". Opening the Workspace on purpose brings it to the
// front; one that opens by itself while a document loads stays behind its strip.
let wasOpen = false;
new MutationObserver(() => {
	const open = stage.classList.contains('split'); if (open === wasOpen) return; wasOpen = open;
	if (stage.dataset.dock === 'one') { if (open) stage.dataset.front = booted && !app.opening ? 'side' : 'doc'; else delete stage.dataset.front; }
	paintStrip(); splitAria();
}).observe(stage, { attributes: true, attributeFilter: ['class'] });
new MutationObserver(paintStrip).observe($('side-tabs'), { subtree: true, attributes: true, attributeFilter: ['aria-selected'] });

/** toggleSide() - the Workspace button and the w key. In the one-at-a-time layout a Workspace that is open but behind comes to the front. */
function toggleSide() {
	if (stage.dataset.dock === 'one' && app.sideOpen && stage.dataset.front !== 'side') { front('side'); return; }
	setSide(!app.sideOpen);
	if (!app.sideOpen) focusDoc();
}
// Before the listener above: the one case in which the button does not open or close.
$('side-toggle').addEventListener('click', e => { if (stage.dataset.dock === 'one' && app.sideOpen && stage.dataset.front !== 'side') { e.stopImmediatePropagation(); front('side'); } }, true);
/** stepPane() - [ and ]: the tab before or after the one shown, among those offered for this document; opens the Workspace if it is closed. */
function stepPane(d) {
	const ids = [...panes.values()].filter(p => !p.tab.hidden).map(p => p.id); if (!ids.length) return;
	const i = ids.indexOf(app.pane);
	app.showPane(app.sideOpen && i >= 0 ? ids[(i + d + ids.length) % ids.length] : ids[Math.max(0, i)]);
	front('side');
}
/** focusSide() - Alt+Right: the keys go to the Workspace, to where they were there last. */
let sideLast = null;
$('side').addEventListener('focusin', e => { sideLast = e.target; });
function focusSide() {
	if (!app.sideOpen) setSide(true);
	if (!app.sideOpen) return;
	front('side');
	const pane = document.querySelector('#side-body > .pane.on');
	const t = (sideLast?.isConnected && sideLast.offsetParent && $('side').contains(sideLast) ? sideLast : null)
		|| pane?.querySelector('.xterm-helper-textarea, textarea, input:not([type=hidden]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])')
		|| document.querySelector('#side-tabs [aria-selected="true"]');
	t?.focus();
}

/** The divider: dragged, or moved 5 % at a time with Alt+Shift+Left and Alt+Shift+Right. Each layout keeps its own size. */
function splitAria() {
	const d = DOCK[stage.dataset.dock];
	split.setAttribute('aria-orientation', stage.dataset.dock === 'bottom' ? 'horizontal' : 'vertical');
	if (!d) return;
	const v = parseFloat(stage.style.getPropertyValue(d.prop)) || d.start;
	// The value read out is the document's share in both layouts; under the document, the stored size is the Workspace's.
	split.setAttribute('aria-valuenow', String(Math.round(stage.dataset.dock === 'bottom' ? 100 - v : v)));
	split.setAttribute('aria-valuemin', String(stage.dataset.dock === 'bottom' ? 100 - d.max : d.min)); split.setAttribute('aria-valuemax', String(stage.dataset.dock === 'bottom' ? 100 - d.min : d.max));
}
function setSplit(pct) {
	const d = DOCK[stage.dataset.dock]; if (!d) return;
	const v = Math.min(d.max, Math.max(d.min, pct)).toFixed(1) + '%';
	stage.style.setProperty(d.prop, v); store.set(d.key, v); splitAria();
}
/** nudgeSplit() - give the document @by percent more (or, negative, less) of the window. */
function nudgeSplit(by) {
	const d = DOCK[stage.dataset.dock]; if (!d || !app.sideOpen) return;
	const v = parseFloat(stage.style.getPropertyValue(d.prop)) || d.start;
	setSplit(stage.dataset.dock === 'bottom' ? v - by : v + by);
	for (const x of app.extensions) x.onLayout?.();
}
{
	let drag = false;
	for (const d of Object.values(DOCK)) { const v = store.get(d.key, null); if (v) stage.style.setProperty(d.prop, v); }
	split.addEventListener('pointerdown', e => { drag = true; split.classList.add('drag'); split.setPointerCapture(e.pointerId); $('doc').style.pointerEvents = 'none'; });
	split.addEventListener('pointermove', e => {
		if (!drag) return;
		const r = stage.getBoundingClientRect();
		if (stage.dataset.dock === 'bottom') setSplit(100 - ((e.clientY - r.top) / r.height) * 100); else setSplit(((e.clientX - r.left) / r.width) * 100);
	});
	const end = () => { if (!drag) return; drag = false; split.classList.remove('drag'); $('doc').style.pointerEvents = ''; for (const x of app.extensions) x.onLayout?.(); };
	split.addEventListener('pointerup', end); split.addEventListener('pointercancel', end);
}

/**
 * openSettings() - fill the Settings dialog, then open it.
 *
 * What Margin knows of the reader (GET /api/reader) is read before showModal(): a line written
 * into #set-reader after the dialog opened moved every control below it down, under the footer
 * where Tab had just scrolled the focused one clear. Nothing in the dialog changes height while
 * it is open, except when the reader clears that line. An answer that takes over 1.5 s is not
 * waited for and not used.
 */
let settingsOpening = false;
async function openSettings() {
	if ($('settings-dlg').open || settingsOpening) return;
	settingsOpening = true;
	$('set-model').value = app.settings.model; $('set-effort').value = app.settings.effort; $('set-scroll').value = app.settings.eyeScroll; $('set-gazedot').checked = !!app.settings.gazeDot;
	$('set-coach').value = ['eager', 'off'].includes(app.settings.coach) ? app.settings.coach : 'calm';
	const a = app.server?.agent || {};
	$('set-confirm').checked = a.confirm !== false; $('set-connectors').checked = !!a.connectors;
	$('set-ceiling').value = a.ceilingPercent ?? ''; $('set-daily').value = a.dailyUsd ?? '';          // empty: no ceiling
	const p = await Promise.race([getJson('/api/reader' + (app.doc ? '?doc=' + app.doc.id : '')).catch(() => null), new Promise(f => setTimeout(f, 1500, null))]);
	$('set-know').value = $('set-know').dataset.was = p?.stated || '';          // Done sends it only when the reader changed it
	$('set-reader').textContent = !p ? 'What Margin knows about you could not be read.' : p.line ? 'Sent with each question: ' + p.line : 'Nothing is known about you yet; questions go to a median technical reader.';
	settingsOpening = false;
	$('settings-dlg').showModal();
}
$('set-reader-clear').addEventListener('click', async () => {
	const p = await postJson('/api/reader', { clear: true }).catch(() => null);
	$('set-reader').textContent = p ? 'Forgotten. ' + (p.line ? 'Kept, as you wrote it: ' + p.line : '') : 'Could not clear it.';
});
/** closeSettings() - only "Done" (or Enter) saves; Esc and Cancel leave the settings as they were. */
function closeSettings(save) {
	if (save) {
		Object.assign(app.settings, { model: $('set-model').value, effort: $('set-effort').value, eyeScroll: $('set-scroll').value, gazeDot: $('set-gazedot').checked, coach: $('set-coach').value });
		store.set('settings', app.settings);
		// Kept by the server: they hold for every page and for work nobody asked for.
		const daily = $('set-daily').value.trim(), ceiling = $('set-ceiling').value.trim();
		postJson('/api/agent/settings', { confirm: $('set-confirm').checked, connectors: $('set-connectors').checked, ceilingPercent: ceiling === '' ? null : Math.min(100, Math.max(1, +ceiling || 70)), dailyUsd: daily === '' ? null : Math.max(0, +daily) })
			.then(r => { if (app.server) app.server.agent = r.settings; app.usage = r.usage; drawUsage(); askExtras(false); if (app.doc) app.offerPanes(app.doc); }).catch(err => toast('Settings not saved: ' + err.message));
		const know = $('set-know').value.trim();
		if (know !== ($('set-know').dataset.was || '').trim()) postJson('/api/reader', { stated: know }).catch(() => {});          // not when it could not be read: an empty box would erase it
		for (const x of app.extensions) x.onSettings?.(app.settings);
	}
	$('settings-dlg').close();
	focusDoc();
}
$('settings').addEventListener('click', openSettings);
$('settings-dlg').querySelector('form').addEventListener('submit', e => { e.preventDefault(); closeSettings(true); });
$('set-cancel').addEventListener('click', () => closeSettings(false));
$('settings-dlg').addEventListener('cancel', e => { e.preventDefault(); closeSettings(false); });          // Esc

// ---------------------------------------------------------------------------------- agent: confirm line, usage

/**
 * onAgent() - what the agent layer asks of the reader. A confirm stands above the ask line until
 * it is answered, with Alt+Y (allow) or Alt+N (refuse), or a click on its buttons.
 *
 * The line never takes the keyboard: it appears while the reader may be typing a follow-up, so
 * it does not move the focus and no plain key answers it. What was being typed stays where it
 * was. For ARM_MS after it appears it takes no answer at all, so a click or chord aimed at
 * something else in that moment does not allow. Esc refuses only when the keyboard was taken to
 * the line on purpose (Tab or Shift+Tab). Only actions that cannot be undone ask (sending,
 * deleting outside the document's folder, paying, credentials); Settings turns the question off.
 */
const confirms = [];
const ARM_MS = 600;
function onAgent(ev) {
	if (ev.type === 'confirm') { confirms.push(ev); drawConfirm(); }
	else if (ev.type === 'confirm_end') {
		const i = confirms.findIndex(c => c.id === ev.id); if (i >= 0) confirms.splice(i, 1);
		if (ev.how === 'timeout') status('Not allowed: nobody answered in time.', 'bad');
		drawConfirm();
	}
}
/** confirmArmed() - a confirm line is up and has been for ARM_MS: it takes an answer. */
const confirmArmed = () => !!confirms[0]?.shownAt && performance.now() - confirms[0].shownAt >= ARM_MS;
let armTimer = 0;
function drawConfirm() {
	const row = $('confirm-row'), c = confirms[0];
	clearTimeout(armTimer);
	row.hidden = !c;
	if (!c) { if (row.contains(document.activeElement)) focusDoc(); return; }          // only if the reader had taken the keys there
	c.shownAt ??= performance.now();
	const wait = Math.max(0, c.shownAt + ARM_MS - performance.now());
	row.classList.toggle('arming', wait > 0);
	for (const b of [$('confirm-allow'), $('confirm-deny')]) b.disabled = wait > 0;
	if (wait > 0) armTimer = setTimeout(drawConfirm, wait + 5);
	$('confirm-text').textContent = `Allow this? Claude ${c.why}.`;          // why reads as a statement: "sends something to other people or services"
	$('confirm-what').textContent = c.what || c.tool; $('confirm-what').title = `${c.tool}: ${c.what || ''}`;
	app.confirm = { id: c.id, shownAt: c.shownAt, armed: wait === 0 };          // for the tests
}
async function answerConfirm(allow) {
	app.confirmTry = performance.now();          // for the tests: when an answer was last tried, taken or not
	if (!confirmArmed()) return;
	const c = confirms.shift(); drawConfirm();
	if (!c || !app.doc) return;
	app.confirm = { id: c.id, shownAt: c.shownAt, answered: allow };
	await postJson(`/api/doc/${app.doc.id}/confirm`, { id: c.id, allow }).catch(() => {});
	status(allow ? 'allowed' : 'refused', allow ? '' : 'bad', 3000);
}
$('confirm-allow').addEventListener('click', () => answerConfirm(true));
$('confirm-deny').addEventListener('click', () => answerConfirm(false));
$('confirm-row').addEventListener('keydown', e => {
	if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); answerConfirm(false); }
});

/** drawUsage() - the usage chip: today's estimated cost; a usage limit or paused background work in its place. */
function drawUsage() {
	const u = app.usage, chip = $('usage-chip');
	if (!u) return;
	const usd = u.today?.usd || 0, plan = u.plan ? `${u.plan.percent} % of the ${String(u.plan.window || 'plan').replace('_', '-')} window` : 'plan use not known yet';
	chip.hidden = false;
	chip.className = 'chip' + (u.limit ? ' bad' : u.paused ? ' warn' : '');
	chip.textContent = u.limit ? 'usage limit' : u.paused ? 'paused' : `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(0)} today`;
	chip.title = [
		u.limit ? `Usage limit reached${u.limit.resetsAt ? ', resets ' + new Date(u.limit.resetsAt * 1000).toLocaleString() : ''}.` : '',
		u.paused ? `Background work (coach, project map) is paused: ${u.paused}. Your own questions still run.` : '',
		`Today: about $${usd.toFixed(3)} in ${u.today?.turns || 0} turns (Claude Code's estimate).`,
		u.ceilingPercent == null && u.dailyUsd == null ? `Plan: ${plan}. No ceiling is set: background work never pauses for usage (Settings).`
			: `Plan: ${plan}. Background work pauses at ${[u.ceilingPercent != null ? `${u.ceilingPercent} %` : '', u.dailyUsd != null ? `$${u.dailyUsd} a day` : ''].filter(Boolean).join(' or at ')} (Settings).`,
		app.context ? `This conversation: ${app.context.percent ?? '?'} % of the context.` : '',
	].filter(Boolean).join('\n');
}
$('usage-chip').addEventListener('click', () => getJson('/api/usage').then(u => { app.usage = u; drawUsage(); toast($('usage-chip').title, 8000); }).catch(() => {}));

// ---------------------------------------------------------------------------------- boot

/**
 * checkStatus() - ask the server whether Claude Code is signed in and whether speech is set up.
 * The start screen says so only when something needs doing; speech being absent needs nothing
 * done, so it only stops the ask line from offering it.
 */
function checkStatus() {
	const lines = $('status-lines');
	const line = (cls, text) => {
		lines.textContent = '';
		const p = document.createElement('div'); p.className = cls; p.textContent = text;
		const again = document.createElement('button'); again.type = 'button'; again.className = 'ghost'; again.textContent = 'Check again';
		again.addEventListener('click', () => { lines.textContent = 'Checking …'; app.statusReady = checkStatus(); focusDoc(); });
		p.appendChild(again); lines.appendChild(p);
	};
	return getJson('/api/status').then(st => {
		lines.textContent = '';
		if (!st.claude.loggedIn) line('bad', `Claude Code: ${st.claude.error || 'not signed in'}. Run claude in a terminal and sign in.`);
		voice.available = !!st.voice;
		$('ask-input').placeholder = 'Ask about this passage' + (st.voice ? ' · hold Space to talk' : '');
		$('set-account').textContent = st.claude.loggedIn ? 'Answers come from the Claude account signed into Claude Code on this machine.' : 'Claude Code is not signed in.';
		app.server = st; app.usage = st.usage; drawUsage();
		if (!st.claude.loggedIn && app.doc) status(`Claude Code: ${st.claude.error || 'not signed in'}`, 'bad');
		if (store.get('audio', false) && voice.available) { $('audio').setAttribute('aria-pressed', 'true'); voice.setAudio(true); }
		for (const x of app.extensions) x.onStatus?.(st);
	}).catch(() => line('bad', 'The Margin server is not answering.'));
}

// Back from the terminal where the reader signed in: look again without being asked.
addEventListener('focus', () => { if (!app.doc && $('status-lines').firstChild) app.statusReady = checkStatus(); });

async function boot() {
	// The document opens first; the sign-in and speech checks arrive while it is already on screen.
	const ready = checkStatus();
	app.statusReady = ready;
	const plugins = await getJson('/api/plugins').then(r => r.plugins.map(n => '/plugins/' + n)).catch(() => []);          // the reader's own, from <config>/plugins/
	for (const mod of ['/gaze/index.js', '/workspace.js', '/connections.js', ...plugins]) {
		try { await loadExt(mod); }
		catch (err) {
			// A plugin of the reader's own that fails is reported and skipped; the reader goes on working.
			if (mod.startsWith('/plugins/')) { console.warn('plugin', mod, String(err)); toast(`Plugin ${mod.slice(9)} did not start: ${err.message || err}`, 6000); }
			else if (!/Failed to fetch|not found|404|Importing a module script failed|error loading dynamically imported module/i.test(String(err))) console.error('extension', mod, err);
		}
	}
	const doc = new URLSearchParams(location.search).get('doc');
	if (!doc) await showWelcome(); else await openDoc(doc);                 // a path that does not open leaves the start screen, with the reason under the box
	if (app.doc && store.get('side', false) && panes.size) setSide(true);
	booted = true;
	keys.watchTips($('bar'), $('askbar'));
	document.documentElement.dataset.ready = '1';
}
boot();
