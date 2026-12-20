#!/usr/bin/env node
/**
 * gaze-eval.mjs - measure the eye tracking on a test recording (Settings ▸ Record a test).
 *
 *   node scripts/gaze-eval.mjs                 the newest recording in the data directory
 *   node scripts/gaze-eval.mjs <file> ...      these recordings (.jsonl.gz)
 *   node scripts/gaze-eval.mjs --sim [person] [sitting] [noise]
 *                                              a recording made by the simulator on the spot (SIMULATION)
 *   node scripts/gaze-eval.mjs --write-sim <dir> [n]
 *                                              write n simulated recordings into <dir>, for gaze-tune.mjs
 *
 * Every model is fitted on the dots of ONE posture and scored on the dots of the OTHER postures:
 * no figure below is an error on data the model was fitted on. The recording says in its header
 * whether a person or the simulator made it; the report repeats it on its first line.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { parse, POSTURES } from '../web/gaze/rec.js';
import { load, prepare, fitAll, score, adapt, scrollReplay, med, pct } from '../test/lib/replay.js';
import { simulateRecording } from '../test/lib/recsim.js';

const NAME = { normal: 'normal', near: 'leaning in', far: 'leaning back', ease: 'at ease' };
const f0 = v => (Number.isFinite(v) ? v.toFixed(0) : '-'), f1 = v => (Number.isFinite(v) ? v.toFixed(1) : '-');
const cell = s => (s && s.n ? `${f0(med(s.px))} / ${f0(pct(s.px, 0.9))} px (${f1(med(s.deg))} / ${f1(pct(s.deg, 0.9))}°)` : 'no fit').padEnd(30);

/** dataDir() - where Margin keeps recordings: the same rule as src/util.rs dirs(). */
export function dataDir() {
	const own = process.env.MARGIN_DATA_DIR, xdg = process.env.XDG_DATA_HOME;
	return path.join(own || (xdg ? path.join(xdg, 'margin') : path.join(os.homedir(), '.local/share/margin')), 'gaze');
}

/** evaluate() - all figures of one recording, as data. @p: parse() output. */
export function evaluate(p) {
	const R = prepare(p), out = { R, splits: [], regions: null, clicks: null, jitter: null, drift: null, zones: null, scroll: {}, blinks: R.triples };
	const test = (posture, kinds = ['dots']) => R.looks.filter(l => l.posture === posture && kinds.includes(l.kind));
	const fits = {};
	for (const fit of POSTURES) {
		const m = fits[fit] = fitAll(R, fit);
		for (const at of [...POSTURES.filter(q => q !== fit), 'ease']) {
			const looks = at === 'ease' ? test('ease', ['stare']) : test(at); if (!looks.length) continue;
			// Adaptation starts from a fresh copy of the first calibration for every test posture.
			const g = m.fan ? fitAll(R, fit).fan : null;
			out.splits.push({ fit, at, n: looks.reduce((a, l) => a + l.frames.length, 0), old: m.old && score(m.old, looks, R), fan: m.fan && score(m.fan, looks, R), adapt: g && at !== 'ease' ? adapt(g, looks, R) : null, a: m.a && score(m.a, looks, R) });
		}
	}
	const m = fits.normal, others = [...test('near'), ...test('far')], third = (v, lo, size) => Math.min(2, Math.max(0, Math.floor(3 * (v - lo) / size))), W = R.win;
	// By part of the window, models fitted at the normal posture, looks of the two other postures.
	out.regions = ['top', 'middle', 'bottom'].map((name, r) => ({ name, old: m.old && score(m.old, others.filter(l => third(l.y, W.oy, W.h * W.k) === r), R), fan: m.fan && score(m.fan, others.filter(l => third(l.y, W.oy, W.h * W.k) === r), R), a: m.a && score(m.a, others.filter(l => third(l.y, W.oy, W.h * W.k) === r), R) }))
		.concat(['left', 'centre', 'right'].map((name, c) => ({ name, old: m.old && score(m.old, others.filter(l => third(l.x, W.ox, W.w * W.k) === c), R), fan: m.fan && score(m.fan, others.filter(l => third(l.x, W.ox, W.w * W.k) === c), R), a: m.a && score(m.a, others.filter(l => third(l.x, W.ox, W.w * W.k) === c), R) })));
	if (m.fan) {
		// Clicks on the word being read: the median estimate of the half second before each click against the word.
		const cl = R.events.filter(e => e.type === 'click' && e.word);
		out.clicks = cl.map(e => { const fr = R.frames.filter(f => f.t >= e.t - 500 && f.t <= e.t - 100 && !f.rec.closed).map(f => m.fan.estimate(f.rec)).filter(Boolean); return fr.length ? { ex: med(fr.map(q => q.x)) - e.word[0], ey: med(fr.map(q => q.y)) - e.word[1] } : null; }).filter(Boolean);
		// Jitter: scatter of single estimates within one look. Zone: the third of the window a look is in, by its median estimate.
		const sd = a => { const mu = a.reduce((x, y) => x + y, 0) / a.length; return Math.sqrt(a.reduce((x, y) => x + (y - mu) ** 2, 0) / Math.max(1, a.length - 1)); };
		const jx = [], jy = [], zones = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
		for (const l of others) { const es = l.frames.map(f => m.fan.estimate(f.rec)).filter(Boolean); if (es.length < 5) continue; jx.push(sd(es.map(e => e.x))); jy.push(sd(es.map(e => e.y))); zones[third(l.y, W.oy, W.h * W.k)][third(med(es.map(e => e.y)), W.oy, W.h * W.k)]++; }
		out.jitter = { x: med(jx), y: med(jy), looks: jx.length }; out.zones = zones;
		// Drift: the 30 s stare, medians of each second; slope of a straight line through them, and last 5 s against first 5 s.
		const st = R.frames.filter(f => f.step.kind === 'stare' && f.ta >= 1000 && !f.rec.closed).map(f => ({ t: f.t, e: m.fan.estimate(f.rec) })).filter(q => q.e);
		if (st.length > 50) {
			const t0 = st[0].t, secs = new Map(); for (const q of st) { const k = Math.floor((q.t - t0) / 1000); if (!secs.has(k)) secs.set(k, []); secs.get(k).push(q.e); }
			const pts = [...secs].map(([k, es]) => ({ k, x: med(es.map(e => e.x)), y: med(es.map(e => e.y)) })), n = pts.length, mk = pts.reduce((a, q) => a + q.k, 0) / n;
			const slope = c => { const mc = pts.reduce((a, q) => a + q[c], 0) / n; return pts.reduce((a, q) => a + (q.k - mk) * (q[c] - mc), 0) / pts.reduce((a, q) => a + (q.k - mk) ** 2, 0); };
			out.drift = { seconds: n, perMinX: 60 * slope('x'), perMinY: 60 * slope('y'), endX: med(pts.slice(-5).map(q => q.x)) - med(pts.slice(0, 5).map(q => q.x)), endY: med(pts.slice(-5).map(q => q.y)) - med(pts.slice(0, 5).map(q => q.y)), sdSecY: sd(pts.map(q => q.y)) };
		}
		out.scroll = { read: scrollReplay(m.fan, R, 'read'), stare: scrollReplay(m.fan, R, 'stare'), typeHeld: scrollReplay(m.fan, R, 'type', { ask: true, keys: true }), typeFree: scrollReplay(m.fan, R, 'type') };
	}
	return out;
}

/** report() - print evaluate() output. */
export function report(name, p) {
	const E = evaluate(p), R = E.R, h = R.head, secs = (p.end?.t ?? R.frames.at(-1)?.t ?? 0) / 1000;
	console.log(`\n${name}: ${R.sim ? 'SIMULATION (the simulator made this recording; no person, no camera)' : 'MEASURED on a recording of a person'}`);
	console.log(`  ${R.frames.length} frames with usable eyes (${R.lost} without) in ${f1(secs)} s; screen ${h.screen.w} x ${h.screen.h} px at ${f1(R.P)} px/cm; window ${h.win.w} x ${h.win.h} at (${f0(h.win.ox)}, ${f0(h.win.oy)}), position ${h.win.source}; camera ${h.cam?.w || '?'} x ${h.cam?.h || '?'}${h.note ? `; ${h.note}` : ''}`);
	console.log('\n  1. Error of single estimates against the dot looked at: median / 90th percentile, pixels (degrees of visual angle)');
	console.log('     Each model is fitted on the nine dots of one posture (the fan model and model A also on its head-movement step) and scored on the dots of another.');
	console.log('     (a) the old model   (b) the fan model after its first calibration   (c) the same with learning: every second look is a click, scored on the others   (d) model A');
	console.log(`     ${'fitted at'.padEnd(13)} ${'scored at'.padEnd(13)} ${'frames'.padStart(6)}  ${'(a) old model, 9 dots'.padEnd(30)} ${'(b) fan model'.padEnd(30)} ${'(c) fan model + learning'.padEnd(30)} ${'(d) model A'.padEnd(30)}`);
	for (const s of E.splits) console.log(`     ${NAME[s.fit].padEnd(13)} ${(s.at === 'ease' ? 'at ease, stare' : NAME[s.at]).padEnd(13)} ${String(s.n).padStart(6)}  ${cell(s.old)} ${cell(s.fan)} ${s.adapt ? cell(s.adapt) : 'one look: not applicable'.padEnd(30)} ${cell(s.a)}`);
	const all = k => { const px = [], deg = []; for (const s of E.splits) if (s[k] && s.at !== 'ease') { px.push(...s[k].px); deg.push(...s[k].deg); } return { px, deg, n: px.length }; };
	console.log(`     ${'all pairs of different postures'.padEnd(34)}  ${cell(all('old'))} ${cell(all('fan'))} ${cell(all('adapt'))} ${cell(all('a'))}`);
	const sgn = s => (s && s.n ? `${f0(med(s.ex))}, ${f0(med(s.ey))}` : '-');
	console.log('\n  2. By part of the window: fitted at the normal posture, scored on the dots of the two others; median / 90th percentile px (degrees); then the median signed error x, y (estimate minus dot)');
	for (const r of E.regions) console.log(`     ${r.name.padEnd(8)} old ${cell(r.old)} [${sgn(r.old).padStart(10)}]   fan ${cell(r.fan)} [${sgn(r.fan).padStart(10)}]   model A ${cell(r.a)} [${sgn(r.a).padStart(10)}]`);
	if (E.clicks) console.log(`\n  3. Clicks on the word being read (${E.clicks.length}): the fan model fitted at the normal posture, median estimate of the 0.4 s before each click minus the word, px: ${E.clicks.map(c => `(${f0(c.ex)}, ${f0(c.ey)})`).join(' ') || 'none'}`);
	if (E.jitter) console.log(`\n  4. Jitter: scatter of single estimates within one look, standard deviation, median of ${E.jitter.looks} looks: ${f0(E.jitter.x)} px across, ${f0(E.jitter.y)} px down`);
	if (E.drift) console.log(`     Drift over the ${E.drift.seconds} s stare: ${f0(E.drift.perMinX)} px/min across, ${f0(E.drift.perMinY)} px/min down (line through the medians of each second); last 5 s minus first 5 s: ${f0(E.drift.endX)}, ${f0(E.drift.endY)} px; one-second medians scatter by ${f0(E.drift.sdSecY)} px down`);
	if (E.zones) {
		console.log('\n  5. Scrolling. Third of the window a look was in (rows) against the third its median estimate fell in (columns: top, middle, bottom); looks of the two other postures');
		['top', 'middle', 'bottom'].forEach((n, i) => console.log(`     ${n.padEnd(8)} ${E.zones[i].map(v => String(v).padStart(4)).join('')}`));
		const s = E.scroll, line = (label, q) => console.log(`     ${label.padEnd(58)} ${q.down} glide${q.down === 1 ? '' : 's'} down, ${q.up} up; ${q.px + q.upPx} px down, ${q.upPx} px up; estimates taken as text ${q.where.text}, question line ${q.where.ask}, beside ${q.where.side}, outside ${q.where.off}, held ${q.where.held}`);
		console.log('     What the scroll rules would have done (the page is assumed to carry the text with it; an upward glide while reading down is a direction error):');
		line(`reading, ${f0(s.read.seconds)} s`, s.read); line(`the stare, ${f0(s.stare.seconds)} s (any movement is wrong)`, s.stare);
		line(`typing, ${f0(s.typeHeld.seconds)} s, as in the page (caret in the box)`, s.typeHeld); line('typing, if the caret and the keys were not known', s.typeFree);
	}
	const b = E.blinks, inStep = b.blink || 0, other = Object.entries(b).filter(([k]) => k !== 'blink').reduce((a, [, v]) => a + v, 0);
	console.log(`\n  6. Triple-blink gesture: fired ${inStep} time${inStep === 1 ? '' : 's'} in the blink step (3 asked for) and ${other} time${other === 1 ? '' : 's'} elsewhere (0 wanted)`);
	return E;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const a = process.argv.slice(2);
	if (a[0] === '--sim') report(`simulated person ${a[1] || 1}, sitting ${a[2] || 1}`, parse(simulateRecording({ person: +(a[1] || 1), seed: +(a[2] || 1), noise: +(a[3] || 1) }).text));
	else if (a[0] === '--write-sim') {
		const dir = a[1], n = +(a[2] || 8); if (!dir) { console.error('usage: gaze-eval.mjs --write-sim <dir> [n]'); process.exit(2); }
		fs.mkdirSync(dir, { recursive: true });
		for (let i = 0; i < n; i++) { const r = simulateRecording({ person: 1 + i % 8, seed: 1 + (i >> 3) }), gz = zlib.gzipSync(r.text), file = path.join(dir, `rec-${1766000000000 + i}.jsonl.gz`); fs.writeFileSync(file, gz); console.log(`${file}: simulated person ${1 + i % 8}, ${r.frames} frames, ${(gz.length / 1e6).toFixed(2)} MB`); }
	} else {
		let files = a;
		if (!files.length) {
			const dir = dataDir(), found = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => /^rec-\d+\.jsonl\.gz$/.test(n)).sort() : [];
			if (!found.length) { console.error(`No recording in ${dir.replace(os.homedir(), '~')}. Record one in Margin: Settings, "Record a test…". Or try the simulator: node scripts/gaze-eval.mjs --sim`); process.exit(1); }
			files = [path.join(dir, found.at(-1))];
		}
		for (const file of files) report(path.basename(file), load(file));
	}
}
