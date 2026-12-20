/**
 * gaze/scrollui.js - what the scroll rules need to know about the page, and what the page shows of them.
 *
 *   keys, pointer, focus, caret, dialogs, selection ──▶ ui ─┐
 *   #doc and #askbar boxes, the text column ──▶ layout ─────┼──▶ ScrollGate (scroll.js) ──▶ pixels to scroll
 *   estimates in pane pixels ───────────────────────────────┘          │
 *                                                                      └──▶ why nothing moves: Eyes button, edge glow
 *
 * The rules themselves have no DOM (scroll.js) and are tested and simulated without a browser.
 */
import { ScrollGate } from './scroll.js';

const WHY = {
	off: 'scrolling by gaze is off', unsure: 'the estimate is unsure', drawing: 'Claude is pointing', talking: 'you are speaking', dialog: 'a dialog or menu is open',
	selection: 'text is selected', typing: 'the caret is in a field', keys: 'a key was pressed', bar: 'the pointer is over the question line', pointer: 'the pointer moved',
	answer: 'the page is showing an answer', focus: 'the window just got the focus', rearm: 'waiting for your eyes to be back in the text',
};
const CSS = '#gaze-cue{position:absolute;left:0;right:0;height:56px;pointer-events:none;opacity:0;transition:opacity .25s;z-index:3}' +
	'#gaze-cue[data-dir="1"]{bottom:0;background:linear-gradient(to top,color-mix(in srgb,var(--accent,#888) 28%,transparent),transparent)}' +
	'#gaze-cue[data-dir="-1"]{top:0;background:linear-gradient(to bottom,color-mix(in srgb,var(--accent,#888) 28%,transparent),transparent)}';
const FIELD = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], .xterm';

/**
 * attachScroll() - connect the scroll rules to the page.
 * @app: the application.  @G: the gaze module's state (state, low, stats).  @btn: the Eyes button.
 * Return: {gate, holds, frame(p, now, sigma), tick(now), manual(), reset(), ui(now), layout(), why()}.
 *         holds: a Set; any entry holds scrolling (for panes and tools that know the reader is busy).
 */
export function attachScroll(app, G, btn) {
	const $ = id => document.getElementById(id), view = app.view, gate = new ScrollGate();
	const S = { key: -1e9, pointer: -1e9, focus: performance.now(), auto: 0, turn: false, why: '', colAt: -1e9, col: null, home: app.store.get('gazehome', null), rehomed: 0 };
	const holds = new Set();
	const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
	const cue = document.createElement('div'); cue.id = 'gaze-cue'; cue.setAttribute('aria-hidden', 'true'); $('doc').parentElement.appendChild(cue);

	// Hands. A key or a moving pointer says the reader is doing something; their eyes go where the hands work.
	const onKey = e => { if (e.isTrusted) S.key = performance.now(); };
	let px = 0, py = 0;
	const onMove = e => { if (!e.isTrusted) return; if (e.type !== 'pointermove' || Math.hypot(e.screenX - px, e.screenY - py) > 6) { S.pointer = performance.now(); px = e.screenX; py = e.screenY; } };
	const hook = t => { t.addEventListener('keydown', onKey, true); for (const type of ['pointermove', 'pointerdown']) t.addEventListener(type, onMove, { capture: true, passive: true }); };
	hook(window);
	addEventListener('focus', () => { S.focus = performance.now(); });
	const hookDoc = () => { try { if (!view.dom) return; hook(view.dom); view.dom.addEventListener('pointerdown', e => { if (e.isTrusted) gate.engaged(); }, true); } catch { /* no document yet */ } };
	$('doc').addEventListener('load', () => { hookDoc(); reset(); }); if (view.dom?.body) hookDoc();
	// Claude's answer scrolls the page to itself (doc.js reveal()): that is neither the reader's hand nor ours.
	const was = view.hooks.onAutoScroll;
	view.hooks.onAutoScroll = (...a) => { S.auto = performance.now() + 1200; was?.(...a); };

	// Only what can be seen counts: the list of a closed palette stays in the page and is not hidden itself.
	const menuOpen = () => [...document.querySelectorAll('dialog[open], :popover-open, #calib, #gaze-rec, [role=menu], [role=dialog], [role=listbox]')].some(e => e.getClientRects().length);
	const active = () => { let a = document.activeElement; try { if (a === $('doc')) a = view.dom.activeElement || a; } catch { /* not ours */ } return a; };
	/** ui() - the page's state for held() in scroll.js. */
	function ui(now) {
		const a = active(), ask = a === $('ask-input');
		let sel = ''; try { sel = view.win.getSelection?.()?.toString() || getSelection().toString(); } catch { /* no document */ }
		return {
			off: app.settings.eyeScroll !== 'on' || !app.doc, low: G.low, busy: !!app.pointer?.busy,
			talking: !!app.talking?.() || /^transcrib/i.test($('ask-status')?.textContent || ''),
			dialog: holds.size > 0 || !!app.guide?.open || menuOpen(),
			selection: !!sel, field: !ask && !!a?.closest?.(FIELD), ask, askEmpty: ask && !a.value,
			lastKey: S.key, lastPointer: S.pointer, lastFocus: S.focus, auto: now < S.auto,
			// A pointer that was left over the question line after a click there says nothing ten seconds later: it counts for 5 s after it last moved.
			overBar: now - S.pointer < 5000 && $('askbar').matches(':hover'),
		};
	}
	/** layout() - the pane, the text column and the ask line, in pane pixels. The column is measured once a second. */
	function layout(now = performance.now()) {
		const r = $('doc').getBoundingClientRect(), bar = $('askbar').getBoundingClientRect(), h = view.win.innerHeight;
		if (now - S.colAt > 1000) {
			S.colAt = now; let l = Infinity, rt = -Infinity;
			for (const f of [0.2, 0.5, 0.8]) { const b = view.blockAtY(h * f), q = b && view.rectOf(b.id); if (q && q.width > 40) { l = Math.min(l, q.left); rt = Math.max(rt, q.right); } }
			S.col = l < rt ? [l, rt] : null;
		}
		return { h, w: r.width, textL: S.col ? S.col[0] : 0, textR: S.col ? S.col[1] : r.width, barTop: bar.top - r.top, barL: bar.left - r.left, barR: bar.right - r.left, left: r.left, top: r.top };
	}
	function reset() { gate.reset(); S.rehomed = 0; if (S.home) gate.sc.home = S.home * (view.win?.innerHeight || 800); show(); }
	function show() {
		const why = G.state === 'on' && app.doc ? gate.why : '';
		if (why !== S.why) { S.why = why; if (why) btn.dataset.hold = why; else delete btn.dataset.hold; }
		const c = gate.sc.cue, on = !why && c.dir && c.k > 0.25;
		cue.dataset.dir = on ? String(c.dir) : cue.dataset.dir || '1'; cue.style.opacity = on ? String(Math.min(1, c.k)) : '0';
	}
	reset();
	return {
		gate, holds, ui, layout, reset,
		/** why() - one line for the Eyes button's tooltip, '' when scrolling may move. */
		why: () => (S.why && S.why !== 'off' ? `Scrolling waits: ${WHY[S.why] || S.why}.` : ''),
		/** frame() - one unsmoothed estimate @p = {x, y} in window pixels. @sigma: its expected error, px. */
		frame(p, now, sigma) { if (!app.doc) return ''; const L = layout(now); return gate.frame({ x: p.x - L.left, y: p.y - L.top }, now, L, ui(now), sigma); },
		/** tick() - once per animation frame while eye tracking is on. Return: pixels scrolled. */
		tick(now) {
			const w = view.win, L = layout(now), max = view.dom.documentElement.scrollHeight - L.h;
			const turn = !$('ask-stop').hidden; if (turn && !S.turn) gate.sent(); S.turn = turn;       // a question was sent, by any way
			const dy = gate.tick(now, w.scrollY, max, L, ui(now));
			if (dy) { w.scrollBy(0, dy); G.stats.scrolled += dy; gate.expectY = w.scrollY; }
			// A scroll by hand teaches the reading line; keep it for the next sitting, as a fraction of the height.
			if (gate.sc.rehomed && gate.sc.rehomed !== S.rehomed) { S.rehomed = gate.sc.rehomed; S.home = gate.sc.home / L.h; app.store.set('gazehome', S.home); }
			show(); return dy;
		},
		manual() { gate.manual(performance.now()); },
	};
}
