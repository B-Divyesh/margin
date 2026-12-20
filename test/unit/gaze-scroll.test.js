/**
 * gaze-scroll.test.js - the scroll rules (web/gaze/scroll.js) on scripted readers.
 *
 * SIMULATION: test/lib/scrollsim.js plays a reader who reads, looks up, types and looks around;
 * the rules see estimates distorted by formula, or the estimates of the physical simulator.
 * The requirements are those of the reader: looking lower scrolls, a glance does not, looking up
 * scrolls up even with a compressed estimate, and nothing moves while the hands or the eyes are
 * on something else.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IntentScroller, ScrollGate, held } from '../../web/gaze/scroll.js';
import { run, physical, play, measure, respond, episodes, segAbs, segPx, geom, SCN } from '../lib/scrollsim.js';

const G = geom(), H = G.h;
const calm = { off: false, low: false, busy: false, talking: false, dialog: false, selection: false, field: false, ask: false, askEmpty: false, lastKey: -1e9, lastPointer: -1e9, lastFocus: -1e9, overBar: false, auto: false };

test('held(): every reason of the list holds, and nothing else does', () => {
	const now = 1e6;
	assert.equal(held(calm, now), '');
	for (const [k, why] of [['off', 'off'], ['low', 'unsure'], ['busy', 'drawing'], ['talking', 'talking'], ['dialog', 'dialog'], ['selection', 'selection'], ['field', 'typing'], ['overBar', 'bar'], ['auto', 'answer']]) assert.equal(held({ ...calm, [k]: true }, now), why, k);
	assert.equal(held({ ...calm, lastKey: now - 1900 }, now), 'keys', 'for 2 s after a key press');
	assert.equal(held({ ...calm, lastKey: now - 2100 }, now), '');
	assert.equal(held({ ...calm, lastPointer: now - 900 }, now), 'pointer');
	assert.equal(held({ ...calm, lastFocus: now - 1400 }, now), 'focus', 'for 1.5 s after the window gets the focus');
	assert.equal(held({ ...calm, lastFocus: now - 1600 }, now), '');
	assert.equal(held({ ...calm, ask: true, askEmpty: false }, now), 'typing', 'a question being written holds for as long as it stands there');
	assert.equal(held({ ...calm, ask: true, askEmpty: true, lastKey: now - 500 }, now), 'typing');
	assert.equal(held({ ...calm, ask: true, askEmpty: true, lastKey: now - 2500 }, now), '', 'after Enter the caret stays in the empty box: that alone does not hold for ever');
});

test('what an estimate is on: the question line reaches two sigma up, the Workspace and the far outside are not text', () => {
	const g = new ScrollGate(), L = G.L;
	assert.equal(g.where({ x: L.w / 2, y: 0.4 * H }, L, 40), 'text');
	assert.equal(g.where({ x: L.w / 2, y: L.barTop + 10 }, L, 40), 'ask');
	assert.equal(g.where({ x: L.w / 2, y: L.barTop - 70 }, L, 40), 'ask', 'inside two sigma above the line');
	assert.equal(g.where({ x: L.w / 2, y: L.barTop - 90 }, L, 40), 'text', 'outside two sigma');
	assert.equal(g.where({ x: L.w / 2, y: L.barTop - 230 }, L, 120), 'ask', 'a noisy estimate widens the strip');
	assert.equal(g.where({ x: L.w / 2, y: L.barTop - 0.31 * H }, L, 400), 'text', 'but never beyond 30 % of the height');
	assert.equal(g.where({ x: L.w + 60, y: 0.4 * H }, L, 40), 'side');
	assert.equal(g.where({ x: L.w / 2, y: 1.2 * H }, L, 40), 'off');
	assert.equal(g.where({ x: L.w / 2, y: -0.2 * H }, L, 40), 'text', 'an estimate above the pane is kept: a compressed or offset estimate of a look at the top');
	assert.equal(g.where({ x: L.w / 2, y: -0.3 * H }, L, 40), 'off');
});

test('reading down scrolls in glides of a line or more, never backwards, and the line stays in the pane', () => {
	for (const d of [{ sd: 36 }, { sd: 60 }, { sd: 100 }, { sd: 60, g: 0.5 }, { sd: 60, off: 100 }]) for (const spl of [3, 0.7]) {
		const r = play('new', SCN.reading(spl, 150), d, 1), m = measure(r, 40e3), tag = `${JSON.stringify(d)} ${spl} s/line`;
		assert.equal(m.falseScrolls, 0, `no movement against the reading: ${tag}`);
		assert.equal(m.rescues, 0, `the reader never has to scroll by hand: ${tag}`);
		assert.ok(m.moved > 0.8 * (110 / spl) * G.lineH - 0.3 * H, `the page keeps up: ${m.moved} px, ${tag}`);
		assert.ok(m.lineLo > 0.15 && m.lineHi < 0.9, `line between ${m.lineLo.toFixed(2)} and ${m.lineHi.toFixed(2)} of the height: ${tag}`);
		const eps = episodes(r.trace);
		assert.ok(Math.min(...eps.map(e => Math.abs(e.px))) >= 50, `no movement smaller than about two lines: ${tag}`);
		assert.ok(Math.max(...r.trace.map(p => Math.abs(p.dy))) <= 8, `speed limit, 8 px a frame: ${tag}`);
	}
});

test('reading at the reading line, staring at a figure and glancing away scroll nothing', () => {
	for (const d of [{ sd: 40 }, { sd: 80 }, { sd: 60, off: -60 }]) {
		assert.equal(segAbs(play('new', SCN.stareMid(G, 0.40), d, 2), 1), 0, `a 56 s stare at the reading line: ${JSON.stringify(d)}`);
		const m = measure(play('new', SCN.glances(G), d, 3), 60e3);
		assert.equal(m.falseScrolls, 0, `glances at the top bar, the clock and the bottom edge: ${JSON.stringify(d)}`);
		assert.equal(segAbs(play('new', SCN.topBar(G), d, 4), 1), 0, `a look at a top-bar button: ${JSON.stringify(d)}`);
	}
});

test('looking up scrolls up, also when the estimate is compressed or offset', () => {
	for (const g of [1.3, 1, 0.7, 0.5]) for (const off of [-150, -50, 0]) for (const sd of [0, 60]) {
		const q = respond(play('new', SCN.lookUp({}), { g, off, sd }, 1), 1, -1), tag = `compression ${g}, offset ${off}, noise ${sd}`;
		assert.ok(q.moved >= 100, `the page comes down (${q.moved} px): ${tag}`);
		if (g <= 1 && off >= -50) assert.equal(q.against, 0, `and never goes the other way: ${tag}`);
		else assert.ok(q.against < q.moved, `the text that was wanted comes down and is then followed: ${tag}`);
		assert.ok(q.first < (g <= 1 && g >= 0.7 && off >= -50 ? 4000 : 7000), `in time (${q.first} ms): ${tag}`);
	}
});

test('a typed question: nothing moves while reaching, typing and watching the status; reading afterwards is followed again', () => {
	for (const d of [{ sd: 40 }, { sd: 80 }, { sd: 120 }, { sd: 60, off: -100 }, { sd: 60, g: 0.6 }, { sd: 60, g: 0.5, off: -150 }]) for (const send of ['enter', 'button']) for (const seed of [1, 2, 3]) {
		const r = play('new', SCN.askBox(G, { send }), d, seed), tag = `${JSON.stringify(d)} ${send} reader ${seed}`;
		for (const k of [1, 2, 3]) assert.equal(segAbs(r, k), 0, `${['', 'reach', 'type', 'watch'][k]}: ${tag}`);
		// With the estimate both halved and 150 px too high the reader's line must sink to 82 % of the pane before it reads as low: not in 30 s.
		if (!(d.off <= -150)) assert.ok(segPx(r, 4) >= 100, `follows again afterwards (${segPx(r, 4)} px in 30 s): ${tag}`);
	}
});

test('after a question nothing moves until the gaze has rested in the text again', () => {
	const g = new ScrollGate(), L = G.L; let t = 0, y = 0, moved = 0;
	const feed = (ms, p, ui) => { for (const end = t + ms; t < end; t += 16.7) { if (Math.round(t / 16.7) % 6 === 0 && p) g.frame(p, t, L, ui, 40); const dy = g.tick(t, y, 1e5, L, ui); y += dy; moved += dy; } };
	feed(8000, { x: L.w / 2, y: 0.4 * H }, calm);
	feed(6000, { x: L.w / 2, y: L.barTop + 20 }, { ...calm, ask: true, lastKey: 1e9 });           // typing
	assert.equal(g.why, 'typing');
	const sentAt = t; feed(100, null, { ...calm, ask: true, askEmpty: true, lastKey: sentAt - 2100 });       // Enter; the box is empty
	assert.equal(g.rearm, true, 'the end of typing arms the wait');
	// The reader watches the status line, then looks low in the text without resting: nothing may move.
	feed(5000, { x: L.w / 2, y: L.barTop - 20 }, { ...calm, ask: true, askEmpty: true, lastKey: sentAt - 2100 });
	assert.equal(g.why, 'rearm'); assert.equal(moved, 0);
	feed(5000, { x: L.w / 2, y: L.barTop - 60 }, { ...calm, ask: true, askEmpty: true, lastKey: sentAt - 2100 });
	assert.equal(g.rearm, true, 'a low estimate inside the strip above the question line is not the text'); assert.equal(moved, 0);
	// Back in the text, well above the strip: the wait ends, and looking low again scrolls.
	feed(2500, { x: L.w / 2, y: 0.40 * H }, calm);
	assert.equal(g.rearm, false);
	for (let i = 0; i < 8; i++) feed(700, { x: L.w / 2, y: (0.44 + 0.03 * i) * H }, calm);      // reading down
	feed(4000, { x: L.w / 2, y: 0.66 * H }, calm);
	assert.ok(moved > 100, `moved ${moved} px`);
});

test('each hold stops a reader who looks low in the text; without it the page moves', () => {
	const scn = flags => ({ startLine: 1, startScroll: 0, script: [{ type: 'read', spl: 3, ms: 124e3 }, { type: 'lookAt', f: 0.72, ms: 8000, intent: 'down', ...flags }, { type: 'read', spl: 3, ms: 3000 }] });
	assert.ok(segAbs(play('new', scn({}), { sd: 40 }, 1), 1) > 100, 'control: looking low scrolls');
	for (const flag of ['talking', 'busy', 'selection', 'dialog', 'field', 'low', 'overBar', 'keys', 'mouse']) assert.equal(segAbs(play('new', scn({ [flag]: true }), { sd: 40 }, 1), 1), 0, flag);
});

test('a scroll by hand always wins: silence for 1.5 s, and the place the reader settles at becomes the reading line', () => {
	const sc = new IntentScroller(); let t = 0; const out = [];
	const feed = (ms, y) => { for (const end = t + ms; t < end; t += 16.7) { if (Math.round(t / 16.7) % 6 === 0) sc.sample(y + 12 * Math.sin(t), t, H, 40); out.push({ t, dy: sc.step(t, H, { up: 1e5, down: 1e5 }) }); } };
	feed(6000, 0.40 * H); feed(900, 0.75 * H);
	const t0 = t; sc.manual(t0);                                        // the wheel: the reader puts the text at 56 % of the height and reads there
	feed(1500, 0.56 * H);
	assert.equal(out.filter(p => p.t >= t0 && p.dy).length, 0, 'no movement for 1.5 s after the wheel');
	feed(8000, 0.56 * H);
	assert.ok(sc.rehomed > 0, 're-learned');
	assert.ok(Math.abs(sc.home - 0.47 * H) < 0.03 * H, `home moved half way from 38 % to 56 %: ${(sc.home / H).toFixed(3)}`);
	assert.equal(out.filter(p => p.t >= t0 && p.dy).length, 0, 'and reading there moves nothing');
});

test('the ends of the page: no movement past them', () => {
	const sc = new IntentScroller(); let t = 0, y = 0;
	const feed = (ms, lv, room) => { let sum = 0; for (const end = t + ms; t < end; t += 16.7) { if (Math.round(t / 16.7) % 6 === 0) sc.sample(lv, t, H, 40); const dy = sc.step(t, H, room(y)); y += dy; sum += dy; } return sum; };
	feed(5000, 0.40 * H, () => ({ up: 0, down: 1e5 }));
	assert.equal(feed(6000, 0.05 * H, () => ({ up: 0, down: 1e5 })), 0, 'at the top, looking up moves nothing');
	feed(4000, 0.40 * H, () => ({ up: 0, down: 1e5 }));
	y = 0; const end = 90;
	assert.equal(feed(9000, 0.78 * H, yy => ({ up: yy, down: end - yy })), end, 'the last 90 px are scrolled exactly, not more');
});

test('an estimate that falls above the pane still counts as looking up', () => {
	const sc = new IntentScroller(); let t = 0, sum = 0;
	const feed = (ms, lv) => { for (const end = t + ms; t < end; t += 16.7) { if (Math.round(t / 16.7) % 6 === 0) sc.sample(lv + 10 * Math.sin(t), t, H, 40); sum += sc.step(t, H, { up: 1e5, down: 1e5 }); } };
	feed(8000, 0.40 * H); assert.equal(sum, 0);
	feed(5000, -0.10 * H);
	assert.ok(sum < -100, `moved ${sum} px`);
});

test('a look up made while a glide is under way brings the page back', () => {
	// With an estimate compressed to 0.6 the jump is shorter than the rule's jump distance and this does not hold: README 6.6.6.
	for (const g of [1, 0.85]) {
		// the page scrolls in page pixels; the estimate sees g of every distance from the middle
		const sc = new IntentScroller(); let t = 0, line = 0.42 * H, eyeOnLine = true; const moves = [], est = y => 0.5 * H + g * (y - 0.5 * H);
		const feed = (ms, perSec = 0) => { for (const end = t + ms; t < end; t += 16.7) { if (eyeOnLine) line += perSec * 0.0167; if (Math.round(t / 16.7) % 6 === 0) sc.sample(est(eyeOnLine ? line : 0.08 * H) + 8 * Math.sin(t), t, H, 30); const dy = sc.step(t, H, { up: 1e5, down: 1e5 }); line -= dy; if (dy) moves.push({ t, dy }); } };
		feed(5000);
		while (!sc.glide && t < 60000) feed(100, 28 / 1.5);                // reading down at 1.5 s a line until a glide starts
		assert.ok(sc.glide?.dir > 0, `a follow glide started (compression ${g})`);
		const t0 = t; eyeOnLine = false; feed(7000);                       // the eyes go to the top at once and stay there
		const sum = d => moves.filter(m => m.t >= t0 && Math.sign(m.dy) === d).reduce((a, m) => a + Math.abs(m.dy), 0);
		assert.ok(sum(1) > 30, `the glide under way finished: ${sum(1)} px (compression ${g})`);
		assert.ok(sum(-1) >= 100, `then the page came back: ${sum(-1)} px (compression ${g})`);
	}
});

test('physical simulator, assumed noise: reading is followed without a step back, a typed question moves nothing', () => {
	let n = 0, back = 0, hand = 0, moved = 0;
	for (let q = 0; q < 6; q++) {
		const ph = physical(1 + q, 1); if (!ph) continue; n++;
		const m = measure(run({ ctl: 'new', G: ph.G, source: ph.source, script: SCN.reading(3, 100).script, startLine: 10, startScroll: 0, seed: q + 1 }), 30e3);
		back += m.falseScrolls; hand += m.rescues; moved += m.moved > 150 ? 1 : 0;
		const ph2 = physical(1 + q, 2); if (!ph2) continue;
		const s = SCN.askBox(ph2.G, { lead: 40 }), r = run({ ctl: 'new', G: ph2.G, source: ph2.source, script: s.script.map(x => ({ ...x })), startLine: 1, startScroll: 0, seed: q + 1 });
		for (const k of [1, 2, 3]) assert.equal(segAbs(r, k), 0, `sitting ${q}, phase ${k}`);
	}
	assert.ok(n >= 5, `${n} sittings calibrated`);
	assert.equal(back, 0, 'no movement against the reading direction');
	assert.equal(hand, 0, 'no scroll by hand needed at 3 s a line');
	assert.equal(moved, n, 'every sitting was followed');
});
