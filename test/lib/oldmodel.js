/**
 * oldmodel.js - the gaze model Margin used before the fan model, kept for comparison.
 *
 * Ten features per frame (iris offset in each eye in eye widths, lid opening, three pose stand-ins,
 * face centre, eye distance) mapped to pixels by ridge regression, with the gains divided out
 * after a leave-one-target-out pass. It has no notion of distance: once the head moves its error
 * grows several times (README 6.4). The scroll-controller tests still run on it with the flat
 * synthetic face (simeye.js); scripts/gaze-sim.mjs and the evaluator use it as the baseline.
 */
import { LM, solve } from '../../web/gaze/core.js';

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
 * Today - the old model behind the estimator interface of web/gaze/fan.js.
 * fit(samples): samples carry rec (a frame record with its landmarks). estimate(rec) -> {x, y, conf}.
 */
export class Today {
	constructor() { this.name = 'old model'; this.cal = null; }
	static f(rec) { return rec.f10 || (rec.f10 = features(rec.lm, rec.aspect)?.f || null); }
	fit(samples) { this.cal = new Calibration([], 0.6); for (const s of samples) { const f = Today.f(s.rec); if (f) this.cal.add(f, s.x, s.y, s.k, s.w ?? 1); } const ok = this.cal.fit(); this.err = this.cal.error(); return ok; }
	estimate(rec) { const f = this.cal?.model && !rec.closed ? Today.f(rec) : null; if (!f) return null; const p = this.cal.predict(f); return { x: p.x, y: p.y, conf: 1 }; }
}
