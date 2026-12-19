/**
 * gaze.test.js - eye tracking in the real page.
 *
 * Part 1 drives the whole pipeline with a synthetic face (test/lib/simeye.js) in place of the
 * camera: the simulated reader looks at the calibration dots, reads real lines of the real
 * document, glances away, blinks. The page is scrolled by the program, never by the test.
 * Part 2 runs the real camera path on a video of a still face: model loading under the page's
 * security policy, landmarks, frame rate and cost per frame.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from './harness.js';
import { simEyeSource, faceVideo } from './fixtures.js';

let server, browser, r;
const P = 'main p[data-mg]';
const state = () => r.ev(() => window.__margin.eyes.state);

/** Install the simulated reader. window.__sim.mode decides where it looks. */
async function installSim(page, noise = 0.0006) {
	await page.evaluate(`(() => { ${simEyeSource()}
		const eye = makeSimEye(11, { screenW: innerWidth, screenH: innerHeight, noise: ${noise} });
		const sim = window.__sim = { eye, mode: { type: 'calib' }, target: null, since: 0, stopped: 0, started: 0, trace: [] };
		const frameEl = document.getElementById('doc');
		sim.lookAt = now => {
			const m = sim.mode, top = frameEl.getBoundingClientRect().top, left = frameEl.getBoundingClientRect().left, w = frameEl.contentWindow;
			if (m.type === 'away') return null;
			if (m.type === 'calib') {                         // follow the calibration dot, reacting 250 ms late
				const d = document.querySelector('#calib .dot:not([hidden])');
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
		sim.source = { start: async () => { sim.started++; }, stop: () => { sim.stopped++; },
			read: now => { const p = sim.lookAt(now); if (!p) return null; return { lm: eye.frame(p.x + eye.gauss() * 6, p.y + eye.gauss() * 4, now), aspect: 4 / 3 }; } };
		sim.blinks = (n, gap = 300, ms = 140) => { const t = performance.now() + 120; for (let i = 0; i < n; i++) eye.blink(t + i * gap, ms); };
		window.__margin.eyes.useSource(() => sim.source);
		// record the page position on every frame
		const tick = () => { const w = frameEl.contentWindow; if (w) sim.trace.push({ t: performance.now(), y: w.scrollY, lineY: sim.mode.docY != null ? sim.mode.docY - w.scrollY : null, h: w.innerHeight }); requestAnimationFrame(tick); };
		tick();
	})()`);
}
const mode = m => r.ev(m => { const s = window.__sim; if (m.type === 'read') m.t0 = performance.now(); s.mode = m; }, m);
const trace = from => r.ev(from => window.__sim.trace.filter(p => p.t >= from), from);
const now = () => r.ev(() => performance.now());
const docY = (sel, i) => r.doc((sel, i) => { const e = document.querySelectorAll(sel)[i], b = e.getBoundingClientRect(); return { y: b.top + scrollY + b.height / 2, id: e.dataset.mg, h: b.height }; }, sel, i);

before(async () => {
	server = await startServer();
	browser = await startBrowser();
	r = await Reader.open(browser, server, path.join(FIXTURES, 'sample.html'));
	await r.ev(() => window.__margin.statusReady);
	await installSim(r.page);
});
after(async () => { await browser?.close(); await server?.stop(); });

test('turning Eyes on calibrates with nine dots and reports a measured accuracy', async () => {
	assert.equal(await state(), 'off');
	await r.page.click('#eyes');
	await r.page.waitForSelector('#calib #calib-go');
	assert.match(await r.ev(() => document.querySelector('#calib .msg').textContent), /Look at each dot/);
	const t0 = Date.now();
	await r.page.click('#calib-go');
	await r.page.waitForSelector('#calib-ok', { timeout: 60e3 });
	const secs = (Date.now() - t0) / 1000;
	const text = await r.ev(() => document.querySelector('#calib .msg').textContent);
	const m = /about ±(\d+) px up and down .* ±(\d+) px sideways/.exec(text);
	assert.ok(m, text);
	console.log(`  [sim eye] calibration took ${secs.toFixed(1)} s; the page reports ±${m[1]} px vertical, ±${m[2]} px horizontal`);
	assert.ok(secs > 12 && secs < 30, `nine dots in ${secs} s`);
	assert.ok(+m[1] < 60 && +m[2] < 80);
	await r.page.click('#calib-ok');
	assert.equal(await state(), 'on');
	assert.equal(await r.ev(() => document.getElementById('eyes').getAttribute('aria-pressed')), 'true');
	assert.equal(await r.ev(() => document.getElementById('eyes-cal').hidden), false);
});

test('the estimate lands on the passage the reader looks at, and a typed question is about that passage', async () => {
	await r.doc(() => window.scrollTo(0, 0));
	// the paragraph nearest to 40 % of the height
	const idx = await r.doc(sel => { const ps = [...document.querySelectorAll(sel)]; let best = 0, d = 1e9; ps.forEach((e, i) => { const b = e.getBoundingClientRect(), dd = Math.abs((b.top + b.bottom) / 2 - innerHeight * 0.4); if (dd < d) { d = dd; best = i; } }); return best; }, P);
	const tgt = await docY(P, idx);
	await mode({ type: 'text', x: 400, docY: tgt.y });
	await sleep(1500);
	const g = await r.ev(() => window.__margin.gaze);
	const want = await r.doc(y => y - scrollY, tgt.y);
	assert.ok(g && g.inDoc && Date.now() - g.t < 1000, 'a fresh estimate exists');
	assert.ok(Math.abs(g.y - want) < 45, `estimate ${g.y.toFixed(0)} px, the reader looks at ${want.toFixed(0)} px`);
	const f = await r.ev(() => { const f = window.__margin.view.pickFocus(window.__margin.gaze); return { id: f.block.id, source: f.source, also: f.alternatives.map(b => b.id) }; });
	assert.equal(f.source, 'gaze');
	assert.ok(f.id === tgt.id || f.also.includes(tgt.id), 'the passage is the first guess or among the alternatives');
	// the passage in focus holds still: looking 8 px inside the passage, next to its upper edge, for 4 s
	const edge = await r.doc((sel, i) => { const e = document.querySelectorAll(sel)[i].getBoundingClientRect(); return e.top + scrollY + 8; }, P, idx);
	await mode({ type: 'text', x: 400, docY: edge });
	await sleep(800);
	let changes = 0, last = null; const seen = new Set();
	for (let i = 0; i < 40; i++) { const id = await r.ev(() => window.__margin.view.pickFocus(window.__margin.gaze)?.block.id); if (last !== null && id !== last) changes++; last = id; seen.add(id); await sleep(100); }
	console.log(`  [sim eye] 4 s of looking 8 px inside a passage: the passage in focus changed ${changes} time(s) among ${seen.size} passage(s)`);
	assert.ok(changes <= 2, `the focus changed ${changes} times in 4 s`);
	await mode({ type: 'text', x: 400, docY: tgt.y });
	await sleep(900);
	const f2 = await r.ev(() => window.__margin.view.pickFocus(window.__margin.gaze).block.id);
	// type a question: the eyes go to the ask box while typing
	await r.page.keyboard.press('/');
	const bar = await r.ev(() => { const b = document.getElementById('ask-input').getBoundingClientRect(); return { x: b.left + 80, y: b.top + 10 }; });
	await mode({ type: 'point', x: bar.x, y: bar.y });
	const turns0 = server.mockLog().filter(l => l.turn).length;
	await r.page.keyboard.type('why is that', { delay: 40 });
	const done = await r.turnsDone();
	await r.page.keyboard.press('Enter');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 10e3 }, done);
	const turn = server.mockLog().filter(l => l.turn).slice(turns0).pop().turn;
	const focusLine = /<focus[^>]*>\s*\n?\[(\w+)\]/.exec(turn);
	assert.ok(focusLine, turn.slice(0, 400));
	await r.ev(() => document.getElementById('ask-input').blur());          // before the check: a failure here must not leave the box focused for the next tests
	assert.ok(focusLine[1] === tgt.id || focusLine[1] === f2, `the question was about ${focusLine[1]}, the reader looked at ${tgt.id} (in focus just before: ${f2})`);
});

test('reading down the page scrolls it smoothly, with no hand on the mouse', async () => {
	await r.doc(() => window.scrollTo(0, 0));
	await sleep(1700);                                        // the scroll above counts as manual: wait out the pause
	const startY = await r.doc(() => scrollY + innerHeight * 0.35);
	const t0 = await now();
	await mode({ type: 'read', startY, lineH: 28, msPerLine: 700 });                // a fast reader: 40 px/s
	await sleep(16e3);
	const tr = await trace(t0);
	const moved = tr.at(-1).y - tr[0].y;
	let back = 0, maxStep = 0, maxGapMs = 0;
	for (let i = 1; i < tr.length; i++) { const d = tr[i].y - tr[i - 1].y; if (d < 0) back++; const dt = tr[i].t - tr[i - 1].t; maxGapMs = Math.max(maxGapMs, dt); if (dt < 40) maxStep = Math.max(maxStep, d); }
	const late = tr.filter(p => p.t > t0 + 6000 && p.lineY != null).map(p => p.lineY / p.h);
	const lo = Math.min(...late), hi = Math.max(...late);
	const speed = (tr.at(-1).y - tr.find(p => p.t > t0 + 8000).y) / 8;
	console.log(`  [sim eye] 16 s of reading at 40 px/s: page moved ${moved} px by itself; steady speed ${speed.toFixed(0)} px/s; backward steps ${back}; largest step in one frame ${maxStep} px; line being read stayed between ${(100 * lo).toFixed(0)} % and ${(100 * hi).toFixed(0)} % of the height`);
	assert.ok(moved > 300, `moved ${moved} px`);
	assert.equal(back, 0, 'the page never moved backwards');
	assert.ok(maxStep <= 6, `largest step in one frame ${maxStep} px`);
	assert.ok(lo > 0.15 && hi < 0.8, `line between ${lo.toFixed(2)} and ${hi.toFixed(2)}`);
	assert.ok(Math.abs(speed - 40) < 14, `steady speed ${speed.toFixed(1)} px/s`);
});

test('a look held on one place stops the page; the mouse wheel always wins', async () => {
	const y = await r.doc(() => scrollY + innerHeight * 0.42);
	await mode({ type: 'text', x: 400, docY: y });
	// The reader was reading until now. The page may glide on for a few seconds (README 6.4), then it must rest.
	const y0 = await r.doc(() => scrollY), ys = [];
	for (let i = 0; i < 34; i++) { await sleep(500); ys.push(await r.doc(() => scrollY)); }          // 17 s
	const b = ys[ys.length - 1];
	let restAt = 0; for (let i = ys.length - 1; i >= 0 && Math.abs(ys[i] - b) <= 1; i--) restAt = i * 0.5;
	console.log(`  [sim eye] the reader stops and looks at one line: the page drifts ${b - y0} px more and is at rest after ${restAt.toFixed(1)} s`);
	assert.ok(Math.abs(b - y0) <= 200, `drift ${b - y0} px after the reader stopped`);          // the limit for a fast reader (2 lines a second), as in test/unit/gaze.test.js
	assert.ok(restAt <= 14, `at rest after ${restAt} s`);
	assert.ok(Math.abs(ys[ys.length - 1] - ys[ys.length - 7]) <= 1, `page moved ${ys[ys.length - 1] - ys[ys.length - 7]} px in the last 3 s of a 17 s look`);
	// read again, then turn the wheel up
	const start = await r.doc(() => scrollY + innerHeight * 0.5);
	await mode({ type: 'read', startY: start, lineH: 28, msPerLine: 500 });
	await sleep(5000);
	const box = await r.ev(() => { const b = document.getElementById('doc').getBoundingClientRect(); return { x: b.left + 400, y: b.top + 300 }; });
	await r.page.mouse.move(box.x, box.y);
	const before = await r.doc(() => scrollY);
	assert.ok(before > b + 20, 'it was scrolling');
	await r.page.mouse.wheel({ deltaY: -240 });
	await sleep(250);
	const t1 = await now(), y1 = await r.doc(() => scrollY);
	assert.ok(y1 < before - 100, `the wheel moved the page up (${before} -> ${y1})`);
	await sleep(1000);
	const quiet = await trace(t1);
	assert.ok(quiet.every(p => Math.abs(p.y - y1) <= 2), 'no automatic scrolling for a second after the wheel');
});

test('three quick blinks pause everything; three more resume; ordinary blinks do nothing', async () => {
	await mode({ type: 'read', startY: await r.doc(() => scrollY + innerHeight * 0.5), lineH: 28, msPerLine: 500 });
	await sleep(2500);
	await r.ev(() => window.__sim.blinks(1)); await sleep(1500);
	await r.ev(() => window.__sim.blinks(2)); await sleep(1800);
	assert.equal(await state(), 'on', 'one blink, then two: still on');
	await r.ev(() => window.__sim.blinks(3));
	await r.page.waitForFunction(() => window.__margin.eyes.state === 'paused', { timeout: 4000 });
	assert.match(await r.ev(() => document.getElementById('toast').textContent), /paused\. Blink three times quickly to resume/);
	assert.equal(await r.ev(() => document.getElementById('eyes').textContent), 'Eyes: paused');
	assert.equal(await r.ev(() => window.__margin.gaze), null);
	await sleep(600);
	const y0 = await r.doc(() => scrollY); await sleep(2500);
	assert.equal(await r.doc(() => scrollY), y0, 'paused: the page stays put although the reader reads on');
	assert.equal(await r.ev(() => window.__sim.stopped), 0, 'the camera stays on, to see the next gesture');
	await r.ev(() => window.__sim.blinks(3));
	await r.page.waitForFunction(() => window.__margin.eyes.state === 'on', { timeout: 4000 });
	await mode({ type: 'read', startY: await r.doc(() => scrollY + innerHeight * 0.6), lineH: 28, msPerLine: 500 });
	await sleep(4500);
	assert.ok(await r.doc(() => scrollY) > y0 + 20, 'resumed: it scrolls again');
});

test('when the face leaves the picture the page stops; the Eyes button releases the camera', async () => {
	await mode({ type: 'away' });
	await sleep(1500);
	const y0 = await r.doc(() => scrollY); await sleep(1500);
	assert.equal(await r.doc(() => scrollY), y0);
	assert.equal(await r.ev(() => window.__margin.gaze && Date.now() - window.__margin.gaze.t < 1000), false, 'no fresh estimate without a face');
	await r.page.click('#eyes');
	assert.equal(await state(), 'off');
	assert.equal(await r.ev(() => window.__sim.stopped), 1);
	assert.equal(await r.ev(() => document.getElementById('eyes').getAttribute('aria-pressed')), 'false');
	assert.deepEqual(r.errors, []);
});

test('the calibration is kept: the next start needs no dots', async () => {
	await mode({ type: 'point', x: 640, y: 400 });
	await r.page.click('#eyes');
	await r.page.waitForFunction(() => window.__margin.eyes.state === 'on', { timeout: 5000 });
	assert.equal(await r.ev(() => !!document.getElementById('calib')), false);
	assert.match(await r.ev(() => document.getElementById('toast').textContent), /Eye tracking on \(about ±\d+ px\)/);
	await r.page.click('#eyes');
});

// The camera path is run twice: with graphics hardware, as in a normal browser window, and with the
// software renderer a headless browser defaults to. Timing is asserted only for the first.
for (const cfg of [{ name: 'graphics hardware', args: ['--use-angle=gl-egl', '--enable-gpu', '--ignore-gpu-blocklist'], path: 'GPU', timed: true }, { name: 'software renderer', args: [], path: 'CPU' }]) {
	test(`real camera path (${cfg.name}): the model loads under the page security policy and reads a face`, { skip: !faceVideo() && 'no test/.cache/portrait.jpg' }, async () => {
		const b2 = await startBrowser({ video: faceVideo(), args: cfg.args });
		try {
			const r2 = await Reader.open(b2, server, path.join(FIXTURES, 'sample.html'));
			await r2.ev(() => window.__margin.statusReady);
			const t0 = Date.now();
			await r2.page.click('#eyes');
			await r2.page.waitForFunction(() => window.__margin.eyes.G.stats.faces >= 5 || window.__margin.eyes.state === 'off', { timeout: 60e3 });
			assert.equal(await r2.ev(() => window.__margin.eyes.state), 'on', await r2.ev(() => document.getElementById('toast').textContent));
			const loadMs = Date.now() - t0;
			await r2.page.keyboard.press('Escape');                      // dismiss the calibration screen
			const s0 = await r2.ev(() => ({ ...window.__margin.eyes.G.stats, t: performance.now() }));
			await sleep(5000);
			const s1 = await r2.ev(() => { const G = window.__margin.eyes.G; return { ...G.stats, t: performance.now(), ms: G.source.ms, size: G.source.size, delegate: G.source.delegate, f: G.last?.f, ear: G.last?.ear }; });
			const fps = (s1.frames - s0.frames) / ((s1.t - s0.t) / 1000);
			console.log(`  [camera, ${cfg.name}] ready after ${loadMs} ms; camera ${s1.size.join('x')}; ${fps.toFixed(1)} frames/s processed; ${s1.ms.toFixed(1)} ms per frame on the ${s1.delegate} path`);
			assert.equal(s1.delegate, cfg.path);
			assert.ok(s1.faces - s0.faces >= (s1.frames - s0.frames) * 0.9, 'a face in nearly every frame');
			assert.ok(fps > 6 && fps < 13, `${fps} frames a second`);
			if (cfg.timed) assert.ok(s1.ms < 45, `${s1.ms} ms per frame`);
			assert.ok(s1.f.length === 10 && s1.f.every(Number.isFinite), 'features are finite');
			assert.ok(s1.ear > 0.1 && s1.ear < 0.6, `eye opening ${s1.ear}`);
			assert.equal(s1.triples, 0, 'a still face does not blink');
			assert.deepEqual(r2.errors, [], 'no errors, and nothing refused by the security policy');
			if (cfg.timed) {                                             // calibrating on a face that does not move: the result is reported as poor, not as good
				await r2.page.click('#eyes-cal');
				await r2.page.click('#calib-go');
				await r2.page.waitForFunction(() => { const m = document.querySelector('#calib .msg'); return m && !m.hidden && /Calibrated|did not work/.test(m.textContent); }, { timeout: 60e3 });
				const msg = await r2.ev(() => document.querySelector('#calib .msg').textContent);
				console.log(`  [camera] a face that does not move, calibration says: ${msg.slice(0, 96)}`);
				assert.match(msg, /Calibrated, but roughly|did not work/);
				await r2.page.keyboard.press('Escape');
			}
			await r2.page.click('#eyes');
			assert.equal(await r2.ev(() => window.__margin.eyes.G.source), null, 'camera released');
		} finally { await b2.close(); }
	});
}
