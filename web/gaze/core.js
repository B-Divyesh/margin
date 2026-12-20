/**
 * gaze/core.js - eye tracking arithmetic that does not depend on the gaze model. No camera, no DOM:
 * every part runs under Node.
 *
 *   landmarks ──fan.js──▶ feature record ──learn.js──▶ point on the screen
 *        │                                               │
 *        └─ear─▶ BlinkDetector ─▶ triple blink   OneEuro ◀┘   (scrolling: scroll.js)
 */

// Face-mesh landmark numbers (MediaPipe FaceLandmarker, 478 points; 468-477 are the irises).
export const LM = {
	R: { outer: 33, inner: 133, up: [160, 158], down: [144, 153], iris: 468 },
	L: { outer: 263, inner: 362, up: [387, 385], down: [373, 380], iris: 473 },
	nose: 1,
};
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
