/**
 * gazesim.js - simulated sittings: a person (test/lib/sim3d.js) calibrates and then looks at targets.
 *
 * Shared by the unit tests (test/unit/gaze-*.test.js) and by scripts/gaze-sim.mjs, which prints the
 * figures of README section 6. A "context" is one sitting: a simulator, a blink detector, a clock.
 *
 *   frame()      one camera frame as a frame record (rec.closed set), or null when the face is lost
 *   step()       the same, null also when the eyes are closed
 *   dots(), headMove(), PROCS   the calibration procedures of the model comparison, kept so that its
 *                figures can be reproduced
 *   sitting()    the page's own calibration (web/gaze/calib.js) done by a simulated reader
 *   testStream(), score()       looks at random targets in a posture, and the errors of an estimator on them
 */
import { makePerson, makeSim, makeRng, DEG, SCREEN } from './sim3d.js';
import { BlinkDetector } from '../../web/gaze/core.js';
import { record, Fan } from '../../web/gaze/fan.js';

export { makePerson, SCREEN };
export const GRID9 = [[0.5, 0.5], [0.08, 0.1], [0.92, 0.1], [0.92, 0.9], [0.08, 0.9], [0.5, 0.1], [0.92, 0.5], [0.5, 0.9], [0.08, 0.5]];
export const GRID5 = [[0.5, 0.5], [0.08, 0.1], [0.92, 0.1], [0.92, 0.9], [0.08, 0.9]];

/**
 * makeCtx() - one sitting.
 * @person: from makePerson().  @simOpts: for makeSim() (screen, capture size, noise).  @seed: noise and habits of this sitting
 * @o.frameMs: time between processed frames (100: reading; 50: during calibration)
 */
export function makeCtx(person, simOpts = {}, seed = 1, o = {}) {
	const habits = makeRng(person.seed * 9973 + 5), sim = makeSim(person, { ...simOpts, noiseSeed: seed }), sc = sim.cfg.screen;
	return { sim, det: new BlinkDetector(), t: 0, rng: makeRng(seed * 7717 + person.seed * 31 + 3), nextBlink: 1200, lost: 0, frames: 0, closed: 0, frameMs: o.frameMs || 100,
		W: sc.wPx, H: sc.hPx, pxCm: sc.wPx / sc.wCm, size: [sim.cfg.captureW, sim.cfg.captureH],
		lagMs: 100 + 100 * habits.u(), last: { x: sc.wPx / 2, y: sc.hPx / 2 }, ou: [0, 0] };
}
/** frame() - one camera frame while the reader looks at screen pixel (gx, gy) sitting as @seat says. Return a frame record or null. */
export function frame(ctx, gx, gy, seat) {
	const { sim, rng } = ctx, t = ctx.t;
	if (t >= ctx.nextBlink) { sim.blink(t + rng.u() * 100, 90 + rng.u() * 110); ctx.nextBlink = t + Math.max(700, 3200 * Math.exp(rng.g() * 0.55)); }
	ctx.t += ctx.frameMs + (rng.u() - 0.5) * 0.16 * ctx.frameMs; ctx.frames++; ctx.last = { x: gx, y: gy };
	const fr = sim.frame(gx, gy, seat, t); if (!fr) { ctx.lost++; return null; }
	const rec = record({ lm: fr.lm, aspect: fr.aspect, size: ctx.size, matrix: fr.matrix, t }); if (!rec) { ctx.lost++; return null; }
	rec.closed = ctx.det.push(rec.e.ear, t).closed; rec.open = ctx.det.base ? rec.e.ear / ctx.det.base : null;
	if (rec.closed) ctx.closed++;
	return rec;
}
export function step(ctx, gx, gy, seat) { const rec = frame(ctx, gx, gy, seat); return rec && !rec.closed ? rec : null; }

const distOf = seat => seat?.dist ?? 60;
/** fixOffset() - a fixation lands about 0.4 degrees from its target. */
export const fixOffset = (ctx, seat) => { const s = Math.tan(0.4 * DEG) * distOf(seat) * ctx.pxCm; return { x: ctx.rng.g() * s, y: ctx.rng.g() * s }; };
export const smooth = u => 0.5 - 0.5 * Math.cos(Math.PI * Math.max(0, Math.min(1, u)));
export const mix = (a, b, u) => { const o = {}; for (const k of ['dist', 'dx', 'dy', 'yaw', 'pitch', 'roll']) { const d = k === 'dist' ? 60 : 0; o[k] = (a[k] ?? d) + ((b[k] ?? d) - (a[k] ?? d)) * u; } return o; };

// ---------------------------------------------------------------------------------- procedures of the model comparison
/** dots() - per dot 1 s to move and settle, then 14 frames with open eyes (4 s at most). Fills @out with {e, x, y, k, t, still, rec}. */
export function dots(ctx, grid, seat, kBase, out) {
	const { W, H } = ctx;
	grid.forEach(([fx, fy], i) => {
		const X = fx * W, Y = fy * H, off = fixOffset(ctx, seat), prev = ctx.last, t0 = ctx.t;
		while (ctx.t - t0 < 1000) { const on = ctx.t - t0 > 300; step(ctx, on ? X + off.x : prev.x, on ? Y + off.y : prev.y, seat); }
		const t1 = ctx.t; let got = 0;
		while (got < 14 && ctx.t - t1 < 4000) { const tt = ctx.t, p = step(ctx, X + off.x + ctx.rng.g() * 6, Y + off.y + ctx.rng.g() * 6, seat); if (p && tt - t1 >= 100) { out.push({ e: p.e, x: X, y: Y, k: kBase + i, t: tt, still: true, rec: p }); got++; } }
	});
}
/** move() - the reader changes posture over @ms, looking at the screen centre; nothing is recorded. */
export function move(ctx, from, to, ms) { const t0 = ctx.t; while (ctx.t - t0 < ms) step(ctx, ctx.W / 2, ctx.H / 2, mix(from, to, smooth((ctx.t - t0) / (ms * 0.7)))); }
/** headMove() - look at one dot and move the head through @keys = [[seconds, seat], ...]; amplitudes vary by run. */
export function headMove(ctx, keys, k, out, { ampScale = 1, sloppy = false, at = [0.5, 0.5] } = {}) {
	const { W, H } = ctx, t0 = ctx.t, amp = (0.75 + 0.45 * ctx.rng.u()) * ampScale, off = fixOffset(ctx, {}), end = keys.at(-1)[0] * 1000, X = at[0] * W, Y = at[1] * H;
	const scaled = keys.map(([s, seat]) => [s * 1000, Object.fromEntries(Object.entries(seat).map(([key, v]) => [key, key === 'dist' ? 60 + (v - 60) * amp : v * amp]))]);
	const glances = sloppy ? [0.25, 0.6, 0.85].map(u => ({ t: u * end, x: 60 + ctx.rng.u() * (W - 120), y: 40 + ctx.rng.u() * (H - 80) })) : [];
	while (ctx.t - t0 < end) {
		const tt = ctx.t, el = tt - t0; let i = 1; while (i < scaled.length - 1 && scaled[i][0] < el) i++;
		const seat = mix(scaled[i - 1][1], scaled[i][1], smooth((el - scaled[i - 1][0]) / (scaled[i][0] - scaled[i - 1][0])));
		ctx.ou = ctx.ou.map(v => v * 0.8 + (sloppy ? 36 : 9) * ctx.rng.g());           // the eyes hold the dot while the head moves, not perfectly
		const gl = glances.find(g => el >= g.t && el < g.t + 600);
		const p = step(ctx, gl ? gl.x : X + off.x + ctx.ou[0], gl ? gl.y : Y + off.y + ctx.ou[1], seat);
		if (p && el >= 300) out.push({ e: p.e, x: X, y: Y, k, t: tt, still: false });
	}
}
export const MOVE10 = [[0, {}], [1.2, { dist: 49 }], [3.0, { dist: 73 }], [4.2, {}], [5.2, { dx: -6 }], [6.8, { dx: 6 }], [7.6, {}], [8.4, { roll: -9 }], [9.4, { roll: 9 }], [10, {}]];
export const MOVE16 = [...MOVE10, [11, { yaw: -10 }], [12.4, { yaw: 10 }], [13.2, {}], [14, { pitch: -9 }], [15.2, { pitch: 9 }], [16, {}]];
// The same without tilting the head (roll is a rotation in the model, not a coefficient to learn).
export const MOVE14 = [[0, {}], [1.2, { dist: 49 }], [3.0, { dist: 73 }], [4.2, {}], [5.2, { dx: -6 }], [6.8, { dx: 6 }], [7.6, {}], [8.6, { yaw: -10 }], [10, { yaw: 10 }], [10.8, {}], [11.6, { pitch: -9 }], [12.8, { pitch: 9 }], [13.6, {}]];
const half = (keys, t0, t1) => { const part = keys.filter(([s]) => s >= t0 && s <= t1).map(([s, seat]) => [s - t0, seat]); return part; };

/** PROCS - calibration procedures of the model comparison. Each fills @out and leaves the clock at the end. */
export const PROCS = {
	'a': { label: '9 dots at one pose', run(ctx, out) { dots(ctx, GRID9, {}, 0, out); } },
	'a+d': { label: '9 dots + 10 s head movement (in, back, left, right, tilt)', run(ctx, out) { dots(ctx, GRID9, {}, 0, out); move(ctx, {}, {}, 3000); headMove(ctx, MOVE10, 300, out); } },
	'a+d2': { label: '9 dots + 16 s head movement on the centre dot (in, back, left, right, tilt, turn, nod)', run(ctx, out) { dots(ctx, GRID9, {}, 0, out); move(ctx, {}, {}, 3000); headMove(ctx, MOVE16, 300, out); } },
	'a+d2 timid': { label: '9 dots + 16 s head movement at half the amplitude', run(ctx, out) { dots(ctx, GRID9, {}, 0, out); move(ctx, {}, {}, 3000); headMove(ctx, MOVE16, 300, out, { ampScale: 0.5 }); } },
	'a+d2 badly': { label: '9 dots + 16 s head movement, eyes wander and leave the dot 3 times', run(ctx, out) { dots(ctx, GRID9, {}, 0, out); move(ctx, {}, {}, 3000); headMove(ctx, MOVE16, 300, out, { sloppy: true }); } },
	'a+d2 no tilt': { label: '9 dots + 13.6 s head movement without tilting', run(ctx, out) { dots(ctx, GRID9, {}, 0, out); move(ctx, {}, {}, 3000); headMove(ctx, MOVE14, 300, out); } },
	'a+2x8': { label: '9 dots + 16 s head movement, first half on a dot at (0.5, 0.3), second half at (0.5, 0.8)', run(ctx, out) { dots(ctx, GRID9, {}, 0, out); move(ctx, {}, {}, 3000); headMove(ctx, half(MOVE16, 0, 7.6), 300, out, { at: [0.5, 0.3] }); headMove(ctx, half(MOVE16, 7.6, 16), 301, out, { at: [0.5, 0.8] }); } },
	'a+2x16': { label: '9 dots + the whole 16 s head movement on each of two dots (32 s)', run(ctx, out) { dots(ctx, GRID9, {}, 0, out); move(ctx, {}, {}, 3000); headMove(ctx, MOVE16, 300, out, { at: [0.5, 0.3] }); headMove(ctx, MOVE16, 301, out, { at: [0.5, 0.8] }); } },
};
/** calibrate() - run one procedure for one person. Return {samples, seconds, lost}. */
export function calibrate(person, simOpts, proc, seed = 1) {
	const ctx = makeCtx(person, simOpts, seed), out = [];
	for (let i = 0; i < 12; i++) step(ctx, ctx.W / 2, ctx.H / 2, {});                  // the camera has been on for a moment
	const t0 = ctx.t; PROCS[proc].run(ctx, out);
	return { samples: out, seconds: (ctx.t - t0) / 1000, lost: ctx.lost / ctx.frames, ctx };
}

// ---------------------------------------------------------------------------------- test postures
const slouch = u => ({ dist: 60 + 14 * u, dy: -4 * u, dx: 3 * u, pitch: 6 * u, roll: 3 * u });
export const SCENARIOS = [
	{ id: 'same', group: 'same pose', seat: {} },
	{ id: 'd45', group: '45 cm', seat: { dist: 45 } }, { id: 'd55', group: '55 cm', seat: { dist: 55 } }, { id: 'd70', group: '70 cm', seat: { dist: 70 } }, { id: 'd85', group: '85 cm', seat: { dist: 85 } },
	{ id: 'left8', group: 'side 8 cm', seat: { dx: -8 } }, { id: 'right8', group: 'side 8 cm', seat: { dx: 8 } },
	{ id: 'up5', group: 'up/down 5 cm', seat: { dy: 5 } }, { id: 'down5', group: 'up/down 5 cm', seat: { dy: -5 } },
	{ id: 'yaw+', group: 'turn 10°', seat: { yaw: 10 } }, { id: 'yaw-', group: 'turn 10°', seat: { yaw: -10 } },
	{ id: 'yaw15+', group: 'turn 15°', seat: { yaw: 15 } }, { id: 'yaw15-', group: 'turn 15°', seat: { yaw: -15 } },
	{ id: 'pitch+', group: 'nod 10°', seat: { pitch: 10 } }, { id: 'pitch-', group: 'nod 10°', seat: { pitch: -10 } },
	{ id: 'slouch', group: 'slouch 10 min', seat: slouch, minutes: 10 },
];
export const GROUPS = [...new Set(SCENARIOS.map(s => s.group))];
/**
 * testStream() - @nFix looks of one second each at random targets. The first two frames of each look are not scored.
 * Return: frames [{rec, x, y, fix}] with the TRUE gaze point in screen pixels, and the share of frames with no face.
 */
export function testStream(person, simOpts, sc, seed, nFix = 40) {
	const ctx = makeCtx(person, simOpts, seed), frames = [], fn = typeof sc.seat === 'function', { W, H } = ctx;
	const seat0 = fn ? sc.seat(0) : sc.seat;
	for (let i = 0; i < 12; i++) step(ctx, W / 2, H / 2, seat0);
	const t0 = ctx.t, span = (sc.minutes || 0) * 60e3;
	for (let i = 0; i < nFix; i++) {
		if (span) ctx.t = t0 + span * i / nFix;
		const seat = fn ? sc.seat((ctx.t - t0) / span) : sc.seat;
		const tx = 60 + ctx.rng.u() * (W - 120), ty = 40 + ctx.rng.u() * (H - 80), off = fixOffset(ctx, seat);
		for (let j = 0; j < 10; j++) { const gx = tx + off.x + ctx.rng.g() * 6, gy = ty + off.y + ctx.rng.g() * 6, p = step(ctx, gx, gy, seat); if (p && j >= 2) frames.push({ rec: p, x: gx, y: gy, fix: i }); }
	}
	return { frames, lost: ctx.lost / ctx.frames };
}

export const pct = (a, q) => { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };
export const med = a => pct(a, 0.5);
export const newAcc = () => ({ ex: [], ey: [], fx: [], fy: [], conf: [], bad: 0 });
/**
 * score() - errors of a fitted estimator on a test stream: per frame (ex, ey), and per look (fx, fy: the
 * median of the look's estimates against the mean true point). Any object with estimate(rec) can be scored.
 */
export function score(est, frames, acc) {
	let cur = -1, bx = [], by = [], tx = 0, ty = 0;
	const flush = () => { if (bx.length >= 3) { acc.fx.push(Math.abs(med(bx) - tx / bx.length)); acc.fy.push(Math.abs(med(by) - ty / by.length)); } bx = []; by = []; tx = ty = 0; };
	for (const fr of frames) {
		const q = est.estimate(fr.rec); if (!q || !Number.isFinite(q.x) || !Number.isFinite(q.y)) { acc.bad++; continue; }
		if (fr.fix !== cur) { flush(); cur = fr.fix; }
		acc.ex.push(Math.abs(q.x - fr.x)); acc.ey.push(Math.abs(q.y - fr.y)); bx.push(q.x); by.push(q.y); tx += fr.x; ty += fr.y;
		if (q.conf != null) acc.conf.push(q.conf);
	}
	flush();
	return acc;
}
/** camPrior() - the camera as a screen position in pixels, from the screen's physical size: centred, 0.8 cm above the top edge. */
export const camPrior = sc => ({ x: sc.wPx / 2, y: -sc.camAboveCm * sc.hPx / sc.hCm });
/** fanFor() - a Fan with the camera prior of a simulated screen. */
export const fanFor = (sc = SCREEN, o = {}) => new Fan({ cam: camPrior(sc), ...o });

// ---------------------------------------------------------------------------------- the page's own calibration
import { CalSession } from '../../web/gaze/calib.js';
import { Gaze } from '../../web/gaze/learn.js';

// What the simulated reader does for each prompt of the head-movement phase: a change of seat, scaled by how boldly this reader moves.
const PROMPT_SEAT = { in: { dist: -11 }, back: { dist: 13 }, left: { dx: -6 }, right: { dx: 6 }, turnL: { yaw: -10 }, turnR: { yaw: 10 }, up: { pitch: -9 }, down: { pitch: 9 } };
const FREE = [{ dist: -6 }, { dist: 6 }, { dx: -3 }, { dx: 3 }, { yaw: -7 }, { yaw: 7 }, { pitch: -6 }, { pitch: 6 }];     // top-up: "move your head a little in every direction"
const KEYS = ['dist', 'dx', 'dy', 'yaw', 'pitch', 'roll'];
const full = seat => { const o = {}; for (const k of KEYS) o[k] = seat?.[k] ?? (k === 'dist' ? 60 : 0); return o; };

/**
 * sitting() - a simulated reader goes through the page's calibration (web/gaze/calib.js): looks at
 * each dot a reaction time after it appears, and moves the head as the prompts ask, at a human speed.
 * @o.mode: 'full' | 'topup'.  @o.skip: skip the head-movement phase.  @o.gaze: an estimator to extend.
 * @o.seat: the posture sat in.  @o.amp: boldness of the head movement (default: 0.75 to 1.2, by sitting).
 * @o.win: the window on the screen {x, y, w, h} in pixels (default: the whole screen).
 * @o.ctx: continue an existing sitting (the clock runs on).  @o.cal: overrides for the session.
 * Return: {gaze, result, seconds, ctx}.
 */
export function sitting(person, simOpts = {}, seed = 1, o = {}) {
	const ctx = o.ctx || makeCtx(person, simOpts, seed), sc = ctx.sim.cfg.screen, { W, H } = ctx;
	const win = o.win || { x: 0, y: 0, w: W, h: H }, seat0 = full(o.seat);
	const gaze = o.gaze || new Gaze({ cam: camPrior(sc), screen: { w: W, h: H } });
	const ses = new CalSession(gaze, { mode: o.mode || 'full', place: (fx, fy) => ({ x: win.x + fx * win.w, y: win.y + fy * win.h }), aspect: ctx.sim.aspect, ...o.cal });
	const keep = ctx.frameMs; ctx.frameMs = 50;                                      // the page reads 20 frames a second while calibrating
	if (!o.ctx) for (let i = 0; i < 24; i++) frame(ctx, W / 2, H / 2, seat0);          // the camera has been on for a moment
	const amp = o.amp ?? (0.75 + 0.45 * ctx.rng.u()), react = 250 + 100 * ctx.rng.u();
	let eye = { ...ctx.last }, target = null, tTarget = 0, off = { x: 0, y: 0 }, seat = { ...seat0 }, goal = { ...seat0 }, from = { ...seat0 }, tGoal = 0, durGoal = 1, prompt = null, tPrompt = 0, acted = null, free = -1;
	const t0 = ctx.t; ses.begin(ctx.t);
	if (o.skip === 'pause') ses.skip();
	while (ses.phase !== 'done' && ses.phase !== 'failed' && ctx.t - t0 < 180e3) {
		const v = ses.view, t = ctx.t;
		if (o.skip && v.phase === 'pause') ses.skip();
		// eyes: go to a new dot one reaction time after it appears
		if (v.dot && (!target || target.x !== v.dot.x || target.y !== v.dot.y)) { target = { x: v.dot.x, y: v.dot.y }; tTarget = t; }
		if (target && t - tTarget >= react && (eye.x !== target.x || eye.y !== target.y)) { eye = { ...target }; off = fixOffset(ctx, seat); }
		// head: act on a prompt 400 ms after it appears, at 13 cm/s and 14 degrees/s at most
		let want = null;
		if (v.phase === 'move' && ses.o.mode === 'topup') { const i = Math.floor((t - ses.tPhase) / 750) % FREE.length; if (i !== free) { free = i; prompt = 'free' + i; tPrompt = t - 400; } want = FREE[free]; }
		else if (v.prompt !== prompt) { prompt = v.prompt; tPrompt = t; }
		if (v.phase === 'move' && ses.o.mode !== 'topup') want = prompt ? PROMPT_SEAT[prompt] : null;
		if (prompt !== acted && t - tPrompt >= 400) {
			acted = prompt; from = { ...seat }; goal = { ...seat0 };
			if (want) for (const k in want) goal[k] = seat0[k] + want[k] * amp;
			durGoal = Math.max(400, ...KEYS.map(k => Math.abs(goal[k] - from[k]) / (k === 'dist' || k === 'dx' || k === 'dy' ? 13 : 14) * 1000)); tGoal = t;
		}
		const u = smooth((t - tGoal) / durGoal); for (const k of KEYS) seat[k] = from[k] + (goal[k] - from[k]) * u;
		ctx.ou = ctx.ou.map(q => q * 0.8 + (v.phase === 'move' ? 9 : 3.6) * ctx.rng.g());
		const rec = frame(ctx, eye.x + off.x + ctx.ou[0], eye.y + off.y + ctx.ou[1], seat);
		ses.frame(rec); ses.tick(ctx.t);
	}
	ctx.frameMs = keep;
	return { gaze, ses, result: ses.result, seconds: (ctx.t - t0) / 1000, ctx };
}

// ---------------------------------------------------------------------------------- the reader at work
/**
 * useSession() - the reader works for a while after calibrating: looks of one second at random
 * places of the window; every @o.every-th look ends with a click on the place looked at.
 * @ctx:   the sitting (the clock runs on from the calibration)
 * @users: [{gaze, learn, refit}] estimators fed the very same frames; learn: clicks become anchors;
 *         refit: the guarded refit runs when it is due
 * @o.looks: how many looks (default 120).  @o.every: a click every so many looks (default 4)
 * @o.wrong: share of the clicks made without looking: they land at a random place of the window
 * @o.seat:  (i, n) -> the posture during look i.  @o.win: the window on the screen
 * Return: per user {ex, ey, conf (one per look), used, ignored, tried, adopted, anchorsFactor}.
 */
export function useSession(ctx, users, o = {}) {
	const { W, H } = ctx, n = o.looks || 120, every = o.every || 4, win = o.win || { x: 0, y: 0, w: W, h: H }, seatOf = o.seat || (() => ({}));
	const out = users.map(() => ({ ex: [], ey: [], conf: [], used: 0, ignored: 0, tried: 0, adopted: 0, anchorsFactor: [] }));
	for (let i = 0; i < n; i++) {
		const seat = seatOf(i, n), tx = win.x + 60 + ctx.rng.u() * (win.w - 120), ty = win.y + 40 + ctx.rng.u() * (win.h - 80), off = fixOffset(ctx, seat), recs = [];
		for (let j = 0; j < 10; j++) { const rec = frame(ctx, tx + off.x + ctx.rng.g() * 6, ty + off.y + ctx.rng.g() * 6, seat); if (rec) recs.push(rec); }
		const click = (i + 1) % every === 0, wrong = click && ctx.rng.u() < (o.wrong || 0), t = ctx.t;
		const cx = wrong ? win.x + ctx.rng.u() * win.w : tx + ctx.rng.g() * 8, cy = wrong ? win.y + ctx.rng.u() * win.h : ty + ctx.rng.g() * 8;
		users.forEach((u, q) => {
			const est = recs.slice(2).filter(r => !r.closed).map(r => u.gaze.estimate(r)).filter(Boolean), a = out[q];
			if (est.length >= 3) { a.ex.push(Math.abs(med(est.map(e => e.x)) - tx - off.x)); a.ey.push(Math.abs(med(est.map(e => e.y)) - ty - off.y)); a.conf.push(med(est.map(e => e.conf))); a.anchorsFactor.push(u.gaze.confidence(recs[recs.length - 1], est[0].Z).f.anchors); }
			if (!click || !u.learn) return;
			const r = u.gaze.anchor(recs.filter(c => c.t >= t - 500 && c.t <= t - 100), cx, cy, t);
			if (r.used) a.used++; else a.ignored++;
			if (u.refit && u.gaze.refitDue()) { const f = u.gaze.refit(t); if (f) { a.tried++; if (f.adopted) a.adopted++; } }
		});
	}
	return out;
}
