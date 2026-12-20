#!/usr/bin/env node
/**
 * gaze-scroll.mjs - the scroll rules on simulated readers.
 *
 * SIMULATION. No camera and no person is involved. Scripted readers (test/lib/scrollsim.js) read,
 * look up, type questions and look around; the old rules (test/lib/oldscroll.js) and the present
 * ones (web/gaze/scroll.js) see the same estimates. Parts 1 to 4 distort the estimate by formula
 * (noise, compression, offset); part 5 takes the estimates from the physical simulator: a 3-D
 * head and eyes, a camera, landmark noise, the page's calibration and the fan model.
 *
 *   node scripts/gaze-scroll.mjs            all tables (about a minute)
 *   node scripts/gaze-scroll.mjs 5          one part
 *   node scripts/gaze-scroll.mjs rule       the rule's levels and one glide, worked through with numbers
 */
import { run, physical, play, measure, respond, segAbs, segPx, med, mean, geom, SCN } from '../test/lib/scrollsim.js';
import { IntentScroller, ScrollGate } from '../web/gaze/scroll.js';

if (process.argv[2] === 'rule') {
	// The levels of the rule for a pane 760 px high (a 1280 x 800 window), at two noise levels, and one glide.
	const h = 760, o = new IntentScroller().o;
	console.log(`Pane ${h} px high. home = ${o.home0} h = ${(o.home0 * h).toFixed(0)} px.`);
	for (const sigma of [40, 100]) {
		const sc = new IntentScroller(); sc.sigma = sigma; const t = sc.thresholds(h);
		console.log(`scatter of one estimate ${sigma} px: sL = ${o.levelSd} x ${sigma} = ${t.sL.toFixed(0)} px; Dn = max(${o.dn} x ${h}, ${o.noiseK} x ${t.sL.toFixed(0)}) = max(${(o.dn * h).toFixed(1)}, ${(o.noiseK * t.sL).toFixed(1)}) = ${t.Dn.toFixed(0)} px; Jup = max(${o.jup} x ${h}, ${o.noiseKUp} x ${t.sL.toFixed(0)}) = ${t.Jup.toFixed(0)} px; follow from ${(t.home + t.Dn).toFixed(0)} px = ${(100 * (t.home + t.Dn) / h).toFixed(0)} % of the height; top edge (home - Un) at ${(t.home - t.Un).toFixed(0)} px = ${(100 * (t.home - t.Un) / h).toFixed(0)} %`);
	}
	const d = 141, T = o.glideMs * Math.max(0.6, Math.min(1.6, Math.sqrt(d / 150)));
	console.log(`a glide: level at ${(o.home0 * h + d).toFixed(0)} px, d = ${d} px: S = ${d} px, T = ${o.glideMs} x sqrt(${d} / 150) = ${T.toFixed(0)} ms, peak speed 1.5 S / T = ${(1500 * d / T).toFixed(0)} px/s = ${(1500 * d / T / 60).toFixed(1)} px a frame at 60 frames/s`);
	console.log(`limits: a glide is ${o.stepMinPx} px to ${o.stepMax} h = ${(o.stepMax * h).toFixed(0)} px, the longest takes ${(o.glideMs * 1.6).toFixed(0)} ms; dwell before one ${o.dwellDown} to ${o.dwellDownSlow} ms down, ${o.dwellUpFast} to ${o.dwellUpSlow} ms up; no turn back for ${o.reverseMs} ms; pause after a scroll by hand ${o.manualPauseMs} ms`);
	const g = new ScrollGate(), L = { h, w: 1280, textL: 280, textR: 1000, barTop: 699, barL: 260, barR: 1020 };
	for (const sigma of [40, 100, 200]) { const strip = Math.max(0.03 * h, Math.min(2 * sigma, 0.30 * h)); console.log(`question line at ${L.barTop} px, stated error ${sigma} px: the strip above it is ${strip.toFixed(0)} px, so estimates below ${(L.barTop - strip).toFixed(0)} px (${(100 * (L.barTop - strip) / h).toFixed(0)} %) count as the question line: ${g.where({ x: 640, y: L.barTop - strip + 5 }, L, sigma)} at 5 px inside, ${g.where({ x: 640, y: L.barTop - strip - 5 }, L, sigma)} at 5 px outside`); }
	process.exit(0);
}

const only = process.argv[2] ? +process.argv[2] : 0, part = n => !only || only === n;
const f = (v, d = 0) => (v === null || !Number.isFinite(v) ? '-' : v.toFixed(d)), G = geom();
const sum = (a, k) => a.reduce((s, m) => s + m[k], 0);
const name = d => [d.sd !== undefined ? `noise ${d.sd} px` : '', d.g ? `compressed to ${d.g}` : '', d.off ? `offset ${d.off > 0 ? '+' : ''}${d.off} px` : ''].filter(Boolean).join(', ');
console.log(`Scrolling by gaze on simulated readers (SIMULATION). Pane ${G.h} px high, lines of ${G.lineH} px, 10 estimates a second.`);
console.log('old = the rules before this work (zones of the screen, continuous speed); new = web/gaze/scroll.js.');

if (part(1)) {
	console.log('\n1. Reading for 3 minutes, measured from 60 s, 3 readers per row');
	console.log('   starts/min: times the page starts to move; back: movements against the reading direction; line: where the line being read sits,');
	console.log('   % of the pane height, median (2 % to 98 % of the time); hand: times the reader had to scroll by hand because the line left the pane');
	console.log(`   ${'estimate'.padEnd(36)} ${'s/line'.padStart(6)} | ${'old: starts/min'.padStart(15)} ${'back'.padStart(4)} ${'line'.padStart(12)} ${'hand'.padStart(4)} | ${'new: starts/min'.padStart(15)} ${'back'.padStart(4)} ${'line'.padStart(12)} ${'hand'.padStart(4)}`);
	for (const d of [{ sd: 36 }, { sd: 60 }, { sd: 100 }, { sd: 130 }, { sd: 60, g: 0.5 }, { sd: 60, off: 100 }]) for (const spl of [3, 0.7]) {
		const cell = ctl => { const ms = [1, 2, 3].map(seed => measure(play(ctl, SCN.reading(spl, 180), d, seed), 60e3)); return `${f(mean(ms.map(m => m.startsPerMin)), 1).padStart(15)} ${String(sum(ms, 'falseScrolls')).padStart(4)} ${`${f(100 * med(ms.map(m => m.lineAt)))} (${f(100 * Math.min(...ms.map(m => m.lineLo)))}-${f(100 * Math.max(...ms.map(m => m.lineHi)))})`.padStart(12)} ${String(sum(ms, 'rescues')).padStart(4)}`; };
		console.log(`   ${name(d).padEnd(36)} ${String(spl).padStart(6)} | ${cell('old')} | ${cell('new')}`);
	}
}

if (part(2)) {
	console.log('\n2. Looking up: after 2 minutes of reading the reader wants text 400 px above the top edge and looks at 10 % of the pane height for 8 s');
	console.log('   40 conditions: noise 0 or 60 px x compression 1.3, 1, 0.7, 0.5 x offset -150, -50, 0, +50, +150 px; 3 readers each. "works": the page came down by 30 px or more for one of them');
	for (const ctl of ['old', 'new']) {
		let works = 0, cells = 0; const first = [], moved = [], fail = [];
		for (const sd of [0, 60]) for (const g of [1.3, 1, 0.7, 0.5]) for (const off of [-150, -50, 0, 50, 150]) {
			const rs = [1, 2, 3].map(seed => respond(play(ctl, SCN.lookUp({}), { g, off, sd }, seed), 1, -1)); cells++;
			if (Math.max(...rs.map(r => r.moved)) >= 30) { works++; first.push(med(rs.map(r => r.first ?? NaN))); moved.push(med(rs.map(r => r.moved))); } else if (sd) fail.push(`${g}/${off > 0 ? '+' : ''}${off}`);
		}
		console.log(`   ${ctl}: works in ${works} of ${cells} conditions; where it works the page starts after ${f(med(first) / 1000, 1)} s and comes down ${f(med(moved))} px in the 8 s` + (fail.length ? `; fails with noise at compression/offset ${fail.join(', ')}` : ''));
	}
}

if (part(3)) {
	console.log('\n3. A typed question: pixels the page moved by itself while the reader reaches for the question line (1.2 s), types (8 s) and watches the');
	console.log('   status above it after sending (4 s); then pixels it followed in the next 30 s of reading. Median of 5 readers. Enter keeps the caret in the box; the Ask button does not.');
	console.log(`   ${'estimate'.padEnd(40)} | ${'old, Enter'.padEnd(22)} | ${'old, Ask button'.padEnd(22)} | ${'new, Enter'.padEnd(22)} | ${'new, Ask button'.padEnd(22)}`);
	console.log(`   ${''.padEnd(40)} | ${'reach type watch then'.padEnd(22)} | ${'reach type watch then'.padEnd(22)} | ${'reach type watch then'.padEnd(22)} | ${'reach type watch then'.padEnd(22)}`);
	for (const d of [{ sd: 40 }, { sd: 80 }, { sd: 120 }, { sd: 60, off: -100 }, { sd: 60, g: 0.6 }, { sd: 60, g: 0.5, off: -150 }]) {
		const cell = (ctl, send) => { const rs = [1, 2, 3, 4, 5].map(seed => play(ctl, SCN.askBox(G, { send }), d, seed)); return [1, 2, 3].map(k => f(med(rs.map(r => segAbs(r, k)))).padStart(5)).concat(f(med(rs.map(r => segPx(r, 4)))).padStart(4)).join(' '); };
		console.log(`   ${name(d).padEnd(40)} | ${cell('old', 'enter').padEnd(22)} | ${cell('old', 'button').padEnd(22)} | ${cell('new', 'enter').padEnd(22)} | ${cell('new', 'button').padEnd(22)}`);
	}
}

if (part(4)) {
	console.log('\n4. Things that must move nothing: pixels the page moved by itself, median (largest) of 5 readers, after 2 minutes of reading');
	const rows = [
		['a 3 s look at the question line, hands still', () => SCN.askLook(G), 1],
		['a 1.8 s look at a top-bar button, pointer moving', () => SCN.topBar(G), 1],
		['an 8 s look at the Workspace pane, low down', () => SCN.sidePane(G), 1],
		['the reader stops on a line for 20 s', () => SCN.stops(), 1],
		['a 56 s stare at a figure in the middle', () => SCN.stareMid(G), 1],
	];
	const ds = [{ sd: 60 }, { sd: 120 }, { sd: 60, g: 0.6 }, { sd: 60, off: -100 }];
	console.log(`   ${''.padEnd(50)} | ${ds.map(d => name(d).padEnd(32)).join(' | ')}`);
	console.log(`   ${''.padEnd(50)} | ${ds.map(() => `${'old'.padEnd(15)} ${'new'.padEnd(16)}`).join(' | ')}`);
	for (const [label, scn, k] of rows) {
		const cell = (ctl, d) => { const v = [1, 2, 3, 4, 5].map(seed => segAbs(play(ctl, scn(), d, seed, G, scn === rows[2][1] ? { G: geom({ docW: 1200 }) } : {}), k)); return `${f(med(v))} (${f(Math.max(...v))})`; };
		console.log(`   ${label.padEnd(50)} | ${ds.map(d => `${cell('old', d).padEnd(15)} ${cell('new', d).padEnd(16)}`).join(' | ')}`);
	}
	const gl = (ctl, d) => { const ms = [1, 2, 3, 4, 5].map(seed => measure(play(ctl, SCN.glances(G), d, seed), 60e3)); return `${sum(ms, 'falseScrolls')} wrong`; };
	console.log(`   ${'30 glances of 0.3 to 0.45 s in 10 minutes of reading'.padEnd(50)} | ${ds.map(d => `${gl('old', d).padEnd(15)} ${gl('new', d).padEnd(16)}`).join(' | ')}`);
}

if (part(5)) {
	const N = 16, who = q => [1 + q % 8, 1 + (q >> 3)];
	console.log(`\n5. The physical simulator: ${N} sittings (8 simulated people x 2), a 1280 x 800 window on a 1920 x 1080 screen; each calibrates as in the page,`);
	console.log('   then the fan model\'s estimates, stated error and confidence drive the rules. Noise 1 = the landmark noise the simulator assumes.');
	console.log('   5.1 Reading for 2 minutes, measured from 30 s');
	console.log(`   ${'noise'.padEnd(6)} ${'s/line'.padStart(6)} | ${'old: starts/min'.padStart(15)} ${'back'.padStart(4)} ${'line'.padStart(12)} ${'hand/min'.padStart(8)} | ${'new: starts/min'.padStart(15)} ${'back'.padStart(4)} ${'line'.padStart(12)} ${'hand/min'.padStart(8)}`);
	for (const noise of [1, 1 / 3]) for (const spl of [3, 0.7]) {
		const cell = ctl => {
			const ms = [];
			for (let q = 0; q < N; q++) { const ph = physical(...who(q), { noise }); if (!ph) continue; ms.push(measure(run({ ctl, G: ph.G, source: ph.source, script: SCN.reading(spl, 120).script, startLine: 10, startScroll: 0, seed: q + 1 }), 30e3)); }
			return `${f(mean(ms.map(m => m.startsPerMin)), 1).padStart(15)} ${String(sum(ms, 'falseScrolls')).padStart(4)} ${`${f(100 * med(ms.map(m => m.lineAt)))} (${f(100 * Math.min(...ms.map(m => m.lineLo)))}-${f(100 * Math.max(...ms.map(m => m.lineHi)))})`.padStart(12)} ${f(sum(ms, 'rescues') / sum(ms, 'minutes'), 1).padStart(8)}`;
		};
		console.log(`   ${f(noise, 2).padEnd(6)} ${String(spl).padStart(6)} | ${cell('old')} | ${cell('new')}`);
	}
	console.log('   5.2 The other cases at noise 1 (a stale calibration is simulated by eyes that point at a compressed place)');
	const each = (ctl, scn, o, fn) => { const out = []; for (let q = 0; q < N; q++) { const ph = physical(...who(q), o); if (!ph) continue; const s = scn(ph.G); out.push(fn(run({ ctl, G: ph.G, source: ph.source, script: s.script.map(x => ({ ...x })), startLine: s.startLine, startScroll: s.startScroll, seed: q + 1 }))); } return out; };
	for (const [label, o] of [['looking up, estimate as calibrated', {}], ['looking up, compressed to 0.6', { distort: { g: 0.6 } }]]) {
		const cell = ctl => { const v = each(ctl, () => SCN.lookUp({ lead: 64 }), o, r => respond(r, 1, -1)); return `${v.filter(r => r.moved >= 30).length} of ${v.length} sittings, ${f(med(v.map(r => r.moved)))} px, wrong way ${f(Math.max(...v.map(r => r.against)))} px at most`; };
		console.log(`   ${label.padEnd(44)} old: ${cell('old').padEnd(62)} new: ${cell('new')}`);
	}
	for (const send of ['enter', 'button']) {
		const cell = ctl => { const v = each(ctl, g => SCN.askBox(g, { send, lead: 64 }), {}, r => [segAbs(r, 1), segAbs(r, 2), segAbs(r, 3), segPx(r, 4)]); return `${[0, 1, 2].map(k => f(Math.max(...v.map(x => x[k])))).join(' / ')} px at most, then follows ${f(med(v.map(x => x[3])))} px`; };
		console.log(`   ${`a typed question (${send === 'enter' ? 'Enter' : 'Ask button'}): reach / type / watch`.padEnd(44)} old: ${cell('old').padEnd(62)} new: ${cell('new')}`);
	}
	for (const [label, scn] of [['a 3 s look at the question line, hands still', g => SCN.askLook(g, { lead: 64 })], ['the reader stops on a line for 20 s', () => SCN.stops({ lead: 64 })]]) {
		const cell = ctl => { const v = each(ctl, scn, {}, r => segAbs(r, 1)); return `${v.filter(x => x > 0).length} of ${v.length} sittings moved, median ${f(med(v))} px, largest ${f(Math.max(...v))} px`; };
		console.log(`   ${label.padEnd(44)} old: ${cell('old').padEnd(62)} new: ${cell('new')}`);
	}
}
