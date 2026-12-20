/**
 * coach.js - when the coach may ask Claude without being asked, where the reader is working,
 * and where an answer may be drawn.
 *
 * Pure: no DOM, no timers, no network. The page (web/coach.js) feeds these what the reader does
 * and asks them questions; test/unit/coach.test.js runs them against a scripted clock.
 *
 *   reader input ─▶ CoachPolicy.input(kind, t) ─▶ due(t)   ─▶ {event} | {no: reason}
 *                                              └▶ reply(t) ─▶ 'show' | 'hold' | 'drop:<why>' | 'none'
 *   reader input ─▶ Attention.note(kind, surface, t) ─▶ where(t) ─▶ {surface, side, typing, away, by}
 *   an output    ─▶ placeOf(out, at) ─▶ {place, mark}            the WHERE table
 *
 * Sources of the numbers: README section 7.10.
 */
export const DEFAULTS = {
	typingMs: 2000,            // a key within this time: the reader is typing; nothing new is shown or asked
	pauseMs: 15000,            // idle after typing before a "pause" turn; the end of a "micro pause" (2-15 s)
	pauseMaxMs: 120000,
	failSettleMs: 1500,        // terminal output quiet this long after a failed command
	saveMinLines: 3,           // changed lines since the last coach turn that make a save worth a turn
	saveWindowMs: 5000,        // a save counts as a boundary for this long
	pauseMinLines: 3,          // changed lines since the last coach turn that make a pause worth a turn
	minGapMs: 90000,           // from any coach request to the next pause or save request
	minGapFailMs: 20000,       // a failed command may follow sooner
	gapMaxMs: 600000,
	maxPerHour: 12,            // coach requests at a pause or a save, in any 60 minutes
	maxFailPerHour: 8,         // coach requests after a failed command, in any 60 minutes (own budget)
	maxShownPerHour: 6,        // hints shown at a pause or a save; failure hints are bounded by maxFailPerHour
	shownGapMs: 60000,         // at most one unasked hint a minute
	awayMs: 180000,            // no input this long: away (end of a "short pause", 15-180 s)
	holdFailMs: 60000,         // a failure hint that arrives while the reader types waits this long at most
	replyTimeoutMs: 20000,     // a request with no reply after this long is abandoned (the page stops the turn)
	backoffDismiss: 2, backoffIgnore: 1.5,
	quietAfter: 3, quietWindowMs: 600000, quietMs: 900000,     // 3 dismissals in 10 min: silent for 15 min
	pause: true, save: true, fail: true, caps: true, backoff: true,
};

/** What "eager" changes. Its budgets are the server's ceiling (configFor()). */
export const EAGER = { pauseMs: 8000, minGapMs: 30000, minGapFailMs: 10000, shownGapMs: 30000 };

/** The page's own waits (web/coach.js, web/walk.js): what is local, and how long a hint and a link stay. */
export const PAGE = {
	passageMs: 2000,           // the caret rests this long before the passage of its code is looked up (no Claude call)
	followGapMs: 10000,        // the document follows the code at most once in this time
	followHoldMs: 20000,       // and not at all this long after the reader scrolled the document by hand
	hintMs: 120000,            // a hint nobody touched goes after this long: ignored
	acceptMs: 60000,           // the hinted line edited within this time: accepted
	linkMs: 120000,            // a goto shown as a link is offered this long
	backMs: 30000,             // the way back after a goto is offered this long
	notesPerHour: 2,           // notes a coach turn may put into the document, in any 60 minutes
};

/**
 * configFor() - the numbers of one coach setting.
 * @mode: 'calm' (the defaults) or 'eager'.
 * @server: {maxPerHour, minGapSeconds} as GET coach/log states them: the ceilings the server holds.
 * @over: numbers of config.json (coach.policy), by the names of DEFAULTS; a test shortens the waits here.
 *
 * Return: a configuration for CoachPolicy. A request the server would refuse is not planned:
 * no gap is shorter than the server's, no budget larger than its number per hour.
 */
export function configFor(mode, server = {}, over = {}) {
	const c = { ...DEFAULTS, ...(mode === 'eager' ? EAGER : {}) };
	const ceil = Number.isFinite(server.maxPerHour) ? server.maxPerHour : 20, gap = (Number(server.minGapSeconds) || 0) * 1000;
	if (mode === 'eager') c.maxPerHour = c.maxFailPerHour = c.maxShownPerHour = ceil;
	else { c.maxPerHour = Math.min(c.maxPerHour, ceil); c.maxFailPerHour = Math.min(c.maxFailPerHour, ceil); }
	c.minGapMs = Math.max(c.minGapMs, gap); c.minGapFailMs = Math.max(c.minGapFailMs, gap);
	Object.assign(c, PAGE);
	for (const [k, v] of Object.entries(over || {})) if (k in c && typeof v === typeof c[k]) c[k] = v;
	return c;
}

export class CoachPolicy {
	constructor(cfg = {}) {
		this.c = { ...DEFAULTS, ...cfg };
		this.lastKey = -1e12; this.lastEditorKey = -1e12; this.lastInput = -1e12; this.keySurface = 'doc';
		this.changed = 0; this.lastReq = -1e12; this.reqs = []; this.shown = []; this.dismissals = [];
		this.gapMul = 1; this.pauseMul = 1; this.quietUntil = -1e12; this.snoozeUntil = -1e12; this.deferUntil = -1e12;
		this.fail = null; this.save = null; this.hidden = false; this.direct = false; this.inFlight = null; this.held = null;
	}
	/** input() - what the reader did. kind: key:editor | key:term | key:ask | key:doc | pointer | scroll | save | fail | ok | ask | answered | hidden | visible */
	input(kind, t, n = 0) {
		if (kind === 'hidden') { this.hidden = true; return; }
		if (kind === 'visible') { this.hidden = false; return; }
		this.lastInput = t;
		if (kind.startsWith('key:')) { this.lastKey = t; this.keySurface = kind.slice(4); if (this.keySurface === 'editor') { this.lastEditorKey = t; this.changed += n; } }
		else if (kind === 'save') this.save = this.changed >= this.c.saveMinLines ? t : null;      // a save of nothing new is not a boundary
		else if (kind === 'fail') this.fail = t;
		else if (kind === 'ok') this.fail = null;
		else if (kind === 'ask') { this.direct = true; this.gapMul = 1; this.pauseMul = 1; this.quietUntil = -1e12; }     // a question: the reader wants help
		else if (kind === 'answered') this.direct = false;
	}
	/** lines() - the page counted the lines that differ from the text of the last coach turn: take its number. */
	lines(n) { this.changed = n; }
	typing(t) { return t - this.lastKey < this.c.typingMs; }
	away(t) { return this.hidden || t - this.lastInput > this.c.awayMs; }
	quiet(t) { return Math.max(this.quietUntil, this.snoozeUntil) > t ? Math.max(this.quietUntil, this.snoozeUntil) : 0; }
	pauseAfter() { return Math.min(this.c.pauseMaxMs, this.c.pauseMs * this.pauseMul); }
	gap(event) { return Math.min(this.c.gapMaxMs, (event === 'fail' ? this.c.minGapFailMs : this.c.minGapMs) * this.gapMul); }
	/** due() - may a coach turn be requested at @t? Return {event} or {no: reason}. */
	due(t) {
		const c = this.c;
		if (this.inFlight && !this.held && t - this.inFlight.t > c.replyTimeoutMs) this.inFlight = null;
		if (this.inFlight) return { no: 'in flight' };
		if (this.direct) return { no: 'a question is being answered' };
		if (this.away(t)) return { no: 'away' };
		if (t < this.quietUntil || t < this.snoozeUntil) return { no: 'quiet' };
		if (t < this.deferUntil) return { no: 'the server said wait' };
		let event = null;
		if (c.fail && this.fail != null && t - this.fail >= c.failSettleMs) event = 'fail';
		else if (c.save && this.save != null && t - this.save <= c.saveWindowMs) event = 'save';
		else if (c.pause && this.keySurface === 'editor' && t - this.lastEditorKey >= this.pauseAfter() && this.changed >= c.pauseMinLines) event = 'pause';
		if (!event) return { no: this.typing(t) ? 'typing' : 'nothing to say about' };
		if (event !== 'fail' && this.typing(t)) return { no: 'typing' };
		if (t - this.lastReq < this.gap(event)) return { no: 'gap' };
		if (c.caps) {
			this.reqs = this.reqs.filter(x => t - x.t < 3600000);
			const n = this.reqs.filter(x => (x.event === 'fail') === (event === 'fail')).length;
			if (n >= (event === 'fail' ? c.maxFailPerHour : c.maxPerHour)) return { no: 'hour cap' };
		}
		return { event };
	}
	/** nextDue() - the earliest time after @t at which due() can change by time alone (for one timer). */
	nextDue(t) {
		const c = this.c, out = [];
		if (c.fail && this.fail != null) out.push(this.fail + c.failSettleMs);
		if (c.pause && this.keySurface === 'editor' && this.changed >= c.pauseMinLines) out.push(this.lastEditorKey + this.pauseAfter());
		const later = out.filter(x => x > t);
		return later.length ? Math.max(Math.min(...later), this.lastReq + c.minGapFailMs) : Infinity;
	}
	request(t, event) { this.undo = { lastReq: this.lastReq, changed: this.changed, fail: this.fail, save: this.save }; this.lastReq = t; this.reqs.push({ t, event }); this.inFlight = { t, event }; if (event === 'fail') this.fail = null; this.save = null; this.changed = 0; }
	/**
	 * asked() - the reader pressed Hint: a turn outside every budget. It ends the silence after
	 * dismissals and takes the back-off back, as a question does; a Quiet the reader chose stays.
	 */
	asked(t) { this.lastInput = t; this.gapMul = 1; this.pauseMul = 1; this.quietUntil = -1e12; this.inFlight = { t, event: 'asked' }; this.held = null; this.changed = 0; }
	/** refused() - the server did not start the turn requested last: it is not counted, and what led to it still stands. */
	refused() { if (!this.undo || !this.inFlight) return; Object.assign(this, this.undo); this.undo = null; this.reqs.pop(); this.inFlight = null; }
	/** defer() - the server refused a turn for @ms: nothing is asked before that. */
	defer(t, ms) { this.deferUntil = t + ms; }
	/**
	 * reply() - a reply to the request made at @reqT arrived at @t. kind: none | hint | note.
	 * Return: 'none' (nothing to show), 'show', 'hold' (try again at the next pause), or 'drop:<why>'.
	 */
	reply(t, kind) {
		const c = this.c, r = this.inFlight; if (!r) return 'drop:no request';
		if (kind === 'none') { this.inFlight = null; return 'none'; }
		if (r.event === 'asked') { this.inFlight = null; return 'show'; }          // the reader waits for it
		if (this.direct) { this.inFlight = null; return 'drop:a question came'; }
		if (this.away(t)) { this.inFlight = null; return 'drop:away'; }
		const typedSince = this.lastEditorKey > r.t;
		if (r.event !== 'fail' && typedSince) { this.inFlight = null; return 'drop:stale'; }
		if (this.typing(t)) { if (r.event === 'fail' && t - r.t < c.holdFailMs) { this.held = { kind, until: r.t + c.holdFailMs }; return 'hold'; } this.inFlight = null; this.held = null; return 'drop:typing'; }
		if (c.caps) {
			this.shown = this.shown.filter(x => t - x.t < 3600000);
			if (r.event !== 'fail' && this.shown.filter(x => x.event !== 'fail').length >= c.maxShownPerHour) { this.inFlight = null; return 'drop:shown cap'; }
			if (r.event !== 'fail' && this.shown.length && t - this.shown[this.shown.length - 1].t < c.shownGapMs) { this.inFlight = null; return 'drop:one a minute'; }
		}
		this.inFlight = null; this.held = null; this.shown.push({ t, event: r.event }); return 'show';
	}
	/** retry() - the reader stopped typing: may the held failure hint be shown now? Return as reply(), or null when nothing is held. */
	retry(t) {
		const h = this.held; if (!h) return null;
		if (t > h.until) { this.held = null; this.inFlight = null; return 'drop:held too long'; }
		if (this.typing(t)) return 'hold';
		const res = this.reply(t, h.kind); if (res !== 'hold') { this.held = null; this.inFlight = null; } return res;
	}
	/** cancel() - the page stopped the coach turn (the reader typed on, asked a question, closed the document, or the reply timed out). */
	cancel() { this.inFlight = null; this.held = null; }
	/** outcome() - what the reader did with a shown hint: accepted | ignored | dismissed. */
	outcome(t, what) {
		const c = this.c; if (!c.backoff) return;
		if (what === 'accepted') { this.gapMul = 1; this.pauseMul = 1; return; }
		const m = what === 'dismissed' ? c.backoffDismiss : c.backoffIgnore;
		this.gapMul = Math.min(c.gapMaxMs / c.minGapMs, this.gapMul * m); this.pauseMul = Math.min(c.pauseMaxMs / c.pauseMs, this.pauseMul * m);
		if (what === 'dismissed') { this.dismissals = this.dismissals.filter(x => t - x < c.quietWindowMs); this.dismissals.push(t); if (this.dismissals.length >= c.quietAfter) { this.quietUntil = t + c.quietMs; this.dismissals = []; } }
	}
	snooze(t, ms) { this.snoozeUntil = ms > 0 ? t + ms : -1e12; }
}

// ------------------------------------------------------------------------------- attention

export const ATTENTION = {
	typingMs: 2000,            // 1. a key this recent in a surface: the reader types there
	focusMs: 30000,            // 2. the surface that has the keyboard, if a key was pressed there this recently
	pointerMs: 8000,           // 3. the pane the pointer moved or clicked in
	scrollMs: 3000,            // 4. the pane the reader scrolled
	gazeFreshMs: 1500, gazeSigma: 60, gazeHoldMs: 600, gazeBand: 2,      // 5. gaze: fresh, sure, and beyond the divider by 2 sigma for 600 ms
	awayMs: 180000,            // 6. the surface of the last input; after this long: away
};

/** sideOf() - the half of the window a surface lies in: 'doc' (document, ask line) or 'side' (editor, terminal, the pane). */
export const sideOf = s => (s === 'editor' || s === 'term' || s === 'side' ? 'side' : s === 'doc' || s === 'ask' ? 'doc' : null);

/**
 * gazeSide() - the half a gaze estimate lies in, or null inside the band around the divider.
 * @g: {x, sigma}: the estimate along the axis the divider crosses, and its error, in px.
 * @split: the divider's position on that axis; the document is before it.
 *
 * Return: 'doc', 'side', or null (inside +-2 sigma of the divider, or sigma over 60 px: with a wide
 * error the band is a third of the window and tells nothing).
 */
export function gazeSide(g, split, c = ATTENTION) {
	if (!g || !(g.sigma <= c.gazeSigma) || !Number.isFinite(g.x) || !Number.isFinite(split)) return null;
	const d = g.x - split;
	return d > c.gazeBand * g.sigma ? 'side' : d < -c.gazeBand * g.sigma ? 'doc' : null;
}

/**
 * Attention - where the reader is working. The first rule of ATTENTION that applies decides.
 */
export class Attention {
	constructor(cfg = {}) { this.c = { ...ATTENTION, ...cfg }; this.key = null; this.focus = null; this.pointer = null; this.scroll = null; this.last = null; this.g = { side: null, since: 0, at: -1e12 }; this.hidden = false; }
	/**
	 * note() - what the reader did.
	 * @kind: key | focus | pointer | scroll | hidden | visible
	 * @surface: editor | term | ask | doc, or for the pointer and a scroll also side (the pane as a whole)
	 */
	note(kind, surface, t) {
		if (kind === 'hidden' || kind === 'visible') { this.hidden = kind === 'hidden'; return; }
		if (kind === 'focus') { this.focus = surface; return; }          // the keyboard moved; that alone is no sign of work
		const rec = { surface, t };
		if (kind === 'key') this.key = rec; else if (kind === 'pointer') this.pointer = rec; else if (kind === 'scroll') this.scroll = rec; else return;
		this.last = rec;
	}
	/** gaze() - one estimate, already placed by gazeSide(): 'doc', 'side' or null. */
	gaze(side, t) { if (side !== this.g.side) this.g = { side, since: t, at: t }; else this.g.at = t; }
	/**
	 * where() - the answer at @t.
	 * Return: {surface, side, by, typing, away}. surface is null when only the half is known (by
	 * pointer, scroll or gaze); typing is true only by rule 1; by names the rule: typing | focus |
	 * pointer | scroll | gaze | last | none.
	 */
	where(t) {
		const c = this.c, out = (surface, by, more = {}) => ({ surface, side: sideOf(surface), by, typing: false, away: false, ...more });
		if (this.hidden || !this.last || t - this.last.t > c.awayMs) return out(this.last?.surface || null, this.last ? 'last' : 'none', { away: this.hidden || !!this.last });
		if (this.key && t - this.key.t < c.typingMs) return out(this.key.surface, 'typing', { typing: true });
		if (this.focus && this.key && this.key.surface === this.focus && t - this.key.t < c.focusMs) return out(this.focus, 'focus');
		if (this.pointer && t - this.pointer.t < c.pointerMs) return out(this.pointer.surface, 'pointer');
		if (this.scroll && t - this.scroll.t < c.scrollMs) return out(this.scroll.surface, 'scroll');
		if (this.g.side && t - this.g.at < c.gazeFreshMs && this.g.at - this.g.since >= c.gazeHoldMs) return { surface: null, side: this.g.side, by: 'gaze', typing: false, away: false };
		return out(this.last.surface, 'last');
	}
}

// ------------------------------------------------------------------------------- where an output goes

/**
 * placeOf() - where an output of Claude is drawn (README 7.10.3). Nothing is drawn over the code or over the passage being read.
 * @out: {tag: 'hint' | 'goto' | 'note', file, block}
 * @at:  {coach: the output came from a coach turn (nobody asked), side: 'doc' | 'side' | null from Attention,
 *        file: the file the editor shows, codeShown: the Code tab is in front,
 *        reading: [block ids] the passage being read and its neighbours, scrollOk: the document may be scrolled now}
 *
 * Return: {place, mark}
 *   hint   strip (line 2 under the code); mark 'gutter' (a dot at the line) or, for a file or tab not shown, 'tab'
 *          (the line is a link FILE:N; a ring on the Code tab)
 *   goto   reveal (scroll and flash) or link (the passage link in the strip)
 *   note   doc (after the passage) or held (a link "note at SECTION" until the reader's focus has left)
 */
export function placeOf(out, at = {}) {
	if (out.tag === 'hint') return { place: 'strip', mark: out.file && out.file === at.file && at.codeShown ? 'gutter' : 'tab' };
	if (out.tag === 'goto') return { place: !at.coach || (at.side === 'side' && at.scrollOk !== false) ? 'reveal' : 'link', mark: null };
	if (out.tag === 'note') return { place: (at.reading || []).includes(out.block) ? 'held' : 'doc', mark: null };
	return { place: 'none', mark: null };
}

// ------------------------------------------------------------------------------- text

const CELLS = 250000;          // above this many pairs of lines the middle of a change is not aligned

/**
 * lineDiff() - the lines of @a and @b side by side.
 * @a, @b: arrays of lines.
 *
 * Return: rows [sign, text]: ' ' a line both have, '-' only @a, '+' only @b, by the longest common
 * subsequence of the lines between the common start and the common end.
 */
export function lineDiff(a, b) {
	let s = 0, e = 0;
	while (s < a.length && s < b.length && a[s] === b[s]) s++;
	while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
	const x = a.slice(s, a.length - e), y = b.slice(s, b.length - e), mid = [];
	if (x.length * y.length > CELLS) { for (const l of x) mid.push(['-', l]); for (const l of y) mid.push(['+', l]); }
	else {
		const n = x.length, m = y.length, L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
		for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
		let i = 0, j = 0;
		while (i < n && j < m) { if (x[i] === y[j]) { mid.push([' ', x[i]]); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) mid.push(['-', x[i++]]); else mid.push(['+', y[j++]]); }
		while (i < n) mid.push(['-', x[i++]]);
		while (j < m) mid.push(['+', y[j++]]);
	}
	return [...a.slice(0, s).map(l => [' ', l]), ...mid, ...a.slice(a.length - e).map(l => [' ', l])];
}

/**
 * changeSince() - what changed between two texts, for a coach turn.
 * Return: {lines, hunks: [{line, del: [text], add: [text]}]}: line is the hunk's first line in @after;
 * lines counts, per hunk, the larger of the lines taken out and put in.
 */
export function changeSince(before, after) {
	const hunks = []; let line = 1, cur = null, lines = 0;
	for (const [sign, text] of lineDiff(String(before).split('\n'), String(after).split('\n'))) {
		if (sign === ' ') { if (cur) { hunks.push(cur); cur = null; } line++; continue; }
		cur ||= { line, del: [], add: [] };
		if (sign === '-') cur.del.push(text); else { cur.add.push(text); line++; }
	}
	if (cur) hunks.push(cur);
	for (const h of hunks) lines += Math.max(h.del.length, h.add.length);
	return { lines, hunks };
}

/** codeWindow() - the lines around the caret that a coach turn sends: @before lines above line @caret, @after below. Return: {from, lines}. */
export function codeWindow(text, caret, before = 12, after = 8) {
	const all = String(text).split('\n'), from = Math.max(1, caret - before);
	return { from, lines: all.slice(from - 1, Math.min(all.length, caret + after)) };
}

/**
 * planProposal() - what keeping a proposal would do to a text. Nothing is changed here.
 * @text: the editor's text.
 * @p: {at: 'N' | 'end' | 'new', replace: 'N-M', code}: put the code in at line N (the line that is there moves down), at the
 *     end, or in place of lines N to M.
 *
 * Return: {start, end, del, add, from, to, insert, rows} or null when the lines named are not there.
 *   start, end   the lines of @text that go (end < start: none go, the code is put in before line start)
 *   del, add     the lines that go and the lines that come
 *   from, to     the characters of @text to replace with insert
 *   rows         lineDiff(del, add): what the reader is shown
 */
export function planProposal(text, p) {
	text = String(text);
	const lines = text.split('\n'), add = String(p.code ?? '').replace(/\n$/, '').split('\n'), code = add.join('\n');
	const n = lines.length - (lines.at(-1) === '' ? 1 : 0);          // the empty line after the last line break is not a line of code
	const offset = k => lines.slice(0, k - 1).reduce((s, l) => s + l.length + 1, 0);          // where line k starts
	const rep = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(p.replace || '');
	if (rep) {
		const start = +rep[1], end = +(rep[2] || rep[1]);
		if (start < 1 || end < start || end > n) return null;
		const del = lines.slice(start - 1, end), from = offset(start);
		return { start, end, del, add, from, to: from + del.join('\n').length, insert: code, rows: lineDiff(del, add) };
	}
	const at = /^\d+$/.test(String(p.at || '').trim()) ? +p.at : 0;
	if (at >= 1 && at <= n) { const from = offset(at); return { start: at, end: at - 1, del: [], add, from, to: from, insert: code + '\n', rows: add.map(l => ['+', l]) }; }
	// at the end (also: a line past the end, a new file): after the last line, on a line of its own
	const tail = text && !text.endsWith('\n') ? '\n' : '';
	return { start: n + 1, end: n, del: [], add, from: text.length, to: text.length, insert: tail + code + '\n', rows: add.map(l => ['+', l]) };
}

/** applyPlan() - @text with the plan of planProposal() carried out. */
export const applyPlan = (text, plan) => text.slice(0, plan.from) + plan.insert + text.slice(plan.to);
