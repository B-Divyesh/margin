/**
 * gaze/index.js - eye tracking in the reader: camera, calibration, focus, scrolling, blink gesture.
 *
 *   camera 320x240 ──▶ face landmarks ──▶ core.features() ──▶ Calibration ──▶ point on the page
 *    (or a test source)       │                                                │
 *                             └──▶ BlinkDetector ── 3 blinks ──▶ pause/resume   ├──▶ app.gaze (focus for questions)
 *                                                                              └──▶ ScrollController ──▶ scrollBy()
 *
 * States: off ─(Eyes)─▶ starting ─▶ on ◀─(3 blinks)─▶ paused ;  any ─(Eyes)─▶ off (camera released).
 * Frames never leave the page and are never stored: each is reduced to 10 numbers and dropped.
 */
import { features, OneEuro, Calibration, BlinkDetector, ScrollController } from './core.js';

const BASE = '/vendor/mediapipe';
const RATE = { read: 100, boost: 50, idle: 250 };           // ms between processed frames: reading (10/s), during a blink gesture (20/s), no face (4/s)
const CAL_KEY = 'gazecal', CAL_MAX_AGE = 14 * 864e5;
const GRID = [[0.5, 0.5], [0.08, 0.1], [0.92, 0.1], [0.92, 0.9], [0.08, 0.9], [0.5, 0.1], [0.92, 0.5], [0.5, 0.9], [0.08, 0.5]];

function hardwareGl() {
	try {
		const gl = document.createElement('canvas').getContext('webgl2'); if (!gl) return false;
		const e = gl.getExtension('WEBGL_debug_renderer_info');
		return !/swiftshader|llvmpipe|software|basic render/i.test(String(gl.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : gl.RENDERER)));
	} catch { return false; }
}

/** CameraSource - the webcam at low resolution, read through MediaPipe FaceLandmarker. */
class CameraSource {
	constructor(prefer) { this.prefer = prefer; }
	async start() {
		this.stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 20 }, facingMode: 'user' }, audio: false });
		const v = this.video = document.createElement('video'); v.muted = true; v.playsInline = true; v.srcObject = this.stream;
		await v.play();
		const { FilesetResolver, FaceLandmarker } = await import(`${BASE}/vision_bundle.mjs`);
		const files = await FilesetResolver.forVisionTasks(`${BASE}/wasm`);
		const make = delegate => FaceLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: `${BASE}/face_landmarker.task`, delegate }, runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: false, outputFacialTransformationMatrixes: false });
		// With real graphics hardware the GPU path costs less processor time (measured here: +24 % of a core
		// against +34 %). With a software renderer it is ten times slower, so the CPU path is used.
		const prefer = this.prefer === 'CPU' || this.prefer === 'GPU' ? this.prefer : hardwareGl() ? 'GPU' : 'CPU';
		try { this.model = await make(prefer); this.delegate = prefer; } catch { this.model = await make('CPU'); this.delegate = 'CPU'; }
		this.aspect = (v.videoWidth || 4) / (v.videoHeight || 3); this.size = [v.videoWidth, v.videoHeight];
		this.canvas = document.createElement('canvas'); this.canvas.width = v.videoWidth || 320; this.canvas.height = v.videoHeight || 240;
		this.cx = this.canvas.getContext('2d', { willReadFrequently: true });
		this.ms = 0; this.frames = 0; this.lastT = -1;
	}
	/** read() - landmarks of the newest frame, null when no face is in it, undefined when the frame is not new. */
	read(now) {
		const v = this.video; if (!v || v.readyState < 2 || v.currentTime === this.lastT) return undefined;
		this.lastT = v.currentTime;
		const t0 = performance.now();
		// The CPU path is given pixels, not the <video>: handed the element it finds no face (measured: 0 of 12 frames against 12 of 12).
		let input = v;
		if (this.delegate === 'CPU') { this.cx.drawImage(v, 0, 0, this.canvas.width, this.canvas.height); input = this.cx.getImageData(0, 0, this.canvas.width, this.canvas.height); }
		const res = this.model.detectForVideo(input, now);
		const ms = performance.now() - t0; this.ms += (ms - this.ms) * (this.frames++ ? 0.1 : 1);
		return res.faceLandmarks?.[0] ? { lm: res.faceLandmarks[0], aspect: this.aspect } : null;
	}
	stop() { this.stream?.getTracks().forEach(t => t.stop()); this.model?.close?.(); this.video = this.model = this.stream = null; }
}

export async function init(app) {
	const $ = id => document.getElementById(id);
	const btn = $('eyes'), calBtn = $('eyes-cal'), dot = $('gaze-dot');
	const G = {
		state: 'off', source: null, makeSource: () => new CameraSource(app.settings.eyesDelegate), cal: null, err: null,
		fx: new OneEuro({ minCutoff: 0.7, beta: 0.002 }), fy: new OneEuro({ minCutoff: 0.7, beta: 0.002 }),
		blink: new BlinkDetector(), scroll: new ScrollController(),
		last: null, lastFrame: 0, lastFace: 0, boost: false, expectY: null, raf: 0, calibrating: null,
		stats: { frames: 0, faces: 0, blinks: 0, triples: 0, scrolled: 0 },
	};
	const view = app.view;

	const setState = s => {
		G.state = s;
		btn.setAttribute('aria-pressed', String(s === 'on' || s === 'paused' || s === 'starting'));
		btn.textContent = s === 'paused' ? 'Eyes: paused' : s === 'starting' ? 'Eyes…' : 'Eyes';
		btn.dataset.state = s; calBtn.hidden = !(s === 'on' || s === 'paused');
		if (s !== 'on') { app.gaze = null; dot.hidden = true; G.scroll.reset(); G.fx.reset(); G.fy.reset(); app.refreshFocus?.(); }
	};

	// ------------------------------------------------------------------------------ calibration store
	const saveCal = () => app.store.set(CAL_KEY, { w: innerWidth, h: innerHeight, t: Date.now(), err: G.err, samples: G.cal.samples.map(s => ({ f: s.f.map(v => +v.toFixed(5)), x: Math.round(s.x), y: Math.round(s.y), k: s.k })) });
	const loadCal = () => {
		const c = app.store.get(CAL_KEY, null);
		if (!c || Date.now() - c.t > CAL_MAX_AGE || Math.abs(c.w - innerWidth) > innerWidth * 0.05 || Math.abs(c.h - innerHeight) > innerHeight * 0.05) return false;
		const cal = new Calibration(c.samples); if (!cal.fit()) return false;
		G.cal = cal; G.err = c.err; return true;
	};

	// ------------------------------------------------------------------------------ the loop
	function frame(now) {
		const due = G.boost ? RATE.boost : now - G.lastFace > 3000 ? RATE.idle : RATE.read;
		if (now - G.lastFrame < due - 4) return;
		const res = G.source.read(now);
		if (res === undefined) return;
		G.lastFrame = now; G.stats.frames++;
		const f = res && features(res.lm, res.aspect);
		if (!f) { G.last = null; G.boost = false; return; }
		G.lastFace = now; G.stats.faces++;
		const b = G.blink.push(f.ear, now); G.boost = b.boost;
		if (b.blink) G.stats.blinks++;
		if (b.triple && !G.calibrating) { G.stats.triples++; toggle(); return; }
		G.last = { f: f.f, ear: f.ear, t: now, closed: b.closed };
		if (G.calibrating) { G.calibrating.onFrame(G.last); return; }
		if (G.state !== 'on' || !G.cal?.model || b.closed) return;
		const p = G.cal.predict(f.f), x = G.fx.filter(p.x, now), y = G.fy.filter(p.y, now);
		const r = $('doc').getBoundingClientRect(), bar = $('askbar').getBoundingClientRect();
		const inDoc = x >= r.left - 40 && x <= r.right + 40 && y >= r.top - 20 && y <= r.bottom + 20 && !(y > bar.top && x > bar.left && x < bar.right);
		const h = view.win.innerHeight, yd = Math.max(0, Math.min(h, y - r.top));
		app.gaze = { x: x - r.left, y: yd, t: Date.now(), sigma: Math.max(28, Math.min(160, G.err?.y ?? 60)), inDoc };
		if (app.settings.gazeDot) { dot.hidden = false; dot.style.transform = `translate(${Math.max(0, Math.min(r.width, x - r.left))}px,${yd}px)`; } else dot.hidden = true;
		if (inDoc && !blocked()) G.scroll.sample(Math.max(0, Math.min(h, p.y - r.top)), now, h);      // unsmoothed: the controller takes its own median
		app.refreshFocus?.();
	}
	const blocked = () => app.settings.eyeScroll !== 'on' || !app.doc || app.pointer?.busy || document.activeElement === $('ask-input') || app.talking?.() || !!view.win.getSelection?.()?.toString();
	function tick() {
		G.raf = requestAnimationFrame(tick);
		if (document.hidden || G.state === 'off' || G.state === 'starting') return;
		const now = performance.now();
		try { frame(now); } catch (e) { console.error('gaze frame', e); }
		if (G.state !== 'on' || G.calibrating || !app.doc) return;
		const w = view.win, h = w.innerHeight, max = view.dom.documentElement.scrollHeight - h;
		if (G.expectY !== null && Math.abs(w.scrollY - G.expectY) > 2) G.scroll.manual(now);      // the page moved and it was not us: scrollbar, find-in-page, a link
		const dy = blocked() ? (G.scroll.manual(now - 1400), 0) : G.scroll.step(now, h, { up: w.scrollY, down: max - w.scrollY });
		if (dy) { w.scrollBy(0, dy); G.stats.scrolled += dy; }
		G.expectY = w.scrollY;
	}

	// ------------------------------------------------------------------------------ on, off, pause
	async function start() {
		if (G.state !== 'off') return;
		setState('starting');
		try {
			G.source = G.makeSource();
			await G.source.start();
		} catch (e) {
			G.source = null; setState('off');
			const why = e?.name === 'NotAllowedError' ? 'Camera permission was denied.' : e?.name === 'NotFoundError' ? 'No camera was found.' : /fetch|404|import/i.test(String(e)) ? 'The eye-tracking files are not installed (run `npm run vendor`).' : `Eye tracking could not start: ${e?.message || e}`;
			app.toast(why, 6000); return;
		}
		G.blink.reset(); G.lastFace = performance.now(); G.expectY = null;
		setState('on'); app.store.set('eyes', true);
		cancelAnimationFrame(G.raf); G.raf = requestAnimationFrame(tick);
		if (!loadCal()) calibrate();
		else app.toast(`Eye tracking on (about ±${Math.round(G.err?.y ?? 0)} px). Blink three times quickly to pause.`, 4200);
	}
	function stop() {
		cancelAnimationFrame(G.raf); G.calibrating?.cancel(); G.source?.stop(); G.source = null;
		setState('off'); app.store.set('eyes', false);
	}
	function toggle() {
		if (G.state === 'on') { setState('paused'); app.toast('Eye tracking paused. Blink three times quickly to resume.', 4200); }
		else if (G.state === 'paused') { setState('on'); G.expectY = null; app.toast('Eye tracking resumed.', 2200); }
	}

	// ------------------------------------------------------------------------------ calibration
	/**
	 * calibrate() - show nine dots in turn; while the reader looks at each, collect feature vectors.
	 * Each dot: move 450 ms, settle 550 ms, then sample until 14 frames with open eyes are in (4 s at most).
	 */
	function calibrate() {
		if (G.calibrating || !G.source) return Promise.resolve(false);
		return new Promise(done => {
			const el = document.createElement('div'); el.id = 'calib';
			el.innerHTML = '<div class="msg"><b>Calibrate eye tracking</b>Look at each dot until it moves on. Sit as you do when reading and keep your head roughly still. Nine dots, about 20 seconds.<br><button class="primary" id="calib-go">Start</button> <button class="ghost" id="calib-no">Cancel</button></div><div class="dot" hidden></div>';
			document.body.appendChild(el);
			const msg = el.querySelector('.msg'), d = el.querySelector('.dot'), cal = new Calibration();
			let k = -1, got = 0, phase = 'intro', t0 = 0, timer = 0;
			const finish = ok => { clearTimeout(timer); G.calibrating = null; el.remove(); removeEventListener('keydown', onKey, true); done(ok); };
			const next = () => {
				k++; got = 0;
				if (k >= GRID.length) return end();
				phase = 'move'; d.hidden = false; d.classList.remove('sampling');
				d.style.left = GRID[k][0] * innerWidth + 'px'; d.style.top = GRID[k][1] * innerHeight + 'px'; d.dataset.k = k;
				timer = setTimeout(() => { phase = 'sample'; t0 = performance.now(); d.classList.add('sampling'); timer = setTimeout(next, 4000); }, 1000);
			};
			const end = () => {
				phase = 'done'; d.hidden = true; msg.hidden = false;
				const targets = new Set(cal.samples.map(s => s.k)).size;
				if (targets < 6 || !cal.fit()) { msg.innerHTML = '<b>Calibration did not work</b>Your eyes were not visible for most dots. Check the light on your face and that the camera sees you, then try again.<br><button class="primary" id="calib-go">Try again</button> <button class="ghost" id="calib-no">Close</button>'; k = -1; cal.samples.length = 0; phase = 'intro'; return; }
				G.cal = cal; G.err = cal.error() || { x: 0, y: 0 }; saveCal(); G.scroll.reset(); G.fx.reset(); G.fy.reset();
				const lines = Math.max(1, Math.round(G.err.y / 28)), rough = G.err.y > 90;
				msg.innerHTML = `<b>${rough ? 'Calibrated, but roughly' : 'Calibrated'}</b>Measured accuracy: about ±${Math.round(G.err.y)} px up and down (${lines} line${lines > 1 ? 's' : ''} of text), ±${Math.round(G.err.x)} px sideways.${rough ? ' Scrolling will be approximate. More light on your face and a steadier head give a better result.' : ''}<br>Blink three times quickly to pause or resume.<br><button class="primary" id="calib-ok">Start reading</button>`;
				timer = setTimeout(() => finish(true), 6000);
			};
			const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); } else if ((e.key === 'Enter' || e.key === ' ') && phase === 'intro') { e.preventDefault(); e.stopPropagation(); msg.hidden = true; next(); } else if (phase === 'done' && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopPropagation(); finish(true); } else if (e.key === ' ') { e.preventDefault(); e.stopPropagation(); } };
			addEventListener('keydown', onKey, true);
			el.addEventListener('click', e => { const id = e.target.id; if (id === 'calib-go') { msg.hidden = true; next(); } else if (id === 'calib-no') finish(false); else if (id === 'calib-ok') finish(true); });
			G.calibrating = {
				cancel: () => finish(false),
				onFrame: s => {
					if (phase !== 'sample' || s.closed || performance.now() - t0 < 100) return;
					cal.add(s.f, GRID[k][0] * innerWidth, GRID[k][1] * innerHeight, k);
					if (++got >= 14) { clearTimeout(timer); next(); }
				},
			};
		});
	}

	// Typing a question takes the eyes off the text: remember the passage they were on when the box was entered.
	$('ask-input').addEventListener('focus', () => { if (G.state !== 'on') return; const f = view.pickFocus(app.gaze); if (f?.source === 'gaze') { view.clicked = { id: f.block.id, t: Date.now() }; view.setFocus(f.block.id, 'gaze'); } });
	btn.addEventListener('click', () => (G.state === 'off' ? start() : stop()));
	calBtn.addEventListener('click', () => { if (G.state === 'paused') toggle(); calibrate(); });
	addEventListener('resize', () => { if (G.state === 'on' && G.cal && !G.calibrating) { const c = app.store.get(CAL_KEY, null); if (c && (Math.abs(c.w - innerWidth) > c.w * 0.05 || Math.abs(c.h - innerHeight) > c.h * 0.05)) app.toast('The window changed size. Calibrate again for accurate eye tracking.', 5000); } });

	app.eyes = { G, start, stop, toggle, calibrate, useSource: make => { G.makeSource = make; }, get state() { return G.state; } };
	return {
		onManualScroll: () => { if (G.state === 'on') G.scroll.manual(performance.now()); },
		onSettings: s => { if (!s.gazeDot) dot.hidden = true; },
		onStatus: st => { if (!st.eyes) { btn.title = 'Eye tracking files are not installed. Run `npm run vendor` in the Margin source directory.'; } },
	};
}
