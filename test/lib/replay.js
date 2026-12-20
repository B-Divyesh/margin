/**
 * replay.js - read a test recording (web/gaze/rec.js) and run estimators and the scroll rules on it.
 *
 * Used by scripts/gaze-eval.mjs and scripts/gaze-tune.mjs. The same code reads a recording of a
 * person and one written by the simulator (test/lib/recsim.js).
 *
 *   file ──▶ load() ──▶ prepare(): frame records, blink state, looks (one per dot)
 *                          ├──▶ samples(posture) ──▶ fitAll(): old model, fan, model A
 *                          ├──▶ score(): error of each estimate against the dot
 *                          └──▶ scrollReplay(): what the scroll rules would have done
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import { parse } from '../../web/gaze/rec.js';
import { record, cleanDot } from '../../web/gaze/fan.js';
import { BlinkDetector } from '../../web/gaze/core.js';
import { Gaze } from '../../web/gaze/learn.js';
import { ScrollGate } from '../../web/gaze/scroll.js';
import { Today } from './oldmodel.js';
import { ModelA, pose } from './modela.js';

export const pct = (a, q) => { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };
export const med = a => pct(a, 0.5);

/** load() - a recording file (.jsonl or .jsonl.gz, one or several gzip members) -> parse() output. */
export function load(file) {
	const raw = fs.readFileSync(file);
	return parse((raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw).toString('utf8'));
}

/**
 * prepare() - frame records and looks.
 * Return: {head, sim, P, cam, screen, win, frames, events, looks, triples, lost}
 *   frames  [{t, s, step, tg, ta, tr, rec}]: rec is fan.js record() with .closed set; frames without usable eyes are dropped (counted in lost)
 *   looks   one per dot shown: {s, step, kind, posture, x, y, k, frames}: the frames after the eye has settled, eyes open, cleaned as the page's calibration cleans a dot
 *   triples {step name: number of triple-blink gestures the page's detector fires}
 */
export function prepare(p, o = {}) {
	const head = p.head, steps = head.steps, det = new BlinkDetector(), frames = [], triples = {}; let lost = 0;
	for (const f of p.frames) {
		const rec = record(f.res, f.t); if (!rec) { lost++; continue; }
		const b = det.push(rec.e.ear, f.t); rec.closed = b.closed;
		const step = steps[f.s]; if (b.triple) triples[step.name] = (triples[step.name] || 0) + 1;
		frames.push({ t: f.t, s: f.s, step, tg: f.tg, ta: f.ta, tr: f.tr, rec });
	}
	const looks = [], by = new Map();
	for (const f of frames) {
		if (!f.tg || f.rec.closed || !['dots', 'head', 'stare'].includes(f.step.kind)) continue;
		const settle = o.settle ?? (f.step.kind === 'dots' ? Math.min(500, 0.4 * f.step.ms / 9) : 500); if (f.ta < settle) continue;
		const key = `${f.s}:${f.tg.x}:${f.tg.y}`; let l = by.get(key);
		if (!l) { l = { s: f.s, step: f.step.name, kind: f.step.kind, posture: f.step.posture, x: f.tg.x, y: f.tg.y, k: f.s * 100 + looks.filter(q => q.s === f.s).length, frames: [] }; by.set(key, l); looks.push(l); }
		l.frames.push({ e: f.rec.e, rec: f.rec, t: f.t });
	}
	for (const l of looks) if (l.kind === 'dots') l.frames = cleanDot(l.frames);
	const sc = head.screen;
	return { head, sim: !!head.sim, P: sc.pxCm, cam: sc.cam, screen: { w: sc.w, h: sc.h }, win: head.win, frames, events: p.events, looks, triples, lost };
}

/** samples() - calibration frames of one posture: its nine dots, and its head-movement step when @o.head. */
export function samples(R, posture, o = {}) {
	const out = [];
	for (const l of R.looks) if (l.posture === posture && (l.kind === 'dots' || (o.head !== false && l.kind === 'head'))) for (const f of l.frames) out.push({ e: f.e, rec: f.rec, x: l.x, y: l.y, k: l.k, t: f.t, still: l.kind === 'dots' });
	return out;
}

/**
 * fitAll() - the estimators, each fitted on the dots of one posture.
 * @o.fan: options for the fan model.  @o.a: options for model A.
 * Return: {old, fan, a}: each has estimate(rec) -> {x, y} | null, or is null when the fit failed.
 *   old   the model before this work, on the nine dots alone (its own procedure)
 *   fan   the shipped model on the nine dots and the head-movement step (the page's first calibration)
 *   a     model A on the same frames; null without the matrix
 */
export function fitAll(R, posture, o = {}) {
	const dots = samples(R, posture, { head: false }), all = samples(R, posture);
	const old = new Today(), fan = new Gaze({ cam: R.cam, screen: R.screen }), a = new ModelA({ cam: R.cam, pxCm: R.P, ...o.a });
	Object.assign(fan.fan.o, o.fan);
	fan.extend(all);
	return { old: dots.length >= 30 && old.fit(dots) ? old : null, fan: all.length >= 30 && fan.fit() ? fan : null, a: a.fit(all) ? a : null, n: { dots: dots.length, all: all.length } };
}

/**
 * score() - errors of one estimator on looks.
 * Return: {px, deg, ex, ey, n, missed}: per frame, the distance between estimate and dot in pixels and in
 * degrees of visual angle; ex, ey: signed errors (estimate minus dot).
 */
export function score(est, looks, R) {
	const out = { px: [], deg: [], ex: [], ey: [], n: 0, missed: 0 };
	for (const l of looks) {
		const D = med(l.frames.filter(f => f.rec.M).map(f => pose(f.rec.M).D)), dist = D > 20 && D < 200 ? D : 60;
		for (const f of l.frames) {
			const e = est.estimate(f.rec); if (!e) { out.missed++; continue; }
			const ex = e.x - l.x, ey = e.y - l.y, d = Math.hypot(ex, ey);
			out.px.push(d); out.deg.push(Math.atan2(d / R.P, dist) * 180 / Math.PI); out.ex.push(ex); out.ey.push(ey); out.n++;
		}
	}
	return out;
}

/**
 * adapt() - the fan model with learning in use, replayed.
 * Every second look of @looks, in time order, acts as a click on the dot (an anchor for learn.js); a
 * background refit runs when one is due. Errors are taken on the other looks only, each with the
 * model as it stood when the look began.
 * Return: score() output, plus {anchors, refits}.
 */
export function adapt(gaze, looks, R) {
	const out = { px: [], deg: [], ex: [], ey: [], n: 0, missed: 0, anchors: 0, refits: 0 };
	[...looks].sort((a, b) => a.frames[0]?.t - b.frames[0]?.t).forEach((l, i) => {
		if (!l.frames.length) return;
		if (i % 2 === 0) { const s = score(gaze, [l], R); for (const k of ['px', 'deg', 'ex', 'ey']) out[k].push(...s[k]); out.n += s.n; out.missed += s.missed; return; }
		const end = l.frames.at(-1).t, r = gaze.anchor(l.frames.filter(f => f.t >= end - 500).map(f => f.rec), l.x, l.y, R.head.t0 + end);
		if (r.used) out.anchors++;
		if (gaze.refitDue()) { const q = gaze.refit(R.head.t0 + end); if (q?.adopted) out.refits++; }
	});
	return out;
}

/** layout() - the recorder's screen as the scroll rules see a document pane: text column of 720 px, the question line where the typing box is. */
export function layout(R) {
	const w = R.win.w, h = R.win.h;
	return { h, w, textL: (w - 720) / 2, textR: (w + 720) / 2, barTop: 0.93 * h - 24, barL: (w - 760) / 2, barR: (w + 760) / 2 };
}
const CALM = { off: false, low: false, busy: false, talking: false, dialog: false, selection: false, field: false, ask: false, askEmpty: false, lastKey: -1e9, lastPointer: -1e9, lastFocus: -1e9, overBar: false, auto: false };

/**
 * scrollReplay() - what the scroll rules would have done during one step.
 * The recorded text does not move. To follow what a moving page would have shown, every pixel the
 * rules scroll is taken off the later estimates: the reader is assumed to stay with the same text.
 * @ui: page state to assume (default: nothing held).
 * Return: {down, up, px, upPx, where: {text, ask, side, off, held}, frames, seconds}
 */
export function scrollReplay(est, R, kind, ui = {}) {
	const gate = new ScrollGate(), L = layout(R), fr = R.frames.filter(f => f.step.kind === kind), out = { down: 0, up: 0, px: 0, upPx: 0, where: { text: 0, ask: 0, side: 0, off: 0, held: 0 }, frames: 0, seconds: 0 };
	if (!fr.length) return out;
	let S = 0, i = 0, moving = 0; const t0 = fr[0].t, t1 = fr.at(-1).t; out.seconds = (t1 - t0) / 1000;
	for (let t = t0; t <= t1; t += 1000 / 60) {
		const state = { ...CALM, ...ui, lastKey: ui.keys ? t : -1e9 };
		while (i < fr.length && fr[i].t <= t) {
			const f = fr[i++]; if (f.rec.closed) continue;
			const e = est.estimate(f.rec); if (!e) continue;
			const sigma = Math.max(28, Math.min(240, e.sigma?.y ?? 60));
			out.where[gate.frame({ x: (e.x - R.win.ox) / R.win.k, y: (e.y - R.win.oy) / R.win.k - S }, t, L, state, sigma)]++; out.frames++;
		}
		const dy = gate.tick(t, 1e5 + S, 2e5, L, state);
		if (dy) { const dir = Math.sign(dy); if (dir !== moving) { if (dir > 0) out.down++; else out.up++; } moving = dir; S += dy; out.px += dy; if (dy < 0) out.upPx -= dy; } else if (!gate.sc.glide) moving = 0;
	}
	return out;
}
