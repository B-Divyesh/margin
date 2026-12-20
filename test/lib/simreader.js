/**
 * simreader.js - a simulated reader for the browser tests: installs the physical simulator
 * (sim3d.js) in the page as the camera, and a geometry provider that says where the window is.
 *
 * The reader does what a person would: follows the calibration dot, moves the head when the
 * calibration asks, looks at a point, a place in the text or line after line, leans, blinks.
 *   window.__sim.mode = {type: 'calib' | 'point' | 'text' | 'read' | 'away', ...}
 *   window.__sim.sit({dist, dx, dy, yaw, pitch, roll}, ms)     change posture
 *   window.__sim.blinks(n)                                      blink n times
 *   window.__sim.win = {x, y}                                   where the window is on the screen
 *   window.__sim.noise(k)                                       landmark noise, 1 = as the simulator assumes
 *   window.__sim.distort = {g, off} | null                      the eyes point at pane middle + g (y - middle) + off: what a stale calibration looks like
 *
 * While a test is recorded (#gaze-rec) the reader in mode 'calib' follows it: takes the posture
 * asked for, follows the dot, turns the head, reads the text word by word (window.__sim.word is
 * the index of the word being read), looks at the box while typing, blinks three times on a cue.
 */
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname);
/** Source text of the physical simulator, to be evaluated inside the page. */
export const sim3dSource = () => fs.readFileSync(path.join(HERE, 'sim3d.js'), 'utf8').replace(/^export /gm, '');
// The simulated desk: a 1920x1080 screen of 29.4 x 16.5 cm; the browser window is a tile somewhere on it.
export const SCREEN = { w: 1920, h: 1080, mmW: 294, mmH: 165 };

/**
 * Install the simulated reader. window.__sim.mode decides where it looks, window.__sim.sit() how it sits.
 * @o.person: which simulated person.  @o.win: where the window's top-left corner is on the screen.
 */
export async function installSim(page, o = {}) {
	await page.evaluate(`(() => { ${sim3dSource()}
		const SCR = { wCm: ${SCREEN.mmW / 10}, hCm: ${SCREEN.mmH / 10}, wPx: ${SCREEN.w}, hPx: ${SCREEN.h}, camAboveCm: 0.8 };
		const body = makeSim(makePerson(${o.person || 5}), { screen: SCR, captureW: 640, captureH: 480, noiseSeed: 3 }), rng = makeRng(99);
		const sim = window.__sim = { body, mode: { type: 'calib' }, win: ${JSON.stringify(o.win || { x: 600, y: 240 })}, target: null, since: 0, stopped: 0, started: 0, trace: [], frames: 0,
			seat: { dist: 60, dx: 0, dy: 0, yaw: 0, pitch: 0, roll: 0 }, base: { dist: 60, dx: 0, dy: 0, yaw: 0, pitch: 0, roll: 0 }, from: null, goal: null, tGoal: 0, durGoal: 1, prompt: '', tPrompt: 0, acted: '' };
		const frameEl = document.getElementById('doc'), KEYS = ['dist', 'dx', 'dy', 'yaw', 'pitch', 'roll'];
		const MOVES = { in: { dist: -11 }, back: { dist: 13 }, left: { dx: -6 }, right: { dx: 6 }, turnL: { yaw: -10 }, turnR: { yaw: 10 }, up: { pitch: -9 }, down: { pitch: 9 } };
		/** sit() - change posture over @ms, e.g. sit({dist: 75}) leans back. */
		sim.sit = (seat, ms = 1200) => { sim.base = { dist: 60, dx: 0, dy: 0, yaw: 0, pitch: 0, roll: 0, ...seat }; sim.from = { ...sim.seat }; sim.goal = { ...sim.base }; sim.tGoal = performance.now(); sim.durGoal = ms; };
		/** noise() - scale the landmark noise; 1 is the level the simulator assumes. */
		sim.noise = k => { body.cfg.sigmaCrop = 0.5 * k; body.cfg.sigmaSrc = 0.2 * k; };
		sim.posture = now => {
			// during calibration: do what the prompt asks, 400 ms after it appears, at 13 cm/s and 14 degrees/s at most
			const top = (!!document.querySelector('#calib[data-phase="move"] .top') && /a little in every direction/.test(document.querySelector('#calib .top').textContent)) || /turn your head/.test(document.querySelector('#gaze-rec .say')?.textContent || '');
			const pr = top ? 'free' + Math.floor(now / 750) % 8 : (document.querySelector('#calib[data-phase="move"] .prompt')?.dataset.move || '');
			if (pr !== sim.prompt) { sim.prompt = pr; sim.tPrompt = now; }
			if (sim.prompt !== sim.acted && now - sim.tPrompt >= (top ? 0 : 400)) {
				sim.acted = sim.prompt; sim.from = { ...sim.seat }; sim.goal = { ...sim.base };
				const mv = top ? Object.values(MOVES)[+pr.slice(4)] : MOVES[pr]; if (mv) for (const k in mv) sim.goal[k] += mv[k] * (top ? 0.6 : 0.95);
				sim.durGoal = Math.max(400, ...KEYS.map(k => Math.abs(sim.goal[k] - sim.from[k]) / (k[0] === 'd' ? 13 : 14) * 1000)); sim.tGoal = now;
			}
			if (sim.goal) { const u = Math.max(0, Math.min(1, (now - sim.tGoal) / sim.durGoal)), e = 0.5 - 0.5 * Math.cos(Math.PI * u); for (const k of KEYS) sim.seat[k] = sim.from[k] + (sim.goal[k] - sim.from[k]) * e; if (u >= 1) sim.goal = null; }
			return sim.seat;
		};
		sim.lookAt = now => {
			const m = sim.mode, top = frameEl.getBoundingClientRect().top, left = frameEl.getBoundingClientRect().left, w = frameEl.contentWindow;
			if (m.type === 'away') return null;
			if (m.type === 'calib') {                         // follow the calibration dot, reacting 250 ms late
				const rec = document.getElementById('gaze-rec');
				if (rec) {                                    // a test is being recorded: do what it asks
					const say = rec.querySelector('.say')?.textContent || '', want = /Lean in/.test(say) ? 'near' : /Lean back/.test(say) ? 'far' : /usually|at ease/.test(say) ? 'normal' : sim.recSeat;
					if (want !== sim.recSeat) { sim.recSeat = want; sim.sit(want === 'near' ? { dist: 49 } : want === 'far' ? { dist: 73 } : {}, 2000); }
					const text = rec.querySelector('.text:not([hidden])'), inp = rec.querySelector('.type:not([hidden]) input');
					if (text) { const sp = text.querySelectorAll('span'); if (sim.readT0 == null) sim.readT0 = now; sim.word = Math.min(sp.length - 1, Math.floor((now - sim.readT0) / 230)); const b = sp[sim.word].getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; }
					if (inp) { const b = inp.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; }
					const cue = !!rec.querySelector('.dot.cue'); if (cue && !sim.cued) sim.blinks(3); sim.cued = cue;
				}
				const d = document.querySelector('#calib .dot:not([hidden]), #gaze-rec .dot:not([hidden])');
				const p = d ? { x: parseFloat(d.style.left), y: parseFloat(d.style.top) } : { x: innerWidth / 2, y: innerHeight / 2 };
				if (!sim.target || sim.target.x !== p.x || sim.target.y !== p.y) { sim.prev = sim.cur || p; sim.target = p; sim.since = now; }
				sim.cur = now - sim.since > 250 ? sim.target : sim.prev;
				return sim.cur;
			}
			if (m.type === 'point') return { x: m.x, y: m.y };
			if (m.type === 'text') return { x: left + m.x, y: top + m.docY - w.scrollY };                  // a place in the text: it moves when the page scrolls
			if (m.type === 'read') {                                                                      // read on, line after line
				const n = Math.floor((now - m.t0) / m.msPerLine), prog = ((now - m.t0) % m.msPerLine) / m.msPerLine;
				m.docY = m.startY + n * m.lineH;
				return { x: left + 300 + prog * 600, y: top + m.docY - w.scrollY };
			}
		};
		sim.source = { start: async () => { sim.started++; }, stop: () => { sim.stopped++; }, size: [640, 480], aspect: 4 / 3, sim: true, capture: 'medium', delegate: 'sim',
			detail: async on => { sim.detailed = !!on; },
			read: now => {
				let p = sim.lookAt(now); const seat = sim.posture(now); if (!p) return null;
				if (sim.distort) { const b = frameEl.getBoundingClientRect(), mid = b.top + b.height / 2; p = { x: p.x, y: mid + sim.distort.g * (p.y - mid) + (sim.distort.off || 0) }; }
				const fr = body.frame(sim.win.x + p.x + rng.g() * 6, sim.win.y + p.y + rng.g() * 4, seat, now); sim.frames++;
				return fr ? { lm: fr.lm, aspect: fr.aspect, size: [640, 480], t: now, matrix: sim.detailed ? fr.matrix : null } : null;
			} };
		sim.blinks = (n, gap = 300, ms = 140) => { const t = performance.now() + 120; for (let i = 0; i < n; i++) body.blink(t + i * gap, ms); };
		window.__margin.eyes.useSource(() => sim.source);
		window.__margin.eyes.useGeometry(async () => ({ x: sim.win.x, y: sim.win.y, w: innerWidth, h: innerHeight, screen: ${JSON.stringify(SCREEN)} }));
		// record the page position on every frame
		const tick = () => { const w = frameEl.contentWindow; if (w) sim.trace.push({ t: performance.now(), y: w.scrollY, lineY: sim.mode.docY != null ? sim.mode.docY - w.scrollY : null, h: w.innerHeight }); requestAnimationFrame(tick); };
		tick();
	})()`);
}
