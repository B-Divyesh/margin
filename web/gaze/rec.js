/**
 * gaze/rec.js - the test recording: its protocol and its file format. No DOM: the page's recorder
 * (recui.js), the simulated reader (test/lib/recsim.js) and the evaluator (scripts/gaze-eval.mjs)
 * all use this file, so a simulated recording and a real one cannot differ in form.
 *
 * Protocol, about three minutes (plan()):
 *
 *   for each posture: normal, leaning in, leaning back
 *       sit    5 s   take the posture
 *       dots  13.5 s nine dots of 1.5 s
 *       head  10 s   one dot; the head turns left, right, up, down
 *   read   45 s   sample text; every 10 s the reader clicks the word they are reading
 *   stare  30 s   one dot (drift)
 *   type   15 s   typing in a box where the question line is
 *   blink  12 s   three triple blinks, each on a cue
 *
 * File: lines of JSON, gzip-compressed (several gzip members one after another), named
 * rec-<unix ms>.jsonl.gz. One object per line; `k` says what it is:
 *
 *   head   {k, v: 1, t0, sim, screen: {w, h, mmW, mmH}, win: {x, y, w, h}, k_px, cam: {w, h, fps, capture, delegate},
 *           rate: {fast, slow}, steps: [{name, kind, posture, ms}], note}
 *   f      one processed frame: {k, t, s, tg: [x, y] | null, ta, lm, M, bl, asp}
 *            t    ms since the recording began            s    index of the protocol step
 *            tg   the target on the SCREEN, device pixels  ta   ms since this target appeared
 *            lm   478 landmarks x, y, z as float32, little-endian, base64 (5,736 bytes -> 7,648 characters)
 *            M    the 16 numbers of the facial transformation matrix, column-major, or null
 *            bl   the 52 blendshape scores as float32, base64, or null      asp  picture width / height
 *   ev     something that happened: {k, t, type, ...}; types: step, click {x, y, word: [x, y]}, key, cue, geo {win}
 *   end    {k, t, frames}
 *
 * All positions in the file are SCREEN device pixels, as the estimator works in.
 */
export const VERSION = 1;
export const POSTURES = ['normal', 'near', 'far'];
/** Frames kept per second: `fast` while a dot is followed, the head moves or a blink is asked for; `slow` otherwise. */
export const RATE = { fast: 20, slow: 10 };

const SAY = {
	'sit:normal': 'Sit as you usually do when you read.',
	'sit:near': 'Lean in: about a hand closer to the screen. Stay there.',
	'sit:far': 'Lean back in your chair. Stay there.',
	dots: 'Look at the dot. Follow it when it moves.',
	head: 'Keep looking at the dot. Slowly turn your head left, right, up and down.',
	read: 'Sit at ease and read the text. When asked, click the word you are reading.',
	stare: 'Look at the dot until it goes away. Blink as usual.',
	type: 'Type the sentence shown into the box.',
	blink: 'Look at the dot. On each signal, blink three times quickly.',
};
// The order visits far corners after one another, so every move between dots is a large one.
const GRID = [[0.5, 0.5], [0.08, 0.08], [0.92, 0.92], [0.92, 0.08], [0.08, 0.92], [0.5, 0.08], [0.08, 0.5], [0.92, 0.5], [0.5, 0.92]];

/**
 * plan() - the steps of the protocol.
 * @o.scale: multiply every duration (tests run a short one)
 * Return: [{name, kind, posture, ms, say, dots: [[fx, fy], ...] in fractions of the window, dotMs, fast, cues: [ms], prompts: [ms]}]
 */
export function plan(o = {}) {
	const k = o.scale ?? 1, steps = [];
	const add = (kind, posture, ms, more = {}) => steps.push({ name: posture ? `${kind}:${posture}` : kind, kind, posture: posture || 'ease', ms: Math.round(ms * k), say: SAY[`${kind}:${posture}`] || SAY[kind], dots: null, dotMs: 0, fast: false, cues: [], prompts: [], ...more });
	for (const p of POSTURES) {
		add('sit', p, 5000);
		add('dots', p, 9 * 1500, { dots: GRID, dotMs: Math.round(1500 * k), fast: true });
		add('head', p, 10000, { dots: [[0.5, 0.45]], fast: true });
	}
	add('read', '', 45000, { prompts: [10000, 20000, 30000, 40000].map(t => Math.round(t * k)) });
	add('stare', '', 30000, { dots: [[0.5, 0.4]] });
	add('type', '', 15000, { dots: [[0.5, 0.93]] });
	add('blink', '', 12000, { dots: [[0.5, 0.45]], fast: true, cues: [1000, 5000, 9000].map(t => Math.round(t * k)) });
	return steps;
}
export const total = steps => steps.reduce((a, s) => a + s.ms, 0);

/**
 * at() - where the protocol is at time @t (ms since it began).
 * Return: {i, step, tIn, dot: {fx, fy, n, age} | null, done}. dot.age: ms since this dot appeared.
 */
export function at(steps, t) {
	let t0 = 0;
	for (let i = 0; i < steps.length; i++) {
		const s = steps[i];
		if (t < t0 + s.ms) {
			const tIn = t - t0; let dot = null;
			if (s.dots) { const n = s.dotMs ? Math.min(s.dots.length - 1, Math.floor(tIn / s.dotMs)) : 0; dot = { fx: s.dots[n][0], fy: s.dots[n][1], n, age: s.dotMs ? tIn - n * s.dotMs : tIn }; }
			return { i, step: s, tIn, dot, done: false };
		}
		t0 += s.ms;
	}
	return { i: steps.length, step: null, tIn: 0, dot: null, done: true };
}

/** The sentence typed in the `type` step and the text read in the `read` step. */
export const TYPE_TEXT = 'The page should move only when I am reading it.';
export const READ_TEXT = [
	'Reading is not a smooth sweep of the eyes. The eye rests on a word for about a quarter of a second, jumps seven or eight letters to the right, and rests again. During a jump nothing is seen. At the end of a line it makes one long jump back to the left and a short one to correct the landing.',
	'About one jump in seven goes backwards, to a word that was passed too quickly. Long and rare words hold the eye longer; short and common ones are often skipped. A reader takes in three or four letters to the left of where the eye rests and up to fifteen to the right.',
	'A camera above the screen sees the head and the eyes from the front. When the eye turns by one degree, the dark centre of the eye moves by about a fifth of a millimetre. In the picture that is a fraction of one pixel. The estimate is therefore an average over many frames, and it is better across the page than down it.',
	'This is why the test asks for patience. Each step shows a known place to look at, and the file keeps what the camera saw while you looked there. Afterwards a program compares its estimate with the known place and reports the error for each posture and each part of the screen.',
];

// ---------------------------------------------------------------------------------- encoding
const b64 = f32 => { const u = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new Float32Array(u.buffer); };
const r1 = v => Math.round(v * 10) / 10;

/** header() - the first line. @o: {t0, sim, screen, win, k, cam, steps, note}. */
export function header(o) {
	return { k: 'head', v: VERSION, t0: o.t0, sim: !!o.sim, screen: o.screen, win: o.win, k_px: o.k ?? 1, cam: o.cam || null, rate: RATE, steps: o.steps.map(s => ({ name: s.name, kind: s.kind, posture: s.posture, ms: s.ms })), note: o.note || '' };
}
/**
 * encFrame() - one frame as a line object.
 * @rec: a frame record of fan.js record() (lm, M, blend, aspect)   @t: ms since the recording began
 * @s: step index   @tg: {x, y} on the screen or null   @ta: ms since the target appeared
 */
export function encFrame(rec, t, s, tg, ta) {
	const lm = new Float32Array(478 * 3);
	for (let i = 0; i < 478; i++) { const p = rec.lm[i]; if (p) { lm[3 * i] = p.x; lm[3 * i + 1] = p.y; lm[3 * i + 2] = p.z || 0; } }
	const bl = rec.blend?.length ? b64(Float32Array.from(rec.blend, c => (typeof c === 'number' ? c : c.score))) : null;
	return { k: 'f', t: r1(t), s, tg: tg ? [r1(tg.x), r1(tg.y)] : null, ta: tg ? Math.round(ta) : 0, lm: b64(lm), M: rec.M ? Array.from(rec.M, v => +v.toPrecision(7)) : null, bl, asp: +rec.aspect.toFixed(5) };
}
/**
 * decFrame() - the reverse.
 * Return: {t, s, tg: {x, y} | null, ta, tr, res}; tr: the true gaze point, in simulated recordings only; res is what a frame source returns (lm, aspect, matrix, blend, t) and goes into fan.js record().
 */
export function decFrame(o) {
	const a = unb64(o.lm), lm = new Array(478);
	for (let i = 0; i < 478; i++) lm[i] = { x: a[3 * i], y: a[3 * i + 1], z: a[3 * i + 2] };
	return { t: o.t, s: o.s, tg: o.tg ? { x: o.tg[0], y: o.tg[1] } : null, ta: o.ta, tr: o.tr ? { x: o.tr[0], y: o.tr[1] } : null, res: { lm, aspect: o.asp, t: o.t, matrix: o.M ? { data: o.M } : null, blend: o.bl ? Array.from(unb64(o.bl)) : null } };
}
/** parse() - the text of a recording -> {head, frames: [decFrame()], events: [...], end}. Throws on a file that is not one. */
export function parse(text) {
	const out = { head: null, frames: [], events: [], end: null };
	for (const line of text.split('\n')) {
		if (!line) continue;
		const o = JSON.parse(line);
		if (o.k === 'head') out.head = o; else if (o.k === 'f') out.frames.push(decFrame(o)); else if (o.k === 'ev') out.events.push(o); else if (o.k === 'end') out.end = o;
	}
	if (!out.head || out.head.v !== VERSION) throw new Error('not a Margin gaze recording of version ' + VERSION);
	return out;
}
