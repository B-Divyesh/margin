/**
 * gaze/calib.js - the calibration procedure as a state machine. No camera, no DOM: the page draws
 * its view (screen.js) and a simulated reader follows the same view in the unit tests.
 *
 *   full, about 45 s:   dots (nine, 19 s) ─▶ pause (3 s) ─▶ move (head movement on the centre dot, up to 20 s)
 *                         ─▶ fit ─▶ check (four new dots, 7 s: the error shown to the reader) ─▶ done
 *   top-up, about 10 s: move (free, 6 s) ─▶ check (three dots, added after they were measured) ─▶ done
 *
 * Phase "move" is what makes head movement work afterwards: the reader keeps looking at one dot
 * and leans in, leans back, slides left and right, turns left and right and nods, so the fit
 * sees the same gaze point under every head posture. Skipping it keeps distance (the model's
 * structure carries it) and loses head turns.
 */
import { Gate, cleanDot, head, median } from './fan.js';

export const CAL = {
	grid: [[0.5, 0.5], [0.08, 0.1], [0.92, 0.1], [0.92, 0.9], [0.08, 0.9], [0.5, 0.1], [0.92, 0.5], [0.5, 0.9], [0.08, 0.5]],
	check: [[0.29, 0.3], [0.71, 0.7], [0.71, 0.3], [0.29, 0.7]],
	checkTopUp: [[0.2, 0.22], [0.8, 0.5], [0.35, 0.82]],
	settleMs: 1000,          // dot travel 450 ms + the eye arriving and settling; nothing is sampled in the first 500 ms after a jump
	sampleMs: 1000, need: 14, maxMs: 4000,      // per dot: at least this long and this many clean frames, at most maxMs
	minDot: 8, minDots: 7,   // a dot needs 8 frames after cleaning (else it is shown once more); a calibration needs 7 dots
	pauseMs: 3000, promptMinMs: 1200, promptMaxMs: 2600, moveMaxMs: 20000, moveSkipMs: 300,
	topUpMoveMs: 6000,
	prompts: ['in', 'back', 'left', 'right', 'turnL', 'turnR', 'up', 'down'],
	reach: { near: 0.88, far: 1.14, side: 3.5, turn: 7, nod: 5 },      // relative distance; cm; degrees
	speed: { z: 0.25, side: 15, turn: 20, nod: 20 },                   // per second: share of the distance; cm; degrees. Faster frames are dropped
	checkSettleMs: 700, checkMs: 1000,
	mad: 3,                  // within a dot, frames further than this many median absolute deviations from its median are dropped
};
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export class CalSession {
	/**
	 * @gaze: the Gaze to extend (web/gaze/learn.js)
	 * @o.mode:  'full' or 'topup'
	 * @o.place: (fx, fy) -> {x, y}: the SCREEN position of the point at these fractions of the window
	 * @o.aspect: camera picture width / height
	 */
	constructor(gaze, o = {}) {
		this.gaze = gaze; this.o = { mode: 'full', place: (fx, fy) => ({ x: fx * 1920, y: fy * 1080 }), aspect: 4 / 3, ...o };
		this.gate = new Gate(); this.phase = 'idle'; this.t = 0; this.k0 = 0;
		this.queue = []; this.retried = new Set(); this.buf = []; this.dots = new Map(); this.moveFrames = []; this.checkAll = []; this.checkClean = [];
		this.cover = { zLo: 1, zHi: 1, sideLo: 0, sideHi: 0, turnLo: 0, turnHi: 0, nodLo: 0, nodHi: 0 }; this.first = {};
		this.dot = null; this.prompt = null; this.pi = -1; this.skipped = false; this.result = null;
	}
	/** begin() - start at time @t (ms, the clock of the frame records). */
	begin(t) {
		this.t = this.t0 = t; this.k0 = this.gaze.nextK();
		if (this.o.mode === 'topup') { this.base = this.baseFrom(this.gaze.samples.filter(s => s.still)); this.enter('move'); }
		else { this.queue = CAL.grid.map((_, i) => i); this.enter('dots'); this.nextDot(); }
	}
	enter(phase) {
		this.phase = phase; this.tPhase = this.t; this.gate.reset(); this.prompt = null;
		if (phase === 'pause' || phase === 'move') this.show(0.5, 0.5, -1);
		if (phase === 'move') { this.sm = null; this.pi = -1; if (this.o.mode !== 'topup') this.nextPrompt(); }
		if (phase === 'check') { this.queue = (this.o.mode === 'topup' ? CAL.checkTopUp : CAL.check).map((_, i) => i); this.nextDot(); }
	}
	show(fx, fy, k) { const p = this.o.place(fx, fy); this.dot = { fx, fy, k, x: p.x, y: p.y, t: this.t, sampling: false }; this.buf = []; this.all = []; this.gate.reset(); }
	nextDot() {
		if (!this.queue.length) return this.phase === 'dots' ? this.endDots() : this.finish();
		const i = this.queue.shift(), g = this.phase === 'dots' ? CAL.grid : this.o.mode === 'topup' ? CAL.checkTopUp : CAL.check;
		this.show(g[i][0], g[i][1], i);
	}
	baseFrom(frames) {
		const hs = frames.map(s => head(s.e, this.o.aspect));
		return hs.length ? { iodc: median(hs.map(h => h.iodc)), turn: median(hs.map(h => h.turn)), nod: median(hs.map(h => h.nod)), x: median(hs.map(h => h.x)) } : null;
	}
	endDots() {
		const good = [...this.dots.values()].flat();
		if (this.dots.size < CAL.minDots) return this.fail('eyes');
		this.base = this.baseFrom(good);
		this.enter('pause');
	}
	fail(why) { this.phase = 'failed'; this.dot = null; this.result = { ok: false, why }; this.gaze.sessions--; }
	/** skip() - the reader skips the head-movement phase. */
	skip() { if (this.phase === 'pause' || this.phase === 'move') { this.skipped = this.phase === 'pause' || this.moveFrames.length < 40; this.endMove(); } }
	nextPrompt() { this.pi++; this.prompt = this.pi < CAL.prompts.length ? CAL.prompts[this.pi] : null; this.tPrompt = this.t; if (!this.prompt) this.endMove(); }
	endMove() {
		const g = this.gaze, add = [...this.dots.values()].flat();
		if (!(this.skipped && this.o.mode !== 'topup')) add.push(...this.moveFrames);
		if (this.o.mode === 'topup' && this.moveFrames.length < 20) return this.fail('eyes');
		g.extend(add); g.val = null;
		if (!g.fit({ loo: false })) return this.fail('fit');
		this.enter('check');
	}
	finish() {
		const g = this.gaze;
		const val = g.validate(this.checkAll);
		g.extend(this.checkClean);
		g.fit({ loo: true });
		const c = this.cover;
		this.phase = 'done'; this.dot = null;
		this.result = { ok: true, val, loo: g.loo || null, skipped: this.skipped, seconds: (this.t - this.t0) / 1000, dots: this.dots.size, frames: { dots: [...this.dots.values()].flat().length, move: this.skipped ? 0 : this.moveFrames.length, check: this.checkClean.length },
			cover: { near: c.zLo, far: c.zHi, side: [c.sideLo, c.sideHi], turn: [c.turnLo, c.turnHi], nod: [c.nodLo, c.nodHi] } };
	}
	/** bars - how much of each kind of head movement has been seen, 0..1: {dist, side, turn, nod}. */
	get bars() {
		const c = this.cover, r = CAL.reach, half = (v, goal) => clamp(v / goal, 0, 1) / 2;
		return { dist: half(1 - c.zLo, 1 - r.near) + half(c.zHi - 1, r.far - 1), side: half(-c.sideLo, r.side) + half(c.sideHi, r.side), turn: half(-c.turnLo, r.turn) + half(c.turnHi, r.turn), nod: half(-c.nodLo, r.nod) + half(c.nodHi, r.nod) };
	}
	/** view - what to draw: {phase, dot: {fx, fy, sampling} or null, prompt, bars, left: ms left of the movement phase}. */
	get view() {
		const moveMs = this.o.mode === 'topup' ? CAL.topUpMoveMs : CAL.moveMaxMs;
		return { phase: this.phase, dot: this.dot, prompt: this.prompt, bars: this.bars, left: this.phase === 'move' ? Math.max(0, moveMs - (this.t - this.tPhase)) : 0, step: this.dots.size + this.checkDone() };
	}
	checkDone() { return this.phase === 'check' ? (this.o.mode === 'topup' ? CAL.checkTopUp : CAL.check).length - this.queue.length - 1 : 0; }
	/** reached() - has the movement the current prompt asks for been seen? Sideways, turn and nod count in either direction first. */
	reached(p) {
		const c = this.cover, r = CAL.reach, f = this.first;
		const pair = (name, lo, hi, goal, second) => {
			if (!second) { if (-lo >= goal) { f[name] = 'lo'; return true; } if (hi >= goal) { f[name] = 'hi'; return true; } return false; }
			return f[name] === 'lo' ? hi >= goal : f[name] === 'hi' ? -lo >= goal : (-lo >= goal && hi >= goal);
		};
		switch (p) {
			case 'in': return c.zLo <= r.near;
			case 'back': return c.zHi >= r.far;
			case 'left': return pair('side', c.sideLo, c.sideHi, r.side, false);
			case 'right': return pair('side', c.sideLo, c.sideHi, r.side, true);
			case 'turnL': return pair('turn', c.turnLo, c.turnHi, r.turn, false);
			case 'turnR': return pair('turn', c.turnLo, c.turnHi, r.turn, true);
			case 'up': return pair('nod', c.nodLo, c.nodHi, r.nod, false);
			case 'down': return pair('nod', c.nodLo, c.nodHi, r.nod, true);
		}
		return true;
	}
	/**
	 * frame() - one frame record, in time order, with rec.closed set by the blink detector.
	 * Frames to learn from pass the hygiene gate (fan.js Gate); within a dot, outliers are removed
	 * when the dot ends.
	 */
	frame(rec) {
		if (!rec) return;
		const ph = this.phase, d = this.dot;
		if (ph === 'dots' || ph === 'check') {
			if (!d || !d.sampling) return;
			if (ph === 'check' && !rec.closed) this.all.push({ e: rec.e, x: d.x, y: d.y });
			for (const q of this.gate.push(rec, d.k)) if (q.tag === d.k) this.buf.push({ e: q.rec.e, x: d.x, y: d.y, k: this.k0 + (ph === 'check' ? 100 : 0) + d.k, t: q.rec.t, still: true });
		} else if (ph === 'move') {
			const b = this.base, h = head(rec.e, this.o.aspect); if (!b || rec.closed) { this.gate.push(rec); return; }
			const cur = { z: b.iodc / h.iodc, side: (h.x - b.x) * 6.3, turn: h.turn - b.turn, nod: h.nod - b.nod, t: rec.t };
			// Pose from one frame is noisy (a degree of turn at 640 px); speed is taken from a short running mean.
			let fast = false;
			if (this.sm) {
				const dt = Math.max(1, rec.t - this.sm.t) / 1000, a = 1 - Math.exp(-dt / 0.15), s = this.sm, was = { ...s };
				for (const k of ['z', 'side', 'turn', 'nod']) s[k] += a * (cur[k] - s[k]);
				s.t = rec.t;
				const v = CAL.speed; fast = Math.abs(s.z - was.z) / dt > v.z * s.z || Math.abs(s.side - was.side) / dt > v.side || Math.abs(s.turn - was.turn) / dt > v.turn || Math.abs(s.nod - was.nod) / dt > v.nod;
				const c = this.cover;
				c.zLo = Math.min(c.zLo, s.z); c.zHi = Math.max(c.zHi, s.z); c.sideLo = Math.min(c.sideLo, s.side); c.sideHi = Math.max(c.sideHi, s.side);
				c.turnLo = Math.min(c.turnLo, s.turn); c.turnHi = Math.max(c.turnHi, s.turn); c.nodLo = Math.min(c.nodLo, s.nod); c.nodHi = Math.max(c.nodHi, s.nod);
			} else this.sm = cur;
			if (fast || rec.t - this.tPhase < CAL.moveSkipMs) return;
			for (const q of this.gate.push(rec)) this.moveFrames.push({ e: q.rec.e, x: d.x, y: d.y, k: this.k0 + 50, t: q.rec.t, still: false });
		}
	}
	/** tick() - advance to time @t. Call it after every frame and at least ten times a second. */
	tick(t) {
		this.t = t;
		const ph = this.phase, d = this.dot, el = t - this.tPhase;
		if (ph === 'dots' || ph === 'check') {
			if (!d) return;
			const settle = ph === 'dots' ? CAL.settleMs : CAL.checkSettleMs, since = t - d.t - settle;
			if (!d.sampling) { if (since >= 0) d.sampling = true; return; }
			if (ph === 'dots') {
				if ((since >= CAL.sampleMs && this.buf.length >= CAL.need) || since >= CAL.maxMs) {
					const kept = cleanDot(this.buf, CAL.mad);
					if (kept.length >= CAL.minDot) this.dots.set(d.k, kept);
					else if (!this.retried.has(d.k)) { this.retried.add(d.k); this.queue.push(d.k); }
					this.nextDot();
				}
			} else if (since >= CAL.checkMs + this.gate.aroundMs || since >= CAL.maxMs) {
				this.checkAll.push(...this.all); this.checkClean.push(...cleanDot(this.buf, CAL.mad));
				this.nextDot();
			}
		} else if (ph === 'pause') { if (el >= CAL.pauseMs) this.enter('move'); }
		else if (ph === 'move') {
			if (this.o.mode === 'topup') { if (el >= CAL.topUpMoveMs) this.endMove(); return; }
			const pe = t - this.tPrompt;
			if (el >= CAL.moveMaxMs) this.endMove();
			else if ((pe >= CAL.promptMinMs && this.reached(this.prompt)) || pe >= CAL.promptMaxMs) this.nextPrompt();
		}
	}
}
