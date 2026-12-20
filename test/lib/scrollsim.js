/**
 * scrollsim.js - a reader, a page and a distorted gaze estimate, driving the scroll rules.
 *
 * The estimate here is synthetic, so that its faults can be set exactly:
 *
 *     estimate = middle + g · (true − middle) + off + noise        g: gain (1 = exact, 0.5 = compressed)
 *                                                                   off: offset, px; noise: white, sd px,
 *                                                                   plus an optional slow wander
 *
 * Two controllers see the same traces:
 *   'new'   web/gaze/scroll.js (ScrollGate + IntentScroller), the shipped rules
 *   'old'   test/lib/oldscroll.js behind a port of the gating the page used with it
 *
 * Coordinates: pixels in the document pane; y = 0 is the top of the pane, the top bar lies at y < 0.
 * Used by test/unit/gaze-scroll.test.js and scripts/gaze-scroll.mjs. Accuracy under head movement
 * is not in this file: the physical simulator (sim3d.js) feeds the same rules in scripts/gaze-sim.mjs.
 */
import { OneEuro } from '../../web/gaze/core.js';
import { ScrollGate } from '../../web/gaze/scroll.js';
import { ScrollController } from './oldscroll.js';

export function rng(seed = 1) {
	let s = seed >>> 0;
	const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
	const gauss = () => { let u = 0; for (let i = 0; i < 12; i++) u += rnd(); return u - 6; };       // sd 1
	return { rnd, gauss };
}

/** geom() - the layout. Defaults: a maximised window on a 1920x1080 screen (pane 1000 px high, top bar 40). */
export function geom(o = {}) {
	const G = { h: 1000, topBar: 40, winW: 1920, docW: 1920, lineH: 28, askH: 47, askGap: 14, askW: 760, textW: 720, ...o };
	G.askTop = G.h - G.askGap - G.askH; G.askBot = G.h - G.askGap; G.askL = G.docW / 2 - G.askW / 2; G.askR = G.docW / 2 + G.askW / 2;
	G.textL = G.docW / 2 - G.textW / 2; G.textR = G.docW / 2 + G.textW / 2;
	G.cy = (G.h + G.topBar) / 2 - G.topBar; G.cx = G.winW / 2;                 // the middle of the window: estimates are compressed towards it
	G.L = { h: G.h, w: G.docW, textL: G.textL, textR: G.textR, barTop: G.askTop, barL: G.askL, barR: G.askR };
	return G;
}

/** makeOld() - the controller and gating of the release before: fixed zones, blocked only while the question box has the caret. */
export function makeOld(G, opts = {}) {
	const sc = new ScrollController(opts), fx = new OneEuro({ minCutoff: 0.7, beta: 0.002 }), fy = new OneEuro({ minCutoff: 0.7, beta: 0.002 });
	const blocked = ui => !!(ui.busy || ui.ask || ui.talking || ui.selection);
	let expectY = null;
	return {
		name: 'old', sc,
		frame(p, now, ui) {
			const x = fx.filter(p.x, now), y = fy.filter(p.y, now);
			const inDoc = x >= -40 && x <= G.docW + 40 && y >= -20 && y <= G.h + 20 && !(y > G.askTop && x > G.askL && x < G.askR);
			if (inDoc && !blocked(ui)) sc.sample(Math.max(0, Math.min(G.h, p.y)), now, G.h);
		},
		tick(now, scrollY, max, ui) {
			if (expectY !== null && Math.abs(scrollY - expectY) > 2) sc.manual(now);
			const dy = blocked(ui) ? (sc.manual(now - 1400), 0) : sc.step(now, G.h, { up: scrollY, down: max - scrollY });
			expectY = scrollY + dy; return dy;
		},
		manual(now) { sc.manual(now); }, sent() {},
		get v() { return sc.v; }, get cue() { return 0; },
	};
}
/** makeNew() - the shipped rules. @sigma: {v}: the error the estimator states for one estimate, px. */
export function makeNew(G, opts = {}, sigma = 0) {
	const gate = new ScrollGate(opts);
	return {
		name: 'new', gate, sc: gate.sc,
		frame(p, now, ui) { return gate.frame(p, now, G.L, ui, sigma.v); },
		tick(now, scrollY, max, ui) { return gate.tick(now, scrollY, max, G.L, ui); },
		manual(now) { gate.manual(now); }, sent() { gate.sent(); },
		get v() { return gate.sc.v; }, get cue() { const c = gate.sc.cue; return c.dir * c.k; },
	};
}

/**
 * run() - play a script.
 * @o.script: segments, in order. Each {type, ms, intent, ...flags}:
 *     read    {spl}                 read on, line by line (the eye follows the text when the page moves)
 *     follow  {f}                   keep looking at the line the reader is on, or at the text now at fraction f of the height
 *     lookAt  {f}                   jump to the text at fraction f of the height and keep looking at that text; reading goes on from it
 *     fix     {x, y}                look at a fixed place of the screen (ask line, top bar, side pane); y in pane pixels
 *     seekUp  {dist, fTop}          want text `dist` px above the top edge: look at fTop of the height until it shows, then follow it
 *     type    {}                    typing: 2.1 s on the question box, 0.9 s on the keyboard, repeated
 *     away    {}                    face not visible
 *     wheel   {dy}                  the reader turns the wheel (instant), ms = 0
 *   flags: ask (the question box has the caret), empty (it is empty), keys (keys are pressed), mouse (the pointer moves),
 *          sent (a question was sent at the start of this segment), talking, busy, selection, dialog, field, low, overBar
 *   intent: 'read' | 'hold' | 'up' | 'down': what the reader wants the page to do (for the measures)
 * @o.distort: {g, off, sd, slow, gx, offx, sdx}
 * @o.source: instead of the distortion, a function (gaze, t, seg) -> {x, y, sigma, low} or null that says what the
 *            estimator reports for a look at @gaze (pane pixels); see physical()
 * @o.ctl: 'new' | 'old'.  @o.sigma: stated error of one estimate (default: sd, at least 28 px)
 * Return: {trace, segs, ctl, G, rescues}.
 */
export function run(o) {
	const G = o.G || geom(), R = rng(o.seed || 1), D = { g: 1, off: 0, sd: 0, slow: 0, gx: 1, offx: 0, sdx: null, ...o.distort };
	if (D.sdx === null) D.sdx = 0.75 * D.sd;
	const sig = { v: o.sigma ?? Math.max(28, D.sd) };
	const ctl = o.ctl === 'old' ? makeOld(G, o.ctlOpts) : makeNew(G, o.ctlOpts, sig); o.onCtl?.(ctl);
	const fps = o.fps || 10, pageLines = o.pageLines || 4000, max = pageLines * G.lineH - G.h, dt = 1000 / 60;
	let scroll = o.startScroll ?? 0, docLine = o.startLine ?? 6, lineT0 = 0, lineDur = 3000;
	const ui = { ask: false, askEmpty: false, talking: false, busy: false, dialog: false, selection: false, field: false, low: false, overBar: false, auto: false, off: false, lastKey: -1e9, lastPointer: -1e9, lastFocus: -1e9 };
	let si = -1, seg = null, segT0 = 0, nextFrame = 0, nextBlink = 2500, nextKey = 0, slow = 0, target = null, fixDoc = null;
	const trace = [], segs = [], rescues = [];
	const total = o.script.reduce((a, s) => a + (s.ms || 0), 0);
	for (let t = 0; t < total; t += dt) {
		while (!seg || t - segT0 >= seg.ms) {
			if (seg) segs[si].t1 = t;
			si++; if (si >= o.script.length) { seg = null; break; }
			seg = o.script[si]; segT0 = t; segs.push({ ...seg, t0: t, t1: total, scroll0: scroll });
			if (seg.type === 'wheel') { scroll = Math.max(0, Math.min(max, scroll + seg.dy)); ctl.manual(t); }
			if (seg.type === 'read') { lineT0 = t; lineDur = seg.spl * 1000; }
			if (seg.type === 'lookAt') docLine = Math.round((scroll + seg.f * G.h - G.lineH / 2) / G.lineH);
			if (seg.type === 'seekUp') target = scroll - seg.dist;                              // document y of the text the reader wants
			fixDoc = seg.type === 'follow' && seg.f != null ? scroll + seg.f * G.h : null;
			if (seg.sent) ctl.sent(t);
		}
		if (!seg) break;
		for (const k of ['ask', 'talking', 'busy', 'selection', 'dialog', 'field', 'overBar']) ui[k] = !!seg[k];
		if (!o.source) ui.low = !!seg.low;
		ui.askEmpty = !!seg.empty;
		if (seg.keys && t >= nextKey) { ui.lastKey = t; nextKey = t + 110 + R.rnd() * 220; }
		if (seg.mouse) ui.lastPointer = t;
		// where the reader looks
		let gaze = null;
		if (seg.type === 'read') {
			if (t - lineT0 >= lineDur) { docLine++; lineT0 = t; lineDur = seg.spl * 1000 * (0.7 + R.rnd() * 0.6); }
			const prog = Math.min(1, (t - lineT0) / lineDur);
			gaze = { x: G.textL + prog * G.textW, y: docLine * G.lineH + G.lineH / 2 - scroll };
			// A line that has left the visible text cannot be read: the reader turns the wheel (counted as a rescue).
			if (o.rescue !== false && (gaze.y > G.askTop - G.lineH / 2 || gaze.y < 0)) { const dyw = gaze.y < 0 ? -300 : 300; scroll = Math.max(0, Math.min(max, scroll + dyw)); ctl.manual(t); rescues.push({ t, dy: dyw }); gaze.y = docLine * G.lineH + G.lineH / 2 - scroll; }
		} else if (seg.type === 'follow') gaze = { x: G.docW / 2, y: (fixDoc ?? docLine * G.lineH + G.lineH / 2) - scroll };
		else if (seg.type === 'lookAt') gaze = { x: G.docW / 2, y: docLine * G.lineH + G.lineH / 2 - scroll };
		else if (seg.type === 'fix') gaze = { x: seg.x ?? G.docW / 2, y: seg.y };
		else if (seg.type === 'seekUp') {
			const ty = target - scroll;                                                         // where the wanted text is on the screen
			gaze = ty < seg.fTop * G.h ? { x: G.docW / 2, y: seg.fTop * G.h } : { x: G.docW / 2, y: ty };
			if (ty >= seg.fTop * G.h) docLine = Math.round((target - G.lineH / 2) / G.lineH);
		} else if (seg.type === 'type') { const ph = (t - segT0) % 3000; gaze = ph < 2100 ? { x: G.docW / 2 - 150 + 300 * (ph / 2100), y: (G.askTop + G.askBot) / 2 } : null; }
		if (t >= nextFrame) {
			nextFrame = t + 1000 / fps + (R.rnd() - 0.5) * 16;
			slow += -slow * (1000 / fps) / 4000 + R.gauss() * D.slow * Math.sqrt(2 * (1000 / fps) / 4000);       // slow wander, time constant 4 s
			const blink = t >= nextBlink; if (blink) nextBlink = t + Math.max(900, 3200 * Math.exp(R.gauss() * 0.5));
			if (o.source) { const e = gaze && o.source(gaze, t, seg); if (e) { sig.v = e.sigma; ui.low = !!e.low; ctl.frame(e, t, ui); } }
			else if (gaze && !blink) ctl.frame({ x: G.cx + D.gx * (gaze.x - G.cx) + D.offx + R.gauss() * D.sdx, y: G.cy + D.g * (gaze.y - G.cy) + D.off + R.gauss() * D.sd + slow }, t, ui);
		}
		const dy = ctl.tick(t, scroll, max, ui); scroll += dy;
		trace.push({ t, scroll, dy, v: ctl.v, lineY: docLine * G.lineH + G.lineH / 2 - scroll, gazeY: gaze ? gaze.y : NaN, intent: seg.intent || (seg.type === 'read' ? 'read' : 'hold'), seg: si, cue: ctl.cue });
	}
	if (segs[si]) segs[si].t1 ??= total;
	return { trace, segs, ctl, G, rescues };
}

/** episodes() - separate movements of the page: {t0, t1, px (signed), dir, intent}. A movement ends after 250 ms without a pixel. */
export function episodes(trace) {
	const out = []; let cur = null, lastMove = -1e9;
	for (const p of trace) if (p.dy) {
		if (!cur || p.t - lastMove > 250 || Math.sign(p.dy) !== cur.dir) { cur = { t0: p.t, t1: p.t, px: 0, dir: Math.sign(p.dy), intent: p.intent, seg: p.seg }; out.push(cur); }
		cur.px += p.dy; cur.t1 = p.t; lastMove = p.t;
	}
	return out;
}

/**
 * measure() - what a reader would feel, from a trace between @from and @to (ms).
 * Return: startsPerMin (stop-starts), reversals, falseScrolls (movements the reader did not ask for: any while the
 * intent is 'hold', upward while reading, against the look while looking up or down), falsePx, rescues (wheel turns
 * because the line had left the visible text), inView, lineAt/lineLo/lineHi (where the line being read sits, share of
 * the height: median, 2nd and 98th percentile), moved, movingShare.
 */
export function measure(res, from = 0, to = Infinity) {
	const tr = res.trace.filter(p => p.t >= from && p.t < to), G = res.G, min = (tr.at(-1).t - tr[0].t) / 60000;
	let reversals = 0, last = 0, starts = 0, moving = false;
	for (const p of tr) { const s = Math.sign(p.v); if (s && last && s !== last) reversals++; if (s) last = s; const m = Math.abs(p.v) > 2; if (m && !moving) starts++; moving = m; }
	const eps = episodes(tr);
	const bad = eps.filter(e => e.intent === 'hold' || (e.intent === 'read' && e.dir < 0) || (e.intent === 'up' && e.dir > 0) || (e.intent === 'down' && e.dir < 0));
	const rd = tr.filter(p => p.intent === 'read'), ys = rd.map(p => p.lineY / G.h).sort((a, b) => a - b);
	const q = f => ys.length ? ys[Math.min(ys.length - 1, Math.floor(ys.length * f))] : NaN;
	return { rescues: (res.rescues || []).filter(r => r.t >= from && r.t < to).length, minutes: min, startsPerMin: starts / min, reversals, episodes: eps.length, falseScrolls: bad.length, falsePerMin: bad.length / min, falsePx: bad.reduce((a, e) => a + Math.abs(e.px), 0),
		inView: rd.length ? rd.filter(p => p.lineY > 0.06 * G.h && p.lineY < G.askTop - G.lineH / 2).length / rd.length : NaN, lineAt: q(0.5), lineLo: q(0.02), lineHi: q(0.98), moved: tr.at(-1).scroll - tr[0].scroll, movingShare: tr.filter(p => p.dy).length / tr.length };
}

/** respond() - for segment @k: ms from its start to the first pixel in direction @dir, ms to @px pixels, pixels moved with and against it. */
export function respond(res, k, dir, px = 100) {
	const s = res.segs[k], tr = res.trace.filter(p => p.t >= s.t0 && p.t < s.t1);
	let first = null, at = null, sum = 0, other = 0;
	for (const p of tr) { if (p.dy * dir > 0) { sum += Math.abs(p.dy); if (first === null) first = p.t - s.t0; if (at === null && sum >= px) at = p.t - s.t0; } else if (p.dy) other += Math.abs(p.dy); }
	return { first, at, moved: sum, against: other, ms: s.t1 - s.t0 };
}
/** segAbs() - pixels the page moved by itself during segment @k, both directions added. */
export const segAbs = (r, k) => { const s = r.segs[k]; return r.trace.filter(p => p.t >= s.t0 && p.t < s.t1).reduce((a, p) => a + Math.abs(p.dy), 0); };
export const segPx = (r, k) => { const s = r.segs[k]; return r.trace.filter(p => p.t >= s.t0 && p.t < s.t1).reduce((a, p) => a + p.dy, 0); };
export const med = a => { const s = a.filter(Number.isFinite).sort((p, q) => p - q); return s.length ? s[s.length >> 1] : NaN; };
export const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);

// ---------------------------------------------------------------------------------- scripted readers
const askXY = G => ({ x: G.docW / 2, y: (G.askTop + G.askBot) / 2 });
export const SCN = {
	/** reading() - plain reading from the top of a fresh page. */
	reading: (spl, seconds = 240) => ({ startLine: 1, startScroll: 0, script: [{ type: 'read', spl, ms: seconds * 1000 }] }),
	/** lookUp() - read, then want text `dist` px above the top edge: look at fTop of the height and wait. */
	lookUp: ({ spl = 3, fTop = 0.10, dist = 400, lead = 124, ms = 8000 } = {}) => ({ startLine: 1, startScroll: 0, script: [{ type: 'read', spl, ms: lead * 1000 }, { type: 'seekUp', dist, fTop, ms, intent: 'up' }, { type: 'read', spl, ms: 6000 }] }),
	/** lookDown() - read, then jump to the text at fraction f and keep looking at that text. */
	lookDown: ({ spl = 3, f = 0.88, lead = 124, ms = 8000 } = {}) => ({ startLine: 1, startScroll: 0, script: [{ type: 'read', spl, ms: lead * 1000 }, { type: 'lookAt', f, ms, intent: 'down' }, { type: 'read', spl, ms: 6000 }] }),
	/**
	 * askBox() - a typed question: [1] reach: eyes on the ask line while the hand moves the pointer there; [2] type 8 s;
	 * [3] watch: 4 s on the status above the box after sending; [4] back: read on for 30 s.
	 * @send: 'enter' (the caret stays in the now empty box) or 'button' (the Ask button: the caret leaves the box).
	 */
	askBox(G, { send = 'enter', reachMs = 1200, spl = 3, lead = 124 } = {}) {
		const a = askXY(G), after = send === 'enter' ? { ask: true, empty: true } : {};
		return { startLine: 1, startScroll: 0, script: [{ type: 'read', spl, ms: lead * 1000 }, { type: 'fix', ...a, ms: reachMs, mouse: true, intent: 'hold' }, { type: 'type', ms: 8000, ask: true, keys: true, intent: 'hold' },
			{ type: 'fix', ...a, ms: 4000, sent: true, ...after, intent: 'hold' }, { type: 'read', spl, ms: 30000, ...after }] };
	},
	/** askLook() - no hands: the reader only looks at the ask line for `ms`, then reads on. */
	askLook: (G, { ms = 3000, spl = 3, lead = 124 } = {}) => ({ startLine: 1, startScroll: 0, script: [{ type: 'read', spl, ms: lead * 1000 }, { type: 'fix', ...askXY(G), ms, intent: 'hold' }, { type: 'read', spl, ms: 10000 }] }),
	/** topBar() - look at a button in the top bar; with @hands the pointer moves there too. */
	topBar: (G, { hands = true, ms = 1800, spl = 3, lead = 124 } = {}) => ({ startLine: 1, startScroll: 0, script: [{ type: 'read', spl, ms: lead * 1000 }, { type: 'fix', x: G.docW - 200, y: -G.topBar / 2, ms, mouse: hands, intent: 'hold' }, { type: 'read', spl, ms: 10000 }] }),
	/** sidePane() - the Workspace is open; the reader looks at it at fraction f of the height, then reads on. */
	sidePane: (G, { f = 0.8, ms = 8000, spl = 3, lead = 124 } = {}) => ({ startLine: 1, startScroll: 0, script: [{ type: 'read', spl, ms: lead * 1000 }, { type: 'fix', x: G.docW + 0.5 * (G.winW - G.docW), y: f * G.h, ms, intent: 'hold' }, { type: 'read', spl, ms: 10000 }] }),
	/** stops() - read, then stop on the line being read for 20 s. */
	stops: ({ spl = 3, lead = 124 } = {}) => ({ startLine: 1, startScroll: 0, script: [{ type: 'read', spl, ms: lead * 1000 }, { type: 'follow', ms: 20000, intent: 'hold' }] }),
	/** stareMid() - from rest: look at one place of the pane for 56 s (a figure). */
	stareMid: (G, f = 0.45) => ({ startLine: Math.round((600 + 0.40 * G.h) / G.lineH), startScroll: 600, script: [{ type: 'read', spl: 3, ms: 6000 }, { type: 'follow', f, ms: 56000, intent: 'hold' }] }),
	/** glances() - reading with three glances a minute (300 to 450 ms) at the top bar, the clock corner and the bottom edge. */
	glances(G, { spl = 3, seconds = 180 } = {}) {
		const script = [{ type: 'read', spl, ms: 60000 }]; let k = 0;
		for (let t = 60; t < seconds; t += 20, k++) { const g = [{ x: 60, y: -20 }, { x: G.docW - 40, y: G.h - 8 }, { x: G.docW / 2, y: 6 }][k % 3]; script.push({ type: 'fix', ...g, ms: 300 + 50 * (k % 4), intent: 'hold' }, { type: 'read', spl, ms: 20000 - 300 - 50 * (k % 4) }); }
		return { startLine: 1, startScroll: 0, script };
	},
	/** session() - ten minutes of mixed use: reading, two typed questions, a 15 s stop, a top-bar click, a look up, a look at the ask line, glances. */
	session(G, spl = 3) {
		const a = askXY(G), rd = ms => ({ type: 'read', spl, ms });
		return { startLine: 1, startScroll: 0, script: [rd(70000),
			{ type: 'fix', x: 60, y: -20, ms: 400, intent: 'hold' }, rd(40000),
			{ type: 'fix', ...a, ms: 1200, mouse: true, intent: 'hold' }, { type: 'type', ms: 8000, ask: true, keys: true, intent: 'hold' }, { type: 'fix', ...a, ms: 4000, sent: true, ask: true, empty: true, intent: 'hold' }, { ...rd(60000), ask: true, empty: true },
			{ type: 'follow', ms: 15000, intent: 'hold' }, rd(45000),
			{ type: 'fix', x: G.docW - 200, y: -20, ms: 1800, mouse: true, intent: 'hold' }, rd(50000),
			{ type: 'seekUp', dist: 300, fTop: 0.08, ms: 7000, intent: 'up' }, rd(60000),
			{ type: 'fix', ...a, ms: 2500, intent: 'hold' }, rd(60000),
			{ type: 'fix', x: G.docW - 40, y: G.h - 8, ms: 350, intent: 'hold' }, rd(60000),
			{ type: 'fix', ...a, ms: 1000, mouse: true, intent: 'hold' }, { type: 'type', ms: 6000, ask: true, keys: true, intent: 'hold' }, { type: 'fix', ...a, ms: 3000, sent: true, intent: 'hold' }, rd(60000)] };
	},
};
/** play() - run scenario @scn with controller @ctl under distortion @d. */
export const play = (ctl, scn, d, seed = 1, G = geom(), extra = {}) => run({ ctl, seed, G, distort: d, script: scn.script.map(s => ({ ...s })), startLine: scn.startLine, startScroll: scn.startScroll, ...extra });

// ---------------------------------------------------------------------------------- the physical reader
import { makePerson, sitting, frame as simFrame } from './gazesim.js';
import { SCREEN13 } from './sim3d.js';

/**
 * physical() - a simulated person (sim3d.js) calibrates with the page's own procedure and then is
 * the source of estimates for run(): head, eyes, camera, landmark noise, the fan model, its
 * stated error and its confidence, as in the page.
 * @person, @seed: who, and which sitting.  @o.win: the window on the screen {x, y, w, h}; @o.top: height of the top bar
 * @o.noise: landmark noise, 1 = as the simulator assumes.  @o.seat: t -> posture after calibration.  @o.skip: skip the head-movement step
 * @o.distort: {g, off}: the reader's eyes go to middle + g (y - middle) + off instead of y (a calibration gone stale)
 * Return: null when the calibration failed, else {G (layout for run()), source, gaze, result}.
 */
export function physical(person, seed = 1, o = {}) {
	const win = o.win || { x: 320, y: 140, w: 1280, h: 800 }, top = o.top ?? 40;
	const sit = sitting(makePerson(person), { captureW: 640, captureH: 480, screen: SCREEN13 }, seed, { win, skip: o.skip });
	if (!sit.result.ok) return null;
	const { gaze, ctx } = sit, k = o.noise ?? 1; Object.assign(ctx.sim.cfg, { sigmaCrop: 0.5 * k, sigmaSrc: 0.2 * k });
	const G = geom({ h: win.h - top, topBar: top, winW: win.w, docW: o.docW || win.w, ...o.geom }), t0 = ctx.t, d = { g: 1, off: 0, ...o.distort };
	let conf = 1, low = false;
	const source = (p, t) => {
		ctx.t = t0 + t;
		const y = G.cy + d.g * (p.y - G.cy) + d.off;
		const rec = simFrame(ctx, win.x + p.x, win.y + top + y, o.seat ? o.seat(t) : {}), e = rec && !rec.closed && gaze.estimate(rec);
		if (!e) return null;
		conf += (e.conf - conf) * 0.2; low = low ? conf < 0.6 : conf < 0.5;                            // as web/gaze/index.js follows it
		return { x: e.x - win.x, y: e.y - win.y - top, sigma: Math.max(28, Math.min(240, e.sigma.y / Math.max(0.25, Math.min(1, conf * 2)))), low, conf };
	};
	return { G, source, gaze, result: sit.result, ctx };
}
