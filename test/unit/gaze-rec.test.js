/**
 * gaze-rec.test.js - the test recording: protocol, file format, the simulated reader that writes
 * the same format, the evaluator and the tuner. SIMULATION throughout: no camera, no person.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { plan, at, total, header, encFrame, decFrame, parse, POSTURES, READ_TEXT } from '../../web/gaze/rec.js';
import { simulateRecording } from '../lib/recsim.js';
import { load, prepare, med } from '../lib/replay.js';
import { evaluate } from '../../scripts/gaze-eval.mjs';
import { tune } from '../../scripts/gaze-tune.mjs';

test('the protocol: three postures of dots and head movement, then reading, a stare, typing and blinks, in about three minutes', () => {
	const s = plan();
	assert.deepEqual(s.map(x => x.name), ['sit:normal', 'dots:normal', 'head:normal', 'sit:near', 'dots:near', 'head:near', 'sit:far', 'dots:far', 'head:far', 'read', 'stare', 'type', 'blink']);
	assert.equal(total(s), 187500);
	assert.deepEqual(s.filter(x => x.kind === 'dots').map(x => [x.dots.length, x.dotMs]), [[9, 1500], [9, 1500], [9, 1500]]);
	assert.deepEqual([s[9].ms, s[10].ms, s[11].ms, s[12].cues.length, s[9].prompts.length], [45000, 30000, 15000, 3, 4]);
	const q = at(s, 5000 + 3 * 1500 + 700);                       // 0.7 s into the fourth dot of the first posture
	assert.deepEqual([q.step.name, q.dot.n, Math.round(q.dot.age)], ['dots:normal', 3, 700]);
	assert.equal(at(s, 187500).done, true);
	assert.equal(total(plan({ scale: 0.5 })), 93750);
	assert.ok(READ_TEXT.join(' ').split(' ').length > 180, 'enough text for 45 s of reading');
});

test('a frame survives the file exactly: 478 landmarks as float32, the matrix, the blendshapes, the target', () => {
	const rec = { lm: Array.from({ length: 478 }, (_, i) => ({ x: Math.sin(i) * 0.5 + 0.5, y: Math.cos(i * 1.3) * 0.5 + 0.5, z: Math.sin(i * 0.7) * 0.1 })), aspect: 4 / 3, M: Array.from({ length: 16 }, (_, i) => Math.sin(i + 1) * 30), blend: Array.from({ length: 52 }, (_, i) => ({ score: i / 52 })) };
	const line = JSON.stringify(encFrame(rec, 1234.56, 4, { x: 811.26, y: 402 }, 730)), d = decFrame(JSON.parse(line));
	for (const i of [0, 33, 133, 468, 473, 477]) for (const k of ['x', 'y', 'z']) assert.equal(d.res.lm[i][k], Math.fround(rec.lm[i][k]));
	assert.deepEqual([d.t, d.s, d.tg, d.ta], [1234.6, 4, { x: 811.3, y: 402 }, 730]);
	assert.ok(d.res.matrix.data.every((v, i) => Math.abs(v - rec.M[i]) < 1e-4));
	assert.equal(d.res.blend.length, 52); assert.ok(Math.abs(d.res.blend[26] - 0.5) < 1e-6);
	assert.ok(line.length > 7600 && line.length < 8600, `${line.length} characters a frame`);
	assert.throws(() => parse('{"k":"ev","t":1,"type":"step"}\n'), /not a Margin gaze recording/);
	assert.throws(() => parse(JSON.stringify({ ...header({ t0: 0, screen: {}, win: {}, steps: [] }), v: 99 })), /version/);
});

test('the simulator writes the same format; the evaluator reads it from a gzip file written in parts', () => {
	const r = simulateRecording({ person: 2, seed: 1 }), lines = r.text.split('\n'), cut = lines.length >> 1;
	// the page sends several gzip members one after another; the server appends them
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-rec-')), 'rec-1766000000001.jsonl.gz');
	fs.writeFileSync(file, Buffer.concat([zlib.gzipSync(lines.slice(0, cut).join('\n') + '\n'), zlib.gzipSync(lines.slice(cut).join('\n'))]));
	const p = load(file); fs.rmSync(path.dirname(file), { recursive: true });
	assert.equal(p.head.sim, true); assert.equal(p.frames.length, r.frames); assert.equal(p.end.frames, r.frames);
	assert.ok(r.frames > 2400 && r.frames < 3000, `${r.frames} frames in ${r.seconds} s`);
	assert.equal(p.events.filter(e => e.type === 'click').length, 4);
	const E = evaluate(p), all = k => E.splits.filter(s => s.at !== 'ease' && s[k]).flatMap(s => s[k].px);
	assert.equal(E.splits.length, 9, 'three postures to fit at, three places to score at');
	for (const s of E.splits) assert.notEqual(s.fit, s.at, 'never scored where fitted');
	const fan = med(all('fan')), old = med(all('old')), a = med(all('a'));
	console.log(`  [simulation] one simulated recording, fitted at one posture and scored at the others: old model ${old.toFixed(0)} px, fan model ${fan.toFixed(0)} px, model A ${a.toFixed(0)} px (median single estimate)`);
	assert.ok(fan < 260, `fan model ${fan} px`); assert.ok(fan < 0.6 * old, `fan ${fan} against old ${old}`); assert.ok(Number.isFinite(a));
	assert.equal(E.blinks.blink, 3, 'three triple blinks found in the blink step');
	assert.equal(Object.keys(E.blinks).length, 1, 'and none elsewhere');
	assert.equal(E.scroll.typeHeld.px, 0); assert.equal(E.scroll.typeHeld.where.held, E.scroll.typeHeld.frames);
	assert.equal(E.scroll.read.up, 0, 'no upward glide while reading down');
	assert.ok(Number.isFinite(E.jitter.y) && Number.isFinite(E.drift.perMinY));
	assert.equal(E.zones.flat().reduce((x, y) => x + y, 0), 18);
});

test('the tuner chooses on some recordings and reports on others', () => {
	const recs = [1, 2].map(i => prepare(parse(simulateRecording({ person: i, seed: 1, scale: 0.6 }).text)));
	const r = tune({ recs: [recs[0]], at: POSTURES }, { recs: [recs[1]], at: POSTURES });
	assert.ok([0.002, 0.006, 0.02].includes(r.fan.chosen.lambda) && [30, 60, 120].includes(r.fan.chosen.sigmaC));
	assert.ok(r.fan.held.tuned.n > 300 && Number.isFinite(r.fan.held.tuned.median) && Number.isFinite(r.fan.held.default.median));
	assert.ok(r.a.held.tuned.n > 300);
});
