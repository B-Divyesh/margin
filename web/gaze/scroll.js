/**
 * gaze/scroll.js - scrolling from where the gaze rests: small bounded glides around the reader's
 * own reading level. No camera, no DOM: the page, the unit tests and the evaluator run this file.
 *
 *   estimate (unsmoothed, pane pixels) ─▶ ScrollGate ─▶ 'text' ─▶ IntentScroller ─▶ pixels to scroll now
 *                                           │  'ask', 'side', 'off': not reading, not used
 *                                           └─ held(): hands or voice busy, a dialog, unsure: nothing moves
 *
 * What the reader sees:
 *   1. While you read, the page follows: when your eyes are a few lines below your usual reading
 *      height, the page glides up by that much and stops.
 *   2. Rest your eyes near the top of the text and the page comes back down a step at a time.
 *   3. It never moves while you type, click or talk, or when you look at anything but the text.
 *
 * All levels are in ESTIMATE space: pixels as the gaze model reports them, 0 = top of the document
 * pane. No rule compares the gaze with a fixed part of the screen alone. Following hangs on
 * `home`, a level of the reader's own; looking up is judged against where the reader was reading
 * a moment ago. An estimate that is compressed or offset moves both with it.
 *
 *     ─────────────────  top edge = max(home - Un, loObs + margin)
 *       │   looking up   the gaze went back up the text by Jup or more and rests above the top edge:
 *       │                the page comes back down, a glide at a time, for as long as the gaze stays
 *     home
 *       │   quiet        nothing moves
 *     home + Dn
 *       │   follow       level >= home + Dn, held: the page moves up by level - home
 *
 *   level   median of the estimates of the last second
 *   home    0.38 h at first; after a scroll by hand it moves half way to the level the reader settles at
 *   Dn, Un, Jup   0.12 h, 0.11 h and 0.15 h, and never under 4.2 standard deviations of the level
 *   loObs   the highest level the reader has rested at in this document
 *   base    where the reader was reading before the gaze moved up, as a place in the text
 *           (level + pixels scrolled); "went back up by Jup" means base - (level + scrolled) >= Jup
 */
const median = a => { const s = [...a].sort((p, q) => p - q), n = s.length; return n ? (n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : NaN; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/**
 * IntentScroller - turn the level of the gaze into glides.
 *
 * A glide is one eased movement of at most 0.30 h, then rest. Estimates are not used while the
 * page moves, and the level is built again from fresh estimates after every glide, so nothing is
 * assumed about whether the eye followed the text.
 */
export class IntentScroller {
	constructor(o = {}) {
		this.o = {
			windowMs: 1000, jumpFrac: 0.2, farK: 2.5, holdMs: 600, lostMs: 450,           // the level: median of this window; a far estimate counts after holdMs; gone after lostMs
			home0: 0.38, homeMin: 0.20, homeMax: 0.65,                         // home, as shares of the height h
			dn: 0.12, un: 0.11, noiseK: 4.2, noiseKUp: 3, levelSd: 0.4,                     // thresholds, shares of h; their floor in deviations of the level; deviation of the level per deviation of one estimate
			margin: 0.08, jup: 0.15, baseTau: 1500, baseMs: 2000, settleUpMs: 10000,      // looking up: the top edge lies `margin` h under the highest level seen; the gaze must have gone back up the text by `jup` h
			dwellDownSlow: 1500, dwellDown: 600, dwellJump: 1500, jumpMs: 4000,      // ms past the threshold before following: just past it .. 1.5 thresholds past it; after a jump of the eyes
			dwellUpSlow: 1200, dwellUpFast: 700, chainMs: 300, chainWithin: 2500, reverseMs: 4000,
			stepMinPx: 56, stepMax: 0.30, upMin: 0.15, jumpMax: 0.15, aheadS: 1.5,   // a glide: two lines at least, 0.30 h at most; upwards 0.15 h at least; the first after a jump down 0.15 h at most
			glideMs: 900,                                                      // duration of a 150 px glide; grows with the root of its length
			settleMs: 1000, manualPauseMs: 1500, rehomeMs: 0, rehomeWaitMs: 5000, rehomeRestMs: 800, rehomeGain: 0.5,
			...o,
		};
		this.reset();
	}
	reset() {
		this.buf = []; this.pending = []; this.lastBuf = -1e9; this.jumpT = -1e9; this.lastJumped = false; this.sigma = NaN;
		this.home = NaN; this.loObs = Infinity; this.slow = NaN; this.slowT0 = 0;
		this.after = null; this.far = 0;
		this.S = 0; this.base = NaN; this.baseT0 = 0; this.baseSeen = -1e9; this.awayT = 0;        // pixels scrolled by this controller; where the reader was reading, as level + S
		this.glide = null; this.arm = { dir: 0, ms: 0 }; this.v = 0; this.rate = 0; this.lastDown = 0;
		this.pausedUntil = 0; this.rehomeAt = 0; this.cue = { dir: 0, k: 0 }; this.lastDir = 0; this.lastEnd = -1e9; this.lastStepT = null;
		this.glides = 0;
	}
	get level() { return this.buf.length >= 3 ? median(this.buf.map(s => s.y)) : NaN; }
	/**
	 * sample() - one estimate that the caller judged to be on the text.
	 * @y: pixels from the top of the pane; may lie above or below it (an estimate that overshoots is information).
	 * @t: ms.  @h: height of the pane, px.
	 *
	 * An estimate further than jumpFrac of the height from the level is held aside. If the gaze
	 * stays there for holdMs it was a move and the held estimates become the level; if it comes
	 * back first it was a glance and they are dropped.
	 */
	sample(y, t, h, noise = 0) {
		const o = this.o;
		if (this.glide) return;
		y = clamp(y, -0.25 * h, 1.25 * h);
		// A jump is a move no single noisy estimate makes: 0.20 h, and at least `farK` times the stated error.
		const level = this.level, far = this.far = Math.max(o.jumpFrac * h, o.farK * noise);
		if (Number.isFinite(level) && Math.abs(y - level) > far) {
			const p = this.pending;
			if (p.length && Math.abs(y - median(p.map(s => s.y))) > far) p.length = 0;
			while (p.length && p[0].t < t - o.holdMs - 700) p.shift();           // stray estimates far apart in time are not a look
			p.push({ y, t });
			if (p.length >= 5 && t - p[0].t >= o.holdMs) { this.buf = p.slice(); this.pending = []; this.slow = NaN; this.lastBuf = t; this.jumpT = t; }
			return;
		}
		this.pending.length = 0;
		this.buf.push({ y, t }); this.lastBuf = t;
		while (this.buf.length && this.buf[0].t < t - o.windowMs) this.buf.shift();
		if (this.buf.length >= 6) {                                            // scatter of one estimate, from the median absolute deviation, slowly averaged
			const m = median(this.buf.map(s => s.y)), mad = 1.4826 * median(this.buf.map(s => Math.abs(s.y - m)));
			this.sigma = Number.isFinite(this.sigma) ? this.sigma + 0.05 * (mad - this.sigma) : mad;
		}
	}
	/** manual() - the reader scrolled by hand: stop, wait, then learn where they settle. */
	manual(t) { this.#stop(); this.buf = []; this.pending = []; this.slow = NaN; this.base = NaN; this.pausedUntil = t + this.o.manualPauseMs; this.rehomeAt = t + this.o.manualPauseMs + this.o.rehomeMs; }
	/** hold() - hands busy, a dialog, eyes elsewhere: stop at once; resume settleMs after the last call. */
	hold(t) { this.#stop(); this.buf = []; this.pending = []; this.slow = NaN; this.base = NaN; this.pausedUntil = Math.max(this.pausedUntil, t + this.o.settleMs); }
	#stop() { this.glide = null; this.v = 0; this.arm = { dir: 0, ms: 0 }; this.cue = { dir: 0, k: 0 }; }
	/**
	 * thresholds() - the rule's levels in pixels for a pane @h high.
	 * Return: {Dn, Un, Jup, home, edge, sL}.  edge: the gaze must rest above it to bring the page back down.  sL: standard deviation of the level.
	 */
	thresholds(h) {
		const o = this.o, sL = o.levelSd * (Number.isFinite(this.sigma) ? this.sigma : 0), floor = o.noiseK * sL;
		const Dn = Math.max(o.dn * h, floor), Un = Math.max(o.un * h, floor), home = Number.isFinite(this.home) ? this.home : o.home0 * h;
		// The top edge must lie where this reader has been able to look: with a compressed estimate no look reaches home - Un.
		return { Dn, Un, Jup: Math.max(o.jup * h, o.noiseKUp * sL), home, edge: Math.max(home - Un, this.loObs + o.margin * h), sL };
	}
	/**
	 * step() - advance to time @t.
	 * @h: height of the pane.  @room: {up, down} pixels the page can still scroll.
	 * Return: whole pixels to scroll now (positive = down the page).
	 */
	step(t, h, room = { up: Infinity, down: Infinity }) {
		const o = this.o, dt = this.lastStepT === null ? 0 : Math.min(100, Math.max(0, t - this.lastStepT)); this.lastStepT = t;
		if (this.glide) {                                                      // a glide in progress: smoothstep from 0 to S
			const g = this.glide, q = clamp((t - g.t0) / g.T, 0, 1), pos = g.S * (3 * q * q - 2 * q * q * q);
			const dy = clamp(Math.trunc(pos - g.done), 0, Math.max(0, g.dir > 0 ? room.down : room.up));
			g.done += dy; this.S += g.dir * dy; this.v = g.dir * g.S * 6 * q * (1 - q) / (g.T / 1000);
			this.cue = { dir: g.dir, k: 1 };
			if (q >= 1 || (g.dir > 0 ? room.down : room.up) <= 0) {
				// Reading pace: the pixels of this glide over the time since the follow glide before it. Exact in page pixels, whatever the estimate's gain.
				if (g.dir > 0 && !g.chained && !g.jumped) { const gap = g.t0 - this.lastDown; if (this.lastDown > 0 && gap >= 3000 && gap < 40000) this.rate += 0.4 * (g.done / (gap / 1000) - this.rate); else if (gap >= 40000) this.rate = 0; this.lastDown = g.t0; }
				else if (g.dir < 0 || g.jumped) { this.lastDown = 0; this.rate = 0; }
				this.jumpT = -1e9; this.lastJumped = !!g.jumped; this.after = { y: g.y0 - g.dir * g.done, y0: g.y0 }; this.glide = null; this.v = 0; this.buf = []; this.pending = []; this.slow = NaN; this.lastDir = g.dir; this.lastEnd = t; this.arm = { dir: 0, ms: 0 };
			}
			return g.dir * dy;
		}
		this.v = 0;
		const y = this.level, seen = t >= this.pausedUntil && t - this.lastBuf <= o.lostMs && this.buf.length >= 5 && Number.isFinite(y);      // the level must be fresh: estimates held aside as a possible glance do not keep it alive
		if (!seen) { this.arm = { dir: 0, ms: 0 }; this.cue = { dir: 0, k: 0 }; if (t - this.lastBuf > o.lostMs) this.slow = NaN; if (t - this.baseSeen > 3000) this.base = NaN; return 0; }
		// The highest level the reader has rested at: the minimum of a slow average of the level, once it has rested for 2 s.
		if (this.buf.length >= 8 && this.pending.length === 0) {
			if (!Number.isFinite(this.slow)) { this.slow = y; this.slowT0 = t; } else this.slow += (y - this.slow) * (1 - Math.exp(-dt / 1500));
			if (t - this.slowT0 >= 2000) this.loObs = Math.min(this.loObs, this.slow);
		}
		if (this.rehomeAt && t >= this.rehomeAt && Number.isFinite(this.slow) && t - this.slowT0 >= o.rehomeRestMs) {      // scrolled by hand, then rested 4 s: home moves half way to that level
			const cur = Number.isFinite(this.home) ? this.home : o.home0 * h;
			this.home = clamp(cur + o.rehomeGain * (this.slow - cur), o.homeMin * h, o.homeMax * h); this.rehomeAt = 0; this.rehomed = t;
		}
		// The first level after a glide: an eye that stayed with its text is where the text went. One that is elsewhere jumped while the page moved.
		// The first level after a glide. An eye that stayed with its text is where the text went. One that is far from
		// there jumped while the page moved. A jump up after a glide down is then a look up from where the eye was on the
		// SCREEN: the glide that carried the text up is not counted against it.
		// Known limit: with a compressed estimate such a jump can be shorter than `far`; the look up then has to be
		// repeated once the page is at rest. Accepting shorter ones made the page hunt at the assumed noise (README 6.6.6).
		if (this.after && this.buf.length >= 8) {                              // eight estimates: five make a level, but a noisy one
			const a = this.after; this.after = null;
			if (Math.abs(y - a.y) > (this.far || o.jumpFrac * h)) { this.jumpT = t; if (this.lastDir > 0 && y < a.y) { this.base = a.y0 + this.S; this.baseT0 = t - o.baseMs - 1; this.awayT = t; } }
		}
		// The reader has just placed the text by hand: until the place they settle at is learned (or 8 s have passed
		// without a rest) nothing moves. Following at once would undo what the hand did.
		if (this.rehomeAt && t > this.rehomeAt + o.rehomeWaitMs) this.rehomeAt = 0;
		if (this.rehomeAt) { this.arm = { dir: 0, ms: 0 }; this.cue = { dir: 0, k: 0 }; return 0; }
		const { Dn, Jup, home, edge } = this.thresholds(h), d = y - home;
		// base: where the reader was reading, as a place in the text. It follows the gaze down the text and through small
		// moves up; while the gaze is further up than Jup / 2 it waits, so that a look up is measured against the place
		// it left. A gaze that stays up without the page moving has settled there: after settleUpMs that is the new place.
		const at = y + this.S; this.baseSeen = t;
		if (!Number.isFinite(this.base)) { this.base = at; this.baseT0 = t; this.awayT = 0; }
		else if (at >= this.base - Jup / 2) { this.base += (at - this.base) * (1 - Math.exp(-dt / o.baseTau)); this.awayT = 0; }
		else if (!this.awayT) this.awayT = t;
		else if (t - this.awayT > o.settleUpMs && t - this.lastEnd > 3000) { this.base = at; this.baseT0 = t; this.awayT = 0; }
		const rise = this.awayT && this.awayT - this.baseT0 >= o.baseMs ? this.base - at : 0;
		let dir = 0, need = 0;
		const jumped = t - this.jumpT < o.jumpMs;                             // the gaze came here in one jump: it may be a look at something, not reading
		if (d >= Dn) { dir = 1; need = jumped ? o.dwellJump : d >= 1.5 * Dn ? o.dwellDown : o.dwellDownSlow + (o.dwellDown - o.dwellDownSlow) * (d - Dn) / (0.5 * Dn); }
		else if (rise >= Jup && y <= edge) { dir = -1; need = rise >= 2.5 * Jup ? o.dwellUpFast : o.dwellUpSlow + (o.dwellUpFast - o.dwellUpSlow) * (rise - Jup) / (1.5 * Jup); }
		// No turning back: for 4 s after a glide the page does not go the other way, unless the eyes themselves jumped since.
		if (dir && this.lastDir && dir !== this.lastDir && t - this.lastEnd < o.reverseMs && !(this.jumpT > this.lastEnd)) dir = 0;
		// Evidence: time spent past the threshold, lost twice as fast while not past it, so a level that flickers around the threshold still counts.
		const fresh = t - this.lastBuf <= 250;                                 // only estimates that arrived count: a level that is merely remembered proves nothing
		if (dir && dir === this.arm.dir) { if (fresh) this.arm.ms += dt; }
		else if (dir) this.arm = { dir, ms: 0 };
		else { this.arm.ms = Math.max(0, this.arm.ms - 2 * dt); if (!this.arm.ms) this.arm = { dir: 0, ms: 0 }; }
		if (!dir) { this.cue = { dir: this.arm.dir, k: this.arm.dir ? Math.min(1, this.arm.ms / 1000) : 0 }; return 0; }
		const chained = dir === this.lastDir && t - this.lastEnd < o.chainWithin && !(dir > 0 && this.lastJumped);      // still asking right after a glide: go on. After a jump down the next glide waits its full time again
		if (chained) need = Math.min(need, o.chainMs);
		const space = dir > 0 ? room.down : room.up;
		this.cue = { dir, k: clamp(this.arm.ms / need, 0, 1), blocked: space <= 0 };
		if (this.arm.ms < need || space <= 0) return 0;
		let S = Math.abs(d);
		if (dir > 0 && !jumped) S += Math.min(this.rate * o.aheadS, 0.06 * h);                       // a fast reader has read on by the time the glide ends
		S = clamp(dir < 0 ? Math.max(S, o.upMin * h) : S, o.stepMinPx, (dir > 0 && jumped ? o.jumpMax : o.stepMax) * h); S = Math.min(S, space);
		this.glide = { dir, S, done: 0, t0: t, y0: y, T: o.glideMs * clamp(Math.sqrt(S / 150), 0.6, 1.6), chained, jumped: dir > 0 && jumped };
		this.glides++; this.last = { t, dir, S, d, rise, home, edge };
		return 0;
	}
}

/**
 * held() - why the page must not move by itself now; '' when it may.
 * @ui: what the hands, the voice and the page are doing. Times are ms on the clock of @now.
 *   off        eye scrolling is switched off, or no document is open
 *   low        the estimate is not trusted (confidence under 0.5)
 *   busy       Claude points or draws
 *   talking    speech is being recorded or transcribed
 *   dialog     a dialog, a menu or a palette is open
 *   selection  text is selected
 *   field      the caret is in a field, the editor or the terminal
 *   ask        the caret is in the question box; askEmpty: the box is empty
 *   lastKey, lastPointer, lastFocus   the last key press; pointer movement, button or wheel; the window gaining focus
 *   overBar    the pointer is over the ask line
 *   auto       the page is being scrolled to show what Claude wrote
 *
 * The question box holds while it has the caret, except when it is empty and no key was pressed
 * for 2 s: after a question is sent with Enter the caret stays in the box, and scrolling would
 * otherwise be dead until the reader clicked elsewhere. The gate's re-arm rule covers that time.
 */
export function held(ui, now) {
	if (ui.off) return 'off';
	if (ui.low) return 'unsure';
	if (ui.busy) return 'drawing';
	if (ui.talking) return 'talking';
	if (ui.dialog) return 'dialog';
	if (ui.selection) return 'selection';
	if (ui.field || (ui.ask && !(ui.askEmpty && now - ui.lastKey > 2000))) return 'typing';
	if (now - ui.lastKey < 2000) return 'keys';
	if (ui.overBar) return 'bar';
	if (now - ui.lastPointer < 1000) return 'pointer';
	if (ui.auto) return 'answer';
	if (now - ui.lastFocus < 1500) return 'focus';
	return '';
}

/**
 * ScrollGate - decides which estimates are reading, and when everything holds.
 *
 * Layout @L, in pane pixels (x from the left edge of the document pane, y from its top):
 *   h, w            height and width of the document pane
 *   textL, textR    the text column
 *   barTop, barL, barR   the ask line (status line included)
 *
 * An estimate is
 *   'side'  right of the pane (the Workspace), or beside the text column by more than 0.10 w
 *   'off'   more than 0.12 h below the pane or 0.25 h above it
 *   'ask'   over the ask line, in a strip of two sigma above it (0.30 h at most), or within
 *           1.5 sigma of the level at which this reader's estimates fall while they type
 *   'text'  otherwise. An 'ask' estimate above the bar that lies within 0.20 h of the level the
 *           reader was last at is also text: they got there by reading down, not by a jump.
 *           So is one that follows a scroll by hand or a click in the text.
 *
 * Re-arm. After typing ends, and after a question is sent, nothing moves until the gaze has
 * rested in the text again (six estimates in a row over 0.8 s), or the reader scrolls by hand
 * or clicks in the text. Watching the answer's status above the question box scrolls nothing.
 */
export class ScrollGate {
	constructor(o = {}) { this.sc = new IntentScroller(o); this.reset(); }
	reset() {
		this.sc.reset(); this.askY = NaN; this.expectY = null; this.rearm = false; this.rest = null; this.why = ''; this.was = '';
		this.ref = null; this.open = true;
		this.stat = { frames: 0, text: 0, ask: 0, side: 0, off: 0, held: 0 };
	}
	/** where() - what the estimate @p = {x, y} is on. @sigma: expected error of one estimate, px. */
	where(p, L, sigma = 0) {
		const { h, w } = L;
		if (p.x > w || p.x < -40) return 'side';
		if (p.x < L.textL - 0.10 * w || p.x > L.textR + 0.10 * w) return 'side';
		if (p.y > 1.12 * h || p.y < -0.25 * h) return 'off';
		if (p.x > L.barL - 0.05 * w && p.x < L.barR + 0.05 * w) {
			if (p.y > L.barTop - clamp(2 * sigma, 0.03 * h, 0.30 * h)) return 'ask';
			if (Number.isFinite(this.askY) && Math.abs(p.y - this.askY) < Math.max(0.07 * h, 1.5 * sigma)) return 'ask';
		}
		return 'text';
	}
	/**
	 * frame() - one estimate, unsmoothed.
	 * @p: {x, y} in pane pixels.  @now: ms.  @L: the layout.  @ui: as for held().  @sigma: expected error of one estimate, px.
	 * Return: what the estimate was taken for: 'text' | 'ask' | 'side' | 'off' | 'held'.
	 */
	frame(p, now, L, ui, sigma = 0) {
		const sc = this.sc, { h, w } = L; this.stat.frames++;
		// The reader looks at what they type: learn where that is in estimate space.
		if (ui.ask && now - ui.lastKey < 600 && p.y > 0.55 * h && p.y < 1.25 * h && p.x > L.barL - 0.05 * w && p.x < L.barR + 0.05 * w) this.askY = Number.isFinite(this.askY) ? this.askY + 0.1 * (p.y - this.askY) : p.y;
		if (held(ui, now)) { this.stat.held++; return 'held'; }
		let at = this.where(p, L, sigma);
		if (this.rearm) {
			if (at !== 'text') this.rest = null;
			else { const r = this.rest && now - this.rest.last < 450 ? this.rest : (this.rest = { t0: now, n: 0 }); r.n++; r.last = now; if (r.n >= 6 && now - r.t0 >= 800) { this.rearm = false; this.rest = null; } }
			this.stat[at]++; return at;
		}
		// In the strip above the ask line an estimate is text when the reader got there by reading down (it lies near the
		// level they were last at, moved up by the glides since), or when they have just placed the text by hand.
		if (at === 'ask' && p.y <= L.barTop - 0.03 * h && sc.pending.length === 0 && (this.open || (this.ref && now - this.ref.t < 3000 && Math.abs(p.y - this.ref.y) <= sc.o.jumpFrac * h))) at = 'text';
		if (at === 'text') sc.sample(p.y, now, h, sigma);
		this.stat[at]++; return at;
	}
	/** manual() - the reader scrolled by hand (wheel, keys, scrollbar): they are with the text again. */
	manual(now) { this.sc.manual(now); this.engaged(); }
	/** engaged() - the reader scrolled by hand or clicked in the text: wherever they read next is text, the strip above the ask line included. */
	engaged() { this.rearm = false; this.rest = null; this.ref = null; this.open = true; }
	/** sent() - a question was sent: wait for the gaze to be back in the text. */
	sent() { this.rearm = true; this.rest = null; this.ref = null; this.open = false; }
	/**
	 * tick() - advance to @now.
	 * @scrollY, @max: where the page is and how far it can go.  @L, @ui: as for frame().
	 * Return: whole pixels to scroll now (positive = down the page). this.why says why nothing may move ('' when it may).
	 */
	tick(now, scrollY, max, L, ui) {
		const sc = this.sc;
		if (this.expectY !== null && Math.abs(scrollY - this.expectY) > 2 && !ui.auto) this.manual(now);      // the page moved and it was not us: scrollbar, find-in-page, a link
		const why = held(ui, now);
		if (this.was === 'typing' && why !== 'typing') this.sent();
		this.was = why; this.why = why || (this.rearm ? 'rearm' : '');
		let dy = 0;
		if (this.why) sc.hold(now); else dy = sc.step(now, L.h, { up: scrollY, down: max - scrollY });
		// Where the reader was last seen reading. The text moves up under a glide and the eye goes with it.
		const lv = sc.level;
		if (Number.isFinite(lv) && sc.buf.length >= 5) { this.ref = { y: lv, t: now }; this.open = false; }
		else if (this.ref && dy) { this.ref.y -= dy; this.ref.t = now; }
		this.expectY = scrollY + dy;
		return dy;
	}
}
