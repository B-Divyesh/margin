/**
 * draw.js - the on-screen pointer.
 *
 * When Claude refers to another part of the document it emits <point> ops. The pointer flies
 * to each target in turn, outlines it, and shows the caption beside it, placed where it covers
 * the least text (lib/place.js). A run of points is a walkthrough; the reader can skip or stop.
 */
import { place } from '/lib/place.js';
import { trajectory, flightMs } from '/lib/scene.js';

export const POINTER_STYLE = `
#mg-layer{position:fixed;inset:0;pointer-events:none;z-index:30}
#mg-pointer{position:absolute;left:0;top:0;width:var(--mg-h-sm);height:var(--mg-h-sm);margin:calc(-1 * var(--mg-s0_5)) 0 0 calc(-1 * var(--mg-s0_5));opacity:0;transition:opacity .24s;color:var(--mg-accent);filter:drop-shadow(0 var(--mg-s0_5) var(--mg-s1) var(--mg-shade))}
#mg-pointer.on{opacity:1}
#mg-spot{position:absolute;box-sizing:border-box;border:var(--mg-line) solid var(--mg-accent);border-radius:var(--mg-r6);opacity:0;transition:opacity .24s,left .2s,top .2s,width .2s,height .2s;box-shadow:0 0 0 var(--mg-s1) color-mix(in srgb,var(--mg-accent) 18%,transparent)}
#mg-spot.on{opacity:1}
#mg-callout{position:absolute;max-width:min(40ch,60vw);padding:var(--mg-s2) var(--mg-s3);background:var(--mg-bg);color:var(--mg-ink);border:1px solid var(--mg-rule);border-left:var(--mg-line) solid var(--mg-accent);border-radius:0 var(--mg-r8) var(--mg-r8) 0;font-size:.95em;line-height:1.45;opacity:0;transition:opacity .24s,left .24s,top .24s;box-shadow:0 1px var(--mg-s0_5) var(--mg-shade),0 var(--mg-s2) var(--mg-s6) var(--mg-shade);pointer-events:auto}
#mg-callout.on{opacity:1}
#mg-callout .k{display:block;margin-top:var(--mg-s1);font:var(--mg-t-meta);color:var(--mg-dim)}
@media (prefers-reduced-motion:reduce){#mg-pointer,#mg-spot,#mg-callout{transition:none}}
`;

const sleep = (w, ms) => new Promise(r => w.setTimeout(r, ms));

export class Pointer {
	/**
	 * @view: DocView.
	 * @opts: {speak(text) -> Promise|null, avoid() -> [rect] rectangles to keep clear (reader's gaze)}
	 */
	constructor(view, opts = {}) {
		this.view = view; this.opts = opts;
		this.queue = []; this.running = false; this.token = 0; this.last = [];
		this.pos = null;
	}

	#ensure() {
		const d = this.view.dom;
		if (this.layer?.ownerDocument === d && this.layer.isConnected) return;
		this.layer = d.createElement('div'); this.layer.id = 'mg-layer';
		this.layer.innerHTML = `<div id="mg-spot"></div><svg id="mg-pointer" viewBox="0 0 22 22"><path d="M2 2l7 17 2.6-6.4L18 10z" fill="currentColor" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/></svg><div id="mg-callout" role="status"></div>`;
		d.documentElement.appendChild(this.layer);
		[this.spot, this.ptr, this.callout] = this.layer.children;
		this.callout.addEventListener('click', () => this.skip());
		this.pos = null;
	}

	/** add() - queue one target. @step: {block, phrase, caption}. */
	add(step) {
		this.queue.push(step);
		if (!this.running) { this.last = []; this.#run(); }
	}

	/** replay() - run the last walkthrough again. */
	replay() { if (!this.running && this.last.length) { this.queue = [...this.last]; this.last = []; this.#run(); } }
	skip() { this.skipFlag = true; }
	stop() { this.queue = []; this.token++; this.skipFlag = true; this.#hide(); this.running = false; }
	get busy() { return this.running; }

	#hide() { for (const el of [this.ptr, this.spot, this.callout]) el?.classList.remove('on'); }

	#targetRect(step) {
		const b = this.view.block(step.block); if (!b) return null;
		const d = this.view.dom, phrase = (step.phrase || '').trim();
		if (phrase) {
			const walker = d.createTreeWalker(b.el, 4);
			for (let n = walker.nextNode(); n; n = walker.nextNode()) {
				const i = n.data.toLowerCase().indexOf(phrase.toLowerCase());
				if (i < 0) continue;
				const r = d.createRange(); r.setStart(n, i); r.setEnd(n, i + phrase.length);
				const box = r.getBoundingClientRect();
				if (box.width) return box;
			}
		}
		return this.view.rectOf(step.block);
	}

	async #settle() {            // wait for a smooth scroll to finish
		const w = this.view.win; let last = w.scrollY, still = 0;
		for (let k = 0; k < 40 && still < 3; k++) { await sleep(w, 50); still = w.scrollY === last ? still + 1 : 0; last = w.scrollY; }
	}

	async #run() {
		this.running = true;
		const my = ++this.token, w = this.view.win;
		this.#ensure();
		while (this.queue.length && my === this.token) {
			const step = this.queue.shift(); this.last.push(step); this.skipFlag = false;
			if (!this.view.block(step.block)) continue;
			this.view.reveal(step.block); await this.#settle();
			if (my !== this.token) return;
			const r = this.#targetRect(step); if (!r) continue;
			const vw = w.innerWidth, vh = w.innerHeight;
			const to = { x: Math.max(6, r.left - 6), y: Math.min(vh - 10, Math.max(8, r.top + Math.min(r.height / 2, 14))) };
			const from = this.pos || { x: vw - 60, y: vh - 120 };
			this.callout.classList.remove('on');
			const ms = this.view.calm() ? 0 : flightMs(from, to), t0 = w.performance.now();      // less motion asked for: the pointer appears at its target
			const start = ms ? from : to;
			this.ptr.style.transform = `translate(${start.x}px,${start.y}px)`;    // place it before it becomes visible
			this.ptr.classList.add('on');
			await new Promise(done => {
				const tick = now => {
					const t = ms ? Math.min(1, (now - t0) / ms) : 1, p = trajectory(from, to, t);
					this.ptr.style.transform = `translate(${p.x}px,${p.y}px)`;
					if (t < 1 && my === this.token) w.requestAnimationFrame(tick); else done();
				};
				w.requestAnimationFrame(tick);
			});
			if (my !== this.token) return;
			this.pos = to;
			const pad = 4;
			Object.assign(this.spot.style, { left: r.left - pad + 'px', top: r.top - pad + 'px', width: r.width + 2 * pad + 'px', height: r.height + 2 * pad + 'px' });
			this.spot.classList.add('on');
			const caption = (step.caption || '').trim();
			let spoken = null;
			if (caption) {
				this.callout.textContent = caption;
				const hint = this.view.dom.createElement('span'); hint.className = 'k'; hint.textContent = this.queue.length ? 'click for next · Esc to stop' : 'click to dismiss';
				this.callout.appendChild(hint);
				const size = { w: this.callout.offsetWidth, h: this.callout.offsetHeight };
				const target = { x: r.left, y: r.top, w: r.width, h: r.height };
				const pos = place({ target, size, viewport: { w: vw, h: vh - 90 }, avoid: [...(this.opts.avoid?.() || [])] });
				Object.assign(this.callout.style, { left: pos.x + 'px', top: pos.y + 'px' });
				this.callout.classList.add('on');
				spoken = this.opts.speak?.(caption) || null;
			}
			const words = caption.split(/\s+/).filter(Boolean).length;
			const minMs = caption ? Math.max(2200, words * 330) : 1200;
			const tEnd = w.performance.now() + minMs;
			let speechDone = !spoken; spoken?.then?.(() => { speechDone = true; }, () => { speechDone = true; });
			while (my === this.token && !this.skipFlag && (w.performance.now() < tEnd || !speechDone)) await sleep(w, 60);
			if (my !== this.token) return;
		}
		if (my === this.token) { await sleep(w, 250); this.#hide(); this.running = false; }
	}
}
