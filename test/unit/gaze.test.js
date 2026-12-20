/**
 * gaze.test.js - the blink gesture and the scroll controller on a flat synthetic face.
 *
 * A synthetic face (test/lib/simeye.js) looks where a simulated reader looks: at calibration
 * dots, then along lines of text, with noise, head sway, glances and blinks. The tests measure
 * what a person would feel: does the page move smoothly, does it stay still when it should,
 * does the triple blink fire only when meant.
 *
 * The face here is flat and never changes distance, and the gaze model is the one from before
 * the fan model (test/lib/oldmodel.js): these tests are about the controller, not about
 * accuracy. Accuracy under head movement is in gaze-fan.test.js, on the physical simulator.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { OneEuro, BlinkDetector, ScrollController, solve } from '../../web/gaze/core.js';
import { features, Calibration, NF } from '../lib/oldmodel.js';
import { makeSimEye } from '../lib/simeye.js';

const W = 1280, H = 800;
const FPS = +process.env.SIM_FPS || 10, FRAME_MS = 1000 / FPS, BOOST = 20;    // the rates the reader uses: 10 frames a second (fewer on a slow machine), 20 while a blink gesture may be in progress
const median = a => [...a].sort((p, q) => p - q)[a.length >> 1];
const pct = (a, p) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];

function calibrate(eye, t0 = 0) {
	const cal = new Calibration();
	const pts = []; for (const fy of [0.1, 0.5, 0.9]) for (const fx of [0.08, 0.5, 0.92]) pts.push([fx * W, fy * H]);
	let t = t0;
	pts.forEach(([x, y], k) => { for (let i = 0; i < 15; i++, t += 66) { const fx = features(eye.frame(x + eye.gauss() * 6, y + eye.gauss() * 6, t)); if (fx) cal.add(fx.f, x, y, k); } t += 600; });
	assert.ok(cal.fit());
	return { cal, t };
}

test('solve() solves a linear system', () => {
	const w = solve([[2, 1, 0], [1, 3, 1], [0, 1, 4]], [5, 10.5, 14]);
	assert.ok(Math.abs(w[0] - 1.5) < 1e-9 && Math.abs(w[1] - 2) < 1e-9 && Math.abs(w[2] - 3) < 1e-9, JSON.stringify(w));
});

test('features() is finite, has the stated length, and rejects a missing face', () => {
	const eye = makeSimEye(3);
	const fx = features(eye.frame(640, 400, 0));
	assert.equal(fx.f.length, NF); assert.ok(fx.f.every(Number.isFinite));
	assert.ok(fx.ear > 0.2 && fx.ear < 0.4, `open-eye ratio ${fx.ear}`);
	assert.equal(features(null), null); assert.equal(features([]), null);
	const right = features(makeSimEye(3, { noise: 0 }).frame(1200, 400, 0)).f[1], left = features(makeSimEye(3, { noise: 0 }).frame(80, 400, 0)).f[1];
	assert.ok(Math.abs(right - left) > 0.1, 'the horizontal feature separates left from right');
});

test('calibration: nine dots give an estimate close to where the simulated eye looks', () => {
	for (const [signal, noise, limit] of [['good signal', 0.0006, 40], ['typical signal', 0.0015, 80], ['poor signal', 0.003, 160]]) {
		const errs = { x: [], y: [] }, cv = [];
		for (let seed = 1; seed <= 8; seed++) {
			const eye = makeSimEye(seed, { noise }), { cal, t } = calibrate(eye);
			cv.push(cal.error());
			for (let i = 0; i < 300; i++) {
				const gx = 60 + eye.rnd() * (W - 120), gy = 40 + eye.rnd() * (H - 80);
				const p = cal.predict(features(eye.frame(gx, gy, t + i * 66)).f);
				errs.x.push(Math.abs(p.x - gx)); errs.y.push(Math.abs(p.y - gy));
			}
		}
		const mx = median(errs.x), my = median(errs.y), self = median(cv.map(c => c.y));
		console.log(`  [sim] ${signal.padEnd(15)} single-frame error, median: x ${mx.toFixed(0)} px, y ${my.toFixed(0)} px; 95th percentile y ${pct(errs.y, 0.95).toFixed(0)} px; accuracy the program reports to the reader: ±${self.toFixed(0)} px`);
		assert.ok(mx < limit && my < limit, `${signal}: median error x ${mx}, y ${my}`);
		assert.ok(self > my * 0.5 && self < my * 2.5, `${signal}: the reported accuracy (${self.toFixed(0)}) is honest about the real one (${my.toFixed(0)})`);
	}
});

test('calibration survives a face that never moves (degenerate input) without NaN', () => {
	const cal = new Calibration(), f = [1, 0.01, 0.002, 0.3, 0, 0.5, 0, 0.66, 0.45, 0.16];
	for (let k = 0; k < 9; k++) for (let i = 0; i < 12; i++) cal.add(f, (k % 3) * 600, Math.floor(k / 3) * 380, k);
	assert.ok(cal.fit());
	const p = cal.predict(f);
	assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
	assert.ok(Math.abs(p.x - 600) < 1 && Math.abs(p.y - 380) < 1, 'with no information the estimate is the centre of the targets');
	const e = cal.error(); assert.ok(e.y > 200, `and the reported error is large (${e.y.toFixed(0)} px), not falsely small`);
});

test('OneEuro: steady at rest, fast in a jump', () => {
	const f = new OneEuro({ minCutoff: 0.7, beta: 0.002 }); let seed = 5; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
	const out = []; let t = 0;
	for (let i = 0; i < 150; i++, t += 66) out.push(f.filter(400 + (rnd() - 0.5) * 120, t));
	const rest = out.slice(40), mean = rest.reduce((a, b) => a + b) / rest.length, sd = Math.sqrt(rest.reduce((a, b) => a + (b - mean) ** 2, 0) / rest.length);
	assert.ok(sd < 14, `input noise sd 35 px -> output sd ${sd.toFixed(1)} px`);
	let reached = 0; for (let i = 0; i < 30; i++, t += 66) { const y = f.filter(800 + (rnd() - 0.5) * 120, t); if (!reached && y > 400 + 0.8 * 400) reached = (i + 1) * 66; }
	assert.ok(reached > 0 && reached <= 500, `80% of a 400 px jump after ${reached} ms`);
});

// ---------------------------------------------------------------------------------- blinks

export function blinkRun({ seed, fps, boostFps = 30, minutes, natural = true, triples = [], doublets = 0.1, noise = 0.012 }) {
	const eye = makeSimEye(seed), det = new BlinkDetector();
	const end = minutes * 60e3, events = [];
	if (natural) for (let t = 2000; t < end;) {                       // spontaneous blinks: log-normal gaps (median 3.2 s), some doubled
		eye.blink(t, 90 + eye.rnd() * 110); events.push(t);
		if (eye.rnd() < doublets) { t += 280 + eye.rnd() * 320; eye.blink(t, 90 + eye.rnd() * 110); events.push(t); }
		t += Math.max(700, 3200 * Math.exp(eye.gauss() * 0.55));
	}
	for (const t0 of triples) { let t = t0; for (let i = 0; i < 3; i++) { const d = 110 + eye.rnd() * 130; eye.blink(t, d); t += Math.max(d + 90, 230 + eye.rnd() * 170); } }
	const fired = []; let n = 0, boostFrames = 0, frames = 0;
	let boostMs = 0;
	for (let t = 0, boost = false; t < end; t += boost ? 1000 / Math.max(fps, boostFps) : 1000 / fps) {
		if (boost) boostMs += 1000 / Math.max(fps, boostFps);
		const v = 400 + 300 * Math.sin(t / 9000);                       // the reader's gaze wanders up and down the page
		const fx = features(eye.frame(640, v, t)); frames++;
		const r = det.push(fx.ear + eye.gauss() * noise * 0.3, t);
		if (r.blink) n++; if (r.triple) fired.push(t); boost = r.boost; if (boost) boostFrames++;
	}
	return { fired, blinks: n, made: events.length, boostShare: boostFrames / frames, fpsMean: frames / (end / 1000), boostTime: boostMs / end };
}

test('natural blinking never fires the triple-blink gesture (10 simulated hours)', () => {
	let fired = 0, seen = 0, made = 0, boost = 0;
	for (let seed = 1; seed <= 10; seed++) { const r = blinkRun({ seed, fps: FPS, boostFps: BOOST, minutes: 60 }); fired += r.fired.length; seen += r.blinks; made += r.made; boost += r.boostShare / 10; }
	console.log(`  [sim] natural blinks at ${FPS} frames/s: ${made} made, ${seen} detected (${(100 * seen / made).toFixed(1)} %), false triple-blinks in 10 h: ${fired}`);
	assert.equal(fired, 0);
	assert.ok(seen / made > 0.85 && seen / made < 1.03, `detected ${seen} of ${made}`);
});

test('a deliberate triple blink fires exactly once, at the reading rate and at higher rates', () => {
	for (const fps of [FPS, 15, 30]) {
		let hit = 0, extra = 0; const N = 150;
		for (let i = 0; i < N; i++) {
			const r = blinkRun({ seed: 100 + i, fps, boostFps: BOOST, minutes: 0.2, natural: false, triples: [4000 + (i % 7) * 13] });
			if (r.fired.length === 1) hit++; else if (r.fired.length > 1) extra++;
		}
		console.log(`  [sim] deliberate triple blink at ${fps} frames/s: recognised ${hit} of ${N}`);
		assert.ok(hit / N >= 0.97, `${fps} fps: ${hit}/${N}`); assert.equal(extra, 0);
	}
});

test('slow blinks, a double blink, a long eye-closure and looking down do not fire', () => {
	const run = (plan, look = () => 400) => { const eye = makeSimEye(9), det = new BlinkDetector(); plan(eye); let fired = 0; for (let t = 0; t < 12e3; t += 33) { const r = det.push(features(eye.frame(640, look(t), t)).ear, t); if (r.triple) fired++; } return fired; };
	assert.equal(run(e => { e.blink(3000, 150); e.blink(3900, 150); e.blink(4800, 150); }), 0, 'three blinks spread over 1.8 s');
	assert.equal(run(e => { e.blink(3000, 150); e.blink(3350, 150); }), 0, 'two quick blinks');
	assert.equal(run(e => { e.blink(3000, 2500); }), 0, 'eyes closed for 2.5 s');
	assert.equal(run(e => { e.blink(3000, 150); e.blink(3300, 150); e.blink(5000, 150); }), 0, 'two quick, one late');
	assert.equal(run(() => {}, t => (t > 3000 && t < 8000 ? 790 : 100)), 0, 'looking at the bottom of the screen for 5 s');
	assert.equal(run(e => { e.blink(9000, 140); e.blink(9300, 140); e.blink(9600, 140); }, t => (t > 3000 ? 790 : 100)), 1, 'and a triple blink still works while looking down');
});

// ---------------------------------------------------------------------------------- reading and scrolling

/**
 * readerRun() - a simulated person reads a long page while the controller scrolls it.
 * The reader looks at a line of text; the line moves on the screen when the page scrolls.
 * Return the trace and the measures taken from it.
 */
export function readerRun({ seed = 1, seconds = 180, secPerLine = 3, lineH = 28, startLine = 6, events = [], ctl = {}, pageLines = 4000, noise = 0.0006 }) {
	const eye = makeSimEye(seed, { noise }), { cal } = calibrate(eye, -40e3);
	const sc = new ScrollController(ctl);
	let scroll = 0, docLine = startLine, lineT0 = 0, lineDur = secPerLine * 1000;
	const maxScroll = pageLines * lineH - H;
	const trace = [];
	let nextFrame = 0, nextBlink = 2500, look = null;
	for (let t = 0; t < seconds * 1000; t += 1000 / 60) {
		const ev = events.find(e => t >= e.t && t < e.t + e.ms);
		if (ev?.type === 'wheel' && !ev.done) { ev.done = true; scroll = Math.max(0, Math.min(maxScroll, scroll + ev.dy)); sc.manual(t); }
		// the reader: advance along the page unless staring or glancing away
		if (!ev || ev.type === 'wheel') { if (t - lineT0 >= lineDur) { docLine++; lineT0 = t; lineDur = secPerLine * 1000 * (0.7 + eye.rnd() * 0.6); } }
		else lineT0 += 1000 / 60;
		const trueY = docLine * lineH + lineH / 2 - scroll;           // where the line being read is on screen
		const prog = Math.min(1, (t - lineT0) / lineDur);
		look = ev?.type === 'glance' ? { x: ev.x ?? 640, y: ev.y } : ev?.type === 'stare' ? { x: 640, y: ev.y ?? trueY } : { x: 300 + prog * 680, y: trueY };
		if (t >= nextFrame) {
			nextFrame = t + FRAME_MS + (eye.rnd() - 0.5) * 16;
			if (t >= nextBlink) { eye.blink(t, 130); nextBlink = t + Math.max(900, 3200 * Math.exp(eye.gauss() * 0.5)); }
			const fx = features(eye.frame(look.x + eye.gauss() * 10, look.y + eye.gauss() * 6, t));
			const closed = fx.ear < 0.17;
			if (!closed && !(ev?.type === 'lost')) { const p = cal.predict(fx.f); sc.sample(p.y, t, H); }
		}
		const before = scroll;
		const dy = sc.step(t, H, { up: scroll, down: maxScroll - scroll });
		scroll += dy;
		trace.push({ t, scroll, v: sc.v, pace: sc.pace, level: sc.level, trueY: docLine * lineH + lineH / 2 - scroll, dy: scroll - before, reading: !ev || ev.type === 'wheel' });
	}
	return trace;
}

function measures(trace, from = 20e3) {
	const tr = trace.filter(p => p.t >= from);
	const inBand = tr.filter(p => p.reading).filter(p => p.trueY > 0.12 * H && p.trueY < 0.80 * H).length / tr.filter(p => p.reading).length;
	let reversals = 0, last = 0, starts = 0, moving = false, maxAcc = 0;
	for (let i = 1; i < tr.length; i++) {
		const s = Math.sign(tr[i].v); if (s && last && s !== last) reversals++; if (s) last = s;
		const m = Math.abs(tr[i].v) > 2; if (m && !moving) starts++; moving = m;
		maxAcc = Math.max(maxAcc, Math.abs(tr[i].v - tr[i - 1].v) * 60);
	}
	const vs = tr.map(p => p.v), mean = vs.reduce((a, b) => a + b, 0) / vs.length, sd = Math.sqrt(vs.reduce((a, b) => a + (b - mean) ** 2, 0) / vs.length);
	const ys = tr.filter(p => p.reading).map(p => p.trueY / H);
	return { inBand, reversals, startsPerMin: starts / ((tr.at(-1).t - from) / 60e3), maxAcc, meanV: mean, sdV: sd, lineAt: median(ys), lineLo: pct(ys, 0.02), lineHi: pct(ys, 0.98), moved: tr.at(-1).scroll - tr[0].scroll };
}

// Landmark jitter, in image units: 0.0006 is a steady tracker in good light; 0.003 is five times worse.
const NOISE = [['good signal', 0.0006], ['typical signal', 0.0015], ['poor signal', 0.003]];

test('steady reading: the line being read stays in view and the page glides without reversing', () => {
	const rows = [], bad = [];
	for (const [signal, noise] of NOISE) for (const [name, secPerLine] of [['slow, 4.5 s a line', 4.5], ['typical, 3 s a line', 3], ['fast, 1.5 s a line', 1.5], ['skimming, 0.6 s a line', 0.6]]) {
		const agg = { inBand: [], reversals: 0, starts: [], maxAcc: [], cv: [], lineAt: [], lo: [], hi: [] };
		for (let seed = 1; seed <= 5; seed++) {
			const m = measures(readerRun({ seed, secPerLine, noise, seconds: 240 }), 60e3);
			agg.inBand.push(m.inBand); agg.reversals += m.reversals; agg.starts.push(m.startsPerMin); agg.maxAcc.push(m.maxAcc); agg.cv.push(m.sdV / Math.max(1, m.meanV)); agg.lineAt.push(m.lineAt); agg.lo.push(m.lineLo); agg.hi.push(m.lineHi);
			const need = 28 / secPerLine;
			if (Math.abs(m.meanV - need) >= need * 0.25 + 1) bad.push(`${signal}, ${name}: scroll speed ${m.meanV.toFixed(1)} px/s against reading speed ${need.toFixed(1)} px/s`);
		}
		const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
		rows.push(`  [sim] ${signal.padEnd(15)} ${name.padEnd(23)} in view ${(100 * Math.min(...agg.inBand)).toFixed(1)} %  line at ${(100 * mean(agg.lineAt)).toFixed(0)} % (${(100 * Math.min(...agg.lo)).toFixed(0)}-${(100 * Math.max(...agg.hi)).toFixed(0)} %)  reversals ${agg.reversals}  stop-starts/min ${mean(agg.starts).toFixed(1)}  peak accel ${Math.max(...agg.maxAcc).toFixed(0)} px/s²  speed variation ${(100 * mean(agg.cv)).toFixed(0)} %`);
		if (Math.min(...agg.inBand) < (noise > 0.002 ? 0.90 : 0.995)) bad.push(`${signal}, ${name}: in view ${Math.min(...agg.inBand)}`);
		if (agg.reversals) bad.push(`${signal}, ${name}: ${agg.reversals} reversals`);
		if (noise < 0.002 && Math.max(...agg.maxAcc) >= 900) bad.push(`${signal}, ${name}: peak acceleration ${Math.max(...agg.maxAcc)}`);
		if (noise < 0.002 && mean(agg.starts) >= 4) bad.push(`${signal}, ${name}: ${mean(agg.starts).toFixed(1)} stop-starts a minute`);
	}
	console.log(rows.join('\n'));
	assert.deepEqual(bad, []);
});

test('staring at one spot in the middle of the screen moves nothing', () => {
	for (let seed = 1; seed <= 5; seed++) {
		const tr = readerRun({ seed, seconds: 70, startLine: 12, events: [{ type: 'stare', t: 5000, ms: 60e3, y: 0.45 * H }] });
		const a = tr.find(p => p.t >= 8000).scroll, b = tr.find(p => p.t >= 64e3).scroll;
		assert.ok(Math.abs(b - a) <= 2, `seed ${seed}: page moved ${b - a} px during a 56 s stare`);
	}
});

test('a glance at the toolbar or the clock does not scroll', () => {
	let worst = 0;
	for (const [, noise] of NOISE.slice(0, 2)) for (let seed = 1; seed <= 8; seed++) {
		const glances = [{ type: 'glance', t: 65e3, ms: 450, y: 12 }, { type: 'glance', t: 75e3, ms: 400, y: 790, x: 1250 }, { type: 'glance', t: 85e3, ms: 300, y: 5, x: 30 }];
		const tr = readerRun({ seed, noise, seconds: 95, secPerLine: 3, events: glances });
		for (const g of glances) {
			const before = tr.find(p => p.t >= g.t - 50).v, win = tr.filter(p => p.t >= g.t && p.t < g.t + 1600);
			assert.ok(win.every(p => p.v >= 0), 'never scrolls up for a glance');
			worst = Math.max(worst, ...win.map(p => Math.abs(p.v - before)));
		}
	}
	console.log(`  [sim] glances of 300-450 ms away from the text: largest change of scroll speed ${worst.toFixed(1)} px/s`);
	assert.ok(worst < 16, `speed changed by ${worst.toFixed(1)} px/s`);
});

test('a reader who stops is not carried on: the page drifts a few lines at most and comes to rest', () => {
	for (const [name, secPerLine, limit] of [['typical', 3, 80], ['fast', 1.5, 120], ['skimming', 0.6, 200]]) {
		let worst = 0, worstT = 0;
		for (let seed = 1; seed <= 5; seed++) {
			const tr = readerRun({ seed, noise: 0.0015, seconds: 100, secPerLine, events: [{ type: 'stare', t: 80e3, ms: 20e3 }] });
			const y0 = tr.find(p => p.t >= 80e3).scroll, y1 = tr.at(-1).scroll;
			const rest = tr.find(p => p.t >= 80e3 && p.v === 0);
			worst = Math.max(worst, y1 - y0); worstT = Math.max(worstT, rest ? rest.t - 80e3 : 1e9);
		}
		console.log(`  [sim] ${name} reader stops: page drifts ${worst} px more and is at rest after ${(worstT / 1000).toFixed(1)} s`);
		assert.ok(worst <= limit, `${name}: drifted ${worst} px`);
		assert.ok(worstT < 14000, `${name}: at rest after ${worstT} ms`);
	}
});

test('looking at the bottom brings that text up to the reading zone and stops, without overshoot', () => {
	const tr = readerRun({ seed: 2, seconds: 30, startLine: 8, events: [{ type: 'stare', t: 3000, ms: 27e3, y: undefined }], secPerLine: 1e6, ctl: {} });
	// the reader keeps looking at line 24 (at 85 % of the height at first); "stare" follows the text
	const tr2 = readerRun({ seed: 2, seconds: 30, startLine: 24, secPerLine: 1e6 });
	const y0 = tr2[0].trueY / H, y1 = tr2.at(-1).trueY / H, min = Math.min(...tr2.map(p => p.trueY)) / H;
	console.log(`  [sim] text looked at near the bottom: from ${(100 * y0).toFixed(0)} % to ${(100 * y1).toFixed(0)} % of the height, lowest point reached ${(100 * min).toFixed(0)} %, settled after ${(tr2.find(p => Math.abs(p.trueY / H - y1) < 0.01).t / 1000).toFixed(1)} s`);
	assert.ok(y0 > 0.8 && y1 < 0.62 && y1 > 0.38, `ends at ${y1}`);
	assert.ok(y1 - min < 0.03, 'no overshoot beyond 3 % of the height');
	assert.equal(measures(tr2, 0).reversals, 0);
	void tr;
});

test('looking at the top scrolls back up, more cautiously', () => {
	const tr = readerRun({ seed: 3, seconds: 20, startLine: 61, secPerLine: 1e6, pageLines: 4000, ctl: {} }).map(p => p);
	// start scrolled down so there is room: emulate by a wheel event first
	const tr2 = readerRun({ seed: 3, seconds: 24, startLine: 52, secPerLine: 1e6, events: [{ type: 'wheel', t: 100, ms: 20, dy: 1400 }] });
	const after = tr2.filter(p => p.t > 2500);
	assert.ok(after[0].trueY / H < 0.12, `the line starts near the top (${(after[0].trueY / H).toFixed(2)})`);
	const end = tr2.at(-1).trueY / H;
	assert.ok(end > 0.2 && end < 0.4, `and is brought down to ${end.toFixed(2)}`);
	assert.ok(tr2.every(p => p.v <= 0.01 || p.t < 2500), 'it only moved up');
	void tr;
});

test('scrolling by hand always wins: the controller is silent for 1.5 s and then resumes', () => {
	const tr = readerRun({ seed: 4, seconds: 60, secPerLine: 1.5, events: [{ type: 'wheel', t: 30e3, ms: 20, dy: -200 }] });
	const during = tr.filter(p => p.t > 30e3 + 30 && p.t < 31.5e3);
	assert.ok(during.every(p => p.v === 0 && p.dy === 0), 'no automatic scrolling for 1.5 s after the wheel');
	const m = measures(tr, 36e3);
	assert.ok(m.inBand > 0.99 && m.reversals === 0, 'then reading continues as before');
});

test('losing the face stops the page smoothly; the end of the page stops it too', () => {
	const tr = readerRun({ seed: 5, seconds: 40, secPerLine: 1, events: [{ type: 'lost', t: 25e3, ms: 6000 }] });
	const at = ms => tr.find(p => p.t >= ms);
	assert.ok(at(24.9e3).v > 10, 'was scrolling');
	assert.equal(at(26.5e3).v, 0, 'stopped within 1.5 s of losing the face');
	assert.equal(at(30e3).scroll, at(26.5e3).scroll);
	const short = readerRun({ seed: 5, seconds: 60, secPerLine: 0.5, pageLines: 60 });
	assert.equal(short.at(-1).scroll, 60 * 28 - H, 'rests exactly at the end of the page');
	assert.equal(short.at(-1).v, 0);
});
