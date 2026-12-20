/**
 * stepresponse.js - does the face model smooth its own output? Measured in the page, without a camera.
 *
 * A still portrait is drawn into 640x480 frames with the face 160 pixels wide. Every 12 frames both
 * irises jump by a fraction of the iris diameter (0.05: an eye movement of about 1 degree, a
 * line or two of text; 0.15: about 3 degrees) and back. The iris feature of fan.js is read in
 * every frame, and the share of each jump that shows in the first frames after it is averaged
 * over six jumps:
 *
 *   single-image mode                                                          reference: no filter exists
 *   video timestamps 100 ms apart (as from a camera read 10 times a second)   the library's filter is at work
 *   timestamps STAMP_MS apart (what web/gaze/index.js passes)                  the filter passes everything
 *
 * The library's filter adapts to speed: a large jump passes sooner than a small one. Small
 * movements are the ones reading consists of.
 */
import fs from 'node:fs';

/**
 * stepResponse() - run the measurement in @page (a page of the running reader).
 * @portrait: path of a front-facing portrait (JPEG or PNG).
 * @o.axis: 'h' or 'v'.  @o.jump: in iris diameters (default 0.05).
 * Return: {faceW, irisPx, axis, jump, rows: [{name, first, second, third, sd, noise}]}; first..third are
 * mean shares of the jump in the 1st..3rd frame after it, sd the spread of the first over the jumps,
 * noise the frame-to-frame scatter of the feature at rest in units of the jump.
 */
export async function stepResponse(page, portrait, o = {}) {
	const url = 'data:image/jpeg;base64,' + fs.readFileSync(portrait).toString('base64');
	return page.evaluate(async (url, o) => {
		const { FilesetResolver, FaceLandmarker } = await import('/vendor/mediapipe/vision_bundle.mjs');
		const { eyeFeatures } = await import('/gaze/fan.js'), { STAMP_MS } = await import('/gaze/index.js');
		const files = await FilesetResolver.forVisionTasks('/vendor/mediapipe/wasm');
		const make = mode => FaceLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: '/vendor/mediapipe/face_landmarker.task', delegate: 'CPU' }, runningMode: mode, numFaces: 1 });
		const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
		const mean = a => a.reduce((s, v) => s + v, 0) / a.length, sd = a => { const m = mean(a); return Math.sqrt(mean(a.map(v => (v - m) ** 2))); };
		const axis = o.axis === 'v' ? 'v' : 'h', jump = o.jump || 0.05;
		// where the face is in the portrait
		const full = new OffscreenCanvas(img.width, img.height), fg = full.getContext('2d', { willReadFrequently: true }); fg.drawImage(img, 0, 0);
		const loc = await make('IMAGE'), lm = loc.detect(fg.getImageData(0, 0, img.width, img.height)).faceLandmarks[0]; loc.close();
		const P = i => ({ x: lm[i].x * img.width, y: lm[i].y * img.height }), d = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
		const xs = lm.slice(0, 468).map(p => p.x * img.width), faceW0 = Math.max(...xs) - Math.min(...xs);
		const iris = (d(P(469), P(471)) + d(P(474), P(476))) / 2, mid = { x: (P(33).x + P(263).x) / 2, y: (P(33).y + P(263).y) / 2 + 0.12 * faceW0 };
		// the portrait with both irises moved by (dx, dy) pixels
		const moved = (dx, dy) => {
			const c = new OffscreenCanvas(img.width, img.height), g = c.getContext('2d'); g.drawImage(img, 0, 0);
			const R = iris * 0.62;
			for (const p of [P(468), P(473)]) {
				const s = Math.ceil(R * 2 + 4), t = new OffscreenCanvas(s, s), tg = t.getContext('2d');
				tg.drawImage(img, p.x - s / 2, p.y - s / 2, s, s, 0, 0, s, s);
				tg.globalCompositeOperation = 'destination-in';
				const gr = tg.createRadialGradient(s / 2, s / 2, R * 0.8, s / 2, s / 2, R); gr.addColorStop(0, 'rgba(0,0,0,1)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
				tg.fillStyle = gr; tg.fillRect(0, 0, s, s);
				g.drawImage(t, p.x - s / 2 + dx, p.y - s / 2 + dy);
			}
			return c;
		};
		const W = 640, H = 480, faceW = 160, k = faceW / faceW0, PRE = 15, BLOCK = 12, JUMPS = 6;
		let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
		const frame = src => {                                       // one camera frame, with a little sensor noise
			const c = new OffscreenCanvas(W, H), g = c.getContext('2d', { willReadFrequently: true });
			g.imageSmoothingQuality = 'high'; g.fillStyle = '#777'; g.fillRect(0, 0, W, H);
			g.drawImage(src, W / 2 - mid.x * k, H / 2 - mid.y * k, img.width * k, img.height * k);
			const im = g.getImageData(0, 0, W, H), p = im.data;
			for (let i = 0; i < p.length; i += 4) { const n = (rnd() + rnd() + rnd() - 1.5) * 2; p[i] += n; p[i + 1] += n; p[i + 2] += n; }
			return im;
		};
		const there = moved(axis === 'h' ? jump * iris : 0, axis === 'v' ? jump * iris : 0), frames = [];
		for (let i = 0; i < PRE + JUMPS * BLOCK; i++) frames.push(frame(i < PRE || Math.floor((i - PRE) / BLOCK) % 2 ? img : there));
		const run = async (mode, stamp) => {
			const m = await make(mode), hs = [];
			for (let i = 0; i < frames.length; i++) { const r = mode === 'IMAGE' ? m.detect(frames[i]) : m.detectForVideo(frames[i], stamp(i)); const e = r.faceLandmarks?.[0] && eyeFeatures(r.faceLandmarks[0], W / H); hs.push(e ? e[axis] : NaN); }
			m.close();
			// each jump against the level before it and the level this series settles at after it
			const sh = [[], [], []], rest = [];
			for (let j = 0; j < JUMPS; j++) {
				const at = PRE + j * BLOCK, b = mean(hs.slice(at - 6, at)), a = mean(hs.slice(at + BLOCK - 6, at + BLOCK));
				for (let q = 0; q < 3; q++) sh[q].push((hs[at + q] - b) / (a - b));
				rest.push(sd(hs.slice(at + BLOCK - 6, at + BLOCK)) / Math.abs(a - b));
			}
			return { first: mean(sh[0]), second: mean(sh[1]), third: mean(sh[2]), sd: sd(sh[0]), noise: mean(rest) };
		};
		const rows = [];
		for (const [name, mode, stamp] of [['single images (no filter exists)', 'IMAGE'], ['video, timestamps 100 ms apart', 'VIDEO', i => 5000 + i * 100], [`video, timestamps ${STAMP_MS / 1000} s apart (Margin)`, 'VIDEO', i => (i + 1) * STAMP_MS]]) rows.push({ name, ...await run(mode, stamp) });
		return { faceW, irisPx: iris * k, axis, jump, rows };
	}, url, o);
}
