/**
 * doc.js - the document view.
 *
 * The document is shown in an iframe served from this origin under a content security policy
 * that forbids its own scripts (see server/index.js). DocView reaches into the iframe to
 *   1. give every passage ("block") a stable id,
 *   2. apply Claude's edits to the text, live while they stream,
 *   3. hide and show those edits according to the time filter,
 *   4. report which block the reader is on.
 *
 * Blocks. A block is a leaf of prose (p, li, dd, heading, blockquote) or an atomic unit (code
 * block, table, figure, formula). Its id is a hash of its tag and text, so it survives reloads
 * and edits elsewhere in the document.
 */
import { isHidden } from '/lib/timefilter.js';
import { weightsNear, FocusVote } from '/lib/vote.js';

const DOMPurify = window.DOMPurify;      // loaded by index.html before any module
const ATOMIC = 'pre, table, figure, svg, math, .code, .eq';
const TEXTUAL = 'p, li, dd, h1, h2, h3, h4, h5, h6, blockquote, summary';
const SKIP = 'nav, script, style, noscript, template, .mg, [hidden]';
const NOTE_TAGS = ['p', 'b', 'i', 'em', 'strong', 'code', 'pre', 'sub', 'sup', 'ul', 'ol', 'li', 'br', 'span', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'dl', 'dt', 'dd', 'kbd'];

export const cleanHtml = html => DOMPurify.sanitize(String(html), { ALLOWED_TAGS: NOTE_TAGS, ALLOWED_ATTR: ['colspan', 'rowspan'] });
export const cleanSvg = svg => DOMPurify.sanitize(String(svg), { USE_PROFILES: { svg: true }, FORBID_TAGS: ['style', 'image', 'foreignObject', 'a', 'use', 'script', 'animate', 'set'], FORBID_ATTR: ['style', 'href', 'xlink:href'] });
/** dropPartialTag() - cut an unfinished tag or entity off the end of streaming HTML. */
export const dropPartialTag = s => s.replace(/<[^>]*$/, '').replace(/&[#\w]*$/, '');

const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };
const norm = s => s.replace(/\s+/g, ' ').trim();
const escapeHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const hhmm = t => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

const STYLE = `
:root{--mg-accent:light-dark(#6d28a8,#c9a0f7);--mg-ink:light-dark(#4f1f80,#dcc6fb);--mg-bg:light-dark(#f7f1fc,#1f1828);--mg-rule:light-dark(#dcc7ef,#4b3567)}
.mg{color:var(--mg-ink)}
.mg-note,.mg-draw,.mg-scene,.mg-run{position:relative;margin:10px 0 14px;padding:8px 30px 9px 14px;border-left:3px solid var(--mg-accent);background:var(--mg-bg);max-width:84ch;font-size:.96em;line-height:1.5;border-radius:0 4px 4px 0;clear:both}
li>.mg-note,dd>.mg-note{margin:8px 0 6px}
.mg-note p{margin:.35em 0}.mg-note p:first-child{margin-top:0}.mg-note p:last-child{margin-bottom:0}
.mg-note ul,.mg-note ol{margin:.3em 0;padding-left:1.3em}.mg-note li{margin:.15em 0}
.mg-note pre{margin:.5em 0;padding:8px 10px;background:light-dark(#efe4f8,#2a2036);border:0;overflow-x:auto;font-size:.92em}
.mg-note code,.mg-rewrite code{color:inherit}
.mg-note table{border-collapse:collapse;margin:.4em 0;font-size:.95em}.mg-note td,.mg-note th{border:1px solid var(--mg-rule);padding:3px 8px;text-align:left}
.mg-note dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:2px 12px;margin:.3em 0}.mg-note dt{font-weight:600}.mg-note dd{margin:0}
.mg-note.mg-live::after{content:"";display:inline-block;width:.5em;height:1em;margin-left:2px;vertical-align:text-bottom;background:var(--mg-accent);animation:mg-blink 1s steps(2) infinite}
.mg-ask{border-left-style:dashed}
.mg-rewrite{box-shadow:-11px 0 0 -8px var(--mg-accent);position:relative}
.mg-gloss{color:var(--mg-ink);border-bottom:1.5px dotted var(--mg-accent);cursor:help;position:relative}
.mg-gloss[data-open]::after{content:" (" attr(data-def) ")";font-style:italic;border:0}
.mg-gloss:hover::before,.mg-gloss:focus-visible::before{content:attr(data-def);position:absolute;left:0;top:100%;margin-top:4px;z-index:20;width:max-content;max-width:min(46ch,70vw);padding:6px 10px;background:var(--mg-bg);border:1px solid var(--mg-rule);border-left:3px solid var(--mg-accent);font-size:.9em;line-height:1.4;font-style:normal;font-weight:400;white-space:normal;box-shadow:0 4px 14px rgb(0 0 0 / .18)}
.mg-gloss[data-open]:hover::before{display:none}
.mg-draw{padding:10px 30px 8px 14px}.mg-draw svg{display:block;max-width:100%;height:auto;color:var(--mg-ink)}
.mg-run{display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:.9em}.mg-run code{flex:1 1 30ch;overflow-wrap:anywhere}
.mg-x,.mg-btn{font:inherit;font-size:12px;line-height:1;color:var(--mg-ink);background:none;border:1px solid var(--mg-rule);border-radius:4px;padding:3px 7px;cursor:pointer}
.mg-x{position:absolute;top:5px;right:5px;border-color:transparent;opacity:0;padding:3px 5px}
.mg:hover>.mg-x,.mg-x:focus-visible{opacity:.8}.mg-x:hover{opacity:1;border-color:var(--mg-rule)}
.mg-rewrite>.mg-x{top:0;right:-4px}
.mg-off,.mg-replaced,html.mg-hide-all .mg-note,html.mg-hide-all .mg-draw,html.mg-hide-all .mg-scene,html.mg-hide-all .mg-run,html.mg-hide-all .mg-rewrite{display:none !important}
html.mg-hide-all .mg-replaced{display:revert !important}
html.mg-hide-all .mg-gloss,.mg-gloss.mg-off{display:inline !important;color:inherit;border:0;cursor:auto}
html.mg-hide-all .mg-gloss::before,html.mg-hide-all .mg-gloss::after,.mg-gloss.mg-off::before,.mg-gloss.mg-off::after{display:none}
#mg-focus{position:absolute;width:3px;border-radius:2px;background:var(--mg-accent);opacity:.55;pointer-events:none;z-index:9;transition:top .18s ease,height .18s ease,left .18s ease,opacity .3s}
#mg-focus[data-source="gaze"]{opacity:.35;width:4px}
[data-mg]{scroll-margin-top:90px}
.mg-flash{animation:mg-flash 1.6s ease-out 1}
@keyframes mg-blink{50%{opacity:0}}
@keyframes mg-flash{0%{background-color:var(--mg-bg);box-shadow:0 0 0 6px var(--mg-bg)}100%{background-color:transparent;box-shadow:0 0 0 6px transparent}}
@media (prefers-reduced-motion:reduce){.mg-live::after,.mg-flash{animation:none}#mg-focus{transition:none}}
`;

export class DocView {
	/**
	 * @iframe: the <iframe> element.
	 * @hooks:  {onFocus(block, source), onSelection(text), onScroll(), onKey(event), onRemove(editId),
	 *           onRun(command), onOpen(path), onPointerMove(x, y), onReady()}
	 */
	constructor(iframe, hooks = {}) {
		this.frame = iframe;
		this.hooks = hooks;
		this.blocks = [];
		this.byId = new Map();
		this.edits = new Map();           // edit id -> {edit, el}
		this.filter = { mode: 'all', amount: 30, unit: 'min' };
		this.focus = null;                // {id, source, t}
		this.vote = new FocusVote();      // steadies the block chosen by gaze
		this.hover = null;
		this.clicked = null;
	}

	get win() { return this.frame.contentWindow; }
	get dom() { return this.frame.contentDocument; }

	/** load() - show a document and apply its stored edits. */
	async load(doc, edits = []) {
		this.doc = doc;
		this.blocks = []; this.byId.clear(); this.edits.clear(); this.focus = null; this.vote.reset(); this.voted = null;
		await new Promise((resolve, reject) => {
			this.frame.onload = resolve; this.frame.onerror = reject;
			this.frame.src = `/docfile/${doc.id}/__doc__`;
		});
		this.frame.hidden = false;
		const d = this.dom;
		const st = d.createElement('style'); st.id = 'mg-style'; st.textContent = STYLE + (this.hooks.extraStyle || ''); d.head.appendChild(st);
		this.marker = d.createElement('div'); this.marker.id = 'mg-focus'; this.marker.style.opacity = 0; d.documentElement.appendChild(this.marker);
		for (const td of d.querySelectorAll('.stack td:not([data-l])')) {     // the page's own labelling script does not run in the sandbox
			let i = 0, p = td; while ((p = p.previousElementSibling)) i += p.colSpan;
			td.dataset.l = td.closest('table').rows[0]?.cells[i]?.textContent || '';
		}
		this.tagBlocks();
		this.#wire();
		for (const e of [...edits].sort((a, b) => a.t - b.t)) this.apply(e, { quiet: true });
		this.refreshFilter();
		this.hooks.onReady?.();
	}

	/** tagBlocks() - find the blocks and give each a data-mg id. Return: the block list. */
	tagBlocks() {
		const d = this.dom;
		const root = d.querySelector('main') || d.querySelector('article') || d.body;
		const seen = new Map();
		let h2 = '', h3 = '';
		const blocks = [];
		const add = (el, tag, text) => {
			text = norm(text);
			if (!text) return;
			let id = 'b' + hash(tag + '|' + text.slice(0, 240));
			const n = (seen.get(id) || 0) + 1; seen.set(id, n);
			if (n > 1) id += '-' + n;
			el.dataset.mg = id;
			blocks.push({ id, el, tag, text, section: [h2, h3].filter(Boolean).join(' › ') });
		};
		const walk = node => {
			for (const el of node.children) {
				if (el.matches(SKIP)) continue;
				if (el.matches(ATOMIC)) {
					const tag = el.matches('.code, pre') ? 'code' : el.matches('.eq, math') ? 'formula' : el.matches('table') ? 'table' : 'figure';
					add(el, tag, el.innerText || el.textContent || '');
					continue;
				}
				if (el.matches('dt')) continue;                                   // read together with its dd
				if (el.matches(TEXTUAL)) {
					const nested = el.querySelector(`${TEXTUAL}, ${ATOMIC}`);
					const own = [...el.childNodes].filter(n => n.nodeType === 3 || (n.nodeType === 1 && !n.matches(`ul, ol, dl, ${TEXTUAL}, ${ATOMIC}`))).map(n => n.textContent).join('');
					if (!nested || norm(own).length >= 3) {
						const tag = el.localName;
						if (tag === 'h2') { h2 = norm(el.textContent); h3 = ''; }
						if (tag === 'h3') h3 = norm(el.textContent);
						const dt = tag === 'dd' && el.previousElementSibling?.matches('dt') ? norm(el.previousElementSibling.textContent) + ': ' : '';
						add(el, tag, dt + (nested ? own : el.textContent));
					}
					if (nested) walk(el);
					continue;
				}
				walk(el);
			}
		};
		walk(root);
		this.blocks = blocks;
		this.byId = new Map(blocks.map((b, i) => [b.id, (b.index = i, b)]));
		return blocks;
	}

	blockList() { return this.blocks.map(({ id, tag, text, section }) => ({ id, tag, text: text.slice(0, 1200), section })); }
	block(id) { return this.byId.get(id) || null; }

	#wire() {
		const d = this.dom, w = this.win;
		d.addEventListener('click', e => {
			const t = e.target;
			if (t.closest?.('.mg-x')) { e.preventDefault(); this.hooks.onRemove?.(t.closest('[data-edit]').dataset.edit); return; }
			if (t.closest?.('.mg-btn[data-run]')) { e.preventDefault(); this.hooks.onRun?.(t.closest('[data-run]').dataset.run); return; }
			const g = t.closest?.('.mg-gloss'); if (g && !g.classList.contains('mg-off')) g.toggleAttribute('data-open');
			const a = t.closest?.('a[href]');
			if (a) {
				const href = a.getAttribute('href');
				// A web link opens in the reader's default browser, through the server: Margin's own browser instance is not for browsing.
				if (/^(https?:|\/\/)/i.test(href)) { e.preventDefault(); fetch('/api/external', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: a.href }) }).then(r => r.ok || window.open(a.href, '_blank', 'noopener'), () => {}); return; }
				if (/^mailto:/i.test(href)) { e.preventDefault(); window.open(a.href, '_blank', 'noopener'); return; }
				if (!href.startsWith('#')) {
					e.preventDefault();
					const u = new URL(a.href);
					const m = /^\/docfile\/[^/]+\/(.+)$/.exec(u.pathname);
					if (m && /\.(html?|md|markdown|txt)$/i.test(m[1])) this.hooks.onOpen?.(decodeURIComponent(m[1]));
					return;
				}
			}
			const b = this.#blockOf(t);
			if (b) { this.clicked = { id: b.id, t: Date.now() }; this.setFocus(b.id, 'click'); }
		});
		// A middle click would open the link in a new tab of Margin's own browser instance: it does what a click does.
		d.addEventListener('auxclick', e => { const a = e.button === 1 && e.target.closest?.('a[href]'); if (a) { e.preventDefault(); a.click(); } });
		d.addEventListener('selectionchange', () => {
			const s = w.getSelection(); const text = s && !s.isCollapsed ? norm(s.toString()) : '';
			if (text) { const b = this.#blockOf(s.anchorNode?.nodeType === 1 ? s.anchorNode : s.anchorNode?.parentElement); if (b) this.setFocus(b.id, 'selection'); }
			this.hooks.onSelection?.(text);
		});
		let raf = 0;
		d.addEventListener('mousemove', e => {
			if (raf) return;
			raf = w.requestAnimationFrame(() => { raf = 0; const b = this.#blockOf(e.target); if (b) this.hover = { id: b.id, t: Date.now() }; this.hooks.onPointerMove?.(e.clientX, e.clientY); });
		}, { passive: true });
		w.addEventListener('scroll', () => { this.#placeMarker(); this.hooks.onScroll?.(); }, { passive: true });
		w.addEventListener('resize', () => this.#placeMarker());
		for (const type of ['keydown', 'keyup']) d.addEventListener(type, e => this.hooks.onKey?.(e));
		for (const type of ['wheel', 'touchmove']) w.addEventListener(type, () => this.hooks.onManualScroll?.(), { passive: true });
	}

	#blockOf(node) {
		const el = node?.closest?.('[data-mg]');
		if (el) return this.byId.get(el.dataset.mg) || null;
		const ed = node?.closest?.('[data-edit]');                           // a note or rewrite stands for the block it belongs to
		return ed ? this.byId.get(this.edits.get(ed.dataset.edit)?.target) || null : null;
	}
	#visibleEl(b) {            // a rewritten block is read in its rewritten form
		const n = b.el.nextElementSibling;
		return b.el.classList.contains('mg-replaced') && n?.classList.contains('mg-rewrite') ? this.#latestRewrite(b) || b.el : b.el;
	}
	#latestRewrite(b) { let el = null; for (const r of this.edits.values()) if (r.edit.tag === 'rewrite' && r.target === b.id && r.el && !r.el.classList.contains('mg-off')) el = r.el; return el; }

	/** rectOf() - bounding box of a block as the reader sees it, in iframe viewport coordinates. */
	rectOf(id) { const b = this.byId.get(id); return b ? this.#visibleEl(b).getBoundingClientRect() : null; }

	/** blockAtY() - the block whose box contains viewport line @y, or the nearest one. */
	blockAtY(y, x) {
		const d = this.dom, vw = this.win.innerWidth;
		const xs = x != null ? [x] : [vw * 0.5, vw * 0.35, vw * 0.65];
		for (const px of xs) { const b = this.#blockOf(d.elementFromPoint(px, y)); if (b) return b; }
		let best = null, bestD = Infinity;
		for (const b of this.blocks) {
			const r = b.el.getBoundingClientRect();
			if (r.height === 0) continue;
			const dist = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
			if (dist < bestD) { bestD = dist; best = b; }
			if (r.top > y + 400) break;
		}
		return best;
	}

	/**
	 * blocksNearY() - blocks around viewport line @y with a weight for each.
	 * @sigma: uncertainty of @y in pixels (eye tracking error).
	 *
	 * Return: [{block, weight}] sorted by weight, weights summing to 1.
	 */
	blocksNearY(y, sigma = 40) {
		const rects = [];
		for (const b of this.blocks) {
			const r = b.el.getBoundingClientRect();
			if (r.height === 0 || r.bottom < y - 3 * sigma) continue;
			if (r.top > y + 3 * sigma) break;
			rects.push({ id: b.id, top: r.top, bottom: r.bottom });
		}
		return weightsNear(rects, y, sigma).map(o => ({ block: this.byId.get(o.id), weight: o.weight }));
	}

	lineAt(id, y) {            // for code: the text of the line at viewport y
		const b = this.byId.get(id); if (!b || b.tag !== 'code') return '';
		const rows = b.el.querySelectorAll('tr');
		if (rows.length) { for (const tr of rows) { const r = tr.getBoundingClientRect(); if (y >= r.top && y <= r.bottom) return norm(tr.textContent); } return ''; }
		const pre = b.el.matches('pre') ? b.el : b.el.querySelector('pre'); if (!pre) return '';
		const r = pre.getBoundingClientRect(), cs = this.win.getComputedStyle(pre);
		const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
		const i = Math.floor((y - r.top - parseFloat(cs.paddingTop)) / lh);
		return norm((pre.innerText || '').split('\n')[i] || '');
	}

	/** setFocus() - mark the block the next question is about. */
	setFocus(id, source = 'click', extra = {}) {
		const b = this.byId.get(id); if (!b) return;
		const changed = this.focus?.id !== id;
		this.focus = { id, source, t: Date.now(), ...extra };
		this.marker.dataset.source = source;
		this.#placeMarker();
		if (changed) this.hooks.onFocus?.(b, source);
	}
	clearFocus() { this.focus = null; this.marker.style.opacity = 0; }

	#placeMarker() {
		if (!this.focus) return;
		const b = this.byId.get(this.focus.id); if (!b) return;
		const r = this.#visibleEl(b).getBoundingClientRect(), w = this.win;
		Object.assign(this.marker.style, { left: Math.max(2, r.left + w.scrollX - 12) + 'px', top: r.top + w.scrollY + 'px', height: r.height + 'px', opacity: '' });
	}

	/**
	 * pickFocus() - decide what a question is about when the reader has not said.
	 * Order: selected text, a fresh gaze fix, a recent click, the pointer, the reading line.
	 *
	 * Return: {block, source, confidence, alternatives, line}.
	 */
	pickFocus(gaze) {
		const now = Date.now(), w = this.win;
		const sel = w.getSelection();
		if (sel && !sel.isCollapsed) { const b = this.#blockOf(sel.anchorNode?.parentElement); if (b) return { block: b, source: 'selection', confidence: 1, alternatives: [] }; }
		if (gaze && now - gaze.t < 1500 && gaze.inDoc) {
			// Each estimate votes once. The block in focus changes only when another is clearly ahead
			// (lib/vote.js): near a boundary between two blocks one estimate alone flips between them.
			if (gaze.t !== this.votedAt) {
				this.votedAt = gaze.t;
				const near = this.blocksNearY(gaze.y, gaze.sigma);
				this.voted = this.vote.push(near.map(n => ({ id: n.block.id, weight: n.weight })), gaze.t);
			}
			const v = this.voted;
			if (v && this.byId.has(v.id)) return { block: this.byId.get(v.id), source: 'gaze', confidence: v.confidence, alternatives: v.others.map(id => this.byId.get(id)).filter(Boolean), line: this.lineAt(v.id, gaze.y) };
		}
		if (this.clicked && now - this.clicked.t < 120e3 && this.#onScreen(this.clicked.id)) return { block: this.byId.get(this.clicked.id), source: 'click', confidence: 0.95, alternatives: [] };
		if (this.hover && now - this.hover.t < 8e3 && this.#onScreen(this.hover.id)) return { block: this.byId.get(this.hover.id), source: 'pointer', confidence: 0.7, alternatives: [] };
		const b = this.blockAtY(w.innerHeight * 0.38);
		return b ? { block: b, source: 'reading line', confidence: 0.4, alternatives: [] } : null;
	}
	#onScreen(id) { const r = this.rectOf(id); return !!r && r.bottom > 0 && r.top < this.win.innerHeight; }

	/** context() - what Claude is told about a block: the block, its neighbours, its section, edits near it. */
	context(id) {
		const b = this.byId.get(id); if (!b) return null;
		const slim = x => ({ id: x.id, tag: x.tag, text: x.text });
		const near = this.blocks.slice(Math.max(0, b.index - 3), b.index + 4).filter(x => x.id !== id);
		const ids = new Set([id, ...near.map(x => x.id)]);
		return { block: slim(b), nearby: near.map(slim), position: b.section, edits: [...this.edits.values()].map(r => r.edit).filter(e => ids.has(e.anchor?.block)).sort((a, c) => a.t - c.t) };
	}

	// ------------------------------------------------------------------------------ edits

	/** anchorFor() - a durable anchor for a block: its id, its neighbours and its section. */
	anchorFor(id) {
		const b = this.byId.get(id); if (!b) return { block: id };
		return { block: id, prev: this.blocks[b.index - 1]?.id || null, next: this.blocks[b.index + 1]?.id || null, section: b.section };
	}

	#resolve(anchor) {
		if (!anchor) return null;
		const b = this.byId.get(anchor.block) || this.byId.get(anchor.prev);
		if (b) return { block: b, before: false };
		const n = this.byId.get(anchor.next);
		if (n) return { block: n, before: true };
		const s = this.blocks.filter(x => x.section === anchor.section).pop() || this.blocks[this.blocks.length - 1];
		return s ? { block: s, before: false } : null;
	}

	#chrome(el, edit) {
		el.dataset.edit = edit.id; el.dataset.t = edit.t;
		el.title = `Claude · ${hhmm(edit.t)}${edit.question ? ` · “${edit.question.slice(0, 90)}”` : ''}`;
		if (edit.tag !== 'gloss') {
			const x = this.dom.createElement('button'); x.className = 'mg-x'; x.type = 'button'; x.textContent = '✕'; x.setAttribute('aria-label', 'Remove this edit'); x.title = 'Remove this edit';
			el.appendChild(x);
		}
	}

	#insertAfter(el, where) {
		const { block, before } = where;
		const host = block.el;
		if (before) { host.before(el); return; }
		if (host.matches('li, dd')) { host.appendChild(el); return; }
		let ref = host;                                                       // stack after earlier edits on the same block
		while (ref.nextElementSibling?.classList.contains('mg')) ref = ref.nextElementSibling;
		ref.after(el);
	}

	/**
	 * begin() - start rendering an op while it streams.
	 * @edit: {id, t, tag, attrs, anchor, question}; content arrives through update().
	 *
	 * Return: {update(content), commit(content) -> edit|null, cancel()}, or null if the op has
	 * no place in the document (point, codelink).
	 */
	begin(edit) {
		const d = this.dom;
		const where = this.#resolve(edit.anchor);
		if (!where && edit.tag !== 'gloss') return null;
		let el = null, body = null;
		const tag = edit.tag === 'rewrite' && !where.block.el.matches(TEXTUAL) ? 'note' : edit.tag;      // code and tables are explained, not replaced
		const rec = { edit: { ...edit, tag }, el: null, target: where?.block.id };
		if (tag === 'note' || tag === 'ask') {
			el = d.createElement('aside'); el.className = 'mg mg-note mg-live' + (tag === 'ask' ? ' mg-ask' : '');
			body = d.createElement('div'); el.appendChild(body);
			this.#insertAfter(el, where);
		} else if (tag === 'rewrite') {
			el = where.block.el.cloneNode(false); el.removeAttribute('data-mg'); el.removeAttribute('id'); el.classList.remove('mg-replaced', 'mg-flash'); el.classList.add('mg', 'mg-rewrite');
			body = d.createElement('span'); el.appendChild(body);
			let ref = where.block.el; while (ref.nextElementSibling?.classList.contains('mg-rewrite')) ref = ref.nextElementSibling;
			ref.after(el);
		} else if (tag === 'draw' || tag === 'scene') {
			el = d.createElement(tag === 'draw' ? 'figure' : 'div'); el.className = `mg mg-${tag}`;
			body = d.createElement('div'); body.textContent = tag === 'draw' ? 'drawing …' : 'preparing explainer …'; body.style.opacity = .6; el.appendChild(body);
			this.#insertAfter(el, where);
		} else if (tag === 'run') {
			el = d.createElement('div'); el.className = 'mg mg-run'; body = d.createElement('code'); el.appendChild(body);
			this.#insertAfter(el, where);
		} else if (tag !== 'gloss') return null;
		if (el) { rec.el = el; this.#chrome(el, rec.edit); }
		this.edits.set(edit.id, rec);
		let pending = null, raf = 0;
		const paint = () => {
			raf = 0;
			if (pending == null || !body) return;
			if (tag === 'note' || tag === 'ask' || tag === 'rewrite') body.innerHTML = cleanHtml(dropPartialTag(pending));
			else if (tag === 'run') body.textContent = pending;
		};
		return {
			el,
			update: content => { pending = content; if (!raf) raf = this.win.requestAnimationFrame(paint); },
			commit: content => {
				if (raf) this.win.cancelAnimationFrame(raf);
				rec.edit.content = content;
				const ok = this.#finish(rec, body, where);
				if (!ok) { el?.remove(); this.edits.delete(edit.id); return null; }
				this.refreshFilter();
				return rec.edit;
			},
			cancel: () => { if (raf) this.win.cancelAnimationFrame(raf); el?.remove(); this.edits.delete(edit.id); },
		};
	}

	#finish(rec, body, where) {
		const { edit, el } = rec, d = this.dom;
		const content = String(edit.content ?? '').trim();
		if (edit.tag === 'note' || edit.tag === 'ask') {
			body.innerHTML = cleanHtml(/<\w+[\s>]/.test(content) ? content : `<p>${escapeHtml(content)}</p>`);
			el.classList.remove('mg-live');
			return !!norm(body.textContent);
		}
		if (edit.tag === 'rewrite') { body.innerHTML = cleanHtml(content.replace(/^<p>([\s\S]*)<\/p>$/i, '$1')); return !!norm(body.textContent); }
		if (edit.tag === 'draw') {
			const svg = cleanSvg(content.slice(content.indexOf('<svg')));
			if (!/<svg[\s>]/.test(svg)) return false;
			body.style.opacity = ''; body.innerHTML = svg;
			const s = body.querySelector('svg'); if (s && !s.getAttribute('viewBox') && s.getAttribute('width')) s.setAttribute('viewBox', `0 0 ${parseFloat(s.getAttribute('width'))} ${parseFloat(s.getAttribute('height')) || 300}`);
			s?.removeAttribute('width'); s?.removeAttribute('height'); s?.setAttribute('role', 'img');
			return !!s;
		}
		if (edit.tag === 'scene') { body.style.opacity = ''; body.textContent = ''; return this.hooks.mountScene ? this.hooks.mountScene(body, content, edit) : false; }
		if (edit.tag === 'run') {
			body.textContent = content;
			const b = d.createElement('button'); b.className = 'mg-btn'; b.type = 'button'; b.dataset.run = content; b.textContent = 'Put in terminal'; el.insertBefore(b, el.querySelector('.mg-x'));
			return !!content;
		}
		if (edit.tag === 'gloss') {
			const blk = where?.block || this.byId.get(edit.anchor?.block); if (!blk) return false;
			const span = this.#wrapPhrase(this.#visibleEl(blk), edit.attrs?.phrase || '') || this.#wrapPhrase(blk.el, edit.attrs?.phrase || '');
			if (!span) return false;
			span.className = 'mg mg-gloss'; span.tabIndex = 0; span.dataset.def = norm(content.replace(/<[^>]+>/g, ''));
			rec.el = span; this.#chrome(span, edit);
			return true;
		}
		return false;
	}

	#wrapPhrase(root, phrase) {
		phrase = norm(phrase); if (!phrase) return null;
		const d = this.dom, walker = d.createTreeWalker(root, 4);
		for (const exact of [true, false]) {
			walker.currentNode = root;
			for (let n = walker.nextNode(); n; n = walker.nextNode()) {
				if (n.parentElement.closest('.mg-gloss, .mg-x, script, style')) continue;
				const hay = exact ? n.data : n.data.toLowerCase();
				const i = hay.indexOf(exact ? phrase : phrase.toLowerCase());
				if (i < 0) continue;
				const range = d.createRange(); range.setStart(n, i); range.setEnd(n, i + phrase.length);
				const span = d.createElement('span');
				try { range.surroundContents(span); } catch { continue; }
				return span;
			}
		}
		return null;
	}

	/** apply() - render a complete edit (stored, or just finished). Return: true if it was placed. */
	apply(edit, { quiet = false } = {}) {
		if (this.edits.has(edit.id)) return true;
		const h = this.begin(edit);
		if (!h) return false;
		const done = h.commit(edit.content);
		if (done && !quiet) this.flash(edit.id);
		return !!done;
	}

	flash(editId) { const el = this.edits.get(editId)?.el; if (el) { el.classList.remove('mg-flash'); void el.offsetWidth; el.classList.add('mg-flash'); } }

	/** remove() - take an edit out of the document. */
	remove(editId) {
		const rec = this.edits.get(editId); if (!rec) return;
		if (rec.edit.tag === 'gloss' && rec.el) rec.el.replaceWith(...rec.el.childNodes); else rec.el?.remove();
		this.edits.delete(editId);
		this.refreshFilter();
	}

	/** setFilter() - set which edits are shown (see lib/timefilter.js). */
	setFilter(filter) { this.filter = filter; this.refreshFilter(); }

	/** refreshFilter() - apply the filter to every edit. Return: {total, hidden}. */
	refreshFilter(now = Date.now()) {
		const d = this.dom; if (!d) return { total: 0, hidden: 0 };
		d.documentElement.classList.toggle('mg-hide-all', this.filter.mode === 'none');
		let hidden = 0;
		const shownRewrite = new Map();                                       // block id -> latest visible rewrite
		for (const rec of this.edits.values()) {
			const off = isHidden(rec.edit.t, this.filter, now);
			if (off) hidden++;
			rec.el?.classList.toggle('mg-off', off && this.filter.mode !== 'none');
			if (rec.edit.tag === 'rewrite' && rec.el && !off) { const cur = shownRewrite.get(rec.target); if (!cur || cur.edit.t <= rec.edit.t) shownRewrite.set(rec.target, rec); }
		}
		for (const rec of this.edits.values()) {
			if (rec.edit.tag !== 'rewrite' || !rec.el) continue;
			if (!rec.el.classList.contains('mg-off') && shownRewrite.get(rec.target) !== rec) rec.el.classList.add('mg-off');      // an older rewrite of the same block
		}
		for (const b of this.blocks) b.el.classList.toggle('mg-replaced', shownRewrite.has(b.id));
		this.#placeMarker();
		return { total: this.edits.size, hidden };
	}

	editTimes() { return [...this.edits.values()].map(r => r.edit.t); }

	/**
	 * reveal() - bring a block or an edit into view with the smallest scroll that does it.
	 * The comfortable band excludes the top 60 px and the bottom 120 px (the ask bar). If the
	 * element is taller than the band its start is shown.
	 */
	reveal(target, { smooth = true } = {}) {
		const el = typeof target === 'string' ? (this.edits.get(target)?.el || (this.byId.get(target) && this.#visibleEl(this.byId.get(target)))) : target;
		if (!el) return 0;
		const r = el.getBoundingClientRect(), top = 60, bottom = this.win.innerHeight - 120;
		if (r.top >= top && r.bottom <= bottom) return 0;
		let dy = r.bottom > bottom ? r.bottom - bottom : r.top - top;
		if (r.top - dy < top) dy = r.top - top;
		if (Math.abs(dy) < 1) return 0;
		this.hooks.onAutoScroll?.();
		this.win.scrollBy({ top: dy, behavior: smooth ? 'smooth' : 'auto' });
		return dy;
	}
}
