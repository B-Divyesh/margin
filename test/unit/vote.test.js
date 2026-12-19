/**
 * vote.test.js - the block in focus under eye-tracking noise.
 *
 * A page of blocks 60 px high. The reader looks at a fixed line; each estimate is that line plus
 * normal noise. Counted: how often the block in focus changes in one minute, with one estimate
 * alone (nearest block) and with FocusVote.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { weightsNear, FocusVote } from '../../web/lib/vote.js';

const rects = Array.from({ length: 30 }, (_, i) => ({ id: 'b' + i, top: i * 60, bottom: i * 60 + 60 }));
function rng(seed) { let s = seed >>> 0; const u = () => ((s = (s * 1664525 + 1013904223) >>> 0) + 0.5) / 2 ** 32; return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u()); }

/** run() - look at @line(t) for @secs at @fps with noise @sd; return changes of focus per minute and the share of time on the true block. */
export function run({ line, secs = 60, fps = 10, sd = 17, sigma = 28, seed = 1, vote = true }) {
	const gauss = rng(seed), v = new FocusVote();
	let cur = null, changes = 0, right = 0, n = 0, firstRightAt = null;
	for (let t = 0; t < secs * 1000; t += 1000 / fps) {
		const y = line(t), near = weightsNear(rects, y + gauss() * sd, sigma);
		const id = vote ? v.push(near, t)?.id : near[0]?.id;
		if (cur !== null && id !== cur) changes++;
		cur = id; n++;
		const truth = 'b' + Math.floor(y / 60);
		if (id === truth) { right++; firstRightAt ??= t; } else if (firstRightAt !== null && t - firstRightAt < 0) firstRightAt = null;
	}
	return { perMin: changes * 60 / secs, share: right / n };
}

test('weights: the block under the line weighs most; weights sum to 1; far blocks are left out', () => {
	const w = weightsNear(rects, 150, 28);
	assert.equal(w[0].id, 'b2');
	assert.ok(Math.abs(w.reduce((s, o) => s + o.weight, 0) - 1) < 1e-9);
	assert.ok(w.every(o => ['b0', 'b1', 'b2', 'b3', 'b4'].includes(o.id)), w.map(o => o.id).join());
	assert.deepEqual(weightsNear(rects, 181, 28).slice(0, 2).map(o => o.id), ['b3', 'b2'], 'just under a boundary, the neighbour above is the second guess');
	assert.deepEqual(weightsNear([], 100), []);
});

test('near a boundary one estimate alone flickers; the vote holds', () => {
	const rows = [];
	for (const off of [30, 15, 8, 3]) {                    // px from the boundary into block b5
		const line = () => 5 * 60 + off;
		const raw = [1, 2, 3, 4, 5].map(seed => run({ line, seed, vote: false })), vot = [1, 2, 3, 4, 5].map(seed => run({ line, seed }));
		const mean = (a, k) => a.reduce((s, x) => s + x[k], 0) / a.length;
		rows.push({ off, raw: mean(raw, 'perMin'), vote: mean(vot, 'perMin'), rawShare: mean(raw, 'share'), voteShare: mean(vot, 'share') });
	}
	console.log('  px inside block | changes of focus per minute: one estimate, vote | time on the true block: one estimate, vote');
	for (const r of rows) console.log(`  ${String(r.off).padStart(15)} | ${r.raw.toFixed(1).padStart(12)}, ${r.vote.toFixed(1).padStart(6)} | ${(r.rawShare * 100).toFixed(0).padStart(6)} %, ${(r.voteShare * 100).toFixed(0)} %`);
	for (const r of rows) {
		assert.ok(r.vote <= r.raw / 4 + 1, `${r.off} px: ${r.vote.toFixed(1)} changes per minute against ${r.raw.toFixed(1)}`);
		assert.ok(r.voteShare >= r.rawShare - 0.02, `${r.off} px: voting does not make the choice worse`);
	}
	assert.ok(rows[0].vote < 1 && rows[0].voteShare > 0.99, 'in the middle of a block the focus does not move');
	assert.ok(rows[1].vote < 6, 'a quarter of the way in: a few changes per minute at most');
});

test('a real move to another block is followed within 0.6 s', () => {
	const delays = [];
	for (let seed = 1; seed <= 20; seed++) {
		const gauss = rng(seed), v = new FocusVote();
		let at = null;
		for (let t = 0; t < 6000; t += 100) {
			const y = t < 3000 ? 5 * 60 + 30 : 9 * 60 + 30;          // jump four blocks down at t = 3 s
			const id = v.push(weightsNear(rects, y + gauss() * 17, 28), t).id;
			if (t >= 3000 && at === null && id === 'b9') at = t - 3000;
			if (t >= 4000) assert.equal(id, 'b9', `seed ${seed}: settled on the new block`);
		}
		delays.push(at);
	}
	delays.sort((a, b) => a - b);
	console.log(`  focus follows a jump after ${delays[0]} to ${delays[delays.length - 1]} ms (median ${delays[10]} ms, 20 runs at 10 estimates per second)`);
	assert.ok(delays[delays.length - 1] <= 600);
});

test('reading down the page: the focus goes block by block, never back', () => {
	for (let seed = 1; seed <= 5; seed++) {
		const gauss = rng(seed), v = new FocusVote();
		let last = -1, back = 0, seen = new Set();
		for (let t = 0; t < 45000; t += 100) {
			const y = 30 + t * 0.02;                                 // 20 px per second: a block every 3 s
			const i = +v.push(weightsNear(rects, y + gauss() * 17, 28), t).id.slice(1);
			if (i < last) back++;
			last = i; seen.add(i);
		}
		assert.ok(back <= 2, `seed ${seed}: went back ${back} times in 45 s`);
		assert.ok(seen.size >= 15, `seed ${seed}: ${seen.size} blocks were in focus`);
	}
});

test('after the eyes were away the vote starts again', () => {
	const v = new FocusVote();
	for (let t = 0; t < 1000; t += 100) v.push(weightsNear(rects, 330, 28), t);
	assert.equal(v.push(weightsNear(rects, 330, 28), 1000).id, 'b5');
	assert.equal(v.push(weightsNear(rects, 930, 28), 4000).id, 'b15', 'no lag from scores that are 3 s old');
	assert.equal(v.push([], 4100).id, 'b15', 'an estimate with nothing near it leaves the focus where it is');
	assert.equal(new FocusVote().push([], 0), null);
});
