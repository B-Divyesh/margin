/**
 * recsim.js - a simulated reader goes through the test recording (web/gaze/rec.js plan()) and the
 * result is written in the recording's own format. SIMULATION: the head, the eyes and the camera
 * are those of test/lib/sim3d.js. The evaluator cannot tell this file from a real one, except that
 * its header says sim: true and every frame also carries the true gaze point (`tr`).
 */
import { plan, at, header, encFrame, RATE } from '../../web/gaze/rec.js';
import { makePerson, makeCtx, frame, fixOffset, mix, smooth } from './gazesim.js';
import { SCREEN13 } from './sim3d.js';

const SEATS = { normal: {}, near: { dist: 49 }, far: { dist: 73 }, ease: { dist: 63, dy: -1.5 } };
const HEAD = [[0, {}], [1.5, { yaw: -9 }], [3.5, { yaw: 9 }], [5, {}], [6.5, { pitch: -8 }], [8.5, { pitch: 8 }], [10, {}]];

/**
 * simulateRecording() - one simulated person records a test.
 * @o.person, @o.seed: who and which sitting.  @o.noise: landmark noise, 1 = as the simulator assumes.
 * @o.win: the window on the screen {x, y, w, h}.  @o.scale: multiply every duration.
 * @o.seats: postures by name, to override how far this person leans.
 * Return: {text, frames, seconds}: the lines of the file, not yet compressed.
 */
export function simulateRecording(o = {}) {
	const person = makePerson(o.person ?? 1), ctx = makeCtx(person, { captureW: 640, captureH: 480, screen: SCREEN13 }, o.seed ?? 1), k = o.noise ?? 1;
	Object.assign(ctx.sim.cfg, { sigmaCrop: 0.5 * k, sigmaSrc: 0.2 * k });
	const win = o.win || { x: 320, y: 140, w: 1280, h: 800 }, steps = plan({ scale: o.scale }), seats = { ...SEATS, ...o.seats }, sc = ctx.sim.cfg.screen;
	const lines = [], put = x => lines.push(JSON.stringify(x)), W = (fx, fy) => ({ x: win.x + fx * win.w, y: win.y + fy * win.h });
	for (let i = 0; i < 24; i++) frame(ctx, ctx.W / 2, ctx.H / 2, {});                 // the camera has been on for a moment
	const t0 = ctx.t, now = () => ctx.t - t0, react = 250 + 100 * ctx.rng.u();
	put(header({ t0: 1766000000000 + (o.seed ?? 1) * 1000, sim: true, screen: { w: ctx.W, h: ctx.H, pxCm: ctx.pxCm, cam: { x: ctx.W / 2, y: -sc.camAboveCm * sc.hPx / sc.hCm } }, win: { ox: win.x, oy: win.y, k: 1, w: win.w, h: win.h, source: 'server' }, cam: { w: 640, h: 480, fps: 30, capture: 'medium', delegate: 'sim' }, steps, note: `simulated person ${o.person ?? 1}, sitting ${o.seed ?? 1}, noise ${k}` }));
	let cur = -1, seat = {}, from = {}, goal = {}, tGoal = 0, eye = W(0.5, 0.5), off = { x: 0, y: 0 }, target = null, tgAt = 0, dotN = -1, frames = 0, cues = 0, prompts = 0, clickAt = 0, lineT = 0;
	// the text of the read step: lines of 28 px in a column of 720 px, 64 px under the top of the window
	const col = { x: win.x + (win.w - 720) / 2, y: win.y + 64, w: 720, lineH: 28, msLine: 2800 };
	for (;;) {
		const t = now(), s = at(steps, t); if (s.done) break;
		const kind = s.step.kind;
		if (s.i !== cur) { cur = s.i; dotN = -1; cues = 0; prompts = 0; lineT = t; put({ k: 'ev', t: Math.round(t), type: 'step', i: s.i, name: s.step.name }); from = { ...seat }; goal = seats[s.step.posture] || {}; tGoal = t; }
		seat = mix(from, goal, smooth((t - tGoal) / 2500));
		let headSeat = seat, truth;
		if (kind === 'head') { const el = s.tIn / (s.step.ms / 10000) / 1000; let i = 1; while (i < HEAD.length - 1 && HEAD[i][0] < el) i++; const u = smooth((el - HEAD[i - 1][0]) / (HEAD[i][0] - HEAD[i - 1][0])), a = HEAD[i - 1][1], b = HEAD[i][1]; headSeat = { ...seat, yaw: (seat.yaw || 0) + (a.yaw || 0) + ((b.yaw || 0) - (a.yaw || 0)) * u, pitch: (seat.pitch || 0) + (a.pitch || 0) + ((b.pitch || 0) - (a.pitch || 0)) * u }; }
		if (s.dot) {
			const p = W(s.dot.fx, s.dot.fy);
			if (s.dot.n !== dotN) { dotN = s.dot.n; target = p; tgAt = t; }
			if (t - tgAt >= react && (eye.tx !== p.x || eye.ty !== p.y)) { off = fixOffset(ctx, seat); eye = { x: p.x + off.x, y: p.y + off.y, tx: p.x, ty: p.y }; }
			truth = kind === 'type' && (t % 3000) > 2100 ? { x: p.x, y: win.y + win.h + 260 } : { x: eye.x + ctx.rng.g() * 6, y: eye.y + ctx.rng.g() * 6 };       // typing: now and then a look at the keyboard
			if (kind === 'type' && Math.floor(t / 200) !== Math.floor((t - 60) / 200)) put({ k: 'ev', t: Math.round(t), type: 'key', n: Math.floor(s.tIn / 200) });
		} else if (kind === 'read') {
			target = null; const n = Math.floor((t - lineT) / col.msLine), prog = ((t - lineT) % col.msLine) / col.msLine;
			truth = { x: col.x + prog * col.w + ctx.rng.g() * 8, y: col.y + (n + 0.5) * col.lineH + ctx.rng.g() * 5 };
			if (prompts < s.step.prompts.length && s.tIn >= s.step.prompts[prompts]) { prompts++; clickAt = t + 600 + 300 * ctx.rng.u(); put({ k: 'ev', t: Math.round(t), type: 'prompt', n: prompts }); }
			if (clickAt && t >= clickAt) { clickAt = 0; put({ k: 'ev', t: Math.round(t), type: 'click', x: +(truth.x + ctx.rng.g() * 6).toFixed(1), y: +(truth.y + ctx.rng.g() * 4).toFixed(1), word: [+truth.x.toFixed(1), +(col.y + (n + 0.5) * col.lineH).toFixed(1)], asked: true }); }
		} else { target = null; const p = W(0.5, 0.22); truth = { x: p.x + ctx.rng.g() * 40, y: p.y + ctx.rng.g() * 10 }; }
		if (cues < s.step.cues.length && s.tIn >= s.step.cues[cues]) { cues++; put({ k: 'ev', t: Math.round(t), type: 'cue', n: cues }); for (let i = 0; i < 3; i++) ctx.sim.blink(ctx.t + 350 + i * 300, 140); }
		ctx.frameMs = 1000 / (s.step.fast ? RATE.fast : RATE.slow);
		const rec = frame(ctx, truth.x, truth.y, headSeat);
		if (rec) { const line = encFrame(rec, t, s.i, target, t - tgAt); line.tr = [+truth.x.toFixed(1), +truth.y.toFixed(1)]; put(line); frames++; }
	}
	put({ k: 'end', t: Math.round(now()), frames });
	return { text: lines.join('\n') + '\n', frames, seconds: now() / 1000 };
}
