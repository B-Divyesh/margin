/**
 * gaze/index.js - eye tracking in the reader: camera, calibration, focus, scrolling, blink gesture.
 *
 *   camera 640x480 ──▶ face landmarks ──▶ fan.record() ──▶ learn.Gaze ──▶ point on the SCREEN ──▶ point in the window
 *    (or a test source)       │              │   ▲                                               │
 *                             │              │   └─ clicks: anchors (the reader looks where they click)
 *                             │              └──▶ taps (recorder), ring (the last 1.5 s of records)  ├──▶ app.gaze (focus for questions)
 *                             └──▶ BlinkDetector ── 3 blinks ──▶ pause/resume                        └──▶ ScrollGate (scroll.js, scrollui.js) ──▶ scrollBy()
 *
 * States: off ─(Eyes)─▶ starting ─▶ on ◀─(3 blinks)─▶ paused ;  any ─(Eyes)─▶ off (camera released).
 * Frames never leave the page and are never stored: each is reduced to a feature record and dropped.
 */
import { OneEuro, BlinkDetector } from './core.js';
import { attachScroll } from './scrollui.js';
import { attachRecorder } from './recui.js';
import { record } from './fan.js';
import { Gaze, LEARN } from './learn.js';
import { geometry, toScreen, toPage, sameScreen } from './geometry.js';
import { runCalibration } from './screen.js';

const BASE = '/vendor/mediapipe';
const NOFILES = 'The eye-tracking files were not found. In the Margin source directory run `npm run vendor`, then `scripts/install.sh`.';
const RATE = { read: 100, boost: 50, idle: 250 };           // ms between processed frames: reading (10/s), calibration and blink gesture (20/s), no face (4/s)
const CAL_KEY = 'gazecal2', OLD_KEY = 'gazecal', CAL_MAX_AGE = 14 * 864e5;
const CAPTURE = { low: [320, 240], medium: [640, 480], high: [1280, 720] };
// MediaPipe low-passes the landmarks itself when frames come at video rate: of an eye movement of 1 degree the
// first frame shows 35 to 55 %, of 3 degrees 64 to 79 %. It derives the rate from the timestamps: frames stamped
// 100 s apart are not smoothed (90 to 110 % in the first frame), and face tracking from frame to frame is kept.
// Measured by scripts/gaze-step.mjs and checked in test/e2e/gaze.test.js.
export const STAMP_MS = 100000;
// The dot and the focus use a smoothed estimate. Tuned on the physical simulator's noise (test/unit/gaze-fan.test.js).
export const SMOOTH = { minCutoff: 0.35, beta: 0.0004 };

function hardwareGl() {
	try {
		const gl = document.createElement('canvas').getContext('webgl2'); if (!gl) return false;
		const e = gl.getExtension('WEBGL_debug_renderer_info');
		return !/swiftshader|llvmpipe|software|basic render/i.test(String(gl.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : gl.RENDERER)));
	} catch { return false; }
}

/** CameraSource - the webcam, read through MediaPipe FaceLandmarker. */
class CameraSource {
	constructor(prefer, capture) { this.prefer = prefer; this.capture = CAPTURE[capture] ? capture : 'medium'; }
	async start() {
		const [w, h] = CAPTURE[this.capture];
		this.stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: 30 }, facingMode: 'user' }, audio: false });
		const v = this.video = document.createElement('video'); v.muted = true; v.playsInline = true; v.srcObject = this.stream;
		await v.play();
		const { FilesetResolver, FaceLandmarker } = await import(`${BASE}/vision_bundle.mjs`);
		const files = await FilesetResolver.forVisionTasks(`${BASE}/wasm`);
		// The transformation matrix and the blendshapes are off: the estimator does not read them. detail() switches them on for a test recording.
		const make = delegate => FaceLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: `${BASE}/face_landmarker.task`, delegate }, runningMode: 'VIDEO', numFaces: 1, outputFaceBlendshapes: false, outputFacialTransformationMatrixes: false });
		// With real graphics hardware the GPU path costs less processor time (measured here: +24 % of a core
		// against +34 %). With a software renderer it is ten times slower, so the CPU path is used.
		const prefer = this.prefer === 'CPU' || this.prefer === 'GPU' ? this.prefer : hardwareGl() ? 'GPU' : 'CPU';
		try { this.model = await make(prefer); this.delegate = prefer; } catch { this.model = await make('CPU'); this.delegate = 'CPU'; }
		// What the camera gave, which may differ from what was asked for.
		const st = this.stream.getVideoTracks()[0]?.getSettings?.() || {};
		this.size = [v.videoWidth || w, v.videoHeight || h]; this.aspect = this.size[0] / this.size[1]; this.fps = st.frameRate || null;
		this.canvas = document.createElement('canvas'); this.canvas.width = this.size[0]; this.canvas.height = this.size[1];
		this.cx = this.canvas.getContext('2d', { willReadFrequently: true });
		this.ms = 0; this.frames = 0; this.lastT = -1; this.n = 0; this.meta = null; this.seen = -1;
		if (v.requestVideoFrameCallback) { const on = (now, meta) => { this.meta = meta; if (this.video === v) v.requestVideoFrameCallback(on); }; v.requestVideoFrameCallback(on); }
	}
	/** detail() - also produce the facial transformation matrix and the blendshapes (for a test recording). */
	async detail(on) { await this.model.setOptions({ outputFaceBlendshapes: !!on, outputFacialTransformationMatrixes: !!on }); this.detailed = !!on; }
	/**
	 * read() - landmarks of the newest frame, null when no face is in it, undefined when the frame is not new.
	 * The result carries t, when the camera took the frame (page clock), and mt, the camera's media time.
	 */
	read(now) {
		const v = this.video, m = this.meta; if (!v || v.readyState < 2) return undefined;
		if (m ? m.presentedFrames === this.seen : v.currentTime === this.lastT) return undefined;
		this.lastT = v.currentTime; if (m) this.seen = m.presentedFrames;
		const t0 = performance.now();
		// The CPU path is given pixels, not the <video>: handed the element it finds no face (measured: 0 of 12 frames against 12 of 12).
		let input = v;
		if (this.delegate === 'CPU') { this.cx.drawImage(v, 0, 0, this.canvas.width, this.canvas.height); input = this.cx.getImageData(0, 0, this.canvas.width, this.canvas.height); }
		const res = this.model.detectForVideo(input, ++this.n * STAMP_MS);
		const ms = performance.now() - t0; this.ms += (ms - this.ms) * (this.frames++ ? 0.1 : 1);
		if (!res.faceLandmarks?.[0]) return null;
		const taken = m ? (m.captureTime || m.presentationTime) : 0, t = taken && Math.abs(taken - now) < 1000 ? taken : now;
		return { lm: res.faceLandmarks[0], aspect: this.aspect, size: this.size, t, mt: m ? m.mediaTime * 1000 : null, matrix: res.facialTransformationMatrixes?.[0] || null, blend: res.faceBlendshapes?.[0]?.categories || null };
	}
	stop() { this.stream?.getTracks().forEach(t => t.stop()); this.model?.close?.(); this.video = this.model = this.stream = null; }
}

export async function init(app) {
	const $ = id => document.getElementById(id);
	const btn = $('eyes'), calBtn = $('eyes-cal'), dot = $('gaze-dot');
	let TITLE = btn.title;
	const G = {
		state: 'off', source: null, makeSource: () => new CameraSource(app.settings.eyesDelegate, app.settings.eyesCapture), gaze: null, geo: null,
		fx: new OneEuro(SMOOTH), fy: new OneEuro(SMOOTH), blink: new BlinkDetector(), sc: null,
		last: null, lastFrame: 0, lastFace: 0, boost: false, raf: 0, calibrating: null,
		ring: [],                 // frame records of the last 1.5 s, newest last
		taps: [],                 // functions called with every frame record (the recorder)
		gazeTaps: [],             // functions called with every estimate, as (app.gaze, frame record): for scroll rules that also want the unsure ones
		conf: 1, low: false, why: '', lowSince: 0, offered: false, busy: 0,
		stats: { frames: 0, faces: 0, blinks: 0, triples: 0, scrolled: 0, anchors: 0, ignored: 0, refits: 0 },
		get err() { return G.gaze?.err || null; },
	};
	const view = app.view;
	G.sc = attachScroll(app, G, btn);

	const label = () => {
		const s = G.state;
		btn.textContent = s === 'paused' ? 'Eyes: paused' : s === 'starting' ? 'Eyes…' : s !== 'on' ? 'Eyes' : G.busy > performance.now() ? 'Eyes: recalibrating…' : !G.low ? 'Eyes' : G.why === 'face' || G.why === 'eyes' ? 'Eyes: low light' : 'Eyes: unsure';
		const i = G.gaze?.ready ? G.gaze.info() : null;
		const why = { pose: 'your head is outside the postures seen in calibration', anchors: 'recent clicks were far from the estimate', screen: 'many estimates fall outside the screen', face: 'the face is small or dark in the camera picture', eyes: 'the eyes are nearly closed' }[G.why];
		btn.title = TITLE + (i ? `\n${learned(i)}` : '') + (s === 'on' && G.low && why ? `\nUnsure now: ${why}. The marker follows the pointer until this passes.` : '') + (s === 'on' && !G.low && G.sc?.why() ? `\n${G.sc.why()}` : '');
	};
	const learned = i => `Learned from ${i.looks} look${i.looks === 1 ? '' : 's'} at ${i.distances} distance${i.distances === 1 ? '' : 's'}; ${i.refits ? `last refit ${new Date(i.refitT).toLocaleString()}` : 'no refit yet'}.`;
	const setState = s => {
		G.state = s;
		btn.setAttribute('aria-pressed', String(s === 'on' || s === 'paused' || s === 'starting'));
		btn.dataset.state = s; calBtn.hidden = !(s === 'on' || s === 'paused');
		if (s !== 'on') { app.gaze = null; dot.hidden = true; G.sc?.reset(); G.fx.reset(); G.fy.reset(); G.low = false; G.conf = 1; app.refreshFocus?.(); }
		label();
	};

	// ------------------------------------------------------------------------------ where the window is
	// The server finds this window among the compositor's by its title. A miss can be a title the compositor
	// has not heard of yet, so the last place known stands; after three misses with no place ever known
	// there is no compositor to ask, and the browser's own numbers are used from then on.
	let geoLast = null, geoMisses = 0;
	let geoFn = async () => {
		if (!geoLast && geoMisses >= 3) return null;
		const r = await app.api('/api/sys/window?title=' + encodeURIComponent(document.title));
		if (r.ok) { geoLast = await r.json(); geoMisses = 0; } else geoMisses++;
		return geoLast;
	};
	let geoBusy = null;
	/** refreshGeo() - ask where the window is. The estimator keeps working in screen coordinates; only the offset changes. */
	const refreshGeo = () => (geoBusy ||= (async () => {
		let win = null; try { win = await geoFn(); } catch { /* keep the browser's numbers */ }
		const g = geometry(win, window), was = G.geo;
		G.geo = g;
		if (was && (was.ox !== g.ox || was.oy !== g.oy || was.k !== g.k)) { G.fx.reset(); G.fy.reset(); G.sc.reset(); }
		if (G.gaze) { G.gaze.setCamera(g.cam); G.gaze.screen = { w: g.sw, h: g.sh }; }
		geoBusy = null; return g;
	})());

	// ------------------------------------------------------------------------------ calibration store
	const newGaze = () => new Gaze({ cam: G.geo.cam, screen: { w: G.geo.sw, h: G.geo.sh } });
	let saveTimer = 0;
	const saveCal = () => { clearTimeout(saveTimer); if (G.gaze?.ready) app.store.set(CAL_KEY, { t: Date.now(), screen: { w: G.geo.sw, h: G.geo.sh }, camera: G.source?.size || null, model: G.gaze.toJSON() }); };
	const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveCal, 2000); };
	/** loadCal() - the stored calibration, when it is of this format, fresh, and of this screen. Return '' or why not. */
	const loadCal = () => {
		const c = app.store.get(CAL_KEY, null);
		if (!c) return app.store.get(OLD_KEY, null) ? 'The calibration saved by an earlier version cannot be used: it did not record head movement.' : 'none';
		if (Date.now() - c.t > CAL_MAX_AGE) return 'The stored calibration is more than two weeks old.';
		if (!sameScreen(G.geo, c.screen)) return 'The stored calibration was made on another screen.';
		const g = Gaze.from(c.model, { cam: G.geo.cam, screen: { w: G.geo.sw, h: G.geo.sh } });
		if (!g) return 'The stored calibration could not be read.';
		G.gaze = g; return '';
	};

	// ------------------------------------------------------------------------------ the loop
	function frame(now) {
		const due = G.boost || G.calibrating ? RATE.boost : now - G.lastFace > 3000 ? RATE.idle : RATE.read;
		if (now - G.lastFrame < due - 4) return;
		const res = G.source.read(now);
		if (res === undefined) return;
		G.lastFrame = now; G.stats.frames++;
		const rec = res && record(res, now);
		if (!rec) { G.last = null; G.boost = false; return; }
		G.lastFace = now; G.stats.faces++;
		const b = G.blink.push(rec.e.ear, rec.t); G.boost = b.boost;
		rec.closed = b.closed; rec.open = G.blink.base ? rec.e.ear / G.blink.base : null; rec.geo = G.geo;
		if (b.blink) G.stats.blinks++;
		G.last = rec; G.ring.push(rec); while (G.ring.length && G.ring[0].t < rec.t - 1500) G.ring.shift();
		for (const tap of G.taps) tap(rec);
		if (b.triple && !G.calibrating) { G.stats.triples++; toggle(); return; }
		if (G.calibrating) { G.calibrating.onFrame?.(rec); return; }
		if (G.state !== 'on' || !G.gaze?.ready || b.closed) return;
		const est = G.gaze.estimate(rec); if (!est) return;
		// Confidence is followed with a short memory and two thresholds, so the state does not flicker.
		G.conf += (est.conf - G.conf) * 0.2;
		const low = G.low ? G.conf < 0.6 : G.conf < 0.5;
		if (low !== G.low || (low && est.why !== G.why)) { G.low = low; G.why = est.why; G.lowSince = now; label(); }
		if (low && !G.offered && now - G.lowSince > 4000 && est.why !== 'face' && est.why !== 'eyes') { G.offered = true; app.toast('Eye tracking is unsure in this posture. Calibrate offers a 10 second top-up.', 7000); }
		const g = G.geo, p = toPage(g, est.x, est.y), x = G.fx.filter(p.x, now), y = G.fy.filter(p.y, now);
		const r = $('doc').getBoundingClientRect(), bar = $('askbar').getBoundingClientRect();
		const inView = x >= r.left - 40 && x <= r.right + 40 && y >= r.top - 20 && y <= r.bottom + 20 && !(y > bar.top && x > bar.left && x < bar.right);
		const h = view.win.innerHeight, yd = Math.max(0, Math.min(h, y - r.top));
		const sigma = Math.max(28, Math.min(240, est.sigma.y / g.k / Math.max(0.25, Math.min(1, G.conf * 2))));       // wider when unsure
		// What the rest of the page reads. inDoc says the gaze may pick the passage: not while unsure (the focus then
		// falls back to the pointer), and not while the caret is in the question box. Eyes that type are on the box
		// or the keyboard, and an estimate that scatters by a few lines puts them on the text just above the box.
		// conf, low, why, raw (unsmoothed, window pixels) and Z are there for the scroll rules.
		const typing = document.activeElement === $('ask-input');
		app.gaze = { x: x - r.left, y: yd, t: Date.now(), sigma, inDoc: inView && !low && !typing, inView, conf: G.conf, low, why: est.why, raw: { x: p.x, y: p.y }, Z: est.Z };
		for (const tap of G.gazeTaps) tap(app.gaze, rec);
		if (app.settings.gazeDot) { dot.hidden = false; dot.style.opacity = low ? '.3' : ''; dot.style.transform = `translate(${Math.max(0, Math.min(r.width, x - r.left))}px,${yd}px)`; } else dot.hidden = true;
		// The scroll rules take every estimate, unsmoothed and unclipped: they judge themselves what it is on (scroll.js).
		G.sc.frame(p, now, sigma);
		app.refreshFocus?.();
	}
	let geoAt = 0;
	function tick() {
		G.raf = requestAnimationFrame(tick);
		if (document.hidden || G.state === 'off' || G.state === 'starting') return;
		const now = performance.now();
		if (now - geoAt > 4000) { geoAt = now; refreshGeo(); }                    // a tile swap moves the window without resizing it
		try { frame(now); } catch (e) { console.error('gaze frame', e); }
		if (G.state !== 'on' || G.calibrating || !app.doc) return;
		const why = G.sc.gate.why; G.sc.tick(now);
		if (G.sc.gate.why !== why) label();
	}

	// ------------------------------------------------------------------------------ learning in use
	/**
	 * onPress() - a click or tap: the reader was looking there a moment before. The frames 500 to 100 ms
	 * before it become an anchor (learn.js): the offset moves a little at once, and the store may
	 * trigger a background refit. @ox, @oy: where the event's document sits in the page.
	 */
	function onPress(e, ox = 0, oy = 0, control = false) {
		if (G.state !== 'on' || G.calibrating || !G.gaze?.ready || !e.isTrusted || e.button > 0) return;
		if (e.target.closest?.('#calib, #gaze-rec')) return;                       // the result screens of the calibration and of a test recording: the eyes are on the text there, not on the button
		if (control && !e.target.closest?.('button, a, input, select, textarea, summary, label, [role=tab], [role=button]')) return;
		const t = e.timeStamp || performance.now(), s = toScreen(G.geo, e.clientX + ox, e.clientY + oy);
		const r = G.gaze.anchor(G.ring.filter(q => q.t >= t - LEARN.fromMs && q.t <= t - LEARN.toMs), s.x, s.y, Date.now());
		if (!r.used) { if (r.why === 'far') G.stats.ignored++; return; }
		G.stats.anchors++; saveSoon(); label();
		if (G.gaze.refitDue()) setTimeout(() => {
			if (!G.gaze?.refitDue()) return;
			G.busy = performance.now() + 1200; label(); setTimeout(label, 1300);
			const out = G.gaze.refit(Date.now());
			if (out?.adopted) { G.stats.refits++; saveCal(); }
		}, 0);
	}
	addEventListener('pointerdown', e => onPress(e, 0, 0, true), true);
	const hookDoc = () => { try { const r = () => $('doc').getBoundingClientRect(); view.dom?.addEventListener('pointerdown', e => onPress(e, r().left, r().top), true); } catch { /* no document yet */ } };
	$('doc').addEventListener('load', hookDoc); if (view.dom?.body) hookDoc();

	// ------------------------------------------------------------------------------ on, off, pause
	/** start() - camera on. @o.bare: no estimator and no calibration (a test recording made while Eyes is off). */
	async function start(o = {}) {
		if (G.state !== 'off') return;
		setState('starting');
		try {
			G.source = G.makeSource();
			await G.source.start();
			await refreshGeo();
		} catch (e) {
			G.source = null; setState('off');
			const why = e?.name === 'NotAllowedError' ? 'Camera permission was denied.' : e?.name === 'NotFoundError' ? 'No camera was found.' : /fetch|404|import/i.test(String(e)) ? NOFILES : `Eye tracking could not start: ${e?.message || e}`;
			app.toast(why, 6000); return;
		}
		G.blink.reset(); G.lastFace = performance.now(); G.sc.reset(); G.ring = []; G.offered = false; G.gaze = null;
		setState('on'); if (!o.bare) app.store.set('eyes', true);
		cancelAnimationFrame(G.raf); G.raf = requestAnimationFrame(tick);
		if (o.bare) { label(); return; }
		const why = loadCal();
		if (why) calibrate({ note: why === 'none' ? '' : why });
		else app.toast(`Eye tracking on (about ±${Math.round((G.err?.y ?? 0) / G.geo.k)} px). Blink three times quickly to pause.`, 4200);
		label();
	}
	function stop() {
		cancelAnimationFrame(G.raf); G.calibrating?.cancel(); G.source?.stop(); G.source = null;
		if (saveTimer) saveCal();
		setState('off'); app.store.set('eyes', false);
	}
	function toggle() {
		if (G.state === 'on') { setState('paused'); app.toast('Eye tracking paused. Blink three times quickly to resume.', 4200); }
		else if (G.state === 'paused') { setState('on'); app.toast('Eye tracking resumed.', 2200); }
	}

	// ------------------------------------------------------------------------------ calibration
	/**
	 * calibrate() - show the calibration screen (screen.js). A calibration adds to what is stored; "Start over" clears it.
	 * The session works on a copy of the estimator, which replaces the one in use only when it ends well.
	 * Return: Promise of true when a calibration was made.
	 */
	function calibrate(o = {}) {
		if (G.calibrating || !G.source) return Promise.resolve(false);
		const run = runCalibration({
			gaze: () => (G.gaze?.ready && Gaze.from(G.gaze.toJSON(), { cam: G.geo.cam, screen: { w: G.geo.sw, h: G.geo.sh } })) || newGaze(),
			fresh: newGaze, geo: () => G.geo, aspect: () => G.source?.aspect || 4 / 3, stored: !!G.gaze?.ready, note: o.note || '', topUp: !!o.topUp,
			hook: fn => { if (G.calibrating) G.calibrating.onFrame = fn; },
			keys: fn => { app.screen = fn; },
		});
		G.calibrating = { cancel: () => run.cancel(), onFrame: null };
		return run.then(out => {
			G.calibrating = null; app.focusDoc?.();
			if (!out.ok) return false;
			G.gaze = out.gaze; saveCal(); G.sc.reset(); G.fx.reset(); G.fy.reset(); G.conf = 1; G.low = false; G.offered = false; G.lastCal = out.result; label();
			return true;
		});
	}

	// ------------------------------------------------------------------------------ settings
	// The eye settings live here, not in index.html: this module adds its own lines to the Settings dialog.
	{
		const anchor = $('set-account');
		const box = document.createElement('div'); box.id = 'set-eyes';
		box.innerHTML = '<label>Camera detail for eye tracking<select id="set-capture"><option value="low">Low, 320×240 (least processor time)</option><option value="medium">Medium, 640×480</option><option value="high">High, 1280×720</option></select></label><p class="muted" id="set-eyes-info"></p>';
		const slot = $('set-eyes-slot');                                  // the Eye tracking section of the dialog, when it has one
		if (slot) slot.appendChild(box); else anchor.parentNode.insertBefore(box, anchor);
		const show = () => { $('set-capture').value = CAPTURE[app.settings.eyesCapture] ? app.settings.eyesCapture : 'medium'; const i = G.gaze?.ready ? G.gaze.info() : null; $('set-eyes-info').textContent = i ? `Eye tracking: ${i.frames} calibration frames from ${i.sessions} session${i.sessions === 1 ? '' : 's'}. ${learned(i)}` : 'Eye tracking: not calibrated.'; };
		$('settings').addEventListener('click', show); show();
	}

	// Typing a question takes the eyes off the text: remember the passage they were on when the box was entered.
	$('ask-input').addEventListener('focus', () => { if (G.state !== 'on') return; const f = view.pickFocus(app.gaze); if (f?.source === 'gaze') { view.clicked = { id: f.block.id, t: Date.now() }; view.setFocus(f.block.id, 'gaze'); } });
	btn.addEventListener('click', () => (G.state === 'off' ? start() : stop()));
	calBtn.addEventListener('click', () => { if (G.state === 'paused') toggle(); calibrate({ topUp: G.low }); });
	let sizeToast = false, resizeTimer = 0;
	addEventListener('resize', () => {
		if (G.state === 'off') return;
		clearTimeout(resizeTimer); resizeTimer = setTimeout(async () => {
			const g = await refreshGeo();
			// Without a position from the system the page cannot tell where the window went. Say so once.
			if (g.source === 'assumed' && G.gaze?.ready && !sizeToast) { sizeToast = true; app.toast('Margin cannot see where its window is on this desktop. If eye tracking is off after moving the window, calibrate again.', 6000); }
		}, 150);
	});
	addEventListener('focus', () => { if (G.state !== 'off') refreshGeo(); });

	app.eyes = {
		G, start, stop, toggle, calibrate, holds: G.sc.holds,   // holds: add any value to hold scrolling by gaze, delete it to release
		useSource: make => { G.makeSource = make; },
		/** useGeometry() - replace the function that says where the window is: () -> {x, y, w, h, screen: {w, h, mmW, mmH}} or null. */
		useGeometry: fn => { geoFn = fn; return refreshGeo(); },
		refreshGeo,
		get state() { return G.state; },
	};
	app.eyes.rec = attachRecorder(app, G);
	return {
		onManualScroll: () => { if (G.state === 'on') G.sc.manual(); },
		onSettings: s => {
			if (!s.gazeDot) dot.hidden = true;
			const cap = $('set-capture')?.value;
			if (cap && cap !== (s.eyesCapture || 'medium')) {                        // a new camera mode needs the camera opened again; the calibration is kept (its features do not depend on the picture size)
				s.eyesCapture = cap; app.store.set('settings', s);
				if (G.state !== 'off' && G.source instanceof CameraSource) { stop(); start(); }
			}
		},
		onStatus: st => { if (!st.eyes) { TITLE = NOFILES; label(); } },
	};
}
