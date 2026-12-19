/**
 * gaze/core.js - eye tracking arithmetic. No camera, no DOM: every part runs under Node.
 *
 *   landmarks ──features()──▶ 10 numbers ──Calibration.predict()──▶ point on screen
 *        │                                                             │
 *        └─ear─▶ BlinkDetector ─▶ triple blink             OneEuro ◀───┘
 *                                                             │
 *                                                   ScrollController ─▶ pixels to scroll
 */

// Face-mesh landmark numbers (MediaPipe FaceLandmarker, 478 points; 468-477 are the irises).
export const LM = {
	R: { outer: 33, inner: 133, up: [160, 158], down: [144, 153], iris: 468 },
	L: { outer: 263, inner: 362, up: [387, 385], down: [373, 380], iris: 473 },
	nose: 1,
};
export const USED = [33, 133, 160, 158, 144, 153, 468, 263, 362, 387, 385, 373, 380, 473, 1];
export const NF = 10;       // length of a feature vector

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * features() - reduce one frame of landmarks to the numbers gaze depends on.
 * @lm: landmarks, each {x, y} in image units
 * @aspect: image width / height, so distances are isotropic
 *
 * Return: {f, ear} or null when the eyes are not usable.
 *   f = [1, h, v, ear, yaw, pitch, roll, cx, cy, size]
 *   h, v   iris offset along and across the eye, in eye widths, mean of both eyes
 *   ear    eye aspect ratio: lid opening / eye width (falls when looking down, and to ~0 in a blink)
 *   yaw, pitch, roll, cx, cy, size   head pose stand-ins, so a small head movement is not read as an eye movement
 */
export function features(lm, aspect = 4 / 3) {
	if (!lm || lm.length < 478) return null;
	const P = i => ({ x: lm[i].x * aspect, y: lm[i].y });
	const eye = E => {
		const a = P(E.outer), b = P(E.inner), w = dist(a, b);
		if (!(w > 1e-4)) return null;
		const ax = (b.x - a.x) / w, ay = (b.y - a.y) / w;                   // unit vector along the eye
		const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, i = P(E.iris);
		const dx = i.x - c.x, dy = i.y - c.y;
		const open = (dist(P(E.up[0]), P(E.down[0])) + dist(P(E.up[1]), P(E.down[1]))) / (2 * w);
		return { c, w, h: (dx * ax + dy * ay) / w, v: (dy * ax - dx * ay) / w, ear: open };
	};
	const r = eye(LM.R), l = eye(LM.L);
	if (!r || !l) return null;
	const mx = (r.c.x + l.c.x) / 2, my = (r.c.y + l.c.y) / 2, iod = dist(r.c, l.c);
	if (!(iod > 1e-4)) return null;
	const n = P(LM.nose), roll = Math.atan2(l.c.y - r.c.y, l.c.x - r.c.x), cos = Math.cos(roll), sin = Math.sin(roll);
	const nx = n.x - mx, ny = n.y - my;
	const ear = (r.ear + l.ear) / 2;
	// the right eye's axis runs outer->inner and the left's inner<-outer mirrored; flip one so both mean "towards image right"
	const h = (r.h - l.h) / 2, v = (r.v - l.v) / 2;
	return { f: [1, h, v, ear, (nx * cos + ny * sin) / iod, (ny * cos - nx * sin) / iod, roll, mx, my, iod], ear, earR: r.ear, earL: l.ear };
}

/**
 * OneEuro - low-pass filter whose cutoff rises with speed: steady when the eye rests, quick in a jump.
 * (Casiez, Roussel, Vogel 2012.)
 */
export class OneEuro {
	constructor({ minCutoff = 0.7, beta = 0.002, dCutoff = 1 } = {}) { Object.assign(this, { minCutoff, beta, dCutoff }); this.reset(); }
	reset() { this.x = null; this.dx = 0; this.t = 0; }
	filter(x, t) {                                   // t in ms
		if (this.x === null) { this.x = x; this.t = t; return x; }
		const dt = Math.max(1e-3, (t - this.t) / 1000); this.t = t;
		const alpha = fc => 1 / (1 + 1 / (2 * Math.PI * fc * dt));
		const dx = (x - this.x) / dt;
		this.dx += alpha(this.dCutoff) * (dx - this.dx);
		this.x += alpha(this.minCutoff + this.beta * Math.abs(this.dx)) * (x - this.x);
		return this.x;
	}
}

/** solve() - solve A w = b in place by Gaussian elimination with partial pivoting. */
export function solve(A, b) {
	const n = b.length;
	for (let c = 0; c < n; c++) {
		let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
		if (Math.abs(A[p][c]) < 1e-12) continue;
		[A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
		for (let r = c + 1; r < n; r++) { const k = A[r][c] / A[c][c]; if (!k) continue; for (let j = c; j < n; j++) A[r][j] -= k * A[c][j]; b[r] -= k * b[c]; }
	}
	const w = new Array(n).fill(0);
	for (let r = n - 1; r >= 0; r--) { let s = b[r]; for (let j = r + 1; j < n; j++) s -= A[r][j] * w[j]; w[r] = Math.abs(A[r][r]) < 1e-12 ? 0 : s / A[r][r]; }
	return w;
}

// A feature that barely varied during calibration carries no information; these floors stop its noise being amplified.
const STD_FLOOR = [1, 0.01, 0.006, 0.01, 0.02, 0.02, 0.01, 0.01, 0.01, 0.005];

/**
 * Calibration - map feature vectors to screen points by ridge regression.
 *
 * Samples are {f, x, y, k} where k names the target the reader looked at. fit() standardises the
 * features, then solves (XᵀX + λI) w = Xᵀy once for x and once for y. The bias is not penalised.
 */
export class Calibration {
	constructor(samples = [], lambda = 0.6) { this.samples = samples; this.lambda = lambda; this.model = null; }
	add(f, x, y, k = -1, weight = 1) { this.samples.push({ f, x, y, k, weight }); }
	static fitOn(samples, lambda) {
		const n = samples.length; if (n < 8) return null;
		const mean = new Array(NF).fill(0), std = new Array(NF).fill(1);
		let W = 0; for (const s of samples) { const w = s.weight ?? 1; W += w; for (let j = 1; j < NF; j++) mean[j] += w * s.f[j]; }
		for (let j = 1; j < NF; j++) mean[j] /= W;
		for (let j = 1; j < NF; j++) { let v = 0; for (const s of samples) v += (s.weight ?? 1) * (s.f[j] - mean[j]) ** 2; std[j] = Math.max(Math.sqrt(v / W), STD_FLOOR[j]); }
		const z = f => f.map((v, j) => j ? (v - mean[j]) / std[j] : 1);
		const A = Array.from({ length: NF }, () => new Array(NF).fill(0)), bx = new Array(NF).fill(0), by = new Array(NF).fill(0);
		for (const s of samples) { const q = z(s.f), w = s.weight ?? 1; for (let i = 0; i < NF; i++) { bx[i] += w * q[i] * s.x; by[i] += w * q[i] * s.y; for (let j = 0; j < NF; j++) A[i][j] += w * q[i] * q[j]; } }
		for (let i = 1; i < NF; i++) A[i][i] += lambda * W / 100;
		const A2 = A.map(r => r.slice());
		return { mean, std, wx: solve(A, bx), wy: solve(A2, by) };
	}
	static apply(m, f) { let x = 0, y = 0; for (let j = 0; j < NF; j++) { const q = j ? (f[j] - m.mean[j]) / m.std[j] : 1; x += m.wx[j] * q; y += m.wy[j] * q; } return { x, y }; }
	/**
	 * fit() - fit the model, then measure it by leaving each target out in turn.
	 *
	 * Noisy features make a regression timid: its estimates are pulled towards the middle of the
	 * screen (a look at 90 % of the height reads as 75 %). The left-out predictions show by how
	 * much: gain = slope of predicted against true position. predict() divides it back out, so
	 * that a movement of 100 px is estimated as 100 px. Without this the scroll controller sees
	 * the reader moving when it is the page that moves.
	 */
	fit() {
		this.model = Calibration.fitOn(this.samples, this.lambda); this.quality = null;
		if (!this.model) return false;
		const keys = [...new Set(this.samples.filter(s => s.k >= 0).map(s => s.k))];
		this.model.gain = { x: 1, y: 1 }; this.model.mid = { x: 0, y: 0 };
		if (keys.length < 4) return true;
		const pairs = [];
		for (const k of keys) {
			const m = Calibration.fitOn(this.samples.filter(s => s.k !== k), this.lambda); if (!m) continue;
			for (const s of this.samples) if (s.k === k) { const p = Calibration.apply(m, s.f); pairs.push([p.x, s.x, p.y, s.y]); }
		}
		const n = pairs.length || 1, mean = i => pairs.reduce((a, p) => a + p[i], 0) / n;
		const mid = { x: mean(1), y: mean(3) }, pm = { x: mean(0), y: mean(2) };
		const slope = (pi, ti, pmean, tmean) => { let a = 0, b = 0; for (const p of pairs) { a += (p[pi] - pmean) * (p[ti] - tmean); b += (p[ti] - tmean) ** 2; } return b ? a / b : 1; };
		const gain = { x: Math.max(0.4, Math.min(1, slope(0, 1, pm.x, mid.x))), y: Math.max(0.4, Math.min(1, slope(2, 3, pm.y, mid.y))) };
		this.model.gain = gain; this.model.mid = mid;
		const med = a => { a.sort((p, q) => p - q); return a[a.length >> 1] ?? 0; };
		this.quality = { x: med(pairs.map(p => Math.abs(mid.x + (p[0] - mid.x) / gain.x - p[1]))), y: med(pairs.map(p => Math.abs(mid.y + (p[2] - mid.y) / gain.y - p[3]))), gainX: gain.x, gainY: gain.y };
		return true;
	}
	predict(f) {
		const m = this.model; if (!m) return null;
		const p = Calibration.apply(m, f);
		return { x: m.mid.x + (p.x - m.mid.x) / m.gain.x, y: m.mid.y + (p.y - m.mid.y) / m.gain.y };
	}
	/** error() - median error in pixels on targets the model was not fitted on: {x, y}, or null with fewer than 4 targets. */
	error() { return this.quality; }
}

/**
 * BlinkDetector - find blinks in the eye-opening signal, and the triple blink that toggles tracking.
 *
 * A blink is the opening falling under `close` x baseline and coming back over `open` x baseline
 * within maxMs. The baseline follows the open eye slowly, so looking down (which narrows the eye
 * for seconds) is not a blink. Three blinks whose first and third onsets lie within windowMs,
 * with each onset minGapMs..maxGapMs after the one before, fire the gesture.
 */
export class BlinkDetector {
	constructor(o = {}) {
		this.o = { close: 0.58, open: 0.76, minMs: 20, maxMs: 420, windowMs: 1000, minGapMs: 140, maxGapMs: 620, refractoryMs: 900, ...o };
		this.reset();
	}
	reset() { this.base = null; this.warm = []; this.closedAt = 0; this.lastOpenT = 0; this.onsets = []; this.quietUntil = 0; this.blinks = 0; this.blinkEnd = -1e9; }
	/**
	 * push() - one frame.
	 * Return: {blink: true when a blink just ended, triple: true when the gesture fired, closed, boost}
	 *   boost  the caller should sample faster for a while (a gesture may be in progress)
	 */
	push(ear, t) {
		const o = this.o, out = { blink: false, triple: false, closed: false, boost: false };
		if (this.base === null) {                              // start: the baseline is the median of the first frames
			this.warm.push(ear);
			if (this.warm.length < 8) return out;
			this.base = [...this.warm].sort((a, b) => a - b)[5];
		}
		const rel = ear / this.base;
		if (!this.closedAt) {
			if (rel < o.close) { this.closedAt = this.lastOpenT ? (this.lastOpenT + t) / 2 : t; }     // onset lies between the last open frame and this one
			else { this.lastOpenT = t; this.base += (ear - this.base) * (rel > 1 ? 0.05 : 0.01); }
		} else if (rel > o.open) {
			const dur = t - this.closedAt, onset = this.closedAt; this.closedAt = 0; this.lastOpenT = t;
			if (dur >= o.minMs && dur <= o.maxMs) {
				out.blink = true; this.blinks++; this.blinkEnd = t;
				if (t >= this.quietUntil) {
					const last = this.onsets.at(-1);
					if (last !== undefined && (onset - last < o.minGapMs || onset - last > o.maxGapMs)) this.onsets = [];
					this.onsets.push(onset);
					if (this.onsets.length > 3) this.onsets.shift();
					if (this.onsets.length === 3 && this.onsets[2] - this.onsets[0] <= o.windowMs) { out.triple = true; this.onsets = []; this.quietUntil = t + o.refractoryMs; }
				}
			} else this.onsets = [];
		} else if (t - this.closedAt > 1500) {                  // narrow for a long time: looking down or resting, follow it
			this.base += (ear / o.close * 0.98 - this.base) * 0.04;
			if (ear / this.base >= o.close) { this.closedAt = 0; this.onsets = []; }
		}
		out.closed = !!this.closedAt;
		out.boost = out.closed || (this.onsets.length > 0 && t - this.blinkEnd < 480);
		return out;
	}
}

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
