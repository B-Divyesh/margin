/**
 * gaze/fan.js - where the reader looks, from one frame of face landmarks. No camera, no DOM.
 *
 *   landmarks ──eyeFeatures()──▶ e ──Fan──▶ point on the SCREEN (index.js subtracts the window's place)
 *
 * The fan model. One line: the gaze point is the camera's place on the screen, plus the head's
 * relative distance times the apparent gaze angle, turned by the head's roll.
 *
 *   x = cx + Z ( cos ρ (wx · b) + sin ρ (wy · b) )
 *   y = cy + Z (-sin ρ (wx · b) + cos ρ (wy · b) )
 *
 * where
 *   b       [1, h, v, ear, yaw, pitch]; entries 2..6 standardised with the calibration mean and deviation
 *   h, v    iris offset from the middle of its eye corners, along and across the line through both
 *           eyes, in eye distances, mean of both eyes
 *   ear     lid opening / eye width (falls when the eyes look down)
 *   yaw, pitch   nose tip offset from the midpoint of the eyes, along and across the eye line
 *   Z       iodRef / iodc: relative distance, 1 at the calibration distance, 2 at twice that
 *   iodc    eye distance in the image with the head turn taken out: iod / cos(atan(1.571 yaw))
 *   ρ       roll of the line through the eyes
 *   wx, wy  6 + 6 coefficients; (cx, cy) the camera as a screen position. 14 numbers.
 *
 * Why it survives head movement: every entry of b is an APPARENT angle, measured against the line
 * from the camera to the head. A ray that leaves the camera's place at that angle and runs for the
 * head's distance ends at the gaze point wherever the head is. Nothing in b is a head position, and
 * distance is a factor, not a term.
 *
 * Estimator interface, shared by every gaze model so that recordings can be replayed through any:
 *   fit(samples) -> bool                      samples: [{e, x, y, k, t, still, w}]; x, y in screen pixels
 *   estimate(rec) -> {x, y, conf} or null     rec: a frame record from record()
 */
import { LM, solve } from './core.js';

// MediaPipe's canonical face, read from the model file: eye-corner midpoints 6.302 cm apart, the nose
// tip 4.011 cm in front of them and 3.752 cm below.
export const NOSE = 6.302 / 4.011;            // nose offset in eye distances -> tangent of the head turn
const NOD = 4.011 / 6.302;                    // change of the pitch feature per radian of nodding
const FEATS = ['h', 'v', 'ear', 'yaw', 'pitch'], NA = FEATS.length, N = 2 * (1 + NA) + 2;
// A feature that barely varied during calibration carries no information; the floors stop its noise being amplified.
const FLOOR = [0.004, 0.003, 0.01, 0.02, 0.02];

export const median = a => { const s = Float64Array.from(a).sort(), n = s.length; return n ? (n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/**
 * eyeFeatures() - reduce one frame of landmarks to the quantities gaze depends on.
 * @lm: 478 landmarks, each {x, y} in image units
 * @aspect: image width / height, so that lengths are isotropic (unit: image height)
 *
 * u is the unit vector from the right eye's centre to the left eye's (image right when the head is
 * upright), n the unit vector across it (image down). Offsets are divided by iod, the distance
 * between the two eye centres, so they do not change with distance.
 *
 * Return: null when the eyes are not usable, else
 *   h, v, ear, yaw, pitch, roll, iod     as in the file header (h, v, ear: mean of both eyes)
 *   hR, hL, vR, vL, earR, earL           the same per eye
 *   mx, my                               midpoint of the eyes in the image (x times aspect)
 *   face                                 face width (landmark 234 to 454) in image heights; 0 when the source has none
 */
export function eyeFeatures(lm, aspect = 4 / 3) {
	if (!lm || lm.length < 478) return null;
	const P = i => [lm[i].x * aspect, lm[i].y], d2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
	const mid2 = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
	const eye = E => { const a = P(E.outer), b = P(E.inner), w = d2(a, b); return w > 1e-4 ? { c: mid2(a, b), i: P(E.iris), ear: (d2(P(E.up[0]), P(E.down[0])) + d2(P(E.up[1]), P(E.down[1]))) / (2 * w) } : null; };
	const r = eye(LM.R), l = eye(LM.L); if (!r || !l) return null;
	const iod = d2(r.c, l.c); if (!(iod > 1e-4)) return null;
	const u = [(l.c[0] - r.c[0]) / iod, (l.c[1] - r.c[1]) / iod], n = [-u[1], u[0]];
	const along = (p, c, a) => ((p[0] - c[0]) * a[0] + (p[1] - c[1]) * a[1]) / iod;
	const m = mid2(r.c, l.c), nose = P(LM.nose);
	const hR = along(r.i, r.c, u), hL = along(l.i, l.c, u), vR = along(r.i, r.c, n), vL = along(l.i, l.c, n);
	return { h: (hR + hL) / 2, v: (vR + vL) / 2, ear: (r.ear + l.ear) / 2, yaw: along(nose, m, u), pitch: along(nose, m, n), roll: Math.atan2(u[1], u[0]), iod,
		hR, hL, vR, vL, earR: r.ear, earL: l.ear, mx: m[0], my: m[1], face: d2(P(234), P(454)) };
}

/**
 * record() - the frame record: everything an estimator, the recorder or the scroll rules may want from one frame.
 * @res: what a source's read() returned: {lm, aspect, size: [w, h], t, mt, matrix, blend}
 * @now: time to use when the source gives none, ms
 *
 * Return: null without usable eyes, else {t, mt, e, aspect, size, lm, M, blend, closed: false}.
 *   t       when the frame was taken, ms on the page's clock
 *   mt      the camera's own media time, ms, or null
 *   e       eyeFeatures()
 *   lm, M, blend   the raw landmarks, the 16 numbers of the facial transformation matrix and the
 *           blendshape scores when the source produced them (matrix and blendshapes only while a test is recorded)
 *   closed  set by the caller from the blink detector
 */
export function record(res, now = 0) {
	const e = res && eyeFeatures(res.lm, res.aspect); if (!e) return null;
	return { t: res.t ?? now, mt: res.mt ?? null, e, aspect: res.aspect, size: res.size || null, lm: res.lm, M: res.matrix?.data || res.matrix || null, blend: res.blend || null, closed: false };
}

/**
 * head() - the head's posture in plain units, from a feature record.
 * Return: {iodc, turn, nod, x, y}
 *   iodc    eye distance with the head turn taken out (image heights): inversely proportional to distance
 *   turn    apparent head turn, degrees (canonical face proportions)
 *   nod     apparent nod, degrees, up to a constant that depends on the face (use differences)
 *   x, y    where the head is in the picture, in eye distances from the picture's centre (6.3 cm each)
 */
export function head(e, aspect = 4 / 3) {
	const t = Math.atan(NOSE * e.yaw), iodc = e.iod / Math.cos(t);
	return { iodc, turn: t * 180 / Math.PI, nod: (e.pitch / NOD) * 180 / Math.PI, x: (e.mx - aspect / 2) / iodc, y: (e.my - 0.5) / iodc };
}

/**
 * Fan - the fan model: fit by one ridge system, apply in a dozen multiplications.
 *
 * Fitting, in order:
 *   1. two design rows per frame: x-row = [Z cos ρ b, Z sin ρ b, 1, 0], y-row = [-Z sin ρ b, Z cos ρ b, 0, 1]
 *   2. rows and targets are AVERAGED within a group (all frames of one still dot; 300 ms windows while
 *      the head moves) before solving. Frame noise in the features would otherwise shrink the fitted
 *      gains, and estimates would be pulled to the middle of the screen (slope 0.65 instead of 0.90
 *      vertically, measured in simulation).
 *   3. one 14 x 14 system for x and y together, because the roll rotation mixes them. Penalties:
 *      lambda x W on the ten standardised coefficients; (sigmaE / sigmaC)² pulling (cx, cy) to the
 *      camera's known place; the two constants free.
 *   4. frames further than 3 x the median residual from this first fit are dropped, and it is fitted again.
 */
export class Fan {
	/**
	 * @o.cam:    where the camera is, as a screen position in pixels: {x, y} (prior for cx, cy)
	 * @o.lambda: ridge penalty per unit of weight.  @o.sigmaE / @o.sigmaC: frame error against the prior's deviation, px
	 * @o.winMs:  frames of a moving head are averaged in windows of this length
	 */
	constructor(o = {}) { this.o = { lambda: 0.006, sigmaE: 100, sigmaC: 60, winMs: 300, avg: true, prior: true, cam: { x: 960, y: -45 }, ...o }; this.m = null; this.err = null; this.name = 'fan'; }
	static raw(e) { const iodc = e.iod / Math.cos(Math.atan(NOSE * e.yaw)); return { iodc, rho: e.roll, a: [e.h, e.v, e.ear, e.yaw, e.pitch] }; }
	/** Z() - relative distance of a frame under model @m. */
	static Z(m, e) { return clamp(m.iodRef / Fan.raw(e).iodc, 0.25, 4); }
	/** rows() - the two design rows (x equation, y equation) of one frame. */
	rows(m, e) {
		const r = Fan.raw(e), Z = clamp(m.iodRef / r.iodc, 0.25, 4), co = Math.cos(r.rho), si = Math.sin(r.rho);
		const rx = new Array(N).fill(0), ry = new Array(N).fill(0);
		for (let j = 0; j <= NA; j++) {
			const b = j ? (r.a[j - 1] - m.mean[j - 1]) / m.std[j - 1] : 1;
			rx[j] = Z * co * b; rx[1 + NA + j] = Z * si * b; ry[j] = -Z * si * b; ry[1 + NA + j] = Z * co * b;
		}
		rx[2 + 2 * NA] = 1; ry[3 + 2 * NA] = 1;
		return [rx, ry];
	}
	/** stats() - reference eye distance, mean and deviation of each feature. Anchors do not count: they are means already. */
	stats(samples) {
		const cal = samples.filter(s => !s.anchor), use = cal.length >= 8 ? cal : samples;
		const raws = use.map(s => Fan.raw(s.e)), iodRef = median(raws.map(r => r.iodc)), W = use.reduce((a, s) => a + (s.w ?? 1), 0), mean = [], std = [];
		for (let j = 0; j < NA; j++) {
			let a = 0; use.forEach((s, i) => { a += (s.w ?? 1) * raws[i].a[j]; }); a /= W;
			let v = 0; use.forEach((s, i) => { v += (s.w ?? 1) * (raws[i].a[j] - a) ** 2; });
			mean.push(a); std.push(Math.max(Math.sqrt(v / W), FLOOR[j]));
		}
		return { iodRef, mean, std };
	}
	/** groupKey() - frames with the same key are averaged: one still dot, or one window of one head-movement episode. */
	groupKey(s, ms = this.o.winMs) { return s.still ? `k${s.k}` : `m${s.k}:${Math.floor(s.t / ms)}`; }
	groups(m, samples) {
		const g = new Map(); let lone = 0;
		for (const s of samples) {
			const key = this.o.avg ? this.groupKey(s) : lone++, [rx, ry] = this.rows(m, s.e), w = s.w ?? 1;
			let q = g.get(key); if (!q) g.set(key, q = { rx: new Array(N).fill(0), ry: new Array(N).fill(0), x: 0, y: 0, w: 0 });
			for (let j = 0; j < N; j++) { q.rx[j] += w * rx[j]; q.ry[j] += w * ry[j]; } q.x += w * s.x; q.y += w * s.y; q.w += w;
		}
		const out = []; for (const q of g.values()) out.push({ rx: q.rx.map(v => v / q.w), ry: q.ry.map(v => v / q.w), x: q.x / q.w, y: q.y / q.w, w: q.w });
		return out;
	}
	solveGroups(grp) {
		const o = this.o, A = Array.from({ length: N }, () => new Array(N).fill(0)), b = new Array(N).fill(0); let W = 0;
		for (const q of grp) { W += q.w; for (let i = 0; i < N; i++) { b[i] += q.w * (q.rx[i] * q.x + q.ry[i] * q.y); for (let j = 0; j < N; j++) A[i][j] += q.w * (q.rx[i] * q.rx[j] + q.ry[i] * q.ry[j]); } }
		for (let j = 1; j <= NA; j++) { A[j][j] += o.lambda * W; A[1 + NA + j][1 + NA + j] += o.lambda * W; }
		const ic = 2 + 2 * NA, pc = o.prior ? (o.sigmaE / o.sigmaC) ** 2 : 1e-6;
		A[ic][ic] += pc; b[ic] += pc * o.cam.x; A[ic + 1][ic + 1] += pc; b[ic + 1] += pc * o.cam.y;
		return solve(A, b);
	}
	/** fitOn() - fit a model on @samples. Return {iodRef, mean, std, w, kept} or null with fewer than 8 frames. */
	fitOn(samples) {
		if (samples.length < 8) return null;
		const m = this.stats(samples); m.w = this.solveGroups(this.groups(m, samples)); m.kept = samples;
		const r = samples.map(s => { const q = Fan.apply(m, s.e); return Math.hypot(q.x - s.x, q.y - s.y); }), lim = 3 * median(r) + 1;
		const kept = samples.filter((_, i) => r[i] <= lim);      // half-closed eyes, a glance away, a click made without looking
		if (kept.length >= 8 && kept.length < samples.length) { m.w = this.solveGroups(this.groups(m, kept)); m.kept = kept; }
		return m;
	}
	/** apply() - the model on one feature record. Return {x, y, Z} in screen pixels. */
	static apply(m, e) {
		const r = Fan.raw(e), Z = clamp(m.iodRef / r.iodc, 0.25, 4), co = Math.cos(r.rho), si = Math.sin(r.rho), w = m.w;
		let gx = w[0], gy = w[1 + NA];
		for (let j = 1; j <= NA; j++) { const b = (r.a[j - 1] - m.mean[j - 1]) / m.std[j - 1]; gx += w[j] * b; gy += w[1 + NA + j] * b; }
		return { x: w[2 + 2 * NA] + Z * (co * gx + si * gy), y: w[3 + 2 * NA] + Z * (-si * gx + co * gy), Z };
	}
	/**
	 * loo() - the error to tell the reader: leave each dot, or each second of head movement, out in
	 * turn, fit on the rest, and predict the frames left out.
	 * Return: {x, y, lookX, lookY, n} medians in px (single frame; and of the median of each left-out
	 * group), or null with fewer than 4 groups. The single-frame figure is honest (0.96 to 1.06 of the
	 * measured error in simulation); the per-look figure reads about a quarter low, so it is not shown.
	 */
	loo(samples) {
		const keyOf = s => this.groupKey(s, 1000), keys = [...new Set(samples.map(keyOf))];
		if (keys.length < 4) return null;
		const ex = [], ey = [], lx = [], ly = [];
		for (const k of keys) {
			const m = this.fitOn(samples.filter(s => keyOf(s) !== k)); if (!m) continue;
			const px = [], py = []; let tx = 0, ty = 0;
			for (const s of samples) if (keyOf(s) === k) { const q = Fan.apply(m, s.e); ex.push(Math.abs(q.x - s.x)); ey.push(Math.abs(q.y - s.y)); px.push(q.x); py.push(q.y); tx = s.x; ty = s.y; }
			if (px.length >= 5) { lx.push(Math.abs(median(px) - tx)); ly.push(Math.abs(median(py) - ty)); }
		}
		return ex.length ? { x: median(ex), y: median(ey), lookX: median(lx), lookY: median(ly), n: ex.length } : null;
	}
	/** fit() - fit on @samples and measure the result. Return false when there is too little to fit. */
	fit(samples, { loo = true } = {}) {
		this.m = this.fitOn(samples); this.err = null;
		if (!this.m) return false;
		if (loo) this.err = this.loo(samples);
		return true;
	}
	estimate(rec) { if (!this.m || !rec?.e || rec.closed) return null; const q = Fan.apply(this.m, rec.e); return { x: q.x, y: q.y, conf: 1, Z: q.Z }; }
}

/**
 * cleanDot() - frames of one still dot: drop the ones further than 3 median absolute deviations from
 * the dot's median in h, v or ear (a half blink, a glance at the next dot).
 * Return: the frames kept. The caller shows the dot again when fewer than 8 are left.
 */
export function cleanDot(frames, k = 3) {
	if (frames.length < 5) return frames;
	let keep = frames;
	for (const [f, floor] of [['h', 0.002], ['v', 0.0015], ['ear', 0.005]]) {
		const med = median(frames.map(s => s.e[f])), mad = Math.max(median(frames.map(s => Math.abs(s.e[f] - med))), floor);
		keep = keep.filter(s => Math.abs(s.e[f] - med) <= k * mad);
	}
	return keep;
}

/**
 * Gate - data hygiene for frames that are to be learned from.
 *
 * A frame is released only once 150 ms have passed without a blink after it, and never within
 * 150 ms after one, nor when the face is too small to read (under 60 px wide; 45 px for a 320 px
 * camera picture). The caller attaches what it knows about the frame (its target) as @tag.
 */
export class Gate {
	constructor({ aroundMs = 150 } = {}) { this.aroundMs = aroundMs; this.reset(); }
	reset() { this.pending = []; this.badT = -1e9; }
	static minFace(size) { return size && size[0] < 480 ? 45 : 60; }
	/** faceOk() - is the face large enough? True when the source does not say. */
	static faceOk(rec) { return !rec.size || !(rec.e.face > 1e-4) || rec.e.face * rec.size[1] >= Gate.minFace(rec.size); }
	/** push() - one frame in time order. Return: the frames now known to be clean, as [{rec, tag}]. */
	push(rec, tag = null) {
		const a = this.aroundMs;
		if (rec.closed || !Gate.faceOk(rec)) { this.pending = this.pending.filter(p => p.rec.t < rec.t - a); this.badT = rec.t; }
		else if (rec.t - this.badT >= a) this.pending.push({ rec, tag });
		const out = []; while (this.pending.length && this.pending[0].rec.t <= rec.t - a) out.push(this.pending.shift());
		return out;
	}
	/** flush() - release what is pending (the source stopped: no later blink can be seen). */
	flush() { const out = this.pending; this.pending = []; return out; }
}
