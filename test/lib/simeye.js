/**
 * simeye.js - a synthetic face for tests: given where a reader looks, produce the landmarks a
 * camera would see. Used under Node and, as plain text, inside the browser tests.
 *
 * The model is deliberately simple and deliberately imperfect:
 *   - the iris moves in the eye in proportion to the gaze angle, with different gain per axis
 *   - the lids follow vertical gaze (looking down narrows the eye)
 *   - the head sways slowly and each landmark jitters, as a real tracker's output does
 *   - a blink closes the lids for its duration
 */
export function makeSimEye(seed = 1, o = {}) {
	const cfg = { screenW: 1280, screenH: 800, noise: 0.0006, sway: 0.004, irisGainX: 0.22, irisGainY: 0.10, lidGain: 0.07, ...o };
	let s = seed >>> 0;
	const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
	const gauss = () => { let u = 0; for (let i = 0; i < 6; i++) u += rnd(); return (u - 3) / 0.7071; };
	const sway = { x: 0, y: 0, r: 0 };
	const blinks = [];                                   // [{t0, t1}]
	return {
		cfg, rnd, gauss,
		blink(t0, ms) { blinks.push({ t0, t1: t0 + ms }); },
		/** frame() - landmarks for a reader looking at screen point (gx, gy) at time t (ms). */
		frame(gx, gy, t) {
			// slow head sway: a random walk pulled back to the centre
			sway.x += gauss() * cfg.sway * 0.08 - sway.x * 0.02; sway.y += gauss() * cfg.sway * 0.08 - sway.y * 0.02; sway.r += gauss() * 0.0008 - sway.r * 0.02;
			const u = gx / cfg.screenW - 0.5, v = gy / cfg.screenH - 0.5;            // gaze, -0.5..0.5
			let closed = 0;
			for (const b of blinks) if (t >= b.t0 && t <= b.t1) { const p = (t - b.t0) / (b.t1 - b.t0); closed = Math.max(closed, Math.min(1, Math.min(p, 1 - p) * 6)); }
			const lm = new Array(478); for (let i = 0; i < 478; i++) lm[i] = { x: 0.5, y: 0.5, z: 0 };
			const cx = 0.5 + sway.x, cy = 0.45 + sway.y, w = 0.075, iod = 0.16;      // image units (x is pre-aspect)
			const n = () => gauss() * cfg.noise;
			const rot = (x, y) => { const c = Math.cos(sway.r), si = Math.sin(sway.r); return { x: cx + (x * c - y * si) / (4 / 3), y: cy + (x * si + y * c), z: 0 }; };
			const eye = (sign, E) => {                                               // sign -1: image-left eye
				const ex = sign * iod / 2, open = Math.max(0.004, (0.3 - cfg.lidGain * v * 2) * w * (1 - closed));
				const P = (x, y) => { const p = rot(ex + x, y); p.x += n(); p.y += n(); return p; };
				lm[E.outer] = P(sign * w / 2, 0); lm[E.inner] = P(-sign * w / 2, 0);
				lm[E.up[0]] = P(sign * w * 0.2, -open / 2); lm[E.up[1]] = P(-sign * w * 0.2, -open / 2);
				lm[E.down[0]] = P(sign * w * 0.2, open / 2); lm[E.down[1]] = P(-sign * w * 0.2, open / 2);
				// the camera image is mirrored relative to the screen: looking right moves the iris to image-left
				lm[E.iris] = P(-u * cfg.irisGainX * w * 2 + 0.01 * w * sign, v * cfg.irisGainY * w * 2 + (closed ? 0.1 * w * closed : 0));
			};
			eye(-1, { outer: 33, inner: 133, up: [160, 158], down: [144, 153], iris: 468 });
			eye(1, { outer: 263, inner: 362, up: [387, 385], down: [373, 380], iris: 473 });
			lm[1] = rot(n() * 2, 0.09);
			return lm;
		},
	};
}
