/**
 * coach.test.js - the coach policy, the attention rules and the placement table (web/lib/coach.js).
 *
 * The first eleven tests are the 34 scripted checks of the research's policy program, one for
 * one, against a scripted clock: no timer runs. The rest check what the page adds to it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CoachPolicy, DEFAULTS, EAGER, PAGE, configFor, Attention, ATTENTION, gazeSide, sideOf, placeOf, lineDiff, changeSince, codeWindow, planProposal, applyPlan } from '../../web/lib/coach.js';

let checks = 0;
const ok = (what, got, want) => { assert.deepEqual(got, want, what); checks++; };
const S = 1000, M = 60 * S;
/** typeLines() - @lines lines typed from @t0, ten keys a line. Return: the time of the last key. */
const typeLines = (P, t0, lines, perLineMs = 3000) => { let t = t0; for (let i = 0; i < lines * 10; i++) { P.input('key:editor', t, 0.1); t += perLineMs / 10; } return t - perLineMs / 10; };

test('1. typing: nothing is due, however much changed', () => {
	const P = new CoachPolicy(); const last = typeLines(P, 0, 6);
	ok('while typing (0.5 s after a key)', P.due(last + 500), { no: 'typing' });
	ok('a 10 s pause is still a thinking pause', P.due(last + 10 * S), { no: 'nothing to say about' });
	ok('a 15 s pause after 6 changed lines', P.due(last + 15 * S), { event: 'pause' });
});

test('2. a pause after too little change is not a boundary', () => {
	const P = new CoachPolicy(); const last = typeLines(P, 0, 2);
	ok('a 60 s pause after 2 changed lines', P.due(last + 60 * S), { no: 'nothing to say about' });
});

test('3. reading the document: keys in the document never start a turn', () => {
	const P = new CoachPolicy(); typeLines(P, 0, 6); P.input('key:doc', 40 * S); P.input('scroll', 41 * S);
	ok('the last key went to the document', P.due(100 * S), { no: 'nothing to say about' });
});

test('4. a reply that arrives after the reader typed again is thrown away', () => {
	const P = new CoachPolicy(); const last = typeLines(P, 0, 6); const t = last + 15 * S;
	P.request(t, 'pause'); P.input('key:editor', t + 1 * S, 0.1);
	ok('pause reply, reader typed since the request', P.reply(t + 3 * S, 'hint'), 'drop:stale');
	ok('and the coach is free again', P.inFlight, null);
});

test('5. a failed command: asked at once, shown only at a pause', () => {
	const P = new CoachPolicy(); const last = typeLines(P, 0, 1); P.input('key:term', last + 5 * S); P.input('fail', last + 6 * S);
	ok('1 s after the failure (output still settling)', P.due(last + 7 * S), { no: 'nothing to say about' });
	ok('1.5 s after the failure', P.due(last + 7.5 * S), { event: 'fail' });
	P.request(last + 7.5 * S, 'fail'); P.input('key:editor', last + 9 * S, 0.1);
	ok('failure hint arrives while the reader types', P.reply(last + 10 * S, 'hint'), 'hold');
	ok('0.5 s later, still typing', P.retry(last + 10.5 * S), 'hold');
	ok('2 s after the last key', P.retry(last + 11 * S), 'show');
});

test('6. a held failure hint expires', () => {
	const P = new CoachPolicy(); P.input('key:term', 0); P.input('fail', 1 * S); P.request(3 * S, 'fail');
	for (let t = 4 * S; t < 70 * S; t += 500) P.input('key:editor', t, 0.02);
	ok('reply at 5 s, reader typing', P.reply(5 * S, 'hint'), 'hold');
	ok('reader typed for 60 s more', P.retry(72 * S), 'drop:held too long');
});

test('7. <none/> shows nothing and costs no back-off', () => {
	const P = new CoachPolicy(); const last = typeLines(P, 0, 6); P.request(last + 15 * S, 'pause');
	ok('reply <none/>', P.reply(last + 18 * S, 'none'), 'none');
	ok('back-off unchanged', [P.gapMul, P.pauseMul], [1, 1]);
	ok('next pause turn must wait for the 90 s gap', P.due(typeLines(P, last + 20 * S, 4) + 15 * S), { no: 'gap' });
});

test('8. back-off: dismissed doubles, ignored x1.5, accepted resets; three dismissals give 15 minutes of silence', () => {
	const P = new CoachPolicy();
	P.outcome(0, 'dismissed'); ok('after one dismissal: pause, gap', [P.pauseAfter() / S, P.gap('pause') / S], [30, 180]);
	P.outcome(1, 'ignored'); ok('then ignored', [P.pauseAfter() / S, P.gap('pause') / S], [45, 270]);
	P.outcome(2, 'dismissed'); P.outcome(3, 'dismissed'); ok('third dismissal in 10 min: quiet until (min)', P.quietUntil / M, 3 / 60000 + 15);
	ok('thresholds are capped', [P.pauseAfter() / S, P.gap('pause') / S], [120, 600]);
	const last = typeLines(P, 5 * M, 6); ok('silent during the quiet time (125 s pause, 6 new lines)', P.due(last + 125 * S).no, 'quiet');
	P.input('key:term', 6 * M); P.input('fail', 6 * M + S); ok('also after a failed command', P.due(6 * M + 3 * S).no, 'quiet');
	P.outcome(7 * M, 'accepted'); ok('accepted: thresholds reset', [P.pauseAfter() / S, P.gap('pause') / S], [15, 90]);
	P.input('ask', 8 * M); P.input('answered', 8 * M + 5 * S); ok('a question from the reader ends the quiet time', P.quietUntil < 0, true);
});

test('9. budgets: 12 pause turns and 8 failure turns in any 60 minutes, separately', () => {
	const P = new CoachPolicy(); let t = 0, made = 0, refused = null;
	for (let i = 0; i < 20; i++) { const last = typeLines(P, t, 4); t = last + 15 * S; const d = P.due(t); if (d.event) { P.request(t, d.event); P.reply(t + 2 * S, 'none'); made++; } else { refused = d.no; break; } t += 100 * S; }
	ok('pause turns made before the cap', [made, refused], [12, 'hour cap']);
	let fails = 0, why = null;
	for (let i = 0; i < 12; i++) { P.input('key:term', t); P.input('fail', t + S); const d = P.due(t + 3 * S); if (d.event) { P.request(t + 3 * S, d.event); P.reply(t + 5 * S, 'none'); fails++; } else { why = d.no; break; } t += 30 * S; }
	ok('failure turns still made after the pause cap, then their own cap', [fails, why], [8, 'hour cap']);
});

test('10. hints shown: one a minute, six pause hints an hour', () => {
	const P = new CoachPolicy({ minGapMs: 1000, maxPerHour: 100 }); let t = 0; const res = [];
	for (let i = 0; i < 9; i++) { const last = typeLines(P, t, 4); t = last + 15 * S; P.request(t, 'pause'); res.push(P.reply(t + 2 * S, 'hint')); t += (i === 0 ? 20 : 70) * S; }
	ok('nine pause hints in a row', res, ['show', 'drop:one a minute', 'show', 'show', 'show', 'show', 'show', 'drop:shown cap', 'drop:shown cap']);
});

test('11. away, hidden window, a question in progress, a reply that never comes', () => {
	const P = new CoachPolicy(); const last = typeLines(P, 0, 6);
	ok('no input for 181 s', P.due(last + 181 * S), { no: 'away' });
	const Q = new CoachPolicy(); const l2 = typeLines(Q, 0, 6); Q.input('hidden', l2 + S); ok('window hidden', Q.due(l2 + 20 * S), { no: 'away' });
	const R = new CoachPolicy(); const l3 = typeLines(R, 0, 6); R.input('ask', l3 + S); ok('the reader asked a question', R.due(l3 + 20 * S), { no: 'a question is being answered' });
	const T = new CoachPolicy(); const l4 = typeLines(T, 0, 6); T.request(l4 + 15 * S, 'pause'); T.input('ask', l4 + 16 * S); ok('coach reply lands during a question', T.reply(l4 + 18 * S, 'hint'), 'drop:a question came');
	const U = new CoachPolicy(); const l5 = typeLines(U, 0, 6); U.request(l5 + 15 * S, 'pause'); U.input('pointer', l5 + 30 * S); ok('request unanswered for 19 s', U.due(l5 + 34 * S), { no: 'in flight' });
	U.input('pointer', l5 + 36 * S); ok('request unanswered for 21 s: abandoned', U.due(l5 + 36 * S).no !== 'in flight', true);
});

test('the 34 checks of the research program were all made', () => { assert.equal(checks, 34); });

test('the defaults are the numbers of the research', () => {
	assert.deepEqual([DEFAULTS.typingMs, DEFAULTS.pauseMs, DEFAULTS.pauseMinLines, DEFAULTS.failSettleMs, DEFAULTS.minGapMs, DEFAULTS.minGapFailMs, DEFAULTS.maxPerHour, DEFAULTS.maxFailPerHour, DEFAULTS.maxShownPerHour, DEFAULTS.shownGapMs, DEFAULTS.awayMs, DEFAULTS.replyTimeoutMs],
		[2000, 15000, 3, 1500, 90000, 20000, 12, 8, 6, 60000, 180000, 20000]);
	assert.deepEqual([DEFAULTS.backoffDismiss, DEFAULTS.backoffIgnore, DEFAULTS.quietAfter, DEFAULTS.quietWindowMs, DEFAULTS.quietMs, DEFAULTS.holdFailMs], [2, 1.5, 3, 600000, 900000, 60000]);
});

test('settings: calm is the defaults; eager waits 8 s with gaps of 30 s and 10 s and budgets up to the server\'s ceiling; neither plans what the server would refuse', () => {
	assert.deepEqual(configFor('calm'), { ...DEFAULTS, ...PAGE });
	assert.deepEqual([PAGE.passageMs, PAGE.followGapMs, PAGE.followHoldMs, PAGE.hintMs, PAGE.acceptMs, PAGE.backMs, PAGE.notesPerHour], [2000, 10000, 20000, 120000, 60000, 30000, 2]);
	const e = configFor('eager', { maxPerHour: 20, minGapSeconds: 15 });
	assert.deepEqual([e.pauseMs, e.minGapMs, e.minGapFailMs, e.maxPerHour, e.maxFailPerHour, e.maxShownPerHour, e.shownGapMs], [8000, 30000, 15000, 20, 20, 20, 30000], 'the failure gap is the server\'s 15 s, not 10');
	assert.equal(configFor('eager', { maxPerHour: 20, minGapSeconds: 0 }).minGapFailMs, EAGER.minGapFailMs);
	const c = configFor('calm', { maxPerHour: 5, minGapSeconds: 120 });
	assert.deepEqual([c.maxPerHour, c.maxFailPerHour, c.minGapMs, c.minGapFailMs], [5, 5, 120000, 120000], 'a lower ceiling and a longer gap of the server are taken over');
	// config.json: only numbers of known names are taken
	const t = configFor('calm', { maxPerHour: 60 }, { pauseMs: 700, typingMs: 300, nonsense: 1, minGapMs: 'soon', caps: false, passageMs: 150 });
	assert.deepEqual([t.pauseMs, t.typingMs, t.minGapMs, t.caps, 'nonsense' in t, t.passageMs], [700, 300, 90000, false, false, 150]);
	// eager reaches a pause turn sooner, and both make one after enough change
	const P = new CoachPolicy(e), last = typeLines(P, 0, 4);
	assert.deepEqual([P.due(last + 7 * S), P.due(last + 8 * S)], [{ no: 'nothing to say about' }, { event: 'pause' }]);
});

test('the page counts changed lines itself; the Hint key is outside every budget, ends the silence after dismissals, and its reply is always shown', () => {
	const P = new CoachPolicy();
	P.input('key:editor', 0); P.lines(2); assert.deepEqual(P.due(20 * S), { no: 'nothing to say about' });
	P.lines(3); assert.deepEqual(P.due(20 * S), { event: 'pause' }, 'three lines differ from the text of the last coach turn');
	for (const t of [1, 2, 3]) P.outcome(t, 'dismissed');
	assert.equal(P.due(20 * S).no, 'quiet'); assert.ok(P.quiet(20 * S) > 20 * S);
	P.snooze(20 * S, 5 * M);
	P.asked(21 * S);
	assert.deepEqual([P.quietUntil < 0, P.gapMul, P.pauseMul, P.reqs.length], [true, 1, 1, 0], 'not counted, back-off taken back');
	assert.equal(P.due(22 * S).no, 'in flight');
	P.input('key:editor', 22 * S);
	assert.equal(P.reply(23 * S, 'hint'), 'show', 'shown although the reader typed since: the reader asked for it');
	assert.equal(P.due(60 * S).no, 'quiet', 'the Quiet the reader chose is still on');
	P.snooze(60 * S, 0); assert.equal(P.quiet(61 * S), 0);
	// the server refused a turn: nothing is asked before its wait is over
	const Q = new CoachPolicy(); typeLines(Q, 0, 4); Q.request(40 * S, 'pause'); Q.refused(); Q.defer(40 * S, 15 * S);
	assert.deepEqual([Q.reqs.length, Math.round(Q.changed), Q.inFlight], [0, 4, null], 'the refused request is not counted and the change still stands');
	assert.deepEqual([Q.due(50 * S), Q.due(56 * S)], [{ no: 'the server said wait' }, { event: 'pause' }]);
});

test('attention: the first rule that applies says where the reader works', () => {
	const A = new Attention();
	assert.deepEqual(A.where(0), { surface: null, side: null, by: 'none', typing: false, away: false });
	A.note('focus', 'editor', 0); A.note('key', 'editor', 1000);
	assert.deepEqual(A.where(2500), { surface: 'editor', side: 'side', by: 'typing', typing: true, away: false }, '1. a key under 2 s ago');
	assert.deepEqual(A.where(3100), { surface: 'editor', side: 'side', by: 'focus', typing: false, away: false }, '2. the keyboard is there and a key under 30 s ago');
	A.note('pointer', 'doc', 20000);
	assert.equal(A.where(21000).by, 'focus', 'the keyboard outranks the pointer');
	assert.deepEqual([A.where(32000).side, A.where(32000).by], ['doc', 'last'], 'key 31 s old, pointer 12 s old: the last input');
	A.note('pointer', 'side', 40000); assert.deepEqual([A.where(41000).side, A.where(41000).by, A.where(41000).surface], ['side', 'pointer', 'side'], '3. the pointer under 8 s ago');
	A.note('scroll', 'doc', 50000); assert.deepEqual([A.where(51000).side, A.where(51000).by], ['doc', 'scroll'], '4. a scroll under 3 s ago');
	// 5. gaze: only after 600 ms on one side, only while fresh
	A.gaze('side', 60000); assert.equal(A.where(60100).by, 'last');
	A.gaze('side', 60700); assert.deepEqual([A.where(60800).side, A.where(60800).by], ['side', 'gaze']);
	assert.equal(A.where(62300).by, 'last', 'an estimate 1.6 s old is not used');
	A.gaze('side', 63000); A.gaze(null, 63100); A.gaze('side', 63200); A.gaze('side', 63700);
	assert.equal(A.where(63750).by, 'last', 'a look inside the band starts the 600 ms again');
	// 6. the last input, and away after 180 s
	assert.deepEqual([A.where(100000).side, A.where(100000).away], ['doc', false]);
	assert.equal(A.where(50000 + 180001).away, true);
	A.note('key', 'ask', 300000); assert.deepEqual([A.where(300500).surface, A.where(300500).side], ['ask', 'doc'], 'the ask line belongs to the document\'s half');
	A.note('hidden', null, 301000); assert.equal(A.where(301100).away, true, 'a hidden window: away');
	assert.deepEqual(['editor', 'term', 'side', 'doc', 'ask', 'nowhere'].map(sideOf), ['side', 'side', 'side', 'doc', 'doc', null]);
});

test('gaze tells the halves apart only beyond 2 sigma of the divider, and not at all with an error over 60 px', () => {
	assert.equal(gazeSide({ x: 1000, sigma: 28 }, 940), 'side', '60 px beyond, band 56 px');
	assert.equal(gazeSide({ x: 990, sigma: 28 }, 940), null, '50 px beyond: inside the band');
	assert.equal(gazeSide({ x: 800, sigma: 60 }, 940), 'doc');
	assert.equal(gazeSide({ x: 400, sigma: 61 }, 940), null, 'sigma over 60 px');
	assert.equal(gazeSide({ x: 400, sigma: 160 }, 940), null);
	assert.equal(gazeSide(null, 940), null);
	assert.equal(ATTENTION.gazeBand * 28 * 2, 112, 'the band is 112 px wide at the least error');
});

test('where an output goes: a hint under the code, a scroll only while the reader is at the code, a note never at the passage being read', () => {
	const at = { coach: true, side: 'side', file: '01_mlp.py', codeShown: true, reading: ['b3', 'b4', 'b5'], scrollOk: true };
	assert.deepEqual(placeOf({ tag: 'hint', file: '01_mlp.py' }, at), { place: 'strip', mark: 'gutter' });
	assert.deepEqual(placeOf({ tag: 'hint', file: '02_attn.py' }, at), { place: 'strip', mark: 'tab' }, 'another file: no change of file, a link and a mark on the tab');
	assert.deepEqual(placeOf({ tag: 'hint', file: '01_mlp.py' }, { ...at, codeShown: false }), { place: 'strip', mark: 'tab' }, 'the pane on another tab');
	assert.equal(placeOf({ tag: 'goto', block: 'b9' }, at).place, 'reveal');
	assert.equal(placeOf({ tag: 'goto', block: 'b9' }, { ...at, side: 'doc' }).place, 'link', 'the reader reads the document: a link, not a scroll');
	assert.equal(placeOf({ tag: 'goto', block: 'b9' }, { ...at, side: null }).place, 'link', 'unknown: a link');
	assert.equal(placeOf({ tag: 'goto', block: 'b9' }, { ...at, scrollOk: false }).place, 'link', 'scrolled by hand a moment ago');
	assert.equal(placeOf({ tag: 'goto', block: 'b9' }, { coach: false, side: 'doc' }).place, 'reveal', 'in an answer the reader asked for it scrolls');
	assert.equal(placeOf({ tag: 'note', block: 'b9' }, at).place, 'doc');
	assert.equal(placeOf({ tag: 'note', block: 'b4' }, at).place, 'held', 'the passage being read');
	assert.equal(placeOf({ tag: 'note', block: 'b5' }, at).place, 'held', 'its neighbour');
	assert.equal(placeOf({ tag: 'open' }, at).place, 'none');
});

test('the change since the last coach turn: hunks with their line in the new text, and a count of changed lines', () => {
	const a = 'import numpy as np\n\ndef f(x):\n    return x\n', b = 'import numpy as np\n\ndef f(x, w):\n    y = x @ w\n    return y\n\nprint(f(1, 2))\n';
	const c = changeSince(a, b);
	assert.deepEqual(c.hunks, [{ line: 3, del: ['def f(x):', '    return x'], add: ['def f(x, w):', '    y = x @ w', '    return y', '', 'print(f(1, 2))'] }]);
	assert.equal(c.lines, 5);
	assert.deepEqual(changeSince(a, a), { lines: 0, hunks: [] });
	assert.deepEqual(changeSince('a\nb\nc\nd\n', 'a\nc\nd\ne\n'), { lines: 2, hunks: [{ line: 2, del: ['b'], add: [] }, { line: 4, del: [], add: ['e'] }] }, 'a line taken out counts as one changed line');
	assert.deepEqual(lineDiff(['a', 'b', 'c'], ['a', 'x', 'c']), [[' ', 'a'], ['-', 'b'], ['+', 'x'], [' ', 'c']]);
	// two long texts with nothing in common: not aligned, still correct
	const x = Array.from({ length: 600 }, (_, i) => 'x' + i), y = Array.from({ length: 600 }, (_, i) => 'y' + i);
	const rows = lineDiff(x, y); assert.deepEqual([rows.length, rows[0], rows[1199]], [1200, ['-', 'x0'], ['+', 'y599']]);
	assert.deepEqual(codeWindow('1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n21\n22\n23\n24\n25', 14), { from: 2, lines: ['2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21', '22'] }, '12 lines above the caret, 8 below');
	assert.deepEqual(codeWindow('a\nb', 1), { from: 1, lines: ['a', 'b'] });
});

test('a proposal is a plan: at a line, at the end, or in place of lines; nothing changes until it is applied', () => {
	const text = 'a = 1\nb = 2\nc = 3\n';
	const end = planProposal(text, { at: 'end', code: 'def total():\n    return a + b\n' });
	assert.deepEqual([end.start, end.end, end.del, end.add], [4, 3, [], ['def total():', '    return a + b']]);
	assert.equal(applyPlan(text, end), 'a = 1\nb = 2\nc = 3\ndef total():\n    return a + b\n');
	assert.equal(applyPlan('a = 1', planProposal('a = 1', { at: 'end', code: 'b = 2' })), 'a = 1\nb = 2\n', 'a text without a last line break gets one first');
	assert.equal(applyPlan('', planProposal('', { at: 'new', code: 'x = 1\n' })), 'x = 1\n', 'a new file');
	const at2 = planProposal(text, { at: '2', code: 'z = 0' });
	assert.deepEqual([at2.start, at2.end], [2, 1]); assert.equal(applyPlan(text, at2), 'a = 1\nz = 0\nb = 2\nc = 3\n', 'the line that was there moves down');
	assert.equal(applyPlan(text, planProposal(text, { at: '9', code: 'z = 0' })), 'a = 1\nb = 2\nc = 3\nz = 0\n', 'a line past the end: the end');
	const rep = planProposal(text, { replace: '2-3', code: 'b = 2\nc = 30\nd = 4\n' });
	assert.deepEqual([rep.start, rep.end, rep.del, rep.rows], [2, 3, ['b = 2', 'c = 3'], [[' ', 'b = 2'], ['-', 'c = 3'], ['+', 'c = 30'], ['+', 'd = 4']]]);
	assert.equal(applyPlan(text, rep), 'a = 1\nb = 2\nc = 30\nd = 4\n');
	assert.equal(applyPlan(text, planProposal(text, { replace: '1', code: 'a = 10' })), 'a = 10\nb = 2\nc = 3\n', 'one line');
	assert.equal(planProposal(text, { replace: '3-7', code: 'x' }), null, 'lines the text does not have');
	assert.equal(planProposal(text, { replace: '0-1', code: 'x' }), null);
	assert.equal(text, 'a = 1\nb = 2\nc = 3\n');
});
