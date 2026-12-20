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
import { OneEuro, BlinkDetector, solve } from '../../web/gaze/core.js';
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

// Scrolling: test/unit/gaze-scroll.test.js.
