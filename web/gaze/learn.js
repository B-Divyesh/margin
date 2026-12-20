/**
 * gaze/learn.js - the estimator the page uses: the fan model plus what it learns in use, and how sure it is.
 *
 *   calibration frames ─┐
 *                       ├─▶ Fan.fit ─▶ estimate(rec) = fan + Z · offset ─▶ {x, y, conf, sigma}   (screen pixels)
 *   anchors in the fit ─┘                               ▲
 *   a click: the reader looks where they click ─────────┤ rule 1: move the offset a little, at once
 *        └─▶ anchor store (cells) ─▶ rule 2: refit everything in the background, keep it only if it
 *                                    predicts anchors it has not seen 10 % better
 *
 * No camera, no DOM: the page, the unit tests and the offline evaluator all run this file.
 */
import { Fan, Gate, head, median, NOSE } from './fan.js';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const E_KEYS = ['h', 'v', 'ear', 'yaw', 'pitch', 'roll', 'iod', 'hR', 'hL', 'vR', 'vL', 'earR', 'earL', 'mx', 'my', 'face'];
const r5 = v => +v.toFixed(5);
/** soft() - 1 inside [lo - margin, hi + margin], falling to 0 over @fall beyond that. */
const soft = (v, lo, hi, margin, fall) => 1 - clamp((Math.max(lo - v, v - hi) - margin) / fall, 0, 1);
const pctl = (a, q) => { const s = Float64Array.from(a).sort(); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : NaN; };

export const LEARN = {
	alpha: 0.1,            // rule 1: share of an anchor's residual taken into the offset
	gatePx: 350,           // an anchor further than this from the present estimate was made without looking
	gateErr: 3,            // ... or further than this many calibration errors (never under gateMin)
	gateMin: 240,
	fromMs: 500, toMs: 100,   // an anchor is the median of the frames this long before the click
	perCell: 4, maxAnchors: 240,            // anchors kept per cell of (distance, head turn, screen region); the oldest goes
	distStep: 1.15,        // distance cells: steps of 15 %
	turnStep: 8,           // head-turn cells: degrees
	refitMin: 12, refitEvery: 4, refitGain: 0.9, refitShare: 0.7,   // rule 2: anchors needed; new anchors between attempts; adopt at 10 % less error
	weight: 3,             // an anchor frame weighs this many calibration frames
	ratioMs: 600e3,        // clicks older than this say nothing about the present state
	sigmaPow: 1.2,         // the error grows with distance as Z to this power (fitted in simulation)
	maxFrames: 1500,       // calibration frames kept; the oldest session goes first
};

/**
 * Gaze - one reader's gaze estimator.
 *
 * All positions are SCREEN pixels (logical pixels from the screen's top-left corner), so that a
 * window that moves or changes size changes nothing here.
 */
export class Gaze {
	/** @o.cam: the camera as a screen position {x, y}, px.  @o.screen: {w, h} of the screen, px. */
	constructor(o = {}) {
		this.fan = new Fan({ cam: o.cam || { x: 960, y: -45 } });
		this.screen = o.screen || { w: 1920, h: 1080 };
		this.name = 'fan + learning';
		this.clear();
	}
	clear() {
		this.samples = []; this.anchors = []; this.off = [0, 0]; this.err = null; this.val = null; this.env = null;
		this.seq = 0; this.sessions = 0; this.refits = 0; this.refitT = 0; this.sinceTry = 0; this.t = 0;
		this.ratios = []; this.outside = []; this.fan.m = null;
	}
	get ready() { return !!this.fan.m; }
	setCamera(cam) { this.fan.o.cam = cam; }

	// ---------------------------------------------------------------------------------- calibration frames
	/** nextK() - a block of sample keys no other calibration session uses. */
	nextK() { return (++this.sessions) * 10000; }
	/** extend() - add calibration frames [{e, x, y, k, t, still, src}]. Keeps the newest sessions when over the limit. */
	extend(samples) {
		this.samples.push(...samples);
		while (this.samples.length > LEARN.maxFrames) {
			const first = Math.floor(this.samples[0].k / 10000), rest = this.samples.filter(s => Math.floor(s.k / 10000) !== first);
			if (rest.length < 100) break;
			this.samples = rest;
		}
	}
	/**
	 * fit() - fit the fan model on the calibration frames and the anchors of the last adopted refit.
	 * @o.loo: also measure the error by leaving groups out (a few dozen fits; skip it in loops)
	 * Return: false when there is too little to fit.
	 */
	fit({ loo = true } = {}) {
		const set = [...this.samples, ...this.anchors.filter(a => a.in)];
		if (!this.fan.fit(set, { loo })) { this.fan.m = null; return false; }
		if (loo && this.fan.err) this.loo = this.fan.err;
		if (!this.val && this.loo) this.err = { x: this.loo.x, y: this.loo.y };
		this.envelope();
		return true;
	}
	/**
	 * validate() - the error on frames the model was not fitted on (the validation dots).
	 * @frames: [{e, x, y}].  Return and remember {x, y, n}: median single-estimate error per axis, px.
	 */
	validate(frames) {
		const m = this.fan.m; if (!m || frames.length < 8) return null;
		const q = frames.map(s => { const p = Fan.apply(m, s.e); return [Math.abs(p.x - s.x), Math.abs(p.y - s.y)]; });
		this.val = { x: median(q.map(v => v[0])), y: median(q.map(v => v[1])), n: q.length };
		this.err = { x: this.val.x, y: this.val.y };
		return this.val;
	}
	/** envelope() - the range of head postures the fit has seen: distance (log Z), turn and nod (degrees). */
	envelope() {
		const m = this.fan.m; if (!m) { this.env = null; return; }
		const hs = m.kept.map(s => head(s.e)), lz = hs.map(h => Math.log(m.iodRef / h.iodc)), tu = hs.map(h => h.turn), no = hs.map(h => h.nod);
		const r = a => [pctl(a, 0.02), pctl(a, 0.98)];
		this.env = { z: r(lz), turn: r(tu), nod: r(no) };
	}

	// ---------------------------------------------------------------------------------- estimate
	/** sigma() - expected single-estimate error at relative distance @Z: {x, y} px. */
	sigma(Z = 1) { const e = this.err || { x: 120, y: 120 }, k = clamp(Z, 0.7, 2) ** LEARN.sigmaPow; return { x: e.x * k, y: e.y * k }; }
	/**
	 * confidence() - how far an estimate from this frame can be trusted, 0..1: the product of
	 *   pose     the head inside the postures the fit has seen (soft edge)
	 *   anchors  recent clicks agree with the estimates (the last six within ten minutes; 0 when five of them miss by 2.5 calibration errors)
	 *   screen   few recent estimates far off the screen to the sides or above (0 at a quarter of them)
	 *   face     the face large enough in the picture
	 *   eyes     the lids open enough (rec.open: opening relative to the reader's usual)
	 * Return: {conf, why}: why names the smallest factor.
	 */
	confidence(rec, Z) {
		const f = { pose: 1, anchors: 1, screen: 1, face: 1, eyes: 1 }, env = this.env, hd = head(rec.e);
		// How far past the postures seen the fit can be trusted depends on how much it has seen: after a head-movement
		// phase the error grows slowly outside (1.4 times at 8 degrees past), without one it doubles within 6 degrees.
		const edge = (v, r) => soft(v, r[0], r[1], clamp((r[1] - r[0]) ** 2 / 16, 2, 10), 5);
		if (env) f.pose = soft(Math.log(Z), env.z[0], env.z[1], 0.25, 0.60) * edge(hd.turn, env.turn) * edge(hd.nod, env.nod);
		// One click in five is made without looking (assumed). The second smallest of six residuals stays small unless five of
		// them are large: 0.16 % of the time by chance at that rate, always when the estimates are really off.
		const rs = this.ratios.filter(q => rec.t - q.t < LEARN.ratioMs).slice(-6).map(q => q.r).sort((a, b) => a - b);
		if (rs.length >= 5) f.anchors = clamp((2.5 - rs[1]) / 1.5, 0, 1);
		if (this.outside.length >= 20) f.screen = clamp(1 - (this.outside.reduce((a, o) => a + o.out, 0) / this.outside.length - 0.05) / 0.20, 0, 1);
		if (rec.size && rec.e.face > 1e-4) { const px = rec.e.face * rec.size[1], ok = Gate.minFace(rec.size); f.face = clamp((px - 0.75 * ok) / (0.25 * ok), 0, 1); }
		if (rec.open != null) f.eyes = clamp((rec.open - 0.5) / 0.2, 0, 1);
		// why: the smallest factor; of equals, the one the reader can do most about
		let conf = 1, why = 'pose', least = 2;
		for (const k of ['face', 'eyes', 'pose', 'anchors', 'screen']) { conf *= f[k]; if (f[k] < least) { least = f[k]; why = k; } }
		return { conf, why, f };
	}
	/**
	 * estimate() - where the reader looks in this frame.
	 * Return: null without a model or with closed eyes, else
	 *   {x, y, conf, why, Z, sigma: {x, y}}   x, y in screen pixels; sigma: expected single-estimate error here, px
	 */
	estimate(rec) {
		const m = this.fan.m; if (!m || !rec?.e || rec.closed) return null;
		const q = Fan.apply(m, rec.e), x = q.x + q.Z * this.off[0], y = q.y + q.Z * this.off[1], s = this.screen;
		if (rec.t != null) {
			this.outside.push({ t: rec.t, out: x < -100 || x > s.w + 100 || y < -100 ? 1 : 0 });           // below the screen is the keyboard: a normal place to look
			while (this.outside.length && this.outside[0].t < rec.t - 30e3) this.outside.shift();
		}
		const c = this.confidence(rec, q.Z);
		return { x, y, conf: c.conf, why: c.why, Z: q.Z, sigma: this.sigma(q.Z) };
	}

	// ---------------------------------------------------------------------------------- learning in use
	cellOf(Z, turn, x, y) {
		const m = this.fan.m, t0 = Math.atan(NOSE * m.mean[3]) * 180 / Math.PI, s = this.screen;
		return [clamp(Math.round(Math.log(Z) / Math.log(LEARN.distStep)), -2, 2), clamp(Math.round((turn - t0) / LEARN.turnStep), -1, 1), clamp(Math.floor(3 * x / s.w), 0, 2) + 3 * clamp(Math.floor(3 * y / s.h), 0, 2)];
	}
	/**
	 * anchor() - the reader clicked at screen point (@x, @y): they were looking there.
	 * @recs: frame records of the half second before the click (LEARN.fromMs .. LEARN.toMs)
	 * @t: wall-clock time of the click, ms
	 *
	 * Rule 1. The offset o is an angle-like quantity (pixels at Z = 1): estimate = model + Z·o. It
	 * moves by alpha of the anchor's residual, o += alpha ((anchor - model)/Z - o), so one anchor
	 * moves the estimate by at most alpha x gatePx. An anchor further than the gate from the
	 * present estimate is ignored: the eyes were elsewhere.
	 * Rule 2. The anchor is kept in the store for the background refit (refit()).
	 *
	 * Return: {used, d, gate, why}.
	 */
	anchor(recs, x, y, t = 0) {
		const m = this.fan.m, fr = recs.filter(r => r && r.e && !r.closed);
		if (!m || fr.length < 2) return { used: false, why: 'no frames' };
		const raw = fr.map(r => Fan.apply(m, r.e)), ex = median(raw.map(q => q.x)), ey = median(raw.map(q => q.y)), Z = median(raw.map(q => q.Z));
		const d = Math.hypot(ex + Z * this.off[0] - x, ey + Z * this.off[1] - y), sg = this.sigma(Z), e1 = Math.hypot(sg.x, sg.y);
		const gate = Math.min(LEARN.gatePx, Math.max(LEARN.gateMin, LEARN.gateErr * e1));
		this.ratios.push({ r: Math.min(4, d / e1), t: fr[fr.length - 1].t }); if (this.ratios.length > 12) this.ratios.shift();
		if (d > gate) return { used: false, why: 'far', d, gate };
		this.off[0] += LEARN.alpha * ((x - ex) / Z - this.off[0]); this.off[1] += LEARN.alpha * ((y - ey) / Z - this.off[1]);
		const e = {}; for (const k of E_KEYS) e[k] = median(fr.map(r => r.e[k]));
		const a = { e, x, y, k: -(++this.seq), t, still: true, anchor: true, w: LEARN.weight * Math.min(fr.length, 8), seq: this.seq, in: false };
		a.cell = this.cellOf(Z, head(e).turn, x, y);
		const same = this.anchors.filter(b => b.cell.join() === a.cell.join());
		if (same.length >= LEARN.perCell) this.anchors.splice(this.anchors.indexOf(same[0]), 1);         // the store is in order of arrival: same[0] is the oldest
		this.anchors.push(a); this.sinceTry++; this.t = t;
		if (this.anchors.length > LEARN.maxAnchors) this.anchors.shift();
		return { used: true, d, gate };
	}
	/** refitDue() - are there enough new anchors, at two distances or two head turns, to try a refit? */
	refitDue() {
		const A = this.anchors;
		if (A.length < LEARN.refitMin || this.sinceTry < LEARN.refitEvery) return false;
		return new Set(A.map(a => a.cell[0])).size >= 2 || new Set(A.map(a => a.cell[1])).size >= 2;
	}
	/**
	 * refit() - rule 2: fit every coefficient again with the anchors appended, and keep the result
	 * only if it predicts anchors it has not seen better than the present model does.
	 *
	 * The anchors are split in three by arrival number. Each third is predicted by a candidate
	 * fitted on the calibration frames and the other two thirds, so every anchor is predicted
	 * once by a fit that has not seen it. The refit is adopted when the median of these errors is
	 * at most 0.9 of the present model's (with or without the present offset, whichever is
	 * better) and at least 7 anchors in 10 are predicted better. The second condition is what
	 * keeps chance out: with a dozen anchors a median moves by 10 % on its own one time in three.
	 * The adopted model is fitted on all anchors, and the offset starts again from zero: the
	 * refit has absorbed it. The calibration frames always stay in the fit, so anchors cannot
	 * carry the model away, and wrong anchors are dropped by the fit's own outlier step.
	 *
	 * Return: null when not tried, else {adopted, before, after, better, anchors}.
	 */
	refit(t = 0) {
		const m = this.fan.m, A = this.anchors; if (!m || A.length < LEARN.refitMin) return null;
		this.sinceTry = 0;
		const errOf = (mm, o, a) => { const q = Fan.apply(mm, a.e); return Math.hypot(q.x + q.Z * o[0] - a.x, q.y + q.Z * o[1] - a.y); };
		const plain = [], shifted = [], cand = [];
		for (let f = 0; f < 3; f++) {
			const hold = A.filter(a => a.seq % 3 === f); if (!hold.length) continue;
			const c = this.fan.fitOn([...this.samples, ...A.filter(a => a.seq % 3 !== f)]); if (!c) return null;
			for (const a of hold) { plain.push(errOf(m, [0, 0], a)); shifted.push(errOf(m, this.off, a)); cand.push(errOf(c, [0, 0], a)); }
		}
		const now = median(shifted) < median(plain) ? shifted : plain, before = median(now), after = median(cand);
		const better = cand.filter((e, i) => e < now[i]).length / cand.length;
		let adopted = after <= LEARN.refitGain * before && better >= LEARN.refitShare;
		const all = adopted ? this.fan.fitOn([...this.samples, ...A]) : null;
		if (adopted && !all) adopted = false;
		if (adopted) {
			for (const a of A) a.in = true;
			this.fan.m = all; this.off = [0, 0]; this.refits++; this.refitT = t; this.envelope();
		}
		return { adopted, before, after, better, anchors: A.length };
	}
	/** info() - what has been learned in use: {looks, distances, turns, refits, refitT}. */
	info() { const A = this.anchors; return { looks: A.length, distances: new Set(A.map(a => a.cell[0])).size, turns: new Set(A.map(a => a.cell[1])).size, refits: this.refits, refitT: this.refitT, frames: this.samples.length, sessions: this.sessions }; }

	// ---------------------------------------------------------------------------------- storage
	/**
	 * toJSON() - everything needed to rebuild the estimator. Targets are stored as shares of the
	 * screen, features rounded to five places; one frame is about 110 bytes of JSON.
	 */
	toJSON() {
		const s = this.screen, pack = q => [r5(q.x / s.w), r5(q.y / s.h), q.k, Math.round(q.t), q.still ? 1 : 0, ...E_KEYS.map(k => r5(q.e[k]))];
		return { v: 2, screen: { w: s.w, h: s.h }, samples: this.samples.map(pack), anchors: this.anchors.map(a => [...pack(a), a.seq, a.in ? 1 : 0, a.w, ...a.cell]),
			off: this.off.map(r5), val: this.val, loo: this.loo ? { x: this.loo.x, y: this.loo.y } : null, seq: this.seq, sessions: this.sessions, refits: this.refits, refitT: this.refitT, t: this.t };
	}
	/**
	 * from() - rebuild from toJSON() output and fit. @o as for the constructor (the present screen and camera place).
	 * Return: a fitted Gaze, or null when the data are not of this format or do not fit.
	 */
	static from(j, o = {}) {
		if (!j || j.v !== 2 || !Array.isArray(j.samples)) return null;
		const g = new Gaze(o), s = g.screen, n = E_KEYS.length;
		const un = a => { const e = {}; E_KEYS.forEach((k, i) => { e[k] = a[5 + i]; }); return { x: a[0] * s.w, y: a[1] * s.h, k: a[2], t: a[3], still: !!a[4], e }; };
		try {
			g.samples = j.samples.map(un);
			g.anchors = (j.anchors || []).map(a => ({ ...un(a), anchor: true, seq: a[5 + n], in: !!a[6 + n], w: a[7 + n], cell: a.slice(8 + n, 11 + n) }));
		} catch { return null; }
		Object.assign(g, { off: j.off || [0, 0], val: j.val || null, loo: j.loo || null, seq: j.seq || 0, sessions: j.sessions || 1, refits: j.refits || 0, refitT: j.refitT || 0, t: j.t || 0 });
		if (g.val) g.err = { x: g.val.x, y: g.val.y }; else if (g.loo) g.err = { x: g.loo.x, y: g.loo.y };
		return g.fit({ loo: !g.err }) ? g : null;
	}
}
