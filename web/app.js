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
import { Voice } from '/voice.js';
import { normalize as normFilter, nextChange, UNIT_LABEL } from '/lib/timefilter.js';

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

// ---------------------------------------------------------------------------------- ui bits

let toastTimer = 0;
/**
 * toast() - a short message at the top of the window.
 * @action: {label, run}: a button after the text; the toast then takes clicks until it goes.
 */
export function toast(text, ms = 3200, action = null) {
	const t = $('toast'); t.textContent = text;
	if (action) { const b = document.createElement('button'); b.type = 'button'; b.textContent = action.label; b.addEventListener('click', () => { t.classList.remove('on', 'act'); action.run(); }); t.append(' ', b); }
	t.classList.toggle('act', !!action); t.classList.add('on');
	clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on', 'act'), ms);
}
let statusTimer = 0;
export function status(text, cls = '', ms = 0) {
	const s = $('ask-status'); clearTimeout(statusTimer);
	s.hidden = !text; s.textContent = text || ''; s.className = cls;
	$('askbar').classList.toggle('dim', false);
	if (text && (ms || cls === 'bad')) statusTimer = setTimeout(() => status(''), ms || 6000);
}

const voice = new Voice(api, { status, toast });
const view = new DocView($('doc'), {
	extraStyle: SCENE_STYLE + POINTER_STYLE,
	onFocus: (b, source) => { updateChip(); for (const x of app.extensions) x.onFocus?.(b, source); },
	onSelection: () => updateChip(),
	onScroll: () => { scheduleChip(); for (const x of app.extensions) x.onScroll?.(); },
	onManualScroll: () => { for (const x of app.extensions) x.onManualScroll?.(); },
	onPointerMove: () => scheduleChip(),
	onKey: e => onKey(e),
	onRemove: id => removeEdit(id),
	onRun: cmd => { const handled = app.extensions.some(x => x.onRun?.(cmd)); if (!handled) { navigator.clipboard?.writeText(cmd); toast('Copied. Open the Workspace terminal to run it.'); } },
	onOpen: rel => openDoc(app.doc.dir + '/' + rel),
	mountScene: (host, content, edit) => { const p = mountScene(host, content, { id: edit.id, speak: text => voice.speak({ text }), autoplay: !!edit.live }); return !!p; },
	onReady: () => {},
});
const pointer = new Pointer(view, { speak: text => voice.speak({ text }), avoid: () => gazeAvoid() });
Object.assign(app, { view, voice, pointer, api, getJson, postJson, toast, status, store, ask, refreshFocus: () => scheduleChip(), talking: () => talk.recording });

function gazeAvoid() {
	const g = app.gaze; if (!g || Date.now() - g.t > 1500 || !g.inDoc) return [];
	const w = view.win.innerWidth; return [{ x: 0, y: g.y - 70, w, h: 140, weight: 3 }];
}

// ---------------------------------------------------------------------------------- focus chip

let chipTimer = 0;
const scheduleChip = () => { if (!chipTimer) chipTimer = setTimeout(() => { chipTimer = 0; updateChip(); }, 250); };
function updateChip() {
	if (!app.doc) return;
	const f = view.pickFocus(app.gaze);
	const chip = $('focus-chip');
	if (!f) { chip.textContent = ''; return; }
	if (f.source !== 'click' && f.source !== 'selection') view.setFocus(f.block.id, f.source === 'gaze' ? 'gaze' : 'auto');
	const sel = view.win.getSelection(); const st = sel && !sel.isCollapsed ? sel.toString().replace(/\s+/g, ' ').trim() : '';
	chip.textContent = '“' + (st || f.block.text).slice(0, 44).trim() + ((st || f.block.text).length > 44 ? '…' : '') + '”';
	chip.title = `Your question will be about this ${f.block.tag === 'code' ? 'code block' : 'passage'} (chosen by ${f.source}). Click a paragraph or select text to change it.`;
}

// ---------------------------------------------------------------------------------- asking

/**
 * ask() - send a question about the current focus.
 * @question: text.  @o: {spoken, deep, focus} - focus overrides pickFocus().
 */
export /** askExtras() - what extensions add to a question. Their `extra` lists ({name, text}) are joined; other keys are merged. */
function askExtras() {
	const out = {}, extra = [];
	for (const x of app.extensions) { let r; try { r = x.onAsk?.(); } catch (e) { console.warn('plugin onAsk failed', e); } if (!r) continue; if (Array.isArray(r.extra)) extra.push(...r.extra); delete r.extra; Object.assign(out, r); }
	if (extra.length) out.extra = extra;
	return out;
}
async function ask(question, o = {}) {
	question = String(question || '').trim();
	if (!question || !app.doc) return;
	const f = o.focus || view.pickFocus(app.gaze);
	if (!f) { status('Nothing to ask about yet.', 'bad'); return; }
	const ctx = view.context(f.block.id);
	const sel = view.win.getSelection();
	const turn = rid('t');
	app.turns.set(turn, { question, focusId: f.block.id, ops: new Map(), made: [], t0: performance.now(), spoken: !!o.spoken });
	pointer.stop(); voice.stopSpeaking();
	status(o.spoken ? `“${question.slice(0, 80)}”` : 'asking …');
	$('ask-stop').hidden = false; $('ask-send').disabled = true;
	const slim = b => ({ id: b.id, tag: b.tag, text: b.text });
	try {
		await postJson(`/api/doc/${app.doc.id}/ask`, {
			turn, question, spoken: !!o.spoken,
			focus: { block: ctx.block, source: f.source, confidence: f.confidence, line: f.line || '', alternatives: (f.alternatives || []).map(slim) },
			selection: sel && !sel.isCollapsed ? sel.toString().slice(0, 1500) : '',
			nearby: ctx.nearby, position: ctx.position, edits: ctx.edits,
			model: app.settings.model, effort: o.deep ? 'high' : app.settings.effort,
			...askExtras(),          // e.g. what the workspace shows
		});
	} catch (err) { endTurn(turn, { ok: false, error: String(err.message) }); }
}

function onClaude(ev) {
	const turn = app.turns.get(ev.turn); if (!turn) return;
	if (ev.type === 'status') { status(ev.text === 'looking' ? `looking at ${ev.detail ? ev.detail.split('/').pop() : 'the document'} …` : ev.text === 'writing' ? 'writing …' : ev.text === 'thinking' ? 'thinking …' : 'asking …'); return; }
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
	if (r.ok && !turn.made.length && r.stray && ![...turn.ops.values()].length) {      // Claude ignored the format: show its text as a note
		const edit = { id: rid('e'), t: Date.now(), turn: id, tag: 'note', attrs: {}, anchor: view.anchorFor(turn.focusId), question: turn.question, content: r.stray };
		if (view.apply(edit)) { turn.made.push(edit.id); postJson(`/api/doc/${app.doc.id}/edits`, edit).catch(() => {}); voice.speak({ html: r.stray }); }
	}
	$('ask-stop').hidden = true; $('ask-send').disabled = false;
	turn.result = r; turn.ms = performance.now() - turn.t0;
	app.turnsDone = (app.turnsDone || 0) + 1;
	if (!r.ok) status(r.error === 'stopped' ? 'stopped' : `Claude: ${r.error || 'no answer'}`, 'bad');
	else if (!turn.made.length && !pointer.busy) status('No edit was made. Try asking more specifically.', 'bad');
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

let filterTimer = 0;
function setFilter(patch) {
	app.filter = normFilter({ ...app.filter, ...patch });
	if (app.doc) store.set('filter.' + app.doc.id, app.filter);
	$('edits-group').dataset.mode = app.filter.mode;
	for (const b of document.querySelectorAll('#edits-group .seg button')) b.setAttribute('aria-checked', String(b.dataset.mode === app.filter.mode));
	if (document.activeElement !== $('recent-n')) $('recent-n').value = app.filter.amount;
	$('recent-unit').value = app.filter.unit;
	view.setFilter(app.filter);
	refreshCounts();
}
function refreshCounts() {
	if (!app.doc) return;
	const { total, hidden } = view.refreshFilter();
	$('edit-count').textContent = total ? (hidden ? `${total - hidden} of ${total} shown` : `${total} edit${total > 1 ? 's' : ''}`) : '';
	clearTimeout(filterTimer);
	const next = nextChange(view.editTimes(), app.filter);
	if (next != null) filterTimer = setTimeout(refreshCounts, Math.min(next + 50, 2 ** 31 - 1));
}
for (const b of document.querySelectorAll('#edits-group .seg button')) b.addEventListener('click', () => setFilter({ mode: b.dataset.mode }));
$('recent-n').addEventListener('input', e => { if (e.target.value) setFilter({ amount: e.target.value, mode: 'recent' }); });
// Focusing the number selects it, so typing replaces the old value instead of extending it.
$('recent-n').addEventListener('focus', e => e.target.select());
$('recent-n').addEventListener('mousedown', e => { const n = e.target; if (document.activeElement !== n) { e.preventDefault(); n.focus(); n.select(); } });      // a click must not turn the selection into a caret
$('recent-n').addEventListener('change', e => { e.target.value = app.filter.amount; });
$('recent-unit').addEventListener('change', e => setFilter({ unit: e.target.value, mode: 'recent' }));

// ---------------------------------------------------------------------------------- documents

export async function openDoc(path) {
	let res;
	try { res = await postJson('/api/open', { path, model: app.settings.model, effort: app.settings.effort }); } catch (err) { toast(err.message, 5000); return false; }
	app.es?.close(); pointer.stop(); voice.stopSpeaking();
	app.doc = res.doc; app.turns.clear();
	$('welcome').hidden = true;
	await view.load(res.doc, res.edits);
	document.title = res.doc.title + ' · Margin';
	$('doc-title').textContent = res.doc.title; $('doc-title').title = res.doc.path;
	$('askbar').hidden = false;
	history.replaceState(null, '', '/?doc=' + encodeURIComponent(res.doc.path));
	app.filter = normFilter(store.get('filter.' + res.doc.id, { mode: 'all', amount: 30, unit: 'min' }));
	setFilter({});
	postJson(`/api/doc/${res.doc.id}/blocks`, { blocks: view.blockList() }).catch(() => {});
	app.es = new EventSource(`/api/doc/${res.doc.id}/events`);
	app.es.onmessage = m => {
		const ev = JSON.parse(m.data);
		if (ev.kind === 'claude') { if (ev.type === 'turn_end') endTurn(ev.turn, ev); else onClaude(ev); }
		else for (const x of app.extensions) x.onEvent?.(ev);
	};
	updateChip();
	for (const x of app.extensions) x.onDoc?.(res.doc);
	return true;
}

async function showWelcome() {
	app.es?.close(); app.doc = null;
	$('doc').hidden = true; $('askbar').hidden = true; $('welcome').hidden = false;
	$('doc-title').textContent = 'No document'; document.title = 'Margin';
	history.replaceState(null, '', '/');
	const { docs } = await getJson('/api/recent').catch(() => ({ docs: [] }));
	const ul = $('recent'); ul.textContent = '';
	for (const d of docs) {
		const li = document.createElement('li'), b = document.createElement('button');
		const t = document.createElement('span'); t.className = 't'; t.textContent = d.title || d.path.split('/').pop();
		const p = document.createElement('span'); p.className = 'p'; p.textContent = d.path;
		const n = document.createElement('span'); n.className = 'n'; n.textContent = d.edits ? `${d.edits} edit${d.edits > 1 ? 's' : ''}` : '';
		b.append(t, n, p); b.addEventListener('click', () => openDoc(d.path)); li.appendChild(b); ul.appendChild(li);
	}
	if (!docs.length) ul.innerHTML = '<li class="muted" style="padding:9px 4px">Nothing yet. Open a document above, or run <code>margin file.html</code>.</li>';
	$('open-path').focus();
}
$('open-form').addEventListener('submit', e => { e.preventDefault(); const p = $('open-path').value.trim(); if (p) openDoc(p); });
$('home').addEventListener('click', showWelcome);

// ---------------------------------------------------------------------------------- keys

// A checkbox, radio button or button takes no text: single-key shortcuts still work after clicking one.
const isTyping = e => { const t = e.target; return !!(t?.closest?.('input:not([type=checkbox],[type=radio],[type=button],[type=range]), textarea, select, [contenteditable=""], [contenteditable="true"], .xterm, dialog')); };
const talk = voice.bindTalkKey({
	isTyping,
	onTap: () => view.win.scrollBy({ top: view.win.innerHeight * 0.85, behavior: 'smooth' }),
	onText: text => ask(text, { spoken: true }),
	onStart: () => { app.talkFocus = view.pickFocus(app.gaze); },
});
function onKey(e) {
	if (e.type === 'keyup') { talk.keyup(e); return; }
	if (!app.doc) return;
	if (talk.keydown(e)) return;
	if (e.key === 'Escape') {
		if (pointer.busy) pointer.stop();
		else if (!$('ask-stop').hidden) stop();
		else if (voice.playing) voice.stopSpeaking();
		else if (document.activeElement === $('ask-input')) $('ask-input').blur();
		return;
	}
	if (isTyping(e) || e.ctrlKey || e.metaKey || e.altKey) return;
	const w = view.win, page = w.innerHeight * 0.85;
	const scroll = { ArrowDown: 60, ArrowUp: -60, PageDown: page, PageUp: -page }[e.key];
	if (e.key === '/') { e.preventDefault(); $('ask-input').focus(); }
	else if (e.key === 'h') setFilter({ mode: app.filter.mode === 'none' ? 'all' : 'none' });
	else if (e.key === 'ArrowRight' && pointer.busy) pointer.skip();
	else if (scroll && e.view === window) { e.preventDefault(); w.scrollBy({ top: scroll }); for (const x of app.extensions) x.onManualScroll?.(); }
	else if ((e.key === 'Home' || e.key === 'End') && e.view === window) { e.preventDefault(); w.scrollTo({ top: e.key === 'Home' ? 0 : view.dom.documentElement.scrollHeight }); }
	else for (const x of app.extensions) x.onKey?.(e);
}
document.addEventListener('keydown', onKey);
document.addEventListener('keyup', onKey);

async function stop() { try { await postJson(`/api/doc/${app.doc.id}/stop`, {}); } catch { /* nothing to stop */ } }
$('ask-stop').addEventListener('click', stop);
$('ask-send').addEventListener('click', () => { const v = $('ask-input').value; $('ask-input').value = ''; ask(v); });
$('ask-deep').addEventListener('click', () => { const v = $('ask-input').value; $('ask-input').value = ''; ask(v || 'Explain this in depth, step by step, with a worked example.', { deep: true }); });
$('ask-input').addEventListener('keydown', e => {
	if (e.key === 'Enter') { e.preventDefault(); const v = e.target.value; e.target.value = ''; ask(v, { deep: e.shiftKey }); }
});
$('focus-chip').addEventListener('click', () => { const f = view.pickFocus(app.gaze); if (f) view.reveal(f.block.id); });

// ---------------------------------------------------------------------------------- toggles

$('audio').addEventListener('click', () => {
	const on = $('audio').getAttribute('aria-pressed') !== 'true';
	if (on && !voice.available) { toast('Audio needs a Mistral API key. See the README, section "Speech".', 5000); return; }
	$('audio').setAttribute('aria-pressed', String(on)); voice.setAudio(on); store.set('audio', on);
	toast(on ? 'Audio on: edits are read aloud.' : 'Audio off: text only.');
});

// side pane: extensions register tabs with app.addPane()
const panes = new Map();
app.addPane = ({ id, title, mount, onShow, onHide }) => {
	const tab = document.createElement('button'); tab.role = 'tab'; tab.textContent = title; tab.dataset.id = id; tab.setAttribute('aria-selected', 'false');
	const el = document.createElement('div'); el.className = 'pane'; el.id = 'pane-' + id;
	$('side-tabs').appendChild(tab); $('side-body').appendChild(el);
	panes.set(id, { id, tab, el, mount, onShow, onHide, mounted: false });
	tab.addEventListener('click', () => app.showPane(id));
};
app.showPane = id => {
	const p = panes.get(id); if (!p) return;
	app.pane = id;                              // set first: setSide() opens a pane only when none is chosen
	if (!app.sideOpen) setSide(true);
	for (const q of panes.values()) { const on = q === p; if (!on && q.el.classList.contains('on')) q.onHide?.(); q.el.classList.toggle('on', on); q.tab.setAttribute('aria-selected', String(on)); }
	if (!p.mounted) { p.mounted = true; p.mount(p.el); }
	p.onShow?.(); app.pane = id; store.set('pane', id);
};
app.markPane = (id, on) => { const p = panes.get(id); if (!p) return; let d = p.tab.querySelector('.dot'); if (on && !d) { d = document.createElement('span'); d.className = 'dot'; p.tab.appendChild(d); } else if (!on) d?.remove(); };
function setSide(on) {
	if (on && !panes.size) { toast('No workspace plugins are loaded.'); return; }
	$('side').hidden = $('split').hidden = !on; $('stage').classList.toggle('split', on);
	$('side-toggle').setAttribute('aria-pressed', String(on)); app.sideOpen = on; store.set('side', on);
	if (on && !app.pane) app.showPane(store.get('pane', null) && panes.has(store.get('pane')) ? store.get('pane') : panes.keys().next().value);
	for (const x of app.extensions) x.onLayout?.();
}
app.setSide = setSide;
$('side-toggle').addEventListener('click', () => setSide(!app.sideOpen));
{
	const split = $('split'); let drag = false;
	const w0 = store.get('docWidth', null); if (w0) $('stage').style.setProperty('--doc-w', w0);
	split.addEventListener('pointerdown', e => { drag = true; split.classList.add('drag'); split.setPointerCapture(e.pointerId); $('doc').style.pointerEvents = 'none'; });
	split.addEventListener('pointermove', e => { if (!drag) return; const pct = Math.min(80, Math.max(25, (e.clientX / innerWidth) * 100)).toFixed(1) + '%'; $('stage').style.setProperty('--doc-w', pct); store.set('docWidth', pct); });
	const end = () => { if (!drag) return; drag = false; split.classList.remove('drag'); $('doc').style.pointerEvents = ''; for (const x of app.extensions) x.onLayout?.(); };
	split.addEventListener('pointerup', end); split.addEventListener('pointercancel', end);
}

$('settings').addEventListener('click', () => {
	$('set-model').value = app.settings.model; $('set-effort').value = app.settings.effort; $('set-scroll').value = app.settings.eyeScroll; $('set-gazedot').checked = !!app.settings.gazeDot;
	$('settings-dlg').showModal();
});
$('settings-dlg').addEventListener('close', () => {
	Object.assign(app.settings, { model: $('set-model').value, effort: $('set-effort').value, eyeScroll: $('set-scroll').value, gazeDot: $('set-gazedot').checked });
	store.set('settings', app.settings);
	for (const x of app.extensions) x.onSettings?.(app.settings);
});

// ---------------------------------------------------------------------------------- boot

async function boot() {
	// The document opens first; the sign-in and speech checks arrive while it is already on screen.
	const lines = $('status-lines');
	const line = (cls, text) => { const p = document.createElement('div'); p.className = cls; p.textContent = text; lines.appendChild(p); };
	const ready = getJson('/api/status').then(st => {
		line(st.claude.loggedIn ? 'ok' : 'bad', st.claude.loggedIn ? `Claude Code: signed in${st.claude.subscriptionType ? ` (${st.claude.subscriptionType})` : ''}.` : `Claude Code: ${st.claude.error || 'not signed in. Run `claude` once and sign in.'}`);
		line(st.voice ? 'ok' : 'muted', st.voice ? 'Speech: Voxtral key found. Audio is off until you turn it on.' : 'Speech: no Mistral key. Typing works; talking and audio are disabled.');
		voice.available = !!st.voice;
		$('set-account').textContent = st.claude.loggedIn ? 'Answers come from the Claude account signed into Claude Code on this machine.' : 'Claude Code is not signed in.';
		app.server = st;
		if (!st.claude.loggedIn && app.doc) status(`Claude Code: ${st.claude.error || 'not signed in'}`, 'bad');
		if (store.get('audio', false) && voice.available) { $('audio').setAttribute('aria-pressed', 'true'); voice.setAudio(true); }
		for (const x of app.extensions) x.onStatus?.(st);
	}).catch(() => line('bad', 'The Margin server is not answering.'));
	app.statusReady = ready;
	const plugins = await getJson('/api/plugins').then(r => r.plugins.map(n => '/plugins/' + n)).catch(() => []);          // the reader's own, from <config>/plugins/
	for (const mod of ['/gaze/index.js', '/workspace.js', ...plugins]) {
		try { const m = await import(mod); const x = await m.init(app); if (x) app.extensions.push(x); }
		catch (err) {
			// A plugin of the reader's own that fails is reported and skipped; the reader goes on working.
			if (mod.startsWith('/plugins/')) { console.warn('plugin', mod, String(err)); toast(`Plugin ${mod.slice(9)} did not start: ${err.message || err}`, 6000); }
			else if (!/Failed to fetch|not found|404|Importing a module script failed|error loading dynamically imported module/i.test(String(err))) console.error('extension', mod, err);
		}
	}
	const doc = new URLSearchParams(location.search).get('doc');
	if (!(doc && await openDoc(doc))) await showWelcome();
	if (app.doc && store.get('side', false) && panes.size) setSide(true);
	document.documentElement.dataset.ready = '1';
}
boot();
