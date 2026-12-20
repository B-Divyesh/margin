#!/usr/bin/env node
/**
 * gaze-sim.mjs - the eye-tracking figures of README section 6, from the physical simulator.
 *
 *   node scripts/gaze-sim.mjs [people]          default 16 simulated people; about one minute
 *   node scripts/gaze-sim.mjs frame             one frame worked through the model, term by term
 *
 * Everything printed here is SIMULATION: a geometric head and two eyeballs in front of a screen
 * (test/lib/sim3d.js), with landmark noise at an ASSUMED level (0.5 px of the face model's 256 px
 * crop plus 0.2 px of the camera picture, a slow drift of 0.3 of that). No camera is used.
 * A real webcam will differ; the reader's own recording decides (README 6.8).
 */
import { makePerson, sitting, testStream, SCENARIOS, GROUPS, score, newAcc, med, pct, calibrate, useSession, camPrior, makeCtx, frame, fanFor, SCREEN } from '../test/lib/gazesim.js';
import { SCREEN13 } from '../test/lib/sim3d.js';
import { Today } from '../test/lib/oldmodel.js';
import { Gaze, LEARN } from '../web/gaze/learn.js';
import { ScrollController } from '../web/gaze/core.js';
import { Fan, head as headOf } from '../web/gaze/fan.js';

if (process.argv[2] === 'frame') {
	// One frame through the model: simulated person 1 calibrates, leans back to 75 cm and looks at screen pixel (1400, 300).
	const sim = { captureW: 640, captureH: 480, screen: SCREEN13 }, pr = makePerson(1), r = sitting(pr, sim, 1, {}), m = r.gaze.fan.m;
	const ctx = makeCtx(pr, sim, 3); let rec = null; for (let i = 0; i < 8; i++) rec = frame(ctx, 1400, 300, { dist: 75 }) || rec;
	const e = rec.e, q = Fan.raw(e), Z = m.iodRef / q.iodc, b = [1, ...q.a.map((v, j) => (v - m.mean[j]) / m.std[j])], f = (v, d = 4) => v.toFixed(d);
	const wx = m.w.slice(0, 6), wy = m.w.slice(6, 12), gx = wx.reduce((a, w, j) => a + w * b[j], 0), gy = wy.reduce((a, w, j) => a + w * b[j], 0), est = Fan.apply(m, e);
	console.log('SIMULATION. One frame: person 1, 75 cm from the screen, looking at screen pixel (1400, 300).');
	console.log(`features   h ${f(e.h)}  v ${f(e.v)}  ear ${f(e.ear)}  yaw ${f(e.yaw)}  pitch ${f(e.pitch)}  roll ${f(e.roll)} rad  iod ${f(e.iod)} image heights`);
	console.log(`distance   iodc = ${f(e.iod)} / cos(atan(1.571 x ${f(e.yaw)})) = ${f(q.iodc)};  Z = iodRef / iodc = ${f(m.iodRef)} / ${f(q.iodc)} = ${f(Z, 3)}   (true: 75 / 60 = 1.25)`);
	console.log(`b          [1, ${b.slice(1).map(v => f(v, 2)).join(', ')}]   (each feature minus its calibration mean, over its spread)`);
	console.log(`wx         [${wx.map(v => f(v, 1)).join(', ')}]`);
	console.log(`wy         [${wy.map(v => f(v, 1)).join(', ')}]`);
	console.log(`wx . b     ${wx.map((w, j) => `${f(w, 1)} x ${f(b[j], 2)}`).join(' + ')} = ${f(gx, 1)}`);
	console.log(`wy . b     ${f(gy, 1)}`);
	console.log(`x          cx + Z (cos(roll) wx.b + sin(roll) wy.b) = ${f(m.w[12], 1)} + ${f(Z, 3)} x (${f(Math.cos(e.roll), 4)} x ${f(gx, 1)} + ${f(Math.sin(e.roll), 4)} x ${f(gy, 1)}) = ${f(est.x, 0)}`);
	console.log(`y          cy + Z (-sin(roll) wx.b + cos(roll) wy.b) = ${f(m.w[13], 1)} + ${f(Z, 3)} x (${f(-Math.sin(e.roll), 4)} x ${f(gx, 1)} + ${f(Math.cos(e.roll), 4)} x ${f(gy, 1)}) = ${f(est.y, 0)}`);
	console.log(`estimate   (${f(est.x, 0)}, ${f(est.y, 0)}); the reader looks at (1400, 300): off by ${f(est.x - 1400, 0)} px sideways, ${f(est.y - 300, 0)} px vertically`);
	const hd = headOf(e); console.log(`posture    turn ${f(hd.turn, 1)} degrees, nod measure ${f(hd.nod, 1)} degrees; seen in calibration: turn ${r.gaze.env.turn.map(v => f(v, 1)).join(' to ')}, nod ${r.gaze.env.nod.map(v => f(v, 1)).join(' to ')}, ln Z ${r.gaze.env.z.map(v => f(v, 2)).join(' to ')}`);
	console.log(`fit        ${r.gaze.samples.length} frames in ${new Set(r.gaze.samples.map(s2 => r.gaze.fan.groupKey(s2))).size} groups, 14 coefficients; one 14 x 14 system of ${14 * 14} numbers`);
	const time = (fn, n = 20) => { const t0 = performance.now(); for (let i = 0; i < n; i++) fn(); return (performance.now() - t0) / n; };
	console.log(`cost       one estimate ${(time(() => r.gaze.estimate(rec), 2000) * 1000).toFixed(0)} microseconds; one fit ${f(time(() => r.gaze.fit({ loo: false })), 1)} ms; the fit with its leave-one-out error ${f(time(() => r.gaze.fit(), 5), 0)} ms (Node, one core)`);
	process.exit(0);
}
const NP = +process.argv[2] || 16, people = Array.from({ length: NP }, (_, i) => i + 1);
const cfg = (w, h, screen = SCREEN13) => ({ captureW: w, captureH: h, screen });
const SIM = cfg(640, 480), OPT = { cam: camPrior(SCREEN13), screen: { w: SCREEN13.wPx, h: SCREEN13.hPx } };
const copy = g => Gaze.from(JSON.parse(JSON.stringify(g.toJSON())), OPT);
const both = (a, k) => Math.hypot(med(a[k + 'x']), med(a[k + 'y']));
const cell = (a, k) => `${med(a[k + 'x']).toFixed(0)}/${med(a[k + 'y']).toFixed(0)}`.padStart(10);
const SHORT = { 'same pose': 'same', 'side 8 cm': 'side 8', 'up/down 5 cm': 'up/dn 5', 'slouch 10 min': 'slouch' };
const head = () => 'posture'.padEnd(38) + GROUPS.map(g => (SHORT[g] || g).padStart(10)).join('');
/** Score estimators made by @make(person number) on every posture; @sim: simulator options. */
function table(make, sim = SIM, n = 40) {
	const acc = Object.fromEntries(GROUPS.map(g => [g, newAcc()])), extra = [];
	for (const s of people) { const pr = makePerson(s), r = make(s, pr); if (!r) continue; extra.push(r); SCENARIOS.forEach((sc, i) => score(r.est, testStream(pr, sim, sc, 100 + i, n).frames, acc[sc.group])); }
	return { acc, extra };
}
const rows = (name, t) => { console.log(`${(name + ', one frame').padEnd(38)}${GROUPS.map(g => cell(t.acc[g], 'e')).join('')}`); console.log(`${(name + ', look of 1 s').padEnd(38)}${GROUPS.map(g => cell(t.acc[g], 'f')).join('')}`); };
const pxDeg = 60 * Math.tan(Math.PI / 180) * SCREEN13.wPx / SCREEN13.wCm;

console.log(`SIMULATION; noise level assumed. ${NP} simulated people. Median error, pixels sideways/vertical.`);
console.log(`Screen ${SCREEN13.wPx}x${SCREEN13.hPx} px on ${SCREEN13.wCm} x ${SCREEN13.hCm} cm (13.3 inch), camera 0.8 cm above it; at 60 cm one degree is ${pxDeg.toFixed(0)} px.\n`);

// ------------------------------------------------------------------ 1. the port against the research programs
{
	console.log('1. Check of the port: 320x240 picture, 34.5 x 19.4 cm screen, nine dots + 16 s of head movement, 16 people');
	const ref = { 'e': '127/112', 'f': '69/71' };
	const acc = newAcc(), a45 = newAcc(), a85 = newAcc(), simR = cfg(320, 240, SCREEN);
	for (let s = 1; s <= 16; s++) { const pr = makePerson(s), fan = fanFor(SCREEN); if (!fan.fit(calibrate(pr, simR, 'a+d2', 1).samples, { loo: false })) continue; [[0, acc], [1, a45], [4, a85]].forEach(([i, a]) => score(fan, testStream(pr, simR, SCENARIOS[i], 100 + i, 40).frames, a)); }
	console.log(`   same posture: one frame ${cell(acc, 'e').trim()} (research program: ${ref.e}), look of 1 s ${cell(acc, 'f').trim()} (${ref.f})`);
	console.log(`   45 cm: look ${cell(a45, 'f').trim()} (51/67)    85 cm: look ${cell(a85, 'f').trim()} (125/124)\n`);
}

// ------------------------------------------------------------------ 2. old model, new model, every posture
const full = table(s => { const r = sitting(makePerson(s), SIM, 1, {}); return r.result.ok ? { est: r.gaze, r } : null; });
{
	console.log('2. After calibration, the reader changes posture (640x480 picture)');
	console.log(head());
	rows('old model, nine dots', table((s, pr) => { const t = new Today(); return t.fit(calibrate(pr, SIM, 'a', 1).samples) ? { est: t } : null; }));
	rows('new model, three steps', full);
	const skip = table(s => { const r = sitting(makePerson(s), SIM, 1, { skip: true }); return r.result.ok ? { est: r.gaze, r } : null; });
	rows('  head movement skipped', skip);
	const timid = table(s => { const r = sitting(makePerson(s), SIM, 1, { amp: 0.5 }); return r.result.ok ? { est: r.gaze, r } : null; });
	rows('  head moved half as far', timid);
	const conf = t => GROUPS.map(g => med(t.acc[g].conf).toFixed(2).padStart(10)).join('');
	console.log(`${'confidence, three steps'.padEnd(38)}${conf(full)}`); console.log(`${'confidence, movement skipped'.padEnd(38)}${conf(skip)}`); console.log(`${'confidence, moved half as far'.padEnd(38)}${conf(timid)}`);
	const f95 = GROUPS.map(g => `${pct(full.acc[g].fx, 0.95).toFixed(0)}/${pct(full.acc[g].fy, 0.95).toFixed(0)}`.padStart(10)).join('');
	console.log(`${'new model, look, 95 % under'.padEnd(38)}${f95}`);
	const same = full.acc['same pose'];
	console.log(`   in degrees at 60 cm, same posture: one frame ${(med(same.ex) / pxDeg).toFixed(1)} / ${(med(same.ey) / pxDeg).toFixed(1)}, look of 1 s ${(med(same.fx) / pxDeg).toFixed(1)} / ${(med(same.fy) / pxDeg).toFixed(1)}`);
	const rs = full.extra.map(e => e.r), val = rs.map(r => r.result.val);
	console.log('\n3. The calibration itself');
	console.log(`   duration ${med(rs.map(r => r.seconds)).toFixed(1)} s (${Math.min(...rs.map(r => r.seconds)).toFixed(1)} to ${Math.max(...rs.map(r => r.seconds)).toFixed(1)}); skipped: ${med(skip.extra.map(e => e.r.seconds)).toFixed(1)} s; moving half as far: ${med(timid.extra.map(e => e.r.seconds)).toFixed(1)} s`);
	console.log(`   frames kept: ${med(rs.map(r => r.result.frames.dots))} on nine dots, ${med(rs.map(r => r.result.frames.move))} while the head moves, ${med(rs.map(r => r.result.frames.check))} on four check dots`);
	console.log(`   error shown to the reader (check dots): ±${med(val.map(v => v.x)).toFixed(0)} px sideways, ±${med(val.map(v => v.y)).toFixed(0)} px vertical; measured afterwards on 40 looks: ±${med(same.ex).toFixed(0)} / ±${med(same.ey).toFixed(0)}`);
	console.log(`   coverage bars full at the end: ${rs.filter(r => Object.values(r.ses.bars).every(b => b >= 0.999)).length} of ${rs.length} people; moving half as far: ${timid.extra.filter(e => Object.values(e.r.ses.bars).every(b => b >= 0.999)).length} of ${timid.extra.length}`);
}

// ------------------------------------------------------------------ 4. one dot or two for the head movement
{
	console.log('\n4. Head movement on one dot or on two (320x240 picture, 34.5 x 19.4 cm screen; look of 1 s)');
	const simR = cfg(320, 240, SCREEN), g5 = ['same pose', '45 cm', '85 cm', 'turn 10°', 'nod 10°'];
	console.log('procedure'.padEnd(46) + g5.map(g => g.padStart(10)).join(''));
	for (const [proc, label] of [['a+d2', 'one dot at the centre, 16 s'], ['a+2x8', 'two dots, 8 s each'], ['a+2x16', 'two dots, 16 s each (32 s)'], ['a+d2 no tilt', 'one dot, no tilting, 13.6 s']]) {
		const t = table((s, pr) => { const fan = fanFor(SCREEN); return fan.fit(calibrate(pr, simR, proc, 1).samples, { loo: false }) ? { est: fan } : null; }, simR);
		console.log(label.padEnd(46) + g5.map(g => cell(t.acc[g], 'f').padStart(10)).join(''));
	}
}

// ------------------------------------------------------------------ 5. camera picture size
{
	console.log('\n5. Camera picture size (new model, three steps; look of 1 s / one frame, both axes together)');
	for (const [name, w, h] of [['low, 320x240', 320, 240], ['medium, 640x480', 640, 480], ['high, 1280x720', 1280, 720]]) {
		const sim = cfg(w, h), t = table(s => { const r = sitting(makePerson(s), sim, 1, {}); return r.result.ok ? { est: r.gaze } : null; }, sim, 30);
		console.log(`   ${name.padEnd(18)} same posture ${both(t.acc['same pose'], 'f').toFixed(0).padStart(4)} / ${both(t.acc['same pose'], 'e').toFixed(0).padStart(4)}    85 cm ${both(t.acc['85 cm'], 'f').toFixed(0).padStart(4)} / ${both(t.acc['85 cm'], 'e').toFixed(0).padStart(4)}    45 cm ${both(t.acc['45 cm'], 'f').toFixed(0).padStart(4)} / ${both(t.acc['45 cm'], 'e').toFixed(0).padStart(4)}`);
	}
}

// ------------------------------------------------------------------ 6. learning from clicks
{
	console.log('\n6. Learning from clicks: error per look of 1 s, both axes together, without learning -> with learning');
	const e = q => q.ex.map((x, i) => Math.hypot(x, q.ey[i])), tour = i => [{}, { yaw: 11 }, { yaw: -11 }, { dist: 50 }][Math.floor(i / 10) % 4];
	const run = o => {
		const none = [], learn = [], nk = [], nr = []; let used = 0, ignored = 0, tried = 0, adopted = 0; const turn0 = [], turn1 = [];
		for (const s of people) {
			const pr = makePerson(s), cal = (o.skip ? skipCal : fullCal)[s - 1]; if (!cal) continue;
			const a = copy(cal), b = copy(cal), ctx = makeCtx(pr, SIM, 11); if (o.bias) ctx.sim.setIrisBias(...o.bias);
			const [u, v] = useSession(ctx, [{ gaze: a }, { gaze: b, learn: true, refit: true }], { looks: o.looks || 120, every: o.every || 3, wrong: o.wrong ?? 0.2, seat: o.seat });
			const n = Math.floor(e(u).length / 3); none.push(...e(u).slice(n)); learn.push(...e(v).slice(n)); used += v.used; ignored += v.ignored; tried += v.tried; adopted += v.adopted;
			const c2 = makeCtx(pr, SIM, 31), keep = copy(b), reset = copy(b); reset.off = [0, 0]; if (o.bias) c2.sim.setIrisBias(...o.bias);
			const [x, y] = useSession(c2, [{ gaze: reset }, { gaze: keep }], { looks: 40 }); nr.push(...e(x)); nk.push(...e(y));
			if (o.turns) for (const [g, arr] of [[a, turn0], [b, turn1]]) { const acc = newAcc(); for (const i of [9, 10]) score(copy(g), testStream(pr, SIM, SCENARIOS[i], 100 + i, 30).frames, acc); arr.push(both(acc, 'f')); }
		}
		return { none: med(none), learn: med(learn), nk: med(nk), nr: med(nr), used, ignored, tried, adopted, turn0: med(turn0), turn1: med(turn1) };
	};
	const fullCal = full.extra.map(x => x.r.gaze), skipCal = people.map(s => { const r = sitting(makePerson(s), SIM, 1, { skip: true }); return r.result.ok ? r.gaze : null; });
	const p = (name, r, more = '') => console.log(`   ${name.padEnd(66)} ${r.none.toFixed(0).padStart(4)} -> ${r.learn.toFixed(0).padStart(4)}${more}`);
	const a = run({}); p('one click in five at a random place; a click every 3rd look', a, `   (${a.ignored} of ${a.used + a.ignored} clicks refused by the gate)`);
	console.log(`   ${'  the next sitting, offset set back to zero -> offset kept'.padEnd(66)} ${a.nr.toFixed(0).padStart(4)} -> ${a.nk.toFixed(0).padStart(4)}`);
	p('  a click every 8th look', run({ every: 8 }));
	{ const keep = LEARN.alpha; LEARN.alpha = 0.3; p('    the same if the offset took 0.3 of a residual instead of 0.1', run({ every: 8 })); LEARN.alpha = keep; }
	p('  posture changing every 10 looks (0, +11, -11 degrees, 50 cm)', run({ every: 2, looks: 160, seat: tour }));
	const b = run({ bias: [0.25, 0.3] }); p('  iris picture shifted by 0.25 / 0.3 crop px after calibration', b);
	console.log(`   ${'    the next sitting, offset set back to zero -> offset kept'.padEnd(66)} ${b.nr.toFixed(0).padStart(4)} -> ${b.nk.toFixed(0).padStart(4)}`);
	p('  no click is wrong', run({ wrong: 0 }));
	const w = run({ wrong: 1 }); p('  every click at a random place', w, `   (refits adopted: ${w.adopted} of ${w.tried} tried)`);
	const k = run({ skip: true, every: 2, looks: 160, seat: tour, turns: true });
	p('head movement skipped, then work in changing postures', k, `   (refits adopted: ${k.adopted} of ${k.tried} tried)`);
	console.log(`   ${'  at a head turn of 10 degrees on fresh looks afterwards'.padEnd(66)} ${k.turn0.toFixed(0).padStart(4)} -> ${k.turn1.toFixed(0).padStart(4)}`);
}

// ------------------------------------------------------------------ 7. the present scroll rules under this noise
{
	console.log('\n7. The scroll controller of web/gaze/core.js fed with these estimates: a reader reads at 40 px/s for 16 s, then stops');
	const win = { x: 320, y: 140, w: 1280, h: 800 }, top = 40, h = win.h - top;
	for (const [name, k] of [['assumed noise', 1], ['a third of the assumed noise', 1 / 3]]) {
		const out = { moved: [], speed: [], lo: [], hi: [], drift: [], rest: [] }; let n = 0, bad = 0;
		for (let q = 0; q < 24; q++) {
			const s = 1 + q % 8, sit = sitting(makePerson(s), SIM, 1 + (q >> 3), { win }); if (!sit.result.ok) continue;
			const { gaze, ctx } = sit, sc = new ScrollController(); Object.assign(ctx.sim.cfg, { sigmaCrop: 0.5 * k, sigmaSrc: 0.2 * k });
			let S = 0, t = ctx.t, tNext = t, back = 0, lineDoc = h * 0.35; const t0 = t, tr = [], los = [];
			const run = (until, look) => { for (; t < until; t += 16.7) {
				if (t >= tNext) { const p = look(t), rec = frame(ctx, win.x + p.x, win.y + top + p.y, {}); tNext = ctx.t; const e = rec && !rec.closed && gaze.estimate(rec);
					if (e) { const y = e.y - win.y - top, x = e.x - win.x; if (!(y > h - 70 && x > 250 && x < 1030) && y >= -20 && y <= h + 20 && x >= -40 && x <= win.w + 40) sc.sample(Math.max(0, Math.min(h, y)), t, h); } }
				const dy = sc.step(t, h, { up: S, down: 1e5 }); if (dy < 0) back++; S += dy; tr.push({ t, S }); } };
			run(t0 + 16000, tt => { const i = Math.floor((tt - t0) / 700); lineDoc = h * 0.35 + i * 28; if (tt > t0 + 6000) los.push((lineDoc - S) / h); return { x: 300 + ((tt - t0) % 700) / 700 * 600, y: lineDoc - S }; });
			const S16 = S, sp = (S16 - tr.find(p => p.t > t0 + 8000).S) / 8, lo = Math.min(...los), hi = Math.max(...los), stopDoc = lineDoc, tStop = t, n0 = tr.length;
			run(t + 17000, () => ({ x: 400, y: stopDoc - S }));
			let rest = 0; for (let i = tr.length - 1; i >= n0 && Math.abs(tr[i].S - S) <= 1; i--) rest = (tr[i].t - tStop) / 1000;
			n++; if (back > 0 || Math.abs(sp - 40) >= 14 || lo <= 0.15 || hi >= 0.8 || S16 <= 300) bad++;
			out.moved.push(S16); out.speed.push(sp); out.lo.push(lo); out.hi.push(hi); out.drift.push(S - S16); out.rest.push(rest);
		}
		console.log(`   ${name.padEnd(30)} ${bad} of ${n} sittings miss the limits of the browser test (no step back, 26 to 54 px/s, line between 15 % and 80 % of the height, 300 px moved);`);
		console.log(`   ${''.padEnd(30)} speed ${med(out.speed).toFixed(0)} px/s (${Math.min(...out.speed).toFixed(0)} to ${Math.max(...out.speed).toFixed(0)}); line as low as ${(100 * Math.max(...out.hi)).toFixed(0)} % of the height; after the reader stops the page moves ${med(out.drift).toFixed(0)} px more (up to ${Math.max(...out.drift).toFixed(0)}) and rests after ${med(out.rest).toFixed(1)} s`);
	}
}
