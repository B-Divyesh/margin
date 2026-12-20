/**
 * gaze-fan.test.js - the gaze estimator with a head that moves. Everything here is simulation.
 *
 * Simulated people (test/lib/sim3d.js: a head and two eyeballs in front of a 13.3 inch screen, a
 * 640x480 camera above it, landmark noise at an assumed level) calibrate through the same state
 * machine the page runs (web/gaze/calib.js), then lean, slide, turn, nod and slouch. The tests
 * measure the error where a reader would feel it: per look of one second, in screen pixels.
 *
 *   fan.js     the model and its fit        learn.js   offset, anchors, refit, confidence
 *   calib.js   the three-phase calibration   geometry.js   window and screen
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePerson, sitting, testStream, SCENARIOS, GROUPS, score, newAcc, med, pct, calibrate, useSession, camPrior, makeCtx, frame } from '../lib/gazesim.js';
import { SCREEN13, makeRng } from '../lib/sim3d.js';
import { Today } from '../lib/oldmodel.js';
import { Fan, Gate, cleanDot, eyeFeatures, head, NOSE } from '../../web/gaze/fan.js';
import { Gaze, LEARN } from '../../web/gaze/learn.js';
import { CalSession, CAL } from '../../web/gaze/calib.js';
import { geometry, toScreen, toPage, sameScreen } from '../../web/gaze/geometry.js';
import { OneEuro } from '../../web/gaze/core.js';
import { SMOOTH, STAMP_MS } from '../../web/gaze/index.js';
import { resultText } from '../../web/gaze/screen.js';

const SIM = { captureW: 640, captureH: 480, screen: SCREEN13 }, PEOPLE = [1, 2, 3, 4, 5, 6];
const OPT = { cam: camPrior(SCREEN13), screen: { w: SCREEN13.wPx, h: SCREEN13.hPx } };
const cache = new Map();
/** One calibration per person and variant, shared by the tests (each test works on a copy). */
const sat = (s, variant = 'full') => { const k = s + variant; if (!cache.has(k)) cache.set(k, sitting(makePerson(s), SIM, 1, { skip: variant === 'skip', amp: variant === 'timid' ? 0.5 : undefined })); return cache.get(k); };
const copy = gaze => Gaze.from(JSON.parse(JSON.stringify(gaze.toJSON())), OPT);
const streams = new Map();
const stream = (s, i) => { const k = s + ':' + i; if (!streams.has(k)) streams.set(k, testStream(makePerson(s), SIM, SCENARIOS[i], 100 + i, 30)); return streams.get(k); };
/** Per-look and per-frame error of estimators over all people, by posture group. */
function table(make) {
	const acc = Object.fromEntries(GROUPS.map(g => [g, newAcc()]));
	for (const s of PEOPLE) { const est = make(s); if (!est) continue; SCENARIOS.forEach((sc, i) => score(est, stream(s, i).frames, acc[sc.group])); }
	return acc;
}
const row = (acc, k) => GROUPS.map(g => med(acc[g][k]).toFixed(0).padStart(5)).join('');
const say = s => console.log('  [simulation; noise level assumed] ' + s);

// ---------------------------------------------------------------------------------------------- the model
test('features: distance and head turn come out of the landmarks in the stated units', () => {
	const lm = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
	const put = (i, x, y) => { lm[i] = { x, y, z: 0 }; };
	// a face square to the camera in a 4:3 picture: eye corners 0.06 image widths either side of each eye centre
	put(33, 0.38, 0.5); put(133, 0.44, 0.5); put(362, 0.56, 0.5); put(263, 0.62, 0.5);
	put(468, 0.41, 0.5); put(473, 0.59, 0.5);
	for (const [a, b, c] of [[160, 158, 0.48], [144, 153, 0.52], [387, 385, 0.48], [373, 380, 0.52]]) { put(a, lm[a === 160 || a === 144 ? 33 : 263].x * 0.5 + lm[a === 160 || a === 144 ? 133 : 362].x * 0.5 - 0.01, c); put(b, lm[a === 160 || a === 144 ? 33 : 263].x * 0.5 + lm[a === 160 || a === 144 ? 133 : 362].x * 0.5 + 0.01, c); }
	put(1, 0.5, 0.56); put(234, 0.36, 0.5); put(454, 0.64, 0.5);
	const e = eyeFeatures(lm, 4 / 3);
	assert.ok(Math.abs(e.iod - 0.18 * 4 / 3) < 1e-9, `eye distance in image heights: ${e.iod}`);
	assert.ok(Math.abs(e.h) < 1e-9 && Math.abs(e.roll) < 1e-9 && Math.abs(e.yaw) < 1e-9, 'iris centred, head level and square');
	assert.ok(Math.abs(e.face - 0.28 * 4 / 3) < 1e-9, `face width in image heights: ${e.face}`);
	// the nose 0.1 eye distances to the side: turn = atan(1.571 x 0.1), and the eye distance is corrected by its cosine
	put(1, 0.5 + 0.018, 0.56);
	const t = eyeFeatures(lm, 4 / 3), hd = head(t);
	assert.ok(Math.abs(Math.abs(t.yaw) - 0.1) < 1e-9, `yaw ${t.yaw}`);
	assert.ok(Math.abs(Math.abs(hd.turn) - Math.atan(NOSE * 0.1) * 180 / Math.PI) < 1e-9, `turn ${hd.turn} degrees`);
	assert.ok(Math.abs(hd.iodc - t.iod / Math.cos(Math.atan(NOSE * 0.1))) < 1e-12);
	assert.ok(Math.abs(Fan.Z({ iodRef: 2 * hd.iodc }, t) - 2) < 1e-12, 'Z = reference eye distance / corrected eye distance');
	assert.equal(eyeFeatures(lm.slice(0, 400), 4 / 3), null, 'no iris landmarks: no features');
});

test('the fit recovers a model it was generated from, and a head tilt turns the answer with it', () => {
	const rng = makeRng(4), truth = { iodRef: 0.2, cx: 960, cy: -50, wx: [30, 4000, 300, -200, 500, 100], wy: [600, 200, 5000, -3000, 100, 800] };
	const mk = (k, roll) => { const e = { h: 0.05 * rng.g(), v: 0.04 * rng.g(), ear: 0.3 + 0.03 * rng.g(), yaw: 0.05 * rng.g(), pitch: 0.4 + 0.03 * rng.g(), roll, iod: 0.2 / (0.8 + 0.4 * rng.u()) }; return { e, k, t: k * 1000, still: true }; };
	const raw = e => { const b = [1, e.h, e.v, e.ear - 0.3, e.yaw, e.pitch - 0.4], Z = 0.2 / (e.iod / Math.cos(Math.atan(NOSE * e.yaw))), u = truth.wx.reduce((a, w, i) => a + w * b[i], 0), v = truth.wy.reduce((a, w, i) => a + w * b[i], 0), c = Math.cos(e.roll), s = Math.sin(e.roll); return { x: truth.cx + Z * (c * u + s * v), y: truth.cy + Z * (-s * u + c * v) }; };
	const samples = []; for (let k = 0; k < 60; k++) { const s = mk(k, 0.15 * rng.g()); Object.assign(s, raw(s.e)); samples.push(s); }
	const fan = new Fan({ cam: { x: 960, y: -50 }, lambda: 1e-9 });
	assert.ok(fan.fit(samples, { loo: false }));
	const cx = fan.m.w[12], cy = fan.m.w[13];
	assert.ok(Math.abs(cx - 960) < 1 && Math.abs(cy + 50) < 1, `the point all rays start from: ${cx.toFixed(2)}, ${cy.toFixed(2)}`);
	let worst = 0; for (let i = 0; i < 200; i++) { const s = mk(i, 0.2 * rng.g()), want = raw(s.e), got = Fan.apply(fan.m, s.e); worst = Math.max(worst, Math.hypot(got.x - want.x, got.y - want.y)); }
	assert.ok(worst < 2, `unseen frames reproduced within ${worst.toFixed(2)} px`);
	// the same eye and head numbers with the head tilted by 90 degrees: the offset from the camera point turns by 90 degrees
	const e0 = { ...samples[0].e, roll: 0 }, a = Fan.apply(fan.m, e0), b = Fan.apply(fan.m, { ...e0, roll: Math.PI / 2 });
	assert.ok(Math.abs((b.x - cx) - (a.y - cy)) < 1e-6 && Math.abs((b.y - cy) + (a.x - cx)) < 1e-6, 'rotation by the roll angle');
	// twice as far: the offset from the camera point doubles
	const far = Fan.apply(fan.m, { ...e0, iod: e0.iod / 2 });
	assert.ok(Math.abs((far.x - cx) - 2 * (a.x - cx)) < 1e-6 && Math.abs((far.y - cy) - 2 * (a.y - cy)) < 1e-6 && Math.abs(far.Z - 2 * a.Z) < 1e-9, 'the fan: offsets scale with distance');
});

test('a face that never moves gives no usable fit, and says so instead of producing numbers', () => {
	const e = { h: 0.01, v: 0.02, ear: 0.3, yaw: 0, pitch: 0.4, roll: 0, iod: 0.2 }, samples = [];
	CAL.grid.forEach(([fx, fy], k) => { for (let i = 0; i < 14; i++) samples.push({ e: { ...e }, x: fx * 1920, y: fy * 1080, k, t: k * 2000 + i * 50, still: true }); });
	const g = new Gaze(OPT); g.extend(samples);
	const ok = g.fit();
	if (ok) {
		const q = g.estimate({ e, t: 0 });
		assert.ok(Number.isFinite(q.x) && Number.isFinite(q.y), 'no NaN');
		assert.ok(g.err.y > 200 && g.err.x > 300, `the error it reports is that of knowing nothing: ±${g.err.x.toFixed(0)} / ±${g.err.y.toFixed(0)} px`);
	}
	assert.equal(new Gaze(OPT).fit(), false, 'nothing to fit');
	assert.equal(new Gaze(OPT).estimate({ e, t: 0 }), null);
});

// ---------------------------------------------------------------------------------------------- hygiene
test('frames around a blink, small faces and outliers within a dot are not learned from', () => {
	const rec = (t, o = {}) => ({ t, closed: false, size: [640, 480], e: { face: 0.3, h: 0, v: 0, ear: 0.3 }, ...o });
	const gate = new Gate(), out = [];
	for (let t = 0; t <= 1000; t += 50) out.push(...gate.push(rec(t, { closed: t === 500 || t === 550 }), t));
	out.push(...gate.flush());
	const kept = out.map(o => o.tag);
	assert.deepEqual(kept, [0, 50, 100, 150, 200, 250, 300, 700, 750, 800, 850, 900, 950, 1000], 'nothing from 150 ms before the lids close until 150 ms after they open');
	const small = new Gate(), o2 = [];
	for (let t = 0; t <= 600; t += 50) o2.push(...small.push(rec(t, { e: { face: (t === 300 ? 50 : 140) / 480 } }), t));
	o2.push(...small.flush());
	assert.ok(!o2.some(o => o.tag >= 200 && o.tag <= 400), 'a face under 60 px wide, and the frames around it');
	assert.equal(Gate.minFace([320, 240]), 45); assert.equal(Gate.minFace([640, 480]), 60);
	assert.equal(Gate.faceOk({ e: { face: 0 } }), true, 'a source that does not give the face size is not refused');
	// one dot: 14 frames, two of them a glance away and one a half blink
	const rng = makeRng(2), dot = Array.from({ length: 14 }, (_, i) => ({ i, e: { h: 0.02 + 0.002 * rng.g(), v: 0.01 + 0.0015 * rng.g(), ear: 0.3 + 0.004 * rng.g() } }));
	dot[3].e.h += 0.05; dot[9].e.v -= 0.04; dot[12].e.ear = 0.15;
	const clean = cleanDot(dot).map(s => s.i);
	assert.ok(![3, 9, 12].some(i => clean.includes(i)), 'the three outliers are gone');
	assert.ok(clean.length >= 9, `${clean.length} of 14 frames kept`);
});

test('a calibration during which the eyes are mostly hidden fails with a reason and changes nothing', () => {
	const person = makePerson(2), ctx = makeCtx(person, SIM, 1, { frameMs: 50 }), gaze = new Gaze(OPT);
	const ses = new CalSession(gaze, { place: (fx, fy) => ({ x: fx * ctx.W, y: fy * ctx.H }), aspect: ctx.sim.aspect });
	ses.begin(ctx.t);
	let dots = 0, last = null;
	while (ses.phase !== 'done' && ses.phase !== 'failed' && ctx.t < 200e3) {
		const v = ses.view;
		if (v.dot && (!last || last.x !== v.dot.x || last.y !== v.dot.y)) { last = v.dot; dots++; }
		const rec = frame(ctx, v.dot ? v.dot.x : ctx.W / 2, v.dot ? v.dot.y : ctx.H / 2, {});
		if (rec && dots > 4) rec.closed = true;                       // from the fifth dot on the eyes cannot be seen
		ses.frame(rec); ses.tick(ctx.t);
	}
	assert.equal(ses.phase, 'failed');
	assert.deepEqual({ ok: ses.result.ok, why: ses.result.why }, { ok: false, why: 'eyes' });
	assert.equal(gaze.ready, false); assert.equal(gaze.samples.length, 0);
});

// ---------------------------------------------------------------------------------------------- accuracy
test('after the page\'s calibration the estimate holds in every posture, where the old model breaks when the head moves', () => {
	const fan = table(s => { const r = sat(s); assert.ok(r.result.ok, `person ${s} calibrated`); return r.gaze; });
	const old = table(s => { const c = calibrate(makePerson(s), SIM, 'a', 1), t = new Today(); return t.fit(c.samples) ? t : null; });
	say(`per look of 1 s, median error in px, ${PEOPLE.length} people, 640x480, 13.3 inch screen`);
	say(`posture:        ${GROUPS.map(g => g.replace(' 10 min', '').padStart(13)).join('')}`);
	say(`new model  x    ${GROUPS.map(g => med(fan[g].fx).toFixed(0).padStart(13)).join('')}`);
	say(`new model  y    ${GROUPS.map(g => med(fan[g].fy).toFixed(0).padStart(13)).join('')}`);
	say(`old model  x    ${GROUPS.map(g => med(old[g].fx).toFixed(0).padStart(13)).join('')}`);
	say(`old model  y    ${GROUPS.map(g => med(old[g].fy).toFixed(0).padStart(13)).join('')}`);
	const lim = { 'same pose': 100, '45 cm': 85, '55 cm': 95, '70 cm': 120, '85 cm': 150, 'side 8 cm': 105, 'up/down 5 cm': 100, 'turn 10°': 105, 'turn 15°': 115, 'nod 10°': 115, 'slouch 10 min': 105 };
	for (const g of GROUPS) {
		assert.ok(med(fan[g].fx) < lim[g] && med(fan[g].fy) < lim[g], `${g}: ±${med(fan[g].fx).toFixed(0)} / ±${med(fan[g].fy).toFixed(0)} px per look (limit ${lim[g]})`);
		assert.equal(fan[g].bad, 0, `${g}: an estimate for every frame`);
	}
	// no posture is more than 2.2 times worse than sitting still, distance included
	const base = Math.hypot(med(fan['same pose'].fx), med(fan['same pose'].fy));
	for (const g of GROUPS) assert.ok(Math.hypot(med(fan[g].fx), med(fan[g].fy)) < 2.2 * base, `${g} against the calibration posture`);
	// the old model: fine where it was calibrated, several times worse once the head has moved
	for (const g of ['45 cm', '85 cm', 'turn 10°', 'nod 10°', 'slouch 10 min']) {
		const a = Math.hypot(med(fan[g].fx), med(fan[g].fy)), b = Math.hypot(med(old[g].fx), med(old[g].fy));
		assert.ok(b > 1.8 * a, `${g}: old model ${b.toFixed(0)} px, new model ${a.toFixed(0)} px`);
	}
});

test('the reader moves from posture to posture without calibrating again', () => {
	const tour = [{}, { dist: 47 }, { dist: 80 }, { yaw: 10 }, { dist: 52, dx: 6, yaw: -8 }, { pitch: 9, dy: -3 }, { dist: 72, roll: 6, dx: -5 }, {}];
	const ex = [], ey = [], first = [], last = [];
	for (const s of PEOPLE) {
		const r = sat(s), ctx = makeCtx(makePerson(s), SIM, 7), gaze = copy(r.gaze);
		const out = useSession(ctx, [{ gaze }], { looks: tour.length * 12, seat: i => tour[Math.floor(i / 12)] })[0];
		ex.push(...out.ex); ey.push(...out.ey); first.push(...out.ex.slice(0, 12).map((x, i) => Math.hypot(x, out.ey[i]))); last.push(...out.ex.slice(-12).map((x, i) => Math.hypot(x, out.ey[out.ey.length - 12 + i])));
		assert.ok(out.ex.length >= tour.length * 12 - 4, 'an estimate for nearly every look');
	}
	say(`a tour of ${tour.length} postures, 12 looks each: per look ±${med(ex).toFixed(0)} px sideways, ±${med(ey).toFixed(0)} px vertically (95 % under ${pct(ex, 0.95).toFixed(0)} / ${pct(ey, 0.95).toFixed(0)}); back at the start ${med(last).toFixed(0)} px against ${med(first).toFixed(0)} px before the tour`);
	assert.ok(med(ex) < 100 && med(ey) < 100, `±${med(ex).toFixed(0)} / ±${med(ey).toFixed(0)} px`);
	assert.ok(med(last) < 1.35 * med(first) + 10, 'coming back to the first posture gives the first accuracy');
});

test('skipping the head-movement step costs the turns and nods, and confidence says so', () => {
	const full = table(s => sat(s).gaze), skip = table(s => sat(s, 'skip').gaze);
	const both = (a, g) => Math.hypot(med(a[g].fx), med(a[g].fy));
	say(`head movement skipped: turn 10° ±${both(skip, 'turn 10°').toFixed(0)} px (with it ±${both(full, 'turn 10°').toFixed(0)}), nod 10° ±${both(skip, 'nod 10°').toFixed(0)} (±${both(full, 'nod 10°').toFixed(0)}), 45 cm ±${both(skip, '45 cm').toFixed(0)} (±${both(full, '45 cm').toFixed(0)}); confidence at turn 10°: ${med(skip['turn 10°'].conf).toFixed(2)} against ${med(full['turn 10°'].conf).toFixed(2)}`);
	assert.ok(both(skip, 'turn 10°') > 1.4 * both(full, 'turn 10°') && both(skip, 'nod 10°') > 1.4 * both(full, 'nod 10°'), 'turning and nodding need the step');
	assert.ok(both(skip, '45 cm') < 1.5 * both(full, '45 cm'), 'leaning in is followed without it');
	assert.ok(med(skip['turn 10°'].conf) < 0.5 && med(skip['nod 10°'].conf) < 0.5, 'unsure where it has not been shown');
	assert.ok(med(skip['same pose'].conf) > 0.9 && med(full['turn 10°'].conf) > 0.9 && med(full['nod 10°'].conf) > 0.9 && med(full['85 cm'].conf) > 0.8);
	assert.equal(sat(1, 'skip').result.skipped, true);
	assert.match(resultText(sat(1, 'skip').result, 1, 1000), /Head movement was skipped: leaning in and back is followed, turning the head is not/);
});

test('the calibration takes about 45 seconds, measures its own error honestly, and tells the reader in plain units', () => {
	const secs = [], ratio = [], frames = [];
	for (const s of PEOPLE) {
		const r = sat(s), acc = newAcc(); score(r.gaze, stream(s, 0).frames, acc);
		secs.push(r.seconds); frames.push(r.result.frames);
		ratio.push(r.result.val.y / med(acc.ey), r.result.val.x / med(acc.ex));
		assert.ok(r.result.dots >= 7 && r.result.frames.check >= 24, 'dots and check frames');
		assert.deepEqual(Object.values(r.ses.bars).map(b => +b.toFixed(1)), [1, 1, 1, 1], 'all four coverage bars full');
	}
	say(`calibration ${med(secs).toFixed(1)} s (${Math.min(...secs).toFixed(1)} to ${Math.max(...secs).toFixed(1)}); frames kept: ${med(frames.map(f => f.dots))} on dots, ${med(frames.map(f => f.move))} while moving, ${med(frames.map(f => f.check))} on check dots; reported error / error measured afterwards: ${med(ratio).toFixed(2)} (${Math.min(...ratio).toFixed(2)} to ${Math.max(...ratio).toFixed(2)})`);
	assert.ok(Math.max(...secs) < 50 && Math.min(...secs) > 35, 'duration');
	assert.ok(med(ratio) > 0.75 && med(ratio) < 1.45, `the reported error is the real one within a third (ratio ${med(ratio).toFixed(2)})`);
	const r = sat(1).result, text = resultText(r, 1, 1000, 28);
	assert.match(text, new RegExp(`±${Math.round(r.val.y)} px up and down \\(${Math.max(1, Math.round(r.val.y / 28))} lines? of text, ${Math.round(r.val.y / 10)} % of the window height\\) and ±${Math.round(r.val.x)} px sideways`));
	assert.equal(/roughly/.test(text), r.val.y > 150, '"roughly" above 15 % of the window height');
	assert.match(resultText({ ...r, val: { x: 100, y: 160 } }, 1, 1000), /Calibrated, but roughly/);
	assert.doesNotMatch(resultText({ ...r, val: { x: 100, y: 140 } }, 1, 1000), /roughly/);
	assert.match(resultText({ ...r, val: { x: 100, y: 160 } }, 2, 1000), /±80 px up and down/, 'screen pixels are converted to the page\'s pixels');
});

test('calibrating again adds: a 10 second top-up in a new posture extends what is known and keeps the rest', () => {
	const before = [], after = [], base0 = [], base1 = [], secs = [], conf0 = [], conf1 = [];
	for (const s of [1, 2, 3, 4, 5, 6, 7, 8]) {
		const person = makePerson(s), r = sat(s, 'skip'), gaze = copy(r.gaze), seat = { yaw: s % 2 ? 15 : -15, dist: 68 };
		const ts = testStream(person, SIM, { seat }, 300, 30), tb = testStream(person, SIM, SCENARIOS[0], 100, 30);
		const a0 = newAcc(), b0 = newAcc(); score(copy(gaze), tb.frames, b0); score(copy(gaze), ts.frames, a0);
		const n0 = gaze.samples.length;
		const top = sitting(person, SIM, 2, { mode: 'topup', gaze, seat });
		assert.ok(top.result.ok, 'top-up done'); secs.push(top.seconds);
		assert.ok(gaze.samples.length > n0 + 40 && gaze.sessions === 2, 'frames were added, none replaced');
		const a1 = newAcc(), b1 = newAcc(); score(copy(gaze), ts.frames, a1); score(copy(gaze), tb.frames, b1);
		before.push(Math.hypot(med(a0.fx), med(a0.fy))); after.push(Math.hypot(med(a1.fx), med(a1.fy)));
		base0.push(Math.hypot(med(b0.fx), med(b0.fy))); base1.push(Math.hypot(med(b1.fx), med(b1.fy)));
		conf0.push(med(a0.conf)); conf1.push(med(a1.conf));
	}
	say(`head movement skipped, then a top-up of ${med(secs).toFixed(1)} s in a posture turned 15° and 8 cm further back, 8 people: error there ${med(before).toFixed(0)} -> ${med(after).toFixed(0)} px per look, confidence ${med(conf0).toFixed(2)} -> ${med(conf1).toFixed(2)}; in the first posture ${med(base0).toFixed(0)} -> ${med(base1).toFixed(0)} px`);
	assert.ok(med(conf0) < 0.3 && med(conf1) > 0.8, 'unsure there before, sure after');
	assert.ok(med(secs) < 13, `${med(secs)} s`);
	assert.ok(med(after) < 0.7 * med(before), 'better where the top-up was made');
	assert.ok(med(base1) < 1.15 * med(base0) + 5, 'no worse where it was good');
	const g = new Gaze(OPT); assert.equal(g.samples.length + g.anchors.length, 0, '"Start over" begins from an empty estimator');
});

// ---------------------------------------------------------------------------------------------- learning in use
/**
 * A working session per person: the same frames go to an estimator that learns and to one that does not.
 * Then the next sitting (new noise, new drift): with the learned offset kept, and with it set back to zero.
 * Errors are per look, px, both axes together; the first third of the session is not counted.
 */
function sessions(o) {
	const none = [], learn = [], nextKeep = [], nextReset = [], stats = { used: 0, ignored: 0, tried: 0, adopted: 0, factor: [] };
	const e = q => q.ex.map((x, i) => Math.hypot(x, q.ey[i]));
	for (const s of o.people || PEOPLE) {
		const person = makePerson(s), r = sat(s, o.variant || 'full'), ctx = makeCtx(person, SIM, o.seed || 11), a = copy(r.gaze), b = copy(r.gaze);
		if (o.bias) ctx.sim.setIrisBias(...o.bias);
		const [u, v] = useSession(ctx, [{ gaze: a }, { gaze: b, learn: true, refit: !!o.refit }], { looks: o.looks || 120, every: o.every || 3, wrong: o.wrong || 0, seat: o.seat });
		const n = Math.floor(e(u).length / 3);
		none.push(...e(u).slice(n)); learn.push(...e(v).slice(n));
		stats.used += v.used; stats.ignored += v.ignored; stats.tried += v.tried; stats.adopted += v.adopted; stats.factor.push(...v.anchorsFactor);
		(o.keep || []).push({ s, gaze: b, plain: a });
		if (!o.next) continue;
		const c2 = makeCtx(person, SIM, (o.seed || 11) + 20), keep = copy(b), reset = copy(b); reset.off = [0, 0];
		if (o.bias) c2.sim.setIrisBias(...o.bias);
		const [x, y] = useSession(c2, [{ gaze: reset }, { gaze: keep }], { looks: 40 });
		nextReset.push(...e(x)); nextKeep.push(...e(y));
	}
	return { none: med(none), learn: med(learn), nextKeep: med(nextKeep), nextReset: med(nextReset), ...stats };
}

test('clicks teach: a lasting shift of the eye picture is corrected, in this sitting and the next', () => {
	const r = sessions({ bias: [0.25, 0.3], next: true });
	say(`iris picture shifted by 0.25 / 0.3 crop pixels after calibration: error per look ${r.none.toFixed(0)} px without learning, ${r.learn.toFixed(0)} px with a click every third look (${r.used} clicks used, ${r.ignored} ignored); in the next sitting ${r.nextReset.toFixed(0)} px without what was learned, ${r.nextKeep.toFixed(0)} px with it`);
	assert.ok(r.learn < 0.8 * r.none, `with learning ${r.learn.toFixed(0)} px, without ${r.none.toFixed(0)} px`);
	assert.ok(r.nextKeep < 0.85 * r.nextReset, 'the correction is still right the next time');
	assert.equal(LEARN.alpha, 0.1);
});

test('one click in five made without looking does not make it worse than not learning at all', () => {
	const often = sessions({ wrong: 0.2, next: true }), seldom = sessions({ wrong: 0.2, every: 8 }), shifted = sessions({ wrong: 0.2, bias: [0.25, 0.3] });
	const moving = sessions({ wrong: 0.2, every: 2, looks: 160, seat: i => [{}, { yaw: 11 }, { yaw: -11 }, { dist: 50 }][Math.floor(i / 10) % 4] }), all = sessions({ wrong: 1 });
	say('20 % of clicks land at random places; error per look in px, without learning -> with learning');
	say(`  nothing to learn, a click every 3rd look: ${often.none.toFixed(0)} -> ${often.learn.toFixed(0)}; every 8th look: ${seldom.none.toFixed(0)} -> ${seldom.learn.toFixed(0)}; posture changing every 10 looks: ${moving.none.toFixed(0)} -> ${moving.learn.toFixed(0)}`);
	say(`  with the shift of the test above: ${shifted.none.toFixed(0)} -> ${shifted.learn.toFixed(0)}; the next sitting, nothing to learn: ${often.nextReset.toFixed(0)} -> ${often.nextKeep.toFixed(0)}`);
	say(`  ${often.ignored} of ${often.used + often.ignored} clicks were refused by the gate; the click-agreement factor of confidence stayed above ${Math.min(...often.factor).toFixed(2)}`);
	say(`every click at a random place: ${all.none.toFixed(0)} -> ${all.learn.toFixed(0)} px, and the click-agreement factor falls to ${pct(all.factor, 0.5).toFixed(2)}: scrolling stops`);
	for (const [name, q] of [['a click every 3rd look', often], ['a click every 8th look', seldom], ['changing posture', moving]]) assert.ok(q.learn <= 1.03 * q.none, `${name}: ${q.learn.toFixed(1)} px with learning, ${q.none.toFixed(1)} px without`);
	assert.ok(often.nextKeep <= 1.03 * often.nextReset, `the next sitting: ${often.nextKeep.toFixed(1)} against ${often.nextReset.toFixed(1)} px`);
	assert.ok(shifted.learn < 0.85 * shifted.none, 'it still learns what there is to learn');
	assert.ok(pct(often.factor, 0.02) > 0.7, 'the wrong clicks do not make it unsure');
	assert.ok(all.learn <= 1.5 * all.none, `nothing but wrong clicks: the gate bounds the harm (${all.learn.toFixed(0)} against ${all.none.toFixed(0)} px)`);
	assert.ok(pct(all.factor, 0.5) < 0.5, 'and confidence drops');
});

test('anchors from several head turns refit the model when that helps, and only then', () => {
	// calibrated without the head-movement step, then the reader works turned to either side
	const seat = i => [{}, { yaw: 11 }, { yaw: -11 }, { dist: 50 }][Math.floor(i / 10) % 4], kept = [];
	const r = sessions({ variant: 'skip', refit: true, seat, looks: 160, every: 2, wrong: 0.2, keep: kept });
	const err = (gaze, s) => { const a = newAcc(); for (const i of [9, 10]) score(gaze, stream(s, i).frames, a); return Math.hypot(med(a.fx), med(a.fy)); };
	const b = kept.map(k => err(k.plain, k.s)), a = kept.map(k => err(k.gaze, k.s)), info = kept.map(k => k.gaze.info());
	say(`no head-movement step, then 80 clicks while working at 0°, ±11° and 50 cm (20 % wrong): refit tried ${r.tried} times, adopted ${r.adopted}; during the session ${r.none.toFixed(0)} -> ${r.learn.toFixed(0)} px per look; at turn 10° on fresh looks ${med(b).toFixed(0)} -> ${med(a).toFixed(0)} px; store holds ${med(info.map(i => i.looks))} looks at ${med(info.map(i => i.distances))} distances and ${med(info.map(i => i.turns))} turns`);
	assert.ok(r.adopted >= PEOPLE.length / 2 && r.adopted <= 2 * PEOPLE.length, `adopted ${r.adopted} times for ${PEOPLE.length} people`);
	assert.ok(med(a) < 0.7 * med(b), `turn 10°: ${med(b).toFixed(0)} -> ${med(a).toFixed(0)} px`);
	assert.ok(r.learn < 0.85 * r.none, 'and during the session itself');
	assert.ok(kept.every(k => k.gaze.info().refits === 0 || k.gaze.anchors.filter(q => q.in).length >= LEARN.refitMin), 'an adopted refit keeps its anchors in the fit');
	for (const k of kept) {
		const cells = new Map(); for (const q of k.gaze.anchors) cells.set(q.cell.join(), (cells.get(q.cell.join()) || 0) + 1);
		assert.ok(Math.max(...cells.values()) <= LEARN.perCell && k.gaze.anchors.length <= LEARN.maxAnchors, 'the store is bounded: the oldest look of a full cell is replaced');
		assert.ok(k.gaze.info().distances >= 2, `the store spans distances: ${JSON.stringify(k.gaze.info())}`);
	}
	// Where the estimate at a turned head is off by more than the gate, clicks there are refused as "eyes elsewhere":
	// such a posture is for the top-up, which confidence offers (the test above), not for learning from clicks.
	assert.ok(kept.filter(k => k.gaze.info().turns >= 2).length >= kept.length / 2, 'for most people the store spans head turns');
	// nothing but wrong clicks: a refit may be tried, and is refused
	const bad = [], w = sessions({ variant: 'skip', refit: true, seat, looks: 160, every: 2, wrong: 1, keep: bad });
	say(`the same with every click at a random place: refit tried ${w.tried} times, adopted ${w.adopted}`);
	assert.equal(w.adopted, 0);
	for (const k of bad) assert.deepEqual(k.gaze.fan.m.w, k.plain.fan.m.w, 'the model is untouched');
});

test('what was learned survives a restart, relative to the screen', () => {
	const kept = []; sessions({ people: [3], refit: true, seat: i => [{}, { yaw: 9 }][Math.floor(i / 10) % 2], every: 2, keep: kept });
	const g = kept[0].gaze, json = JSON.stringify(g.toJSON()), back = Gaze.from(JSON.parse(json), OPT);
	assert.ok(back && back.ready);
	assert.deepEqual(back.info(), g.info(), 'looks, distances, refits');
	let worst = 0; for (const f of stream(3, 0).frames.slice(0, 60)) { const a = g.estimate(f.rec), b = back.estimate(f.rec); worst = Math.max(worst, Math.hypot(a.x - b.x, a.y - b.y)); }
	say(`stored: ${g.samples.length} calibration frames and ${g.anchors.length} looks in ${(json.length / 1024).toFixed(0)} KiB (${(json.length / (g.samples.length + g.anchors.length)).toFixed(0)} bytes each); estimates after reloading differ by at most ${worst.toFixed(2)} px`);
	assert.ok(worst < 3, `reloaded estimates differ by ${worst} px`);
	assert.ok(json.length < 400e3, 'fits in the page store');
	// targets are stored as shares of the screen, with no window in them
	const j = JSON.parse(json);
	assert.ok(j.samples.every(q => q[0] >= 0 && q[0] <= 1 && q[1] >= 0 && q[1] <= 1) && j.screen.w === SCREEN13.wPx);
	assert.equal(Gaze.from({ t: 1, w: 1280, h: 800, samples: [{ f: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], x: 0.5, y: 0.5, k: 0 }] }, OPT), null, 'the format before this one is refused');
	assert.equal(Gaze.from(null, OPT), null);
	// the store keeps the newest sessions when it is full
	const many = copy(g); for (let i = 0; i < 12; i++) many.extend(g.samples.map(q => ({ ...q, k: q.k % 10000 + many.nextK() })));
	assert.ok(many.samples.length <= LEARN.maxFrames && many.fit({ loo: false }), `${many.samples.length} frames kept of ${13 * g.samples.length}`);
});

// ---------------------------------------------------------------------------------------------- confidence
test('confidence drops when the estimate should not be trusted, and names the reason', () => {
	const r = sat(2), person = makePerson(2);
	const at = (seat, simOpts = SIM, mark) => { const gaze = copy(r.gaze), ts = testStream(person, simOpts, { seat }, 400, 12), c = ts.frames.map(f => { if (mark) mark(f.rec); return gaze.estimate(f.rec); }); return { conf: med(c.map(q => q.conf)), why: c[c.length >> 1].why, sigma: med(c.map(q => q.sigma.y)) }; };
	const home = at({}), turned = at({ yaw: 28 }), far = at({ dist: 150 }), nod = at({ pitch: 24 });
	const tiny = at({ dist: 150 }, { ...SIM, captureW: 320, captureH: 240 }), sleepy = at({}, SIM, rec => { rec.open = 0.55; });
	say(`confidence: calibration posture ${home.conf.toFixed(2)}; head turned 28° ${turned.conf.toFixed(2)} (${turned.why}); nod 24° ${nod.conf.toFixed(2)} (${nod.why}); 150 cm away ${far.conf.toFixed(2)} (${far.why}); the same in a 320x240 picture ${tiny.conf.toFixed(2)} (${tiny.why}); lids half closed ${sleepy.conf.toFixed(2)} (${sleepy.why})`);
	assert.ok(home.conf > 0.9);
	assert.ok(turned.conf < 0.3 && turned.why === 'pose');
	assert.ok(nod.conf < 0.3 && nod.why === 'pose');
	assert.ok(far.conf < 0.5);
	assert.ok(tiny.conf < 0.2 && tiny.why === 'face', 'a face too small to read');
	assert.ok(sleepy.conf < 0.5 && sleepy.why === 'eyes');
	assert.ok(far.sigma > 1.8 * home.sigma, `the stated scatter grows with distance: ±${home.sigma.toFixed(0)} px at 60 cm, ±${far.sigma.toFixed(0)} px at 150 cm`);
	// looking far off the screen to the side for a few seconds: many estimates outside
	const g2 = copy(r.gaze), ctx = makeCtx(person, SIM, 5); let q = null;
	for (let i = 0; i < 60; i++) { const rec = frame(ctx, -700, 300, {}); if (rec && !rec.closed) q = g2.estimate(rec); }
	const f = g2.confidence({ e: stream(2, 0).frames[0].rec.e, t: ctx.t, size: [640, 480] }, 1).f;
	assert.ok(f.screen < 0.5, `share of estimates far outside the screen: factor ${f.screen.toFixed(2)}`);
	assert.ok(q.x < -100, 'the estimate itself is off the screen, as it should be');
	// below the screen is the keyboard: it does not count
	const g3 = copy(r.gaze), c3 = makeCtx(person, SIM, 6);
	for (let i = 0; i < 60; i++) { const rec = frame(c3, 900, SCREEN13.hPx + 400, {}); if (rec && !rec.closed) g3.estimate(rec); }
	assert.equal(g3.confidence({ e: stream(2, 0).frames[0].rec.e, t: c3.t, size: [640, 480] }, 1).f.screen, 1);
});

// ---------------------------------------------------------------------------------------------- geometry
test('window geometry: gaze is kept on the screen, and a tile change only moves the origin', () => {
	const page = { innerWidth: 944, innerHeight: 504, outerWidth: 944, outerHeight: 504, screenX: 0, screenY: 0, screen: { width: 1920, height: 1080 } };
	const g = geometry({ x: 968, y: 48, w: 944, h: 504, screen: { w: 1920, h: 1080, mmW: 290, mmH: 170 } }, page);
	assert.deepEqual([g.ox, g.oy, g.k, g.sw, g.sh, g.source], [968, 48, 1, 1920, 1080, 'server']);
	// 13.3 inch panel reported as 290 x 170 mm: pixels per cm from the diagonals
	assert.ok(Math.abs(g.pxCm - 10 * Math.hypot(1920, 1080) / Math.hypot(290, 170)) < 1e-9 && Math.abs(g.pxCm - 65.5) < 0.1, `${g.pxCm} px per cm`);
	assert.deepEqual([g.cam.x, +g.cam.y.toFixed(1)], [960, -52.4], 'the camera: above the middle of the top edge by 0.8 cm');
	const p = toScreen(g, 100, 200); assert.deepEqual(p, { x: 1068, y: 248 }); assert.deepEqual(toPage(g, p.x, p.y), { x: 100, y: 200 });
	// the same reader, the same eyes, the window moved to the left tile: only the page position of the estimate changes
	const g2 = geometry({ x: 8, y: 48, w: 944, h: 504, screen: { w: 1920, h: 1080, mmW: 290, mmH: 170 } }, page);
	const r = sat(1), rec = stream(1, 0).frames[5].rec, est = r.gaze.estimate(rec), a = toPage(g, est.x, est.y), b = toPage(g2, est.x, est.y);
	assert.deepEqual([+(b.x - a.x).toFixed(6), +(b.y - a.y).toFixed(6)], [960, 0]);
	assert.ok(sameScreen(g2, { w: 1920, h: 1080 }) && sameScreen(g2, { w: 1900, h: 1070 }) && !sameScreen(g2, { w: 2560, h: 1440 }) && !sameScreen(g2, null));
	// a page zoomed to 125 %: one page pixel is 1.25 screen pixels
	const z = geometry({ x: 0, y: 0, w: 1000, h: 500, screen: { w: 1920, h: 1080 } }, { ...page, innerWidth: 800, innerHeight: 400 });
	assert.equal(z.k, 1.25); assert.deepEqual(toScreen(z, 100, 100), { x: 125, y: 125 }); assert.ok(Math.abs(z.pxCm - 96 / 2.54) < 1e-9, 'no panel size: 96 px per inch');
	// no route on the server: the browser's numbers; on Wayland the position reads 0, 0 and the window is taken as centred
	const x11 = geometry(null, { ...page, screenX: 300, screenY: 100 });
	assert.deepEqual([x11.ox, x11.oy, x11.source], [300, 100, 'browser']);
	const wl = geometry(null, page);
	assert.deepEqual([wl.ox, wl.oy, wl.source, wl.sw], [488, 288, 'assumed', 1920]);
	const fullScreen = geometry(null, { ...page, innerWidth: 1920, innerHeight: 1080, outerWidth: 1920, outerHeight: 1080 });
	assert.deepEqual([fullScreen.ox, fullScreen.oy], [0, 0], 'exact when the window fills the screen');
});

test('a calibration made in one tile serves in another: the model is about the screen, not the window', () => {
	const ea = [], eb = [];
	for (const s of PEOPLE.slice(0, 4)) {
		const person = makePerson(s), left = { x: 8, y: 48, w: 944, h: 1010 }, right = { x: 968, y: 48, w: 944, h: 1010 };
		const r = sitting(person, SIM, 1, { win: left });
		assert.ok(r.result.ok);
		for (const [win, acc] of [[left, ea], [right, eb]]) {
			const ctx = makeCtx(person, SIM, 21), out = useSession(ctx, [{ gaze: copy(r.gaze) }], { looks: 40, win })[0];
			acc.push(...out.ex.map((x, i) => Math.hypot(x, out.ey[i])));
		}
	}
	say(`calibrated in the left half of the screen: error per look ${med(ea).toFixed(0)} px there, ${med(eb).toFixed(0)} px in the right half without calibrating again`);
	assert.ok(med(eb) < 1.6 * med(ea) + 15 && med(eb) < 180, `left ${med(ea).toFixed(0)} px, right ${med(eb).toFixed(0)} px`);
});

// ---------------------------------------------------------------------------------------------- signal chain
test('the dot\'s smoothing: steady on a held look, at the new place within about a second', () => {
	const jit = [], lag = [];
	for (const s of PEOPLE) {
		const r = sat(s), ctx = makeCtx(makePerson(s), SIM, 9), fy = new OneEuro(SMOOTH), ys = [], raw = [];
		const look = (y, n) => { for (let i = 0; i < n; i++) { const rec = frame(ctx, 900, y, {}); if (!rec || rec.closed) continue; const e = r.gaze.estimate(rec); raw.push(e.y); ys.push({ t: ctx.t, y: fy.filter(e.y, ctx.t), target: y }); } };
		look(300, 60);
		const held = ys.slice(20).map(q => q.y), sd = a => { const m = a.reduce((p, c) => p + c, 0) / a.length; return Math.sqrt(a.reduce((p, c) => p + (c - m) ** 2, 0) / a.length); };
		jit.push(sd(held) / sd(raw.slice(20)));
		const y0 = med(held.slice(-10)), t0 = ctx.t; look(800, 40);
		const y1 = med(ys.slice(-10).map(q => q.y)), hit = ys.find(q => q.t > t0 && (q.y - y0) / (y1 - y0) >= 0.8);
		lag.push(hit ? hit.t - t0 : 9999);
	}
	say(`smoothed estimate on a held look: ${(100 * med(jit)).toFixed(0)} % of the raw scatter; after a 500 px jump 80 % of the way in ${med(lag).toFixed(0)} ms (worst ${Math.max(...lag).toFixed(0)} ms)`);
	assert.ok(med(jit) < 0.55, `scatter ${(100 * med(jit)).toFixed(0)} % of raw`);
	assert.ok(med(lag) < 1300 && Math.max(...lag) < 2500, `lag ${med(lag)} ms`);
	assert.equal(STAMP_MS, 100000, 'frames are stamped 100 s apart, which switches the library\'s own filter off');
});
