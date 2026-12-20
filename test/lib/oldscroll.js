/**
 * oldscroll.js - the scroll controller Margin shipped before the glide rules (web/gaze/scroll.js).
 *
 * Kept out of the shipped code, as the baseline of the comparison in test/lib/scrollsim.js and
 * scripts/gaze-scroll.mjs: proportional speed from three fixed zones of the window plus a learned
 * reading pace. It fails when the estimate is compressed or offset (the up zone is never
 * entered) and at the noise of the physical simulator (README 6.6).
 */
const median = a => { const s = [...a].sort((p, q) => p - q), n = s.length; return n ? (n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };

/**
 * ScrollController - turn the reader's vertical gaze into smooth scrolling.
 *
 *   0 ┌──────────────┐
 *     │   up zone    │  gaze rests here  -> scroll up
 *     ├──────────────┤  anchor - dead
 *     │              │
 *     │  quiet band  │  gaze rests here  -> stand still, or keep the learned reading pace
 *     │              │
 *     ├──────────────┤  anchor + dead
 *     │  down zone   │  gaze rests here  -> scroll down, faster the lower it is
 *   h └──────────────┘
 *
 * Speed = pace + push.
 *   push  proportional (plus a square term) to how far the gaze is outside the quiet band.
 *         It handles jumps: looking at the bottom brings that text up.
 *   pace  the reader's own speed, learned: it grows while the line being read keeps sinking
 *         below the band and shrinks when the text has risen above the anchor. During steady
 *         reading the page therefore glides at the reading speed instead of moving in steps.
 *         When the reader stops moving down through the text the pace is let go within about a second.
 *
 * The position used is the median of the last windowMs (1 s) of gaze, and a far-away sample
 * counts only after the gaze has stayed there for holdMs, so a glance or a bad frame moves
 * nothing. Leaving the band must last dwellMs before push starts. The speed follows its
 * target through a low-pass and is never reversed without first coming to rest. Manual
 * scrolling silences the controller for manualPauseMs and forgets the pace.
 */
export class ScrollController {
	constructor(o = {}) {
		this.o = {
			anchor: 0.40, dead: 0.15,                    // quiet band: 25 %..55 % of the height
			g1: 0.35, g2: 0.006, vmaxDown: 520, vmaxUp: 380,
			ki: 0.04, kd: 0.05, paceMax: 140, paceCap: 40, jumpPx: 60, leakS: 25,
			progPx: 50, progMinS: 2.5, progMaxS: 8, stallFrac: 0.6, stallTau: 1.0,
			windowMs: 1000, jumpFrac: 0.2, holdMs: 600, dwellMs: 250, upDwellMs: 650, tauGo: 0.9, tauJump: 0.35, tauStop: 0.25, lostMs: 450, manualPauseMs: 1500, ...o,
		};
		this.reset();
	}
	reset() { this.buf = []; this.pending = []; this.prog = []; this.S = 0; this.v = 0; this.pace = 0; this.acc = 0; this.side = 0; this.since = 0; this.pausedUntil = 0; this.lastStep = 0; this.lastSample = 0; }
	/**
	 * sample() - a new gaze estimate; y in viewport pixels, @h the viewport height. Pass the
	 * estimate unsmoothed: a smoothing filter stretches a glance, and the median here does the smoothing.
	 *
	 * A sample far from the current level (more than jumpFrac of the height) is held aside. If the
	 * gaze stays there for holdMs it was a real move and the held samples become the level; if the
	 * gaze comes back first it was a glance and they are dropped.
	 */
	sample(y, t, h = 800) {
		const o = this.o, level = this.level; this.lastSample = t;
		if (Number.isFinite(level) && Math.abs(y - level) > o.jumpFrac * h) {
			const p = this.pending;
			if (p.length && Math.abs(y - median(p.map(s => s.y))) > o.jumpFrac * h) p.length = 0;
			p.push({ y, t });
			if (p.length >= 5 && t - p[0].t >= o.holdMs) { this.buf = p.slice(); this.pending = []; this.prog = []; }
			return;
		}
		this.pending.length = 0;
		this.buf.push({ y, t });
		const from = t - o.windowMs; while (this.buf.length && this.buf[0].t < from) this.buf.shift();
		this.prog.push({ t, y: y + this.S });                  // the same sample as a place in the text
		while (this.prog.length && this.prog[0].t < t - o.progMaxS * 1000) this.prog.shift();
	}
	/**
	 * progress() - how fast the reader moves down through the text, px/s, over the last @seconds;
	 * the slope of a least-squares line. Return null when the history is too short to say.
	 */
	progress(t, seconds) {
		const pts = this.prog.filter(p => p.t >= t - seconds * 1000), n = pts.length;
		if (n < 5 || pts[n - 1].t - pts[0].t < seconds * 700) return null;
		let st = 0, sy = 0; for (const p of pts) { st += p.t; sy += p.y; } st /= n; sy /= n;
		let a = 0, b = 0; for (const p of pts) { a += (p.t - st) * (p.y - sy); b += (p.t - st) ** 2; }
		return b ? 1000 * a / b : null;
	}
	/** manual() - the reader scrolled by hand. */
	manual(t) { this.v = 0; this.pace = 0; this.acc = 0; this.side = 0; this.pausedUntil = t + this.o.manualPauseMs; this.buf = []; this.pending = []; this.prog = []; }
	get level() { return this.buf.length >= 3 ? median(this.buf.map(s => s.y)) : NaN; }
	/**
	 * step() - advance to time @t.
	 * @h: viewport height. @room: {up, down} pixels the page can still scroll.
	 * Return: whole pixels to scroll now (positive = down).
	 */
	step(t, h, room = { up: Infinity, down: Infinity }) {
		const o = this.o, dt = this.lastStep ? Math.min(0.1, (t - this.lastStep) / 1000) : 0; this.lastStep = t;
		let want = 0;
		const y = this.level, seen = t >= this.pausedUntil && t - this.lastSample <= o.lostMs && Number.isFinite(y);
		if (seen) {
			const e = y - o.anchor * h, band = o.dead * h, x = Math.abs(e) - band;
			const side = x > 0 ? Math.sign(e) : 0;
			if (side !== this.side) { this.side = side; this.since = t; }
			let push = 0;
			if (side && t - this.since >= (side > 0 ? o.dwellMs : o.upDwellMs)) push = side * Math.min(side > 0 ? o.vmaxDown : o.vmaxUp, o.g1 * x + o.g2 * x * x);
			if (e > band) { if (x < o.jumpPx) this.pace += o.ki * Math.min(x, o.paceCap) * dt; }   // falling a little behind the reader: speed up. A jump is not reading.
			else if (e < 0) this.pace -= o.kd * Math.min(-e, 4 * o.paceCap) * dt;     // the text has risen above the anchor: slow down
			if (push < 0) this.pace = 0;                                               // going back up: the pace no longer applies
			if (this.pace > 0.5) {                                                     // the reader stopped moving through the text: let the pace go
				const rate = this.progress(t, Math.max(o.progMinS, Math.min(o.progMaxS, o.progPx / this.pace)));
				if (rate !== null && rate < o.stallFrac * this.pace) this.pace += (0.5 * Math.max(0, rate) - this.pace) * (1 - Math.exp(-dt / o.stallTau));
			}
			if (this.pace < 1 && !(e > band)) this.pace = 0;                           // too slow to matter: rest
			this.pace = Math.max(0, Math.min(o.paceMax, this.pace * (1 - dt / o.leakS)));
			want = push + this.pace;
		} else {
			this.side = 0;
			this.pace *= Math.exp(-dt / 2);                                           // a blink keeps the pace, a long absence loses it
		}
		if (want * this.v < 0) want = 0;                                             // come to rest before reversing
		if ((want > 0 && room.down <= 0) || (want < 0 && room.up <= 0)) { want = 0; this.pace = 0; }
		const tau = want === 0 ? o.tauStop : Math.abs(want - this.v) > 60 ? o.tauJump : o.tauGo;
		this.v += (want - this.v) * (1 - Math.exp(-dt / tau));
		if (want === 0 && Math.abs(this.v) < 3) this.v = 0;
		this.acc += this.v * dt;
		let dy = Math.trunc(this.acc); this.acc -= dy;
		dy = Math.max(-Math.max(0, room.up), Math.min(Math.max(0, room.down), dy));
		if (dy) { this.S += dy; for (const s of this.buf) s.y -= dy; for (const s of this.pending) s.y -= dy; }      // the text moved up by dy, and the eye follows the text
		return dy;
	}
}
