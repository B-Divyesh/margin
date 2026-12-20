#!/usr/bin/env node
/**
 * gaze-tune.mjs - choose the free parameters of the estimators on some recordings and report the
 * error on others.
 *
 *   node scripts/gaze-tune.mjs <file> <file> ...   recordings (.jsonl.gz); with none: all in the data directory
 *   node scripts/gaze-tune.mjs --sim [n]           n recordings made by the simulator on the spot (SIMULATION; default 8)
 *
 * Parameters tried:
 *   fan model   lambda (ridge penalty) and sigmaC (how far the camera prior may move, px)
 *   model A     eiv (share of the noise covariance removed) and sigma (weight of the priors)
 *
 * Split. With two or more recordings the first half chooses and the second half is reported. With
 * one recording the looks at the leaning-in posture choose and the looks at the leaning-back
 * posture are reported; the fit never sees either. No error on data that chose a parameter is
 * printed: such a figure would flatter the choice.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse, POSTURES } from '../web/gaze/rec.js';
import { load, prepare, fitAll, score, med, pct } from '../test/lib/replay.js';
import { simulateRecording } from '../test/lib/recsim.js';
import { dataDir } from './gaze-eval.mjs';

const GRID = {
	fan: [0.002, 0.006, 0.02].flatMap(lambda => [30, 60, 120].map(sigmaC => ({ lambda, sigmaC }))),
	a: [0, 0.4, 0.8].flatMap(eiv => [30, 60, 120].map(sigma => ({ eiv, sigma }))),
};
const DEFAULT = { fan: { lambda: 0.006, sigmaC: 60 }, a: { eiv: 0.8, sigma: 60 } };
const same = (p, q) => Object.keys(p).every(k => p[k] === q[k]);

/** errors() - single-estimate errors (px) of model @which with options @opt: fitted at each posture, scored at the postures in @at. */
function errors(recs, which, opt, at) {
	const px = [];
	for (const R of recs) for (const fit of POSTURES) {
		const m = fitAll(R, fit, { [which]: opt })[which]; if (!m) continue;
		for (const q of at) if (q !== fit) px.push(...score(m, R.looks.filter(l => l.posture === q && l.kind === 'dots'), R).px);
	}
	return px;
}

/**
 * tune() - choose on @tuning, report on @held.
 * Return: {fan: {chosen, held: {default, tuned}}, a: {...}}; held figures are {median, p90, n} in px.
 */
export function tune(tuning, held) {
	const out = {};
	for (const which of ['fan', 'a']) {
		let best = null;
		for (const opt of GRID[which]) { const px = errors(tuning.recs, which, opt, tuning.at); if (!px.length) continue; const m = med(px); if (!best || m < best.m) best = { opt, m }; }
		if (!best) { out[which] = null; continue; }
		const fig = opt => { const px = errors(held.recs, which, opt, held.at); return { median: med(px), p90: pct(px, 0.9), n: px.length }; };
		out[which] = { chosen: best.opt, isDefault: same(best.opt, DEFAULT[which]), held: { default: fig(DEFAULT[which]), tuned: fig(best.opt) } };
	}
	return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const a = process.argv.slice(2); let recs, label;
	if (a[0] === '--sim') { const n = +(a[1] || 8); recs = Array.from({ length: n }, (_, i) => prepare(parse(simulateRecording({ person: 1 + i % 8, seed: 1 + (i >> 3) }).text))); label = `SIMULATION: ${n} recordings made by the simulator`; }
	else {
		let files = a;
		if (!files.length) { const dir = dataDir(); files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => /^rec-\d+\.jsonl\.gz$/.test(n)).sort().map(n => path.join(dir, n)) : []; }
		if (!files.length) { console.error('No recording found. Record one in Margin (Settings, "Record a test…"), or try: node scripts/gaze-tune.mjs --sim'); process.exit(1); }
		recs = files.map(f => prepare(load(f))); label = `${recs.every(r => r.sim) ? 'SIMULATION' : recs.some(r => r.sim) ? 'MIXED (some recordings are simulated)' : 'MEASURED'}: ${files.length} recording${files.length === 1 ? '' : 's'}`;
	}
	const half = recs.length >> 1;
	const tuning = recs.length > 1 ? { recs: recs.slice(0, half), at: POSTURES } : { recs, at: ['near'] }, held = recs.length > 1 ? { recs: recs.slice(half), at: POSTURES } : { recs, at: ['far'] };
	console.log(label);
	console.log(recs.length > 1 ? `Chosen on the first ${half}, reported on the other ${recs.length - half}; in each, a model is fitted at one posture and scored on the dots of the two others.` : 'One recording: chosen on the looks at the leaning-in posture, reported on the looks at the leaning-back posture (fitted at one of the two other postures each time).');
	const r = tune(tuning, held), f = v => (Number.isFinite(v) ? v.toFixed(0) : '-');
	for (const [which, name] of [['fan', 'fan model'], ['a', 'model A']]) {
		const q = r[which]; if (!q) { console.log(`${name}: no fit (model A needs the transformation matrix)`); continue; }
		console.log(`${name}: chosen ${JSON.stringify(q.chosen)}${q.isDefault ? ' (the value in use)' : `; in use ${JSON.stringify(DEFAULT[which])}`}`);
		console.log(`  error on the held-out part, median / 90th percentile px over ${q.held.tuned.n} estimates: in use ${f(q.held.default.median)} / ${f(q.held.default.p90)}; chosen ${f(q.held.tuned.median)} / ${f(q.held.tuned.p90)}`);
	}
	console.log('A chosen value that is not better on the held-out part by more than the scatter between recordings is no reason to change the value in use.');
}
