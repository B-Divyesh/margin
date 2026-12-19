import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeScene, stateAt, extractJson, connect, bounds, stepSeconds, trajectory, flightMs } from '../../web/lib/scene.js';

const GOOD = { w: 640, h: 200, items: [
	{ id: 'x', type: 'box', x: 40, y: 70, w: 120, h: 44, text: 'x = 2' },
	{ id: 'w', type: 'box', x: 260, y: 70, w: 120, h: 44, text: 'w = 3' },
	{ id: 'y', type: 'circle', x: 520, y: 92, r: 30, text: '?' },
	{ id: 'a1', type: 'arrow', from: 'x', to: 'w' }, { id: 'a2', type: 'arrow', from: 'w', to: 'y' } ],
steps: [{ say: 'The input x enters.', show: ['x'] }, { say: 'It is multiplied by w.', show: ['w', 'a1'], highlight: ['w'] }, { say: 'The product is 6.', show: ['y', 'a2'], set: { y: '6' }, highlight: ['y'], move: { x: { x: 60, y: 20 } } }] };

test('extractJson finds the object inside fences and prose', () => {
	assert.deepEqual(extractJson('```json\n{"a": {"b": "}"}}\n```'), { a: { b: '}' } });
	assert.deepEqual(extractJson('Here: {"s":"a \\"q\\" {"} trailing'), { s: 'a "q" {' });
	assert.equal(extractJson('no json'), null); assert.equal(extractJson('{"broken": '), null);
});

test('a good scene passes through and plays step by step', () => {
	const { ok, scene } = normalizeScene(JSON.stringify(GOOD));
	assert.equal(ok, true); assert.equal(scene.items.length, 5); assert.equal(scene.steps.length, 3);
	const vis = i => [...stateAt(scene, i)].filter(([, s]) => s.visible).map(([id]) => id).sort();
	assert.deepEqual(vis(0), ['x']);
	assert.deepEqual(vis(1), ['a1', 'w', 'x']);
	assert.deepEqual(vis(2), ['a1', 'a2', 'w', 'x', 'y']);
	const s2 = stateAt(scene, 2);
	assert.equal(s2.get('y').text, '6'); assert.equal(s2.get('y').highlight, true); assert.equal(s2.get('w').highlight, false, 'highlight lasts one step');
	assert.deepEqual([s2.get('x').x, s2.get('x').y], [60, 20]);
	assert.equal(stateAt(scene, 1).get('y').text, '?', 'earlier steps do not see later changes');
	assert.deepEqual(vis(99), vis(2), 'past the end stays on the last step');
});

test('bad scenes are repaired or refused, never thrown', () => {
	assert.equal(normalizeScene('nope').ok, false);
	assert.equal(normalizeScene({ items: [] }).ok, false);
	assert.equal(normalizeScene({ items: [{ type: 'hexagon' }, null, 5] }).ok, false);
	const { ok, scene } = normalizeScene({ w: 99999, h: -5, items: [
		{ id: 'a', type: 'box', x: 5000, y: -40, text: 'x'.repeat(500) }, { id: 'a', type: 'box', text: 'duplicate id' },
		{ type: 'box', text: 'no position' }, { id: 'c', type: 'circle', x: 100, y: 100, r: 9999 },
		{ id: 'dangling', type: 'arrow', from: 'a', to: 'nowhere' }, { id: 'self', type: 'arrow', from: 'a', to: 'a' }, { id: 'ok', type: 'arrow', from: 'a', to: 'c' },
		{ id: 'm', type: 'matrix', rows: [[1, 2.123456], [3, 4]], label: 'W' }, { id: 'm2', type: 'matrix', rows: 'bad' } ],
	steps: [{ say: 'one', show: ['a', 'ghost'], set: { ghost: 'x', a: 'A' }, move: { a: { x: 'NaN' }, ok: { x: 1, y: 1 } } }, 'junk', { show: 'all' }] });
	assert.equal(ok, true);
	assert.equal(scene.w, 960); assert.equal(scene.h, 120);
	assert.deepEqual(scene.items.map(i => i.id), ['a', 'i1', 'c', 'ok', 'm']);
	const a = scene.items[0]; assert.equal(a.text.length, 90);
	for (const it of scene.items.filter(i => !('from' in i))) { const b = bounds(it); assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.w <= scene.w + 1e-9 && b.y + b.h <= scene.h + 1e-9, `${it.id} on stage: ${JSON.stringify(b)}`); }
	assert.equal(scene.items.at(-1).rows[0][1], '2.123');
	assert.deepEqual(scene.steps[0].show, ['a']); assert.deepEqual(scene.steps[0].set, { a: 'A' }); assert.deepEqual(scene.steps[0].move, {});
	assert.equal(scene.steps.length, 2); assert.equal(scene.steps[1].show.length, 5);
});

test('a scene whose steps show nothing shows everything in step one', () => {
	const { scene } = normalizeScene({ items: [{ id: 'a', type: 'text', x: 50, y: 50, text: 'hi' }], steps: [{ say: 'look' }] });
	assert.deepEqual(scene.steps[0].show, ['a']);
	const { scene: s2 } = normalizeScene({ items: [{ id: 'a', type: 'text', x: 50, y: 50, text: 'hi' }] });
	assert.equal(s2.steps.length, 1); assert.deepEqual(s2.steps[0].show, ['a']);
});

test('an arrow hides when either end is hidden', () => {
	const { scene } = normalizeScene({ items: GOOD.items, steps: [{ show: ['x', 'w', 'a1'] }, { hide: ['w'] }] });
	assert.equal(stateAt(scene, 0).get('a1').visible, true);
	assert.equal(stateAt(scene, 1).get('a1').visible, false);
});

test('connectors meet box edges and never run backwards', () => {
	const a = { x: 0, y: 0, w: 100, h: 40 }, b = { x: 300, y: 0, w: 100, h: 40 };
	assert.deepEqual(connect(a, b), { x1: 105, y1: 20, x2: 295, y2: 20 });
	const v = connect(a, { x: 0, y: 200, w: 100, h: 40 });
	assert.deepEqual(v, { x1: 50, y1: 45, x2: 50, y2: 195 });
	assert.equal(connect(a, { x: 50, y: 10, w: 100, h: 40 }), null, 'overlapping boxes get no connector');
	assert.equal(connect(a, a), null);
});

test('caption time follows its length', () => {
	assert.equal(stepSeconds({ say: 'Short.' }), 2.2);
	assert.ok(Math.abs(stepSeconds({ say: 'one two three four five six seven eight nine ten eleven twelve' }) - 4.8) < 1e-9);
});

test('the pointer path starts and ends exactly, eases, and never overshoots', () => {
	const p0 = { x: 900, y: 600 }, p1 = { x: 200, y: 150 };
	assert.deepEqual(trajectory(p0, p1, 0), p0);
	const end = trajectory(p0, p1, 1);
	assert.ok(Math.abs(end.x - p1.x) < 1e-9 && Math.abs(end.y - p1.y) < 1e-9);
	const total = Math.hypot(p1.x - p0.x, p1.y - p0.y);
	let prev = 0, maxStep = 0;
	for (let i = 1; i <= 100; i++) {
		const p = trajectory(p0, p1, i / 100);
		const along = ((p.x - p0.x) * (p1.x - p0.x) + (p.y - p0.y) * (p1.y - p0.y)) / total;       // progress along the straight line
		assert.ok(along >= prev - 1e-9, `monotonic at ${i}`);
		assert.ok(along <= total + 1e-9, `no overshoot at ${i}`);
		maxStep = Math.max(maxStep, along - prev); prev = along;
		const off = Math.abs((p.x - p0.x) * (p1.y - p0.y) - (p.y - p0.y) * (p1.x - p0.x)) / total;   // distance from the straight line
		assert.ok(off <= 40 + 1e-9, `bow stays within 40 px (${off})`);
	}
	const first = trajectory(p0, p1, 0.01), last = trajectory(p0, p1, 0.99);
	assert.ok(Math.hypot(first.x - p0.x, first.y - p0.y) < maxStep, 'starts slower than its top speed');
	assert.ok(Math.hypot(last.x - p1.x, last.y - p1.y) < maxStep, 'arrives slower than its top speed');
	assert.equal(trajectory(p0, p0, 0.5).x, p0.x);
	assert.equal(flightMs({ x: 0, y: 0 }, { x: 10, y: 0 }), 320); assert.equal(flightMs({ x: 0, y: 0 }, { x: 5000, y: 0 }), 900);
});
