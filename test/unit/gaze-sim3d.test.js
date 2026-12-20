/**
 * gaze-sim3d.test.js - the physical simulator (test/lib/sim3d.js) against calculations done by hand.
 *
 * Every accuracy figure for eye tracking comes out of this simulator. These tests pin its
 * geometry to numbers that can be worked out on paper: the eye's rotation for a point on the
 * screen, the pinhole projection, the angle kappa, the pose matrix, the stated noise.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePerson, makeSim, LM, DEG, SCREEN, SCREEN13 } from '../lib/sim3d.js';
import * as core from '../../web/gaze/core.js';
import { eyeFeatures, Fan } from '../../web/gaze/fan.js';

const near = (what, hand, sim, tol) => assert.ok(Math.abs(hand - sim) <= tol, `${what}: by hand ${hand}, simulator ${sim}`);
// A person without individual quirks: no kappa, level eyes, a head that does not follow the gaze.
const plain = { eyeDy: 0, ipd: 6.3, eyeR: 1.2, kappaH: 0, kappaV: 0, kappaAsymH: 0, kappaAsymV: 0, hfov: 70, tilt: 15, irisLidPull: 0, lidUpGain: 0.8, lidLoGain: 0.3, lidUp0: 0.45, lidLo0: 0.55, headFollow: 0, mpScale: 1.07, mpRotGain: 1, mpRotBias: [0, 0, 0], canonOrigin: [0, 2.6, 2.4], roiCm: 23 };
const quiet = { sigmaCrop: 1e-9, sigmaSrc: 0, swayPos: [0, 0, 0], swayRot: [0, 0, 0], mpRotNoise: 0, mpRotDrift: 0, mpPosNoise: 0 };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
/** The screen pixel where the camera is: above the middle of the top edge. */
const camPixel = sc => [sc.wPx / 2, -sc.camAboveCm * sc.hPx / sc.hCm];

test('the landmark numbers are those the page uses', () => { assert.deepEqual(LM, core.LM); });

test('one eye in front of the screen centre turns by atan(offset / distance), and the iris moves by r sin of that', () => {
	const sim = makeSim(makePerson(1, plain)), seat = { cam: { pos: [-3.15, 10.5, 60] } };       // puts the left eyeball centre at (0, 10.5, 60)
	const c = sim.geometry(960, 540, seat).eyes.L, r = sim.geometry(1920, 540, seat).eyes.L, b = sim.geometry(960, 1080, seat).eyes.L;
	near('centre to right edge, eye turn [deg]', Math.atan(17.25 / 60) / DEG, (r.th - c.th) / DEG, 1e-9);
	near('iris travel [cm]', 1.2 * Math.sin(Math.atan(17.25 / 60)), Math.abs(r.iris[0] - c.iris[0]), 1e-9);
	near('centre to bottom edge, eye turn [deg]', Math.atan(9.7 / 60) / DEG, (b.ph - c.ph) / DEG, 1e-9);
	near('iris travel down [cm]', 1.2 * Math.sin(Math.atan(9.7 / 60)), b.iris[1] - c.iris[1], 1e-9);
	near('the upper lid follows with gain 0.8 [cm]', 0.8 * 1.2 * Math.sin(Math.atan(9.7 / 60)), b.yUp - c.yUp, 1e-9);
	near('the lid opening shrinks by (0.8 - 0.3) of the iris travel [cm]', 0.5 * 1.2 * Math.sin(Math.atan(9.7 / 60)), (c.yLo - c.yUp) - (b.yLo - b.yUp), 1e-9);
	near('pixel (960, 540) is 0.8 + 9.7 cm below the camera', 10.5, sim.geometry(960, 540, seat).T[1], 1e-12);
	near('pixel (0, 0) is 17.25 cm to the reader\'s left', 17.25, sim.screenPoint(0, 0)[0], 1e-12);
});

test('looking at the camera puts the iris centre on the eye centre in the picture', () => {
	for (const sc of [SCREEN, SCREEN13]) for (const seat of [{}, { dist: 45 }, { dist: 85, dx: 8, yaw: 10, pitch: -10, roll: 8 }]) {
		const sim = makeSim(makePerson(1, plain), { screen: sc }), [px, py] = camPixel(sc), g = sim.geometry(px, py, seat);
		assert.deepEqual(sim.screenPoint(px, py).map(v => +v.toFixed(12)), [0, 0, 0], 'that pixel is the camera');
		for (const s of ['L', 'R']) {
			// Eye positions are given in the head's frame, where the camera is at g.Th. The camera, the iris centre and the
			// eyeball centre lie on one line: seen from the camera the two coincide.
			const e = g.eyes[s], toCam = g.Th.map((v, i) => v - e.c[i]), toIris = e.iris.map((v, i) => v - e.c[i]);
			near(`sine of the angle between iris and camera, seen from the eye centre (${s}, seat ${JSON.stringify(seat)})`, 0, Math.hypot(...cross(toIris, toCam)) / (Math.hypot(...toIris) * Math.hypot(...toCam)), 1e-12);
			near(`the iris centre is one eye radius towards the camera (${s}) [cm]`, 1.2, toIris.reduce((a, v, i) => a + v * toCam[i], 0) / Math.hypot(...toCam), 1e-12);
		}
	}
	// With kappa the optical axis misses the camera by that angle: the iris sits r sin(kappa) off the line of sight.
	const sim = makeSim(makePerson(1, { ...plain, kappaH: 5, kappaV: 0 })), [px, py] = camPixel(SCREEN), g = sim.geometry(px, py, { cam: { pos: [-3.15, 0, 60] } }), e = g.eyes.L;
	const toCam = g.Th.map((v, i) => v - e.c[i]), toIris = e.iris.map((v, i) => v - e.c[i]);
	near('kappa 5 deg: iris off the line of sight to the camera [cm]', 1.2 * Math.sin(5 * DEG), Math.hypot(...cross(toIris, toCam)) / Math.hypot(...toCam), 2e-4);
});

test('doubling the distance halves the eye distance in the picture', () => {
	const sim = makeSim(makePerson(1, plain), quiet), p = sim.person;
	const z1 = 50, z2 = 2 * (z1 + p.outerZ) - p.outerZ;                              // the eye corners are outerZ behind the reference point
	const sep = z => { const g = sim.geometry(960, 540, { cam: { pos: [0, 10.5, z] } }); return Math.abs(g.pts.get(LM.L.outer).x - g.pts.get(LM.R.outer).x); };
	near('eye-corner separation, far / near', 0.5, sep(z2) / sep(z1), 1e-12);
	const f = 0.5 / Math.tan(35 * DEG);
	near('focal length for 70 degrees [image widths]', 0.71407, sim.f, 1e-5);
	near('separation = width x f / depth [image widths]', (6.3 + 2 * (1 - p.centreFrac) * p.eyeW) * f / (z1 + p.outerZ), sep(z1), 1e-12);
	// and the estimator's own measure of distance follows: Z doubles
	const iod = z => eyeFeatures(sim.frame(960, 540, { cam: { pos: [0, 10.5, z] } }, 0).lm, sim.aspect).iod;
	near('eyeFeatures().iod, far / near', 0.5, iod(z2) / iod(z1), 2e-3);
	near('Z = reference / iod doubles', 2, Fan.Z({ iodRef: iod(z1) }, eyeFeatures(sim.frame(960, 540, { cam: { pos: [0, 10.5, z2] } }, 0).lm, sim.aspect)), 1e-2);
});

test('both eyes converge on the point looked at; the visual axis passes through it for any person and posture', () => {
	const g = makeSim(makePerson(1, plain)).geometry(960, 540, { cam: { pos: [0, 10.5, 60] } });
	near('each eye turns in by atan(3.15 / 60) [deg]', Math.atan(3.15 / 60) / DEG, g.eyes.L.th / DEG, 1e-9);
	near('the eyes mirror each other [deg]', 0, (g.eyes.L.th + g.eyes.R.th) / DEG, 1e-9);
	let worst = 0;
	for (const [px, py] of [[0, 0], [1920, 0], [960, 540], [0, 1080], [1920, 1080], [300, 900]]) for (const seat of [{}, { dist: 45 }, { dist: 85, dx: 8, yaw: 10, pitch: -10, roll: 8 }]) {
		const q = makeSim(makePerson(7)).geometry(px, py, seat);
		for (const s of ['L', 'R']) { const e = q.eyes[s], a = [0, 1, 2].map(i => q.Th[i] - e.c[i]); worst = Math.max(worst, Math.asin(Math.min(1, Math.hypot(...cross(a, e.visual)) / Math.hypot(...a))) / DEG); }
	}
	near('visual axis misses the target, worst of 36 cases [deg]', 0, worst, 1e-6);
	const k = makeSim(makePerson(1, { ...plain, kappaH: 5, kappaV: 1.5 })).geometry(960, 540, { cam: { pos: [-3.15, 10.5, 60] } }).eyes.L;
	near('kappa 5 deg nasal: the optical axis turns 5 deg temporal [deg]', -5, k.th / DEG, 0.02);
	near('kappa 1.5 deg up: the optical axis points 1.5 deg down [deg]', 1.5, k.ph / DEG, 0.01);
});

test('the pose matrix carries the distance with the stated per-person scale', () => {
	const seat = { cam: { pos: [0, 10.5, 60] } }, m = makeSim(makePerson(1, plain), quiet).frame(960, 540, seat, 0).matrix.data;
	near('z translation -(60 + 2.4) x 1.07 [cm]', -62.4 * 1.07, m[14], 1e-6);
	near('y translation -(10.5 + 2.6) x 1.07 [cm]', -13.1 * 1.07, m[13], 1e-6);
	near('rotation is the identity for a head square to the camera (trace)', 3, m[0] + m[5] + m[10], 1e-9);
	const m63 = makeSim(makePerson(1, plain), { ...quiet, mpFov: 63 }).frame(960, 540, seat, 0).matrix.data;
	near('a tracker assuming 63 deg on a 70 deg camera scales z by the ratio of focal lengths', -62.4 * 1.07 * (0.5 / Math.tan(31.5 * DEG)) / (0.71407 * 4 / 3), m63[14], 1e-3);
});

test('the landmark jitter is the stated one, and grows when the face is small in the picture', () => {
	const still = { swayPos: [0, 0, 0], swayRot: [0, 0, 0], driftFrac: 0, commonFrac: 0 }, f = 0.5 / Math.tan(35 * DEG), got = [];
	for (const [w, h] of [[320, 240], [640, 480]]) for (const z of [45, 60, 85]) {
		const sim = makeSim(makePerson(1, plain), { ...still, captureW: w, captureH: h }), seat = { cam: { pos: [0, 10.5, z] } };
		const g = sim.geometry(960, 540, seat), clean = g.pts.get(LM.nose); let s2 = 0; const n = 3000;
		for (let i = 0; i < n; i++) s2 += ((sim.frame(960, 540, seat, i * 100).lm[LM.nose].x - clean.x) / (g.roiImg / 256)) ** 2;
		near(`source pixels across the 23 cm face crop, ${w}x${h} at ${z} cm`, 23 * f / z * w, g.nEff, 1e-9);
		near(`stated jitter sqrt(0.5^2 + (0.2 x 256 / N)^2) [crop px], ${w}x${h} at ${z} cm`, Math.hypot(0.5, 0.2 * 256 / g.nEff), g.sigma, 1e-12);
		near(`measured jitter of the nose point, ${w}x${h} at ${z} cm`, g.sigma, Math.sqrt(s2 / n), 0.035);
		got.push(g.sigma);
	}
	assert.ok(got[2] > got[0] * 1.3, `320x240: jitter at 85 cm (${got[2].toFixed(2)}) well above 45 cm (${got[0].toFixed(2)})`);
	assert.ok(got[5] < got[2] * 0.75, `640x480 at 85 cm (${got[5].toFixed(2)}) is quieter than 320x240 (${got[2].toFixed(2)})`);
});

test('the estimator\'s features read the simulated face sensibly', () => {
	const sim = makeSim(makePerson(3), quiet), fx = (px, py = 540, seat = {}) => eyeFeatures(sim.frame(px, py, seat, 0).lm, sim.aspect);
	const c = fx(960), l = fx(100), r = fx(1820), up = fx(960, 40), dn = fx(960, 1040);
	for (const k of ['h', 'v', 'ear', 'yaw', 'pitch', 'roll', 'iod']) assert.ok(Number.isFinite(c[k]), k);
	assert.ok(c.ear > 0.15 && c.ear < 0.45, `eye opening ratio ${c.ear}`);
	assert.ok((l.h - c.h) * (r.h - c.h) < 0, 'h moves in opposite directions for left and right');
	assert.ok(dn.ear < up.ear, 'looking down narrows the eye');
	assert.ok(fx(960, 540, { dist: 45 }).iod > c.iod && c.iod > fx(960, 540, { dist: 85 }).iod, 'the eye distance shrinks with distance');
	assert.ok(Math.abs(fx(960, 540, { yaw: 12 }).yaw - c.yaw) > 0.1, 'a head turn shows in yaw');
	assert.ok(Math.abs(fx(960, 540, { roll: 10 }).roll - c.roll - 10 * DEG) < 2 * DEG, 'a tilt of 10 degrees is read as about 10 degrees');
});
