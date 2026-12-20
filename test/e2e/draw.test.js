/**
 * draw.test.js - the on-screen pointer and the animated explainers.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, startBrowser, startMistral, Reader, FIXTURES, sleep } from './harness.js';
import { toneMp3 } from './fixtures.js';

let server, browser, mistral, r;
const P = 'main p[data-mg]';
const box = sel => r.doc(s => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height, on: e.classList.contains('on') }; }, sel);
const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

before(async () => {
	mistral = await startMistral({ audio: fs.readFileSync(toneMp3()) });
	server = await startServer({ env: { MARGIN_MISTRAL_URL: mistral.url, MISTRAL_API_KEY: 'test-key-0123456789' } });
	browser = await startBrowser();
	r = await Reader.open(browser, server, path.join(FIXTURES, 'sample.html'));
	// These tests watch the pointer fly and explainers start by themselves. The test browser is started with a
	// switch that reports "reduce motion" (harness.js), and the pointer and the explainers honour that.
	await r.page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'no-preference' }]);
	await r.ev(() => window.__margin.statusReady);
});
after(async () => { await browser?.close(); await server?.stop(); await mistral?.stop(); });

test('"where is this defined" moves a pointer to the passage, outlines it, and captions it beside the text', async () => {
	const target = await r.click(P, 9);
	const ids = await r.ev(id => { const v = window.__margin.view, b = v.block(id); return { first: v.blocks[b.index - 3].id, focus: id }; }, target.id);
	const edits0 = (await r.edits()).length;
	// record the pointer's position on every frame of the walkthrough
	await r.doc(() => { window.__trace = []; const tick = () => { const p = document.getElementById('mg-pointer'); if (p) { const m = new DOMMatrix(getComputedStyle(p).transform); window.__trace.push({ x: m.e, y: m.f, t: performance.now(), on: p.classList.contains('on') }); } window.__raf = requestAnimationFrame(tick); }; tick(); });
	await r.ask('point to where it is defined');
	await r.frame().waitForFunction(() => document.getElementById('mg-callout')?.classList.contains('on'), { timeout: 5000 });
	await sleep(350);                                  // let the spotlight settle on the target
	const spot1 = await box('#mg-spot'), call1 = await box('#mg-callout'), ptr = await box('#mg-pointer');
	const want1 = await r.doc(id => { const b = document.querySelector(`[data-mg="${id}"]`).getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; }, ids.first);
	assert.ok(Math.abs(spot1.x - (want1.x - 4)) < 2 && Math.abs(spot1.y - (want1.y - 4)) < 2 && Math.abs(spot1.w - (want1.w + 8)) < 2, 'the outline frames the first target');
	assert.match(await r.doc(() => document.getElementById('mg-callout').textContent), /^It is introduced here\./);
	assert.equal(overlap(call1, want1), 0, 'the caption does not cover the passage it explains');
	const vp = await r.doc(() => ({ w: innerWidth, h: innerHeight }));
	assert.ok(call1.x >= 0 && call1.y >= 0 && call1.x + call1.w <= vp.w && call1.y + call1.h <= vp.h, 'the caption is on screen');
	assert.ok(ptr.on && Math.abs(ptr.x - (want1.x - 6)) < 12 && ptr.y > want1.y - 6 && ptr.y < want1.y + want1.h, `pointer tip at the passage (${Math.round(ptr.x)},${Math.round(ptr.y)})`);

	// click the caption to go on, as its hint says
	const off = await r.ev(() => { const b = document.getElementById('doc').getBoundingClientRect(); return { x: b.left, y: b.top }; });
	await r.page.mouse.click(off.x + call1.x + call1.w / 2, off.y + call1.y + call1.h / 2);
	await r.frame().waitForFunction(() => /^And used here\./.test(document.getElementById('mg-callout').textContent) && document.getElementById('mg-callout').classList.contains('on'), { timeout: 5000 });
	await sleep(350);
	const spot2 = await box('#mg-spot');
	const want2 = await r.doc(id => { const b = document.querySelector(`[data-mg="${id}"]`).getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; }, ids.focus);
	assert.ok(spot2.w < want2.w / 2 && spot2.x >= want2.x - 6 && spot2.y >= want2.y - 6, `the second outline frames only the phrase (${Math.round(spot2.w)} of ${Math.round(want2.w)} px)`);
	await r.frame().waitForFunction(() => !document.getElementById('mg-pointer').classList.contains('on'), { timeout: 8000 });
	assert.equal((await r.edits()).length, edits0, 'pointing leaves nothing in the document');

	// the recorded flight: no teleporting, no overshoot, slows into the target
	const trace = await r.doc(() => { cancelAnimationFrame(window.__raf); return window.__trace; });
	const seen = trace.filter(p => p.on);
	assert.ok(seen.length > 30, `frames recorded: ${seen.length}`);
	let maxStep = 0;
	for (let i = 1; i < seen.length; i++) if (seen[i].t - seen[i - 1].t < 40) maxStep = Math.max(maxStep, Math.hypot(seen[i].x - seen[i - 1].x, seen[i].y - seen[i - 1].y));
	assert.ok(maxStep < 90, `largest move between two frames: ${maxStep.toFixed(1)} px`);
	const end = seen.at(-1), moves = seen.filter((p, i) => i && Math.hypot(p.x - seen[i - 1].x, p.y - seen[i - 1].y) > 0.5).length;
	assert.ok(moves > 15, `the pointer moved over ${moves} frames`);
	assert.ok(Math.abs(end.x - Math.max(6, spot2.x + 4 - 6)) < 14, 'it ends at the second target');
	assert.deepEqual(r.errors, []);
});

test('Esc stops a walkthrough at once', async () => {
	await r.click(P, 14);
	await r.ask('point to where again');
	await r.frame().waitForFunction(() => document.getElementById('mg-callout')?.classList.contains('on'), { timeout: 5000 });
	await r.page.keyboard.press('Escape');
	await sleep(150);
	assert.equal(await r.doc(() => ['mg-pointer', 'mg-spot', 'mg-callout'].some(id => document.getElementById(id).classList.contains('on'))), false);
	assert.equal(await r.ev(() => window.__margin.pointer.busy), false);
});

test('an animated explainer plays step by step at 1.5× with working controls', async () => {
	const target = await r.click(P, 18);
	await r.ask('animate how the product forms');
	const scene = () => r.doc(() => { const s = document.querySelector('.mg-scene'); if (!s) return null; const on = [...s.querySelectorAll('g.it')].map(g => g.dataset.on).join(''); return { cap: s.querySelector('.cap').textContent, on, n: s.querySelector('.n').textContent, btns: [...s.querySelectorAll('.ctl button')].map(b => b.textContent), hi: [...s.querySelectorAll('g.it[data-hi="1"] text')].map(t => t.textContent) }; });
	let s = await scene();
	assert.ok(s, 'the scene was placed');
	assert.equal((await r.edits()).find(e => /mg-scene/.test(e.cls)).prev, target.id);
	assert.equal(s.btns[3], '1.5×', 'default speed is 1.5×');
	assert.equal(s.cap, 'The input x enters.'); assert.equal(s.on, '10000'); assert.equal(s.n, '1 / 3');
	const t0 = Date.now();
	await r.frame().waitForFunction(() => document.querySelector('.mg-scene .n').textContent === '2 / 3', { timeout: 6000 });
	const step1 = Date.now() - t0;
	assert.ok(step1 > 900 && step1 < 2600, `step one stayed ${step1} ms (2.2 s of reading time at 1.5×)`);
	s = await scene();
	assert.equal(s.cap, 'It is multiplied by the weight w.'); assert.equal(s.on, '11010'); assert.deepEqual(s.hi, ['w = 3']);
	await r.frame().waitForFunction(() => document.querySelector('.mg-scene .n').textContent === '3 / 3', { timeout: 6000 });
	s = await scene();
	assert.equal(s.cap, 'The product is 6.'); assert.equal(s.on, '11111'); assert.deepEqual(s.hi, ['6']);
	await r.frame().waitForFunction(() => document.querySelector('.mg-scene .ctl button:nth-child(2)').textContent === 'Replay', { timeout: 6000 });
	// arrows run from box edge to box edge, left to right
	const a1 = await r.doc(() => { const l = document.querySelectorAll('.mg-scene line.shape')[0]; return ['x1', 'y1', 'x2', 'y2'].map(k => +l.getAttribute(k)); });
	assert.deepEqual(a1, [165, 92, 255, 92]);
	// controls, clicked with the mouse
	const press = async i => { await r.settle(); const b = await r.rect(`.mg-scene .ctl button:nth-child(${i})`); await r.page.mouse.click(b.x + b.w / 2, b.y + b.h / 2); await sleep(60); };
	await press(1); assert.equal((await scene()).n, '2 / 3');
	await press(1); assert.equal((await scene()).n, '1 / 3');
	await press(1); assert.equal((await scene()).n, '1 / 3', 'Prev stops at the first step');
	await press(3); assert.equal((await scene()).n, '2 / 3');
	await press(4); assert.equal((await scene()).btns[3], '2×');
	await press(4); assert.equal((await scene()).btns[3], '1×');
	await press(4); assert.equal((await scene()).btns[3], '1.5×');
	// the whole explainer, controls included, was scrolled clear of the ask bar
	const whole = await r.rect('.mg-scene'), bar = await r.ev(() => document.getElementById('askbar').getBoundingClientRect().top);
	assert.ok(whole.y + whole.h <= bar, `explainer ends at ${Math.round(whole.y + whole.h)}, ask bar starts at ${Math.round(bar)}`);
	const svg = await r.rect('.mg-scene svg');
	assert.ok(svg.w > 400 && svg.h > 100, `stage is visible (${Math.round(svg.w)}x${Math.round(svg.h)})`);
	await r.shot('draw-scene');
});

test('a stored explainer is restored after a reload, paused on its first step', async () => {
	await r.page.reload({ waitUntil: 'domcontentloaded' });
	await r.page.waitForFunction('document.documentElement.dataset.ready === "1"');
	const s = await r.doc(() => { const s = document.querySelector('.mg-scene'); return s && { n: s.querySelector('.n').textContent, play: s.querySelector('.ctl button:nth-child(2)').textContent }; });
	assert.deepEqual(s, { n: '1 / 3', play: 'Play' });
	await sleep(2600);
	assert.equal(await r.doc(() => document.querySelector('.mg-scene .n').textContent), '1 / 3', 'it does not start by itself');
});

test('with audio on, each step of an explainer is spoken and the picture waits for the voice', async () => {
	await r.ev(() => window.__margin.statusReady);
	await r.page.click('#audio');
	const n0 = mistral.calls.filter(c => c.path === '/v1/audio/speech').length;
	await r.click(P, 22);
	await r.ask('animate it once more');
	await r.frame().waitForFunction(() => [...document.querySelectorAll('.mg-scene')].at(-1).querySelector('.ctl button:nth-child(2)').textContent === 'Replay', { timeout: 15e3 });
	const said = mistral.calls.filter(c => c.path === '/v1/audio/speech').slice(n0).map(c => c.body.input);
	assert.deepEqual(said, ['The input x enters.', 'It is multiplied by the weight w.', 'The product is 6.']);
	await r.page.click('#audio');
	assert.deepEqual(r.errors, []);
});
