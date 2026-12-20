/**
 * sim3d.js - a physical model of a reader at a laptop: rigid head, two eyeballs, screen, pinhole webcam.
 *
 * Given the screen point being looked at and the posture, it returns what MediaPipe FaceLandmarker
 * would return: 478 landmarks in normalised image coordinates and a 4x4 facial transformation matrix.
 * It shares nothing with the estimators except the landmark index table below, and has no imports:
 * the browser tests evaluate this file as text inside the page.
 *
 * Units: centimetres, radians inside, degrees in parameters, milliseconds for time.
 *
 * Camera frame (the world frame of this file):
 *
 *            camera (origin)                 +X  image right = the reader's left
 *      ┌────────●────────┐  y = camAboveCm   +Y  image down  = down the screen
 *      │                 │                   +Z  out of the screen, towards the reader
 *      │     screen      │  hCm              the screen is the plane Z = 0
 *      │                 │
 *      └─────────────────┘                   pixel (px, py) is at X = (0.5 - px/wPx) * wCm,
 *             wCm                                                 Y = camAboveCm + py/hPx * hCm
 *
 * Head frame: origin midway between the eyeball centres, +x the reader's left, +y down, +z into
 * the head (the face looks along -z). With zero rotation the head axes equal the camera axes.
 *
 * Eye: sphere of radius eyeR about the eyeball centre. The iris centre lies on the sphere along
 * the OPTICAL axis. The VISUAL axis (eyeball centre to target) differs from it by the angle kappa.
 * Angles of a direction in the head frame (Fick): theta about the vertical axis, positive towards
 * -x (the reader's right); phi positive downwards.
 *
 * Origin: written for the comparison of gaze models that preceded the fan model (README 6.8); the
 * closed-form checks are in test/unit/gaze-sim3d.test.js.
 */

// Landmark numbers: the only thing shared with web/gaze/core.js (a copy; the unit test compares the two).
export const LM = {
	R: { outer: 33, inner: 133, up: [160, 158], down: [144, 153], iris: 468 },
	L: { outer: 263, inner: 362, up: [387, 385], down: [373, 380], iris: 473 },
	nose: 1,
};
// Extra rigid points, with their MediaPipe numbers. No estimator here uses them; they exist for later work.
export const EXTRA = { nasion: 168, forehead: 10, chin: 152, sideR: 234, sideL: 454 };

// Screens. SCREEN is the 15.6 inch panel the model comparison was run on; SCREEN13 is a 13.3 inch laptop panel at the same pixel count.
export const SCREEN = { wCm: 34.5, hCm: 19.4, wPx: 1920, hPx: 1080, camAboveCm: 0.8 };
export const SCREEN13 = { wCm: 29.4, hCm: 16.5, wPx: 1920, hPx: 1080, camAboveCm: 0.8 };
export const DEG = Math.PI / 180;

// ---------------------------------------------------------------------------------- small linear algebra
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scl = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = a => Math.hypot(a[0], a[1], a[2]);
const unit = a => scl(a, 1 / len(a));
const mul = (M, v) => [dot(M[0], v), dot(M[1], v), dot(M[2], v)];
const mm = (A, B) => A.map(r => [0, 1, 2].map(j => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const tr = M => [0, 1, 2].map(i => [M[0][i], M[1][i], M[2][i]]);
const Rx = a => { const c = Math.cos(a), s = Math.sin(a); return [[1, 0, 0], [0, c, -s], [0, s, c]]; };
const Ry = a => { const c = Math.cos(a), s = Math.sin(a); return [[c, 0, s], [0, 1, 0], [-s, 0, c]]; };
const Rz = a => { const c = Math.cos(a), s = Math.sin(a); return [[c, -s, 0], [s, c, 0], [0, 0, 1]]; };
/** dir() - unit vector with Fick angles (theta, phi) in a frame that looks along -z. */
const dir = (th, ph) => [-Math.sin(th) * Math.cos(ph), Math.sin(ph), -Math.cos(th) * Math.cos(ph)];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function axisAngle(R) {
	const ang = Math.acos(clamp((R[0][0] + R[1][1] + R[2][2] - 1) / 2, -1, 1));
	if (ang < 1e-9) return [[1, 0, 0], 0];
	const k = 1 / (2 * Math.sin(ang));
	return [[(R[2][1] - R[1][2]) * k, (R[0][2] - R[2][0]) * k, (R[1][0] - R[0][1]) * k], ang];
}
function fromAxisAngle(u, a) {
	const c = Math.cos(a), s = Math.sin(a), t = 1 - c, [x, y, z] = u;
	return [[t * x * x + c, t * x * y - s * z, t * x * z + s * y], [t * x * y + s * z, t * y * y + c, t * y * z - s * x], [t * x * z - s * y, t * y * z + s * x, t * z * z + c]];
}

/** makeRng() - seeded generator: u() uniform in [0, 1), g() standard normal. */
export function makeRng(seed) {
	let a = seed >>> 0, spare = null;
	const u = () => { a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
	const g = () => { if (spare !== null) { const s = spare; spare = null; return s; } let x, y, r; do { x = 2 * u() - 1; y = 2 * u() - 1; r = x * x + y * y; } while (r >= 1 || r === 0); const k = Math.sqrt(-2 * Math.log(r) / r); spare = y * k; return x * k; };
	return { u, g };
}

/**
 * makePerson() - one simulated reader with their laptop: anatomy, habits, camera, and the constant errors
 * of the tracker on this face. Everything here is unknown to an estimator.
 * @seed: integer; the same seed gives the same person
 * @o: fields to override
 */
export function makePerson(seed, o = {}) {
	const r = makeRng(Math.imul(seed + 11, 2654435761));
	const U = (a, b) => a + (b - a) * r.u(), N = (m, s) => m + s * r.g();
	const eyeHeight = U(24, 36);                       // eyes above the screen centre, world vertical, at 60 cm
	const elev = Math.asin(eyeHeight / 60) / DEG;
	return {
		seed,
		// eyes
		ipd: U(5.8, 6.8),                                // distance between the eyeball centres
		eyeR: U(1.1, 1.3),                               // eyeball centre to iris centre
		kappaH: clamp(N(5, 1.5), 1.5, 8.5),              // visual axis nasal of the optical axis, degrees
		kappaV: clamp(N(1.5, 1), -1, 4),                 // visual axis above the optical axis, degrees
		kappaAsymH: N(0, 0.5), kappaAsymV: N(0, 0.3),    // half the left-right difference, degrees
		eyeDy: N(0, 0.1),                                // the left eye sits this much lower than the midpoint, the right eye as much higher (cm)
		// eye corners and lids, relative to the eyeball centre
		eyeW: U(2.7, 3.1), centreFrac: U(0.46, 0.54),    // corner to corner; where the eyeball centre sits between inner (0) and outer (1)
		outerY: U(-0.2, 0.05), innerY: U(0.05, 0.25), outerZ: U(-0.4, -0.1), innerZ: U(-0.85, -0.55),
		lidUp0: U(0.38, 0.52), lidLo0: U(0.45, 0.6),     // lid margins above and below the eyeball centre, looking straight ahead
		lidUpGain: U(0.7, 1.0), lidLoGain: U(0.2, 0.5),  // how far each lid follows the iris vertically (1 = fully)
		irisLidPull: U(0, 0.4),                          // the tracker's iris point is pulled this far towards the middle of the lid opening
		nose: [N(0, 0.1), U(3.3, 4.1), -U(4.0, 4.8)],
		// camera and screen
		hfov: U(60, 78),                                 // horizontal field of view of the delivered image, degrees
		tilt: clamp(elev - U(3, 14), 10, 25),            // screen leaning back, degrees
		// posture habits
		eyeHeight,
		pitchFrac: U(0.4, 0.7),                          // share of the downward look at the screen done by the head (the eyes do the rest)
		turnFrac: U(0.3, 0.8),                           // share of the turn towards the screen centre done by the head when sitting off-centre
		headFollow: U(0, 0.25),                          // share of each look at a target done by the head
		// the tracker's pose matrix on this face
		mpScale: U(0.9, 1.1),                            // distance scale error (face larger or smaller than the canonical face)
		mpRotGain: U(0.9, 1.02), mpRotBias: [N(0, 2), N(0, 1), N(0, 1)],      // rotation under-reported; constant offset pitch, yaw, roll in degrees
		canonOrigin: [0, 2.6 + N(0, 0.2), 2.4 + N(0, 0.2)],                 // origin of the canonical face in the head frame
		roiCm: U(21, 25),                                // side of the square the mesh model crops around the face
		...o,
	};
}

const NOISY = [33, 133, 160, 158, 144, 153, 468, 263, 362, 387, 385, 373, 380, 473, 1, 168, 10, 152, 234, 454];

/**
 * makeSim() - the camera and tracker looking at one person.
 * @person: from makePerson()
 * @o: capture and noise settings
 *   screen               the panel: {wCm, hCm, wPx, hPx, camAboveCm}; pixels are logical (CSS) pixels of the whole screen
 *   captureW, captureH   frame size handed to the tracker (320x240, 640x480 or 1280x720)
 *   tight                null, or {canvasPx, regionCm}: the page first cuts a square of regionCm around the face out of the
 *                        full-resolution frame and scales it to canvasPx
 *   sigmaCrop            landmark jitter, pixels of the 256x256 face crop, when the crop holds real detail (0.3 .. 1.0)
 *   sigmaSrc             how well a feature can be located in the source frame, source pixels; matters when the crop is upsampled
 *   driftFrac, driftTauS slow bias of every landmark: standard deviation as a share of the jitter, and its time constant
 *   sway*                natural head sway (standard deviation, time constant)
 *   mpFov                'true': the tracker knows the camera; 63: it assumes a 63 degree vertical field of view (what MediaPipe Tasks does)
 *
 * Return: {frame(), geometry(), blink(), cfg, person}
 */
export function makeSim(person, o = {}) {
	const p = person;
	const cfg = {
		screen: SCREEN, captureW: 320, captureH: 240, tight: null,
		sigmaCrop: 0.5, sigmaSrc: 0.2, driftFrac: 0.3, driftTauS: 30, commonFrac: 0.5,
		swayPos: [0.4, 0.3, 0.7], swayPosTauS: 4, swayRot: [1.0, 1.0, 0.7], swayRotTauS: 3,       // cm (x, y, z); degrees (yaw, pitch, roll)
		mpFov: 'true', mpRotNoise: 0.7, mpRotDrift: 0.5, mpPosNoise: 0.005, noiseSeed: 1, ...o,
	};
	const SC = cfg.screen, aspect = cfg.captureW / cfg.captureH;
	const f = 0.5 / Math.tan(p.hfov * DEG / 2);                    // focal length in image widths
	const rng = makeRng(Math.imul(p.seed + 101, 40503) ^ Math.imul(cfg.noiseSeed, 2246822519));
	const tau = p.tilt * DEG, up = [0, -Math.cos(tau), Math.sin(tau)], back = [0, Math.sin(tau), Math.cos(tau)];
	const Rup = [[1, 0, 0], [0, Math.cos(tau), Math.sin(tau)], [0, -Math.sin(tau), Math.cos(tau)]];      // columns: left, down, back
	const Sc = [0, SC.camAboveCm + SC.hCm / 2, 0];
	const b0 = Math.sqrt(3600 - p.eyeHeight ** 2);
	const blinks = [];
	let irisBias = [0, 0];                                         // extra constant bias of both iris points, crop pixels (a change of light, say)
	// slowly varying states (Ornstein-Uhlenbeck): sway, per-landmark bias, pose-matrix drift
	let lastT = null;
	const sway = [0, 0, 0, 0, 0, 0], drift = new Map(NOISY.map(i => [i, [0, 0]])), mpDrift = [0, 0, 0];
	const ou = (x, sd, tauS, dt) => { if (dt === null) return sd * rng.g(); const a = Math.exp(-dt / tauS); return x * a + sd * Math.sqrt(1 - a * a) * rng.g(); };
	function advance(t) {
		const dt = lastT === null ? null : Math.max(0, (t - lastT) / 1000); lastT = t;
		for (let i = 0; i < 3; i++) { sway[i] = ou(sway[i], cfg.swayPos[i], cfg.swayPosTauS, dt); sway[3 + i] = ou(sway[3 + i], cfg.swayRot[i], cfg.swayRotTauS, dt); mpDrift[i] = ou(mpDrift[i], cfg.mpRotDrift, cfg.driftTauS, dt); }
		for (const d of drift.values()) { d[0] = ou(d[0], 1, cfg.driftTauS, dt); d[1] = ou(d[1], 1, cfg.driftTauS, dt); }          // unit variance; scaled when used
	}

	/** screenPoint() - a pixel of the screen as a point in the camera frame. */
	const screenPoint = (px, py) => [(0.5 - px / SC.wPx) * SC.wCm, SC.camAboveCm + py / SC.hPx * SC.hCm, 0];

	/**
	 * headPose() - where the head is and how it is turned.
	 * @seat: {dist, dx, dy, yaw, pitch, roll}: distance from the eyes to the screen centre (cm), shift towards screen-right and upwards
	 *        (cm), extra head rotation (degrees; yaw positive = towards the reader's right, pitch positive = nodding down).
	 *        Or {cam: {pos: [x, y, z], yaw, pitch, roll}} to state the pose in the camera frame directly.
	 * @T: the target in the camera frame, so the head can do its share of the look; null for none
	 * @sw: sway to add, [x, y, z cm, yaw, pitch, roll degrees]
	 * Return: {E: head origin, R: head-to-camera rotation}
	 */
	function headPose(seat = {}, T = null, sw = null) {
		if (seat.cam) { const c = seat.cam; return { E: c.pos.slice(), R: mm(Ry((c.yaw || 0) * DEG), mm(Rx((c.pitch || 0) * DEG), Rz((c.roll || 0) * DEG))) }; }
		const s = { dist: 60, dx: 0, dy: 0, yaw: 0, pitch: 0, roll: 0, ...seat };
		const hOf = b => p.eyeHeight - (b < b0 ? 0.3 * (b0 - b) : 0.1 * (b - b0));      // leaning in or slouching back both lower the head
		let lo = 5, hi = 200; for (let i = 0; i < 50; i++) { const b = (lo + hi) / 2; if (Math.hypot(b, hOf(b)) < s.dist) lo = b; else hi = b; }
		const b = (lo + hi) / 2;
		let E = add(Sc, add(scl(up, hOf(b) + s.dy), add(scl(back, b), [-s.dx, 0, 0])));
		const rel = sub(E, Sc), D = len(rel);
		let yaw = p.turnFrac * Math.atan2(rel[0], dot(rel, back)) + s.yaw * DEG, pitch = p.pitchFrac * Math.atan2(dot(rel, up), dot(rel, back)) + s.pitch * DEG, roll = s.roll * DEG;
		if (T) { const dT = sub(T, Sc); yaw += p.headFollow * Math.atan2(-dT[0], D); pitch += p.headFollow * Math.atan2(dT[1], D); }
		if (sw) { E = add(E, [sw[0], sw[1], sw[2]]); yaw += sw[3] * DEG; pitch += sw[4] * DEG; roll += sw[5] * DEG; }
		return { E, R: mm(Rup, mm(Ry(yaw), mm(Rx(pitch), Rz(roll)))), yaw, pitch, roll };
	}

	/**
	 * eye() - rotate one eye so that its visual axis passes through the target; place iris, corners and lids.
	 * @sg: +1 the reader's left eye (at +x), -1 the right eye
	 * @Th: target in the head frame
	 * @closure: 0 open .. 1 shut (blink)
	 * Return: head-frame points and the angles.
	 */
	function eye(sg, Th, closure) {
		const c = [sg * p.ipd / 2, sg * (p.eyeDy || 0), 0], d = unit(sub(Th, c));
		const thD = Math.atan2(-d[0], -d[2]), phD = Math.asin(d[1]);
		// the visual axis in the eye's own frame: nasal (towards +theta for the left eye) and up (-phi) of the optical axis
		const kH = sg * (p.kappaH + sg * p.kappaAsymH) * DEG, kV = -(p.kappaV + sg * p.kappaAsymV) * DEG, vEye = dir(kH, kV);
		let th = thD - kH, ph = phD - kV;
		for (let i = 0; i < 12; i++) { const v = mul(mm(Ry(th), Rx(ph)), vEye); th += thD - Math.atan2(-v[0], -v[2]); ph += phD - Math.asin(v[1]); }
		const optical = dir(th, ph), visual = mul(mm(Ry(th), Rx(ph)), vEye);
		const iris = add(c, scl(optical, p.eyeR));
		const sv = p.eyeR * Math.sin(ph);                                              // vertical travel of the iris
		let yUp = c[1] - p.lidUp0 + p.lidUpGain * sv, yLo = c[1] + p.lidLo0 + p.lidLoGain * sv;
		if (yLo - yUp < 0.05) yUp = yLo - 0.05;
		yUp += closure * 0.96 * (yLo - yUp);
		const inner = add(c, [-sg * p.centreFrac * p.eyeW, p.innerY, p.innerZ]), outer = add(c, [sg * (1 - p.centreFrac) * p.eyeW, p.outerY, p.outerZ]);
		const Rl = p.eyeR + 0.08;
		const lid = (s, yLid) => {                                                     // point on a lid margin, a fraction s of the way from the outer corner
			const base = add(outer, scl(sub(inner, outer), s)), m = 4 * s * (1 - s), y = (1 - m) * base[1] + m * yLid, dx = base[0] - c[0], dy = y - c[1];
			return [base[0], y, (1 - m) * base[2] - m * Math.sqrt(Math.max(Rl * Rl - dx * dx - dy * dy, 0.09))];
		};
		const pull = Math.min(1, p.irisLidPull + closure * (1 - p.irisLidPull));
		const irisSeen = [iris[0], (1 - pull) * iris[1] + pull * (yUp + yLo) / 2, iris[2]];
		return { c, th, ph, optical, visual, iris, irisSeen, inner, outer, up: [lid(0.3, yUp), lid(0.7, yUp)], down: [lid(0.3, yLo), lid(0.7, yLo)], yUp, yLo };
	}

	/** geometry() - the noise-free scene for a look at pixel (px, py): pose, eyes, and landmarks in the image. */
	function geometry(px, py, seat = {}, { sw = null, closure = 0 } = {}) {
		const T = screenPoint(px, py), { E, R } = headPose(seat, T, sw);
		const Th = mul(tr(R), sub(T, E));
		const eyes = { L: eye(1, Th, closure), R: eye(-1, Th, closure) };
		const project = q => { const c = add(mul(R, q), E); return { x: 0.5 + f * c[0] / c[2], y: 0.5 + f * aspect * c[1] / c[2], z: 0, cam: c }; };
		const pts = new Map();
		for (const side of ['R', 'L']) {
			const e = eyes[side], I = LM[side];
			pts.set(I.outer, project(e.outer)); pts.set(I.inner, project(e.inner)); pts.set(I.iris, project(e.irisSeen));
			pts.set(I.up[0], project(e.up[0])); pts.set(I.up[1], project(e.up[1])); pts.set(I.down[0], project(e.down[0])); pts.set(I.down[1], project(e.down[1]));
		}
		pts.set(LM.nose, project(p.nose));
		pts.set(EXTRA.nasion, project([0, -0.5, -1.7])); pts.set(EXTRA.forehead, project([0, -5.6, -1.0])); pts.set(EXTRA.chin, project([0, 12.0, -0.8]));
		pts.set(EXTRA.sideR, project([-7.4, 2.0, 5.9])); pts.set(EXTRA.sideL, project([7.4, 2.0, 5.9]));
		// how much real detail the mesh model's 256 px crop holds
		const roiImg = p.roiCm * f / E[2];                                             // side of the crop, in image widths
		const nEff = Math.min(roiImg * cfg.captureW, cfg.tight ? cfg.tight.canvasPx * p.roiCm / cfg.tight.regionCm : Infinity);
		const sigma = Math.hypot(cfg.sigmaCrop, cfg.sigmaSrc * 256 / nEff);            // jitter in crop pixels
		return { T, E, R, Th, eyes, pts, roiImg, nEff, sigma, f, aspect };
	}

	/** matrix() - the facial transformation matrix as MediaPipe reports it: canonical face (cm) to camera, column-major. */
	function matrix(g, noise) {
		const [ax, ang] = axisAngle(g.R);
		let Re = fromAxisAngle(ax, ang * p.mpRotGain);
		const k = noise ? g.sigma / 0.5 : 0, e = [0, 1, 2].map(i => (p.mpRotBias[i] + (noise ? mpDrift[i] * k + cfg.mpRotNoise * k * rng.g() : 0)) * DEG);
		Re = mm(Re, mm(Ry(e[1]), mm(Rx(e[0]), Rz(e[2]))));
		const po = add(g.E, mul(g.R, p.canonOrigin));
		const rho = cfg.mpFov === 'true' ? 1 : (0.5 / Math.tan(cfg.mpFov * DEG / 2)) / (f * aspect);        // assumed / true focal length
		const nz = noise ? 1 + cfg.mpPosNoise * k * rng.g() : 1, nx = noise ? 0.3 * cfg.mpPosNoise * k * po[2] : 0;
		const t = [po[0] * p.mpScale + nx * rng.g(), po[1] * p.mpScale + nx * rng.g(), po[2] * p.mpScale * rho * nz];
		// MediaPipe axes: x right, y up, z towards the viewer; canonical face: x the subject's left, y up, z out of the face. Both are diag(1, -1, -1) of ours.
		const D = [1, -1, -1], M = Re.map((r, i) => r.map((v, j) => v * D[i] * D[j])), tt = t.map((v, i) => v * D[i]);
		return { rows: 4, columns: 4, data: [M[0][0], M[1][0], M[2][0], 0, M[0][1], M[1][1], M[2][1], 0, M[0][2], M[1][2], M[2][2], 0, tt[0], tt[1], tt[2], 1] };
	}

	const closureAt = t => { let c = 0; for (const b of blinks) if (t >= b.t0 && t <= b.t1) { const q = (t - b.t0) / (b.t1 - b.t0); c = Math.max(c, Math.min(1, Math.min(q, 1 - q) * 6)); } return c; };
	const FILL = Object.freeze({ x: 0.5, y: 0.5, z: 0 }), ZERO = [0, 0];

	return {
		cfg, person: p, f, aspect, screenPoint, headPose, geometry,
		blink(t0, ms) { blinks.push({ t0, t1: t0 + ms }); if (blinks.length > 400) blinks.splice(0, 200); },
		closureAt,
		/** setIrisBias() - shift both iris points by (dx, dy) crop pixels from now on. */
		setIrisBias(dx, dy) { irisBias = [dx, dy]; },
		/**
		 * frame() - what the tracker returns for a reader looking at pixel (px, py) at time t (ms), sitting as @seat says.
		 * Return: {lm, aspect, matrix, truth}, or null when an eye is outside the image.
		 * Time must not run backwards: sway and bias drift are integrated from call to call.
		 */
		frame(px, py, seat, t) {
			advance(t);
			const g = geometry(px, py, seat, { sw: sway, closure: closureAt(t) });
			const lm = new Array(478).fill(FILL);
			const unitX = g.roiImg / 256, unitY = unitX * aspect;                         // one crop pixel in normalised image units
			const cx = cfg.commonFrac * g.sigma * rng.g(), cy = cfg.commonFrac * g.sigma * rng.g();
			let inside = true;
			for (const [i, q] of g.pts) {
				const d = drift.get(i), k = cfg.driftFrac * g.sigma;
				const ib = i === LM.R.iris || i === LM.L.iris ? irisBias : ZERO;
				const x = q.x + (g.sigma * rng.g() + k * d[0] + cx + ib[0]) * unitX, y = q.y + (g.sigma * rng.g() + k * d[1] + cy + ib[1]) * unitY;
				lm[i] = { x, y, z: 0 };
				if (i !== 10 && i !== 152 && i !== 234 && i !== 454 && (x < 0 || x > 1 || y < 0 || y > 1)) inside = false;
			}
			if (!inside) return null;
			return { lm, aspect, matrix: matrix(g, true), truth: { E: g.E, sigma: g.sigma, nEff: g.nEff, closure: closureAt(t) } };
		},
	};
}
