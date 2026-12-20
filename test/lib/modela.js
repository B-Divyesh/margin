/**
 * modela.js - "model A" of the literature study, as a second estimator for the evaluator.
 *
 * It takes the head's place and turn from the facial transformation matrix instead of from the
 * landmarks, and is linear in its nine coefficients per axis:
 *
 *     x = c + P ( a X + D (b . q) ),    q = [1, h, v, ear, yaw, pitch, roll]
 *
 *   X, Y, D          head position from the matrix, cm (D: distance from the camera)
 *   yaw, pitch, roll head angles from the matrix, radians
 *   h, v, ear        eye features of web/gaze/fan.js
 *   P                pixels per centimetre
 *
 * Fitted in closed form with priors on the coefficients (camera above the screen, a = 1, the head
 * angle of its own axis = 1) and an errors-in-variables correction: noise in h, v, ear pulls a
 * least-squares fit towards the screen centre; subtracting the noise covariance, measured on
 * frames of one fixation, undoes most of it. Not shipped: it needs the matrix, which the page
 * computes only while a test is recorded.
 */
import { solve } from '../../web/gaze/core.js';

/** pose() - head position (cm) and angles (radians) from the 16 numbers of the matrix, column-major. */
export function pose(M) {
	return { X: M[12], Y: -M[13], D: -M[14], yaw: Math.atan2(M[8], M[10]), pitch: Math.asin(Math.max(-1, Math.min(1, -M[9]))), roll: Math.atan2(M[1], M[5]) };
}
const TAU = [55, 0.3, 2, 12, 12, 12, 0.35, 0.35, 0.35];

export class ModelA {
	/** @o.cam: the camera as a screen position {x, y}, px.  @o.pxCm: pixels per centimetre.  @o.eiv: share of the noise covariance removed. */
	constructor(o = {}) { this.name = 'model A'; this.cam = o.cam; this.P = o.pxCm; this.eiv = o.eiv ?? 0.8; this.sigma = o.sigma ?? 60; this.m = null; }
	phi(rec, axis) {
		if (!rec.M) return null;
		const p = rec.pose || (rec.pose = pose(rec.M)), e = rec.e, P = this.P;
		return [1, P * (axis === 'x' ? p.X : p.Y), P * p.D, P * p.D * e.h, P * p.D * e.v, P * p.D * e.ear, P * p.D * p.yaw, P * p.D * p.pitch, P * p.D * p.roll];
	}
	/** fit() - @samples: [{rec, x, y, k, still}]. Return: true when fitted. */
	fit(samples) {
		const use = samples.filter(s => s.rec.M); if (use.length < 30) return false;
		const m = {};
		for (const axis of ['x', 'y']) {
			const prior = [axis === 'x' ? this.cam.x : this.cam.y, 1, 0, 0, 0, 0, axis === 'x' ? 1 : 0, axis === 'y' ? 1 : 0, 0], n = 9;
			const A = Array.from({ length: n }, () => new Array(n).fill(0)), b = new Array(n).fill(0);
			for (const s of use) { const ph = this.phi(s.rec, axis); for (let i = 0; i < n; i++) { b[i] += ph[i] * s[axis]; for (let j = 0; j < n; j++) A[i][j] += ph[i] * ph[j]; } }
			if (this.eiv) {
				// Scatter of the regressors within one fixation (still head, one dot) is measurement noise.
				const C = Array.from({ length: n }, () => new Array(n).fill(0)), groups = new Map(); let dof = 0;
				for (const s of use) if (s.still) { if (!groups.has(s.k)) groups.set(s.k, []); groups.get(s.k).push(this.phi(s.rec, axis)); }
				for (const g of groups.values()) {
					if (g.length < 4) continue; const mu = g[0].map((_, j) => g.reduce((a, r) => a + r[j], 0) / g.length);
					for (const r of g) for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) C[i][j] += (r[i] - mu[i]) * (r[j] - mu[j]);
					dof += g.length - 1;
				}
				for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) A[i][j] -= this.eiv * use.length * C[i][j] / Math.max(1, dof);
			}
			for (let i = 0; i < n; i++) { const l = (this.sigma / TAU[i]) ** 2; A[i][i] += l; b[i] += l * prior[i]; }
			m[axis] = solve(A, b); if (!m[axis] || m[axis].some(v => !Number.isFinite(v))) return false;
		}
		this.m = m; return true;
	}
	estimate(rec) {
		if (!this.m || rec.closed || !rec.M) return null;
		const px = this.phi(rec, 'x'), py = this.phi(rec, 'y');
		return { x: px.reduce((s, v, i) => s + v * this.m.x[i], 0), y: py.reduce((s, v, i) => s + v * this.m.y[i], 0), conf: 1 };
	}
}
