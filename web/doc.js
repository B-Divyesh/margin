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
 * Claude's writing. One second colour (the accent) marks everything Claude wrote and nothing
 * else; the marker of the passage in focus is neutral. Each kind of edit has a mark besides the
 * colour, so that it reads on any page and without colour vision:
 *
 *   note, draw, scene, run   a rule and a ground, a label "Claude · 10:47"
 *   rewrite                  the same, labelled "Claude rewrote"; "original" shows the author's text above it
 *   gloss                    a dotted underline under the author's words (their colour is kept);
 *                            the meaning opens beside them, on Claude's ground
 *   hidden edits             a dotted tick in the left gutter of the passage that holds them
 *
 * The palette is chosen from the page as it is painted (measureTone()), not from its declared
 * colour scheme.
 *
 * Blocks. A block is a leaf of prose (p, li, dd, heading, blockquote) or an atomic unit (code
 * block, table, figure, formula). Its id is a hash of its tag and text, so it survives reloads
 * and edits elsewhere in the document.
 */
import { isHidden } from '/lib/timefilter.js';
import { weightsNear, FocusVote } from '/lib/vote.js';
import { PALETTE, byline, rgba, luminance, toneOf } from '/lib/mark.js';
import { TOKENS } from '/lib/tokens.js';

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
const fullTime = t => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const vars = p => Object.entries(p).map(([k, v]) => `--mg-${k}:${v}`).join(';');
const BLOCK_EDIT = '.mg-note, .mg-expand, .mg-rewrite, .mg-draw, .mg-scene, .mg-run';
const CONTROL = '.mg-gloss:not(.mg-off), .mg button, .mg-tick';      // what Claude's writing offers to press
// Focus moved by a key the shell heard: the ring has to show. Left to itself the browser shows none when the last
// element focused inside the document was focused with the mouse, because the key was not pressed in this frame.
const KEYBOARD = { preventScroll: true, focusVisible: true };

// The label of an edit (.mg-by) floats at the start of the edit, so it costs no line. It is set smaller than
// the text; a zero-width space at the size of the text (.72 x 1.3889 = 1) gives the float the line box of the
// first line, so label and text share a baseline in any face and at any line height.
//
// Lengths come from the design tokens (design/tokens.json), here as --mg-s<n> (spacing) and --mg-r<n> (radii),
// since the document has no access to the shell's style sheet. Claude's boxes hang their rule and padding
// into the left margin when the page has one (data-mg-hang, set by measureHang()), so that the text of a
// note starts where the author's text starts.
const tone = t => { const c = TOKENS.color[t]; return { ...PALETTE[t], dim: c.ink2, ok: c.ok, ins: c.ins, del: c.del, shade: c['shade-2'] }; };
const FACES = TOKENS.faces.join('\n');
const FIXED = [
	`--mg-ui:${TOKENS.font.ui}`, `--mg-mono:${TOKENS.font.mono}`,
	...Object.entries(TOKENS.space).map(([k, v]) => `--mg-s${k}:${v}px`),
	...Object.entries(TOKENS.size).map(([k, v]) => `--mg-h-${k}:${v}px`),
	...['cap', 'meta', 'ui', 'strong', 'key', 'figure'].map(k => { const [face, size, lh, w] = TOKENS.type[k]; return `--mg-t-${k}:${w} ${size}px/${lh}px var(--mg-${face === 'mono' ? 'mono' : 'ui'})`; }),
	`--mg-w-figure:${TOKENS.width.figure}px`,
	`--mg-r4:${TOKENS.radius.sm}px`, `--mg-r6:${TOKENS.radius.md}px`, `--mg-r8:${TOKENS.radius.lg}px`,
	`--mg-line:${TOKENS.line.rule}px`, `--mg-focus:${TOKENS.line.focus}px`, `--mg-hang:${TOKENS.space['4'] + TOKENS.line.rule}px`,
].join(';');
const STYLE = `${FACES}
:root{${FIXED};${vars(tone('light'))}}
:root[data-mg-tone="dark"]{${vars(tone('dark'))}}
.mg{color:var(--mg-ink)}
.mg-note,.mg-draw,.mg-scene,.mg-run,.mg.mg-rewrite{position:relative;border-left:var(--mg-line) solid var(--mg-accent);background:var(--mg-bg);max-width:none;border-radius:0 var(--mg-r6) var(--mg-r6) 0}
.mg-note,.mg-draw,.mg-scene,.mg-run{margin:var(--mg-s4) 0 var(--mg-s6);padding:var(--mg-s3) var(--mg-s8) var(--mg-s3) var(--mg-s4);font-size:.96em;line-height:1.5;clear:both}
.mg.mg-rewrite{padding:var(--mg-s2) var(--mg-s8) var(--mg-s2) var(--mg-s4)}
:root[data-mg-hang] :is(.mg-note,.mg-draw,.mg-scene,.mg-run,.mg.mg-rewrite){margin-left:calc(-1 * var(--mg-hang))}
li>.mg-note,dd>.mg-note{margin:var(--mg-s2) 0 var(--mg-s2)}
.mg-note p{margin:.4em 0}.mg-note p:first-child{margin-top:0}.mg-note p:last-child{margin-bottom:0}
.mg-note ul,.mg-note ol{margin:.3em 0;padding-left:1.3em}.mg-note li{margin:.15em 0}
.mg-note pre{margin:.5em 0;padding:var(--mg-s2) var(--mg-s3);background:var(--mg-code);border:0;border-radius:var(--mg-r4);overflow-x:auto;font-size:.88em}
.mg-note code,.mg-rewrite code{color:inherit}
.mg-note table{border-collapse:collapse;margin:.4em 0;font-size:.95em}.mg-note td,.mg-note th{border:1px solid var(--mg-rule);padding:var(--mg-s1) var(--mg-s2);text-align:left}
.mg-note dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:var(--mg-s0_5) var(--mg-s3);margin:.3em 0}.mg-note dt{font-weight:600}.mg-note dd{margin:0}
.mg-note.mg-live::after{content:"";display:inline-block;width:.5em;height:1em;margin-left:var(--mg-s0_5);vertical-align:text-bottom;background:var(--mg-accent);animation:mg-blink 1s steps(2) infinite}
.mg-ask{border-left-style:dashed}
.mg-expand{padding-top:var(--mg-s1);padding-bottom:var(--mg-s1)}
.mg-expand>summary{cursor:pointer;list-style:none;font-weight:600;color:var(--mg-accent);padding-right:var(--mg-s1)}
.mg-expand>summary::-webkit-details-marker{display:none}
.mg-expand>summary::before{content:"\\25B8\\00a0";display:inline-block;transition:transform .12s}
.mg-expand[open]>summary::before{transform:rotate(90deg)}
.mg-expand[open]>summary{margin-bottom:.3em}
.mg-expand.mg-live>summary::after{content:" …"}
.mg-expand>summary>.mg-x{top:var(--mg-s1)}
.mg-expand:hover>summary>.mg-x,.mg-expand.mg-cur>summary>.mg-x{opacity:1}
.mg-by{float:left;margin:0 .75em 0 0;font:inherit;font-size:.72em;font-weight:600;font-style:normal;letter-spacing:.06em;text-transform:uppercase;white-space:nowrap;color:var(--mg-accent);user-select:none;-webkit-user-select:none}
.mg-by::before{content:"\\200b";font-size:1.3889em;font-weight:400;letter-spacing:0}
.mg-by:has(+.mg-body>:is(ul,ol,dl,pre,table):first-child),.mg-draw>.mg-by,.mg-scene>.mg-by{float:none;display:block;margin:0 0 var(--mg-s1)}
.mg-run>.mg-by{float:none;margin:0}
.mg-gloss{color:inherit;border-bottom:var(--mg-line) dotted var(--mg-accent);cursor:help;position:relative}
.mg-gloss:not([data-open]):is(:hover,:focus-visible)::before{content:attr(data-def);position:absolute;left:0;top:100%;margin-top:var(--mg-s1);z-index:20;width:max-content;max-width:min(46ch,70vw);padding:var(--mg-s2) var(--mg-s3);color:var(--mg-ink);background:var(--mg-bg);border:1px solid var(--mg-rule);border-left:var(--mg-line) solid var(--mg-accent);border-radius:0 var(--mg-r6) var(--mg-r6) 0;font-size:.9em;line-height:1.45;font-style:normal;font-weight:400;white-space:normal;box-shadow:0 var(--mg-s2) var(--mg-s6) var(--mg-shade)}
.mg-def{font-style:italic;font-weight:400;color:var(--mg-say);background:var(--mg-bg);border-radius:var(--mg-r4);padding:.1em .2em .1em 0;-webkit-box-decoration-break:clone;box-decoration-break:clone}
.mg-gloss:not([data-open])+.mg-def{display:none}
.mg-draw{padding:var(--mg-s3) var(--mg-s8) var(--mg-s2) var(--mg-s4)}.mg-draw svg{display:block;max-width:100%;height:auto;color:var(--mg-ink)}
.mg-run{display:flex;flex-wrap:wrap;gap:var(--mg-s2) var(--mg-s3);align-items:center;padding-block:var(--mg-s2)}
.mg-run code{flex:1 1 30ch;min-width:0;font-family:var(--mg-mono);font-size:.86em;line-height:1.6;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mg-run:is(.mg-cur,:focus-within) code{white-space:pre-wrap;overflow-wrap:anywhere}
.mg-x,.mg-btn{font:var(--mg-t-ui);font-weight:500;line-height:1;font-style:normal;color:var(--mg-ink);background:none;border:1px solid var(--mg-rule);border-radius:var(--mg-r4);padding:0 var(--mg-s2);cursor:pointer;user-select:none;-webkit-user-select:none}
.mg-btn{display:inline-flex;align-items:center;min-height:var(--mg-h-sm)}
.mg-btn:hover{background:var(--mg-code);border-color:var(--mg-accent)}
.mg-run>.mg-btn{min-height:var(--mg-h-md);font-weight:600}
.mg-x::before{content:"\\2715"}
.mg-x{position:absolute;top:var(--mg-s1);right:var(--mg-s1);display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-width:var(--mg-h-sm);min-height:var(--mg-h-sm);padding:0;color:var(--mg-dim);border-color:transparent;opacity:0}
.mg:hover>.mg-x,.mg-cur>.mg-x,.mg:focus-visible>.mg-x,.mg-x:hover,.mg-x:focus-visible{opacity:1}
.mg-x:hover,.mg-x:focus-visible{border-color:var(--mg-rule);background:var(--mg-code);color:var(--mg-ink)}
.mg-def>.mg-x{position:static;opacity:1;vertical-align:middle;margin:calc(-1 * var(--mg-s1)) 0 calc(-1 * var(--mg-s1)) 1px}
.mg-orig-btn,.mg-cmp-btn{float:right;box-sizing:border-box;min-height:var(--mg-h-sm);margin:.05em 0 0 var(--mg-s2)}
.mg-orig-btn[aria-pressed="true"]{background:var(--mg-accent);border-color:var(--mg-accent);color:var(--mg-bg)}
.mg:focus-visible,.mg-x:focus-visible,.mg-btn:focus-visible,.mg-tick:focus-visible{outline:var(--mg-focus) solid var(--mg-accent);outline-offset:var(--mg-focus)}
.mg-off:not(.mg-gloss),.mg-replaced:not(.mg-orig){display:none !important}
.mg-replaced.mg-orig{text-decoration:line-through;text-decoration-color:var(--mg-accent);text-decoration-thickness:1px;opacity:.8}
.mg-gloss.mg-off{border:0;cursor:auto}
.mg-gloss.mg-off::before,.mg-gloss.mg-off+.mg-def{display:none}
#mg-focus{position:absolute;width:var(--mg-line);border-radius:1px;background:var(--mg-mark);opacity:.9;pointer-events:none;z-index:9;transition:top .16s cubic-bezier(.2,0,0,1),height .16s cubic-bezier(.2,0,0,1),left .16s cubic-bezier(.2,0,0,1),opacity .24s}
#mg-focus[data-source="gaze"]{width:0;border-radius:0;background:none;border-left:var(--mg-line) dotted var(--mg-mark)}
#mg-ticks{position:absolute;left:0;top:0;width:0;height:0;z-index:9}
.mg-tick{position:absolute;width:var(--mg-h-sm);height:var(--mg-h-sm);margin:0;padding:0;border:0;border-radius:var(--mg-r4);background:none;cursor:pointer}
.mg-tick::before{content:"";position:absolute;left:var(--mg-s1);top:var(--mg-s1);height:var(--mg-s4);border-left:calc(var(--mg-line) + 1px) dotted var(--mg-accent)}
.mg-tick:hover{background:var(--mg-bg)}
[data-mg]{scroll-margin-top:calc(var(--mg-s16) + var(--mg-s6))}
.mg-flash{animation:mg-flash 1.6s ease-out 1}
.mg-step{outline:var(--mg-focus) solid var(--mg-accent);outline-offset:var(--mg-s1);border-radius:var(--mg-s0_5)}
.mg-at{outline:1px dashed var(--mg-accent);outline-offset:var(--mg-s1);border-radius:var(--mg-s0_5)}
.mg-phrase{background:color-mix(in srgb,var(--mg-accent) 24%,transparent);border-radius:var(--mg-s0_5)}
@keyframes mg-blink{50%{opacity:0}}
@keyframes mg-flash{0%{box-shadow:0 0 0 calc(var(--mg-line) + 1px) var(--mg-accent)}100%{box-shadow:0 0 0 calc(var(--mg-line) + 1px) transparent}}
@media (prefers-reduced-motion:reduce){.mg-live::after,.mg-flash{animation:none}#mg-focus{transition:none}}
`;

export class DocView {
	/**
	 * @iframe: the <iframe> element.
	 * @hooks:  {onFocus(block, source), onSelection(text), onScroll(), onKey(event), onRemove(editId),
	 *           onRun(command), onOpen(path), onPointerMove(x, y), onReady(),
	 *           onMenu({block, x, y, edit, byKey}): a right click or the menu key on a passage; x, y in the frame,
	 *           onPress(): the pointer went down in the page, onCompare(blockId), onEdits(): what shows has changed,
	 *           onPeek(blockId): the reader opened the hidden edits of a passage,
	 *           onTone(tone, ground): the page was measured as 'light' or 'dark', ground is [r, g, b]}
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
		this.peek = new Set();            // blocks whose edits show although the filter hides them
		this.ticks = new Map();           // block id -> the tick that stands for its hidden edits
		this.cur = null;                  // id of the edit under the focus marker
		this.tone = null;                 // 'light' or 'dark': the page as it is painted
	}

	get win() { return this.frame.contentWindow; }
	get dom() { return this.frame.contentDocument; }

	/** load() - show a document and apply its stored edits. */
	async load(doc, edits = []) {
		this.doc = doc;
		this.blocks = []; this.byId.clear(); this.edits.clear(); this.focus = null; this.vote.reset(); this.voted = null;
		this.peek.clear(); this.ticks.clear(); this.cur = null; this.tone = null;
		await new Promise((resolve, reject) => {
			this.frame.onload = resolve; this.frame.onerror = reject;
			this.frame.src = `/docfile/${doc.id}/__doc__`;
		});
		this.frame.hidden = false;
		const d = this.dom;
		const st = d.createElement('style'); st.id = 'mg-style'; st.textContent = STYLE + (this.hooks.extraStyle || ''); d.head.appendChild(st);
		this.marker = d.createElement('div'); this.marker.id = 'mg-focus'; this.marker.style.opacity = 0; d.documentElement.appendChild(this.marker);
		this.tickLayer = d.createElement('div'); this.tickLayer.id = 'mg-ticks'; d.documentElement.appendChild(this.tickLayer);      // outside the text flow, like the marker
		this.measureTone();
		this.#labelCells(d);
		this.tagBlocks();
		this.measureHang();
		this.#wire();
		for (const e of [...edits].sort((a, b) => a.t - b.t)) this.apply(e, { quiet: true });
		this.refreshFilter();
		// The faces of the page and of Claude's boxes load after the first layout and change the height of the
		// text: wait for them (at most 800 ms), so that the reading place is put back on the final layout.
		// (The server preloads the faces of a Markdown or text page, so that they are usually there before the first layout.)
		void d.body?.offsetHeight;
		const t0 = performance.now();
		await Promise.race([d.fonts?.ready, new Promise(r => setTimeout(r, 800))]);
		this.fontWait = performance.now() - t0;                              // ms, read by scripts/opentime.mjs
		this.measureHang();
		this.hooks.onReady?.();
	}

	/** #labelCells() - name each cell of a stacked table by its column: the page's own labelling script does not run in the sandbox. */
	#labelCells(root) {
		for (const td of root.querySelectorAll('.stack td:not([data-l])')) {
			let i = 0, p = td; while ((p = p.previousElementSibling)) i += p.colSpan;
			td.dataset.l = td.closest('table').rows[0]?.cells[i]?.textContent || '';
		}
	}

	/** tagBlocks() - find the blocks and give each a data-mg id. Return: the block list. */
	tagBlocks() {
		const d = this.dom;
		const root = d.querySelector('main') || d.querySelector('article') || d.body;
		const seen = new Map();
		let h2 = '', h3 = '';
		const blocks = [];
		const raised = [];
		const add = (el, tag, read) => {
			const text = norm(read());
			if (!text) return;
			let id = 'b' + hash(tag + '|' + text.slice(0, 240));
			const n = (seen.get(id) || 0) + 1; seen.set(id, n);
			if (n > 1) id += '-' + n;
			el.dataset.mg = id;
			const b = { id, el, tag, text, section: [h2, h3].filter(Boolean).join(' › ') };
			blocks.push(b);
			if (el.querySelector('sub, sup')) raised.push([b, read]);
		};
		const walk = node => {
			for (const el of node.children) {
				if (el.matches(SKIP)) continue;
				if (el.matches(ATOMIC)) {
					const tag = el.matches('.code, pre') ? 'code' : el.matches('.eq, math') ? 'formula' : el.matches('table') ? 'table' : 'figure';
					add(el, tag, () => el.innerText || el.textContent || '');
					continue;
				}
				if (el.matches('dt')) continue;                                   // read together with its dd
				if (el.matches(TEXTUAL)) {
					const nested = el.querySelector(`${TEXTUAL}, ${ATOMIC}`);
					const own = () => [...el.childNodes].filter(n => n.nodeType === 3 || (n.nodeType === 1 && !n.matches(`ul, ol, dl, ${TEXTUAL}, ${ATOMIC}`))).map(n => n.textContent).join('');
					if (!nested || norm(own()).length >= 3) {
						const tag = el.localName;
						if (tag === 'h2') { h2 = norm(el.textContent); h3 = ''; }
						if (tag === 'h3') h3 = norm(el.textContent);
						const dt = () => tag === 'dd' && el.previousElementSibling?.matches('dt') ? norm(el.previousElementSibling.textContent) + ': ' : '';
						add(el, tag, () => dt() + (nested ? own() : el.textContent));
					}
					if (nested) walk(el);
					continue;
				}
				walk(el);
			}
		};
		walk(root);
		// Read as plain text, an exponent and an index vanish: A with a raised T reads "AT". Claude is given "A^T" and
		// "D_h" instead. The marks are in the page only while these blocks are read again; ids keep the plain text.
		if (raised.length) {
			const marks = [];
			for (const s of root.querySelectorAll('sub, sup')) {
				const t = norm(s.textContent); if (!t || t[0] === '[' || s.querySelector('a') || s.closest('a')) continue;          // a reference, not an exponent
				const long = [...t].length > 1;
				marks.push(d.createTextNode((s.localName === 'sup' ? '^' : '_') + (long ? '{' : ''))); s.prepend(marks.at(-1));
				if (long) { marks.push(d.createTextNode('}')); s.append(marks.at(-1)); }
			}
			for (const [b, read] of raised) b.said = norm(read());
			for (const m of marks) m.remove();
		}
		this.blocks = blocks;
		this.byId = new Map(blocks.map((b, i) => [b.id, (b.index = i, b)]));
		return blocks;
	}

	/**
	 * measureTone() - choose Claude's palette from the page as it is painted.
	 *
	 * Walks up from the content to the first opaque background and takes its relative luminance,
	 * in whatever colour space the page wrote that colour.
	 * A page that paints none stands on the browser's canvas, whose colour is read; a page that
	 * paints a picture is judged by the colour of its text. The declared colour scheme is not
	 * asked: many dark pages set a background and a colour and nothing else, and light-dark()
	 * would then give them the palette for white paper.
	 *
	 * Return: {tone: 'light' | 'dark', ground: [r, g, b], L: relative luminance of the ground}.
	 */
	measureTone() {
		const d = this.dom, w = this.win;
		const root = d.querySelector('main') || d.querySelector('article') || d.body;
		// The browser reports a colour in the colour space the page wrote it in. One that is not sRGB (oklch, lab,
		// display-p3) is given back to the browser to mix in sRGB, which converts it.
		const probe = d.createElement('div'); d.documentElement.appendChild(probe);
		const ask = s => { probe.style.backgroundColor = ''; probe.style.backgroundColor = s; return rgba(w.getComputedStyle(probe).backgroundColor); };
		const read = s => rgba(s) || ask(`color-mix(in srgb, ${s} 100%, transparent)`);
		const bytes = c => c.slice(0, 3).map(v => Math.round(Math.min(255, Math.max(0, v))));
		let ground = null, picture = false;
		for (let e = root; e && !ground && !picture; e = e.parentElement) {
			const cs = w.getComputedStyle(e), c = read(cs.backgroundColor);
			if (c && c[3] > 0.5) ground = bytes(c);
			else picture = cs.backgroundImage !== 'none';                   // a gradient or a picture: its colour cannot be read here
		}
		if (!ground && !picture) { const c = ask('Canvas'); ground = c && bytes(c); }      // nothing is painted: the browser's canvas, light or dark by the scheme the page allows
		if (!ground) { const ink = read(w.getComputedStyle(root).color); ground = ink && toneOf(luminance(ink)) === 'light' ? [18, 18, 18] : [255, 255, 255]; }
		probe.remove();
		const L = luminance(ground), tone = toneOf(L);
		d.documentElement.dataset.mgTone = tone;
		const changed = tone !== this.tone;
		this.tone = tone; this.ground = ground;
		if (changed) this.hooks.onTone?.(tone, ground);
		return { tone, ground, L };
	}

	/**
	 * measureHang() - let Claude's boxes hang their rule into the left margin only where the page has one: the text
	 * of the first passages starts at least --mg-hang plus 8 px from the left edge of the window. A page set edge to
	 * edge keeps its boxes inside the text column. The shell calls it before it puts the reading place back after a
	 * resize, so that the boxes do not change width after the place is put.
	 */
	measureHang() {
		const d = this.dom; if (!d?.documentElement) return;
		const lefts = this.blocks.slice(0, 40).map(b => b.el.getBoundingClientRect()).filter(r => r.width > 0).map(r => r.left);
		const hang = TOKENS.space['4'] + TOKENS.line.rule + TOKENS.space['2'];
		d.documentElement.toggleAttribute('data-mg-hang', lefts.length > 0 && Math.min(...lefts) >= hang);
	}

	/** calm() - true when the reader asked the system for less motion: scripted scrolls and flights then jump. */
	calm() { return !!this.win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches; }

	blockList() { return this.blocks.map(({ id, tag, text, said, section }) => ({ id, tag, text: (said || text).slice(0, 1200), section })); }
	block(id) { return this.byId.get(id) || null; }

	#wire() {
		const d = this.dom, w = this.win;
		// A control of Claude's that was clicked with the pointer gives the keyboard back, so that Space pages
		// again and Enter does not press it a second time. Capture: scene controls stop the event on its way up.
		d.addEventListener('click', e => { if (e.detail > 0) e.target.closest?.(CONTROL)?.blur(); }, true);
		d.addEventListener('click', e => {
			const t = e.target;
			const tick = t.closest?.('.mg-tick');
			if (tick) { e.preventDefault(); this.#peekAt(tick.dataset.block, e.detail === 0); return; }
			const host = t.closest?.('[data-edit], [data-for]'), editId = host?.dataset.edit || host?.dataset.for;
			if (t.closest?.('.mg-x')) { e.preventDefault(); this.hooks.onRemove?.(editId); return; }
			if (t.closest?.('.mg-cmp-btn')) { e.preventDefault(); this.hooks.onCompare?.(this.edits.get(editId)?.target); return; }
			if (t.closest?.('.mg-orig-btn')) { e.preventDefault(); this.showOriginal(editId); return; }
			if (t.closest?.('.mg-btn[data-run]')) { e.preventDefault(); this.hooks.onRun?.(t.closest('[data-run]').dataset.run); return; }
			const g = t.closest?.('.mg-gloss'); if (g && !g.classList.contains('mg-off')) this.toggleGloss(g.dataset.edit);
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
			if (b) { this.clicked = { id: b.id, t: Date.now() }; this.setFocus(b.id, 'click', editId ? { edit: editId } : {}); }
		});
		// The passage's own menu. A selection, a link, a picture and a field keep the browser's, and so does a right click with Shift.
		d.addEventListener('contextmenu', e => {
			const b = this.#blockOf(e.target), key = e.button !== 2;
			if (!b || e.shiftKey || e.target.closest?.('a[href], img, video, input, select, textarea, .mg-cmp') || !(w.getSelection()?.isCollapsed ?? true) || !this.hooks.onMenu) return;
			e.preventDefault();
			const edit = e.target.closest?.('[data-edit], [data-for]'), id = edit?.dataset.edit || edit?.dataset.for || null;
			this.clicked = { id: b.id, t: Date.now() }; this.setFocus(b.id, 'click', id ? { edit: id } : {});
			this.hooks.onMenu({ block: b.id, x: e.clientX, y: e.clientY, edit: id, byKey: key });
		});
		d.addEventListener('pointerdown', () => this.hooks.onPress?.(), true);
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
		w.addEventListener('resize', () => { this.measureHang(); this.#placeMarks(); });
		// Text that opens or closes (a definition, an original, a scene step) moves what follows: the marks follow.
		new w.ResizeObserver(() => this.#placeMarks()).observe(d.body);
		// The page may follow the desktop's colour scheme: measure it again when that changes.
		w.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.measureTone());
		for (const type of ['keydown', 'keyup']) d.addEventListener(type, e => {
			// Enter and Space belong to the control that holds the keyboard: a gloss opens, a button is pressed.
			const ctl = (e.key === 'Enter' || e.key === ' ') && !e.ctrlKey && !e.metaKey && !e.altKey && e.target.closest?.(CONTROL);
			if (ctl && ctl.matches(':focus-visible')) {
				if (ctl.matches('.mg-gloss')) { e.preventDefault(); if (type === 'keydown' && !e.repeat) this.toggleGloss(ctl.dataset.edit); }
				return;
			}
			this.hooks.onKey?.(e);
		});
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
	rectOf(id) { const b = this.byId.get(id); return b ? (this.comparing?.id === id ? this.comparing.card : this.#visibleEl(b)).getBoundingClientRect() : null; }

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
		// Annotated code is a table (tr) or a grid of code lines (.c), kernel-doc lines (.kd) and notes (.nt); a line
		// is returned with its own note. Where a note stands under its line (a narrow window), y on the note means that line.
		const at = e => { const r = e.getBoundingClientRect(); return y >= r.top && y <= r.bottom; };
		const rows = b.el.querySelectorAll('tr, .lines > .c, .lines > .kd');
		if (rows.length) {
			const row = [...rows].find(at) || [...b.el.querySelectorAll('.lines > .nt')].find(at)?.previousElementSibling;
			if (!row) return '';
			const nt = row.nextElementSibling?.matches('.nt') ? row.nextElementSibling.textContent : '';
			return norm(row.textContent + ' ' + nt);
		}
		const pre = b.el.matches('pre') ? b.el : b.el.querySelector('pre'); if (!pre) return '';
		const r = pre.getBoundingClientRect(), cs = this.win.getComputedStyle(pre);
		const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
		const i = Math.floor((y - r.top - parseFloat(cs.paddingTop)) / lh);
		return norm((pre.innerText || '').split('\n')[i] || '');
	}

	/**
	 * setFocus() - mark the block the next question is about.
	 * @extra: {edit: id of one of Claude's edits on that block}: the marker then stands beside
	 *         that edit (the reader clicked it, or came to it with nextEdit()).
	 */
	setFocus(id, source = 'click', extra = {}) {
		const b = this.byId.get(id); if (!b) return;
		const changed = this.focus?.id !== id;
		this.focus = { id, source, t: Date.now(), ...extra };
		this.marker.dataset.source = source;
		this.#placeMarker();
		this.#markCurrent();
		if (changed) this.hooks.onFocus?.(b, source);
	}
	clearFocus() { this.focus = null; this.marker.style.opacity = 0; this.#markCurrent(); }

	// An edit shows when the filter lets it and it is rendered: one inside a closed <details> is not. Such an
	// element still reports a box, the one it would have; checkVisibility() tells.
	#shown(rec) { return !!rec?.el?.isConnected && !rec.off && !rec.old && rec.el.checkVisibility(); }

	#placeMarker() {
		if (!this.focus) return;
		const b = this.byId.get(this.focus.id); if (!b) return;
		const w = this.win, rec = this.edits.get(this.focus.edit);
		const host = this.#visibleEl(b).getBoundingClientRect();
		const r = this.#shown(rec) ? rec.el.getBoundingClientRect() : host;
		// A gloss stands inside a line: the marker keeps to the gutter of its passage, beside the lines of the gloss.
		const left = (rec?.def ? host : r).left;
		// A list item has its bullet or number where the marker would stand: the marker goes to the left of it.
		const li = this.#visibleEl(b).closest('li'), bullet = !!li && Math.abs(li.getBoundingClientRect().left - left) < 4;
		Object.assign(this.marker.style, { left: Math.max(2, left + w.scrollX - (bullet ? 30 : 12)) + 'px', top: r.top + w.scrollY + 'px', height: r.height + 'px', opacity: '' });
	}
	#placeMarks() { this.#placeMarker(); this.#placeTicks(); }

	/**
	 * editAtFocus() - the edit under the focus marker: the one the reader clicked or came to with
	 * nextEdit(), else the newest edit that shows on the passage in focus. An answer that is still
	 * being written counts as the newest, so that a "remove" key does not take the edit before it.
	 *
	 * Return: its id, or null. It is the edit whose remove control shows, and the one a "remove" key takes.
	 */
	editAtFocus() {
		const f = this.focus; if (!f) return null;
		if (f.edit && this.#shown(this.edits.get(f.edit))) return f.edit;
		let best = null;
		for (const r of this.edits.values()) if (r.target === f.id && (r.writing || this.#shown(r)) && (!best || r.edit.t >= best.edit.t)) best = r;
		return best ? best.edit.id : null;
	}
	#markCurrent() {
		const id = this.editAtFocus();
		if (id === this.cur) return;
		this.edits.get(this.cur)?.el?.classList.remove('mg-cur');
		this.edits.get(id)?.el?.classList.add('mg-cur');
		this.cur = id;
	}

	/** #stops() - where nextEdit() stops, in document order: every edit that shows, and every passage whose edits are hidden. */
	#stops() {
		const out = [];
		for (const r of this.edits.values()) if (this.#shown(r) && this.byId.has(r.target)) out.push({ el: r.el, edit: r.edit.id, block: r.target });
		for (const [id, tick] of this.ticks) { const b = this.byId.get(id); if (b && !tick.hidden) out.push({ el: this.#visibleEl(b), tick, block: id }); }
		return out.sort((a, b) => (a.el === b.el ? (a.tick ? -1 : 1) : a.el.compareDocumentPosition(b.el) & 4 ? -1 : 1));
	}

	/**
	 * nextEdit() - move the focus marker to the next edit by Claude in document order and bring it into view.
	 * @dir: 1 for the next edit, -1 for the previous one.
	 *
	 * The keyboard goes with the marker: Enter opens a gloss, Tab reaches the buttons of a note
	 * or a rewrite. A passage whose edits the filter hides is a stop too; the keyboard is then
	 * on its tick and Enter shows them.
	 *
	 * Return: true if the marker moved, false when there is no further edit in that direction.
	 */
	nextEdit(dir = 1) {
		const stops = this.#stops(), f = this.focus, step = dir < 0 ? -1 : 1;
		const active = this.dom.activeElement;
		let i = stops.findIndex(s => (s.edit ? s.edit === f?.edit : s.tick === active));
		let s;
		if (i >= 0) s = stops[i + step];
		else if (f && this.byId.has(f.id)) {
			const here = this.byId.get(f.id).el, at = el => here.compareDocumentPosition(el);
			s = step > 0 ? stops.find(x => (x.tick && x.block === f.id) || at(x.el) & 4) : stops.findLast(x => at(x.el) & 2);
		} else s = step > 0 ? stops[0] : stops.at(-1);
		if (!s) return false;
		this.clicked = { id: s.block, t: Date.now(), coming: true };           // holds the focus here as a click does, while the view scrolls to it
		this.setFocus(s.block, 'key', s.edit ? { edit: s.edit } : {});
		(s.tick || s.el).focus(KEYBOARD);
		this.reveal(s.el);
		return true;
	}

	/** toggleGloss() - open or close the meaning of a gloss. @open: true or false; left out, the other state. */
	toggleGloss(id, open) {
		const el = this.edits.get(id)?.el; if (!el?.classList.contains('mg-gloss')) return;
		el.toggleAttribute('data-open', open);
		el.setAttribute('aria-expanded', String(el.hasAttribute('data-open')));
	}

	/**
	 * showOriginal() - show or hide the author's text above a rewrite.
	 * @on: true or false; left out, the other state. The choice belongs to this edit and lasts
	 *      until the document is left; it is not stored.
	 */
	showOriginal(id, on) {
		const rec = this.edits.get(id); if (rec?.edit.tag !== 'rewrite') return;
		rec.original = on ?? !rec.original;
		this.refreshFilter();
	}

	visibleEl(id) { const b = this.byId.get(id); return b ? this.#visibleEl(b) : null; }
	visibleText(id) { const c = this.byId.has(id) && this.#copyOf(this.visibleEl(id)); return c ? norm(c.textContent) : ''; }
	/** hideForCompare() - take a passage out of the page while its comparison, @card, stands there; null puts it back. */
	hideForCompare(id, card) {
		this.comparing = id ? { id, card } : null;
		for (const e of this.dom?.querySelectorAll('.mg-cmp-hide') || []) e.classList.remove('mg-cmp-hide');
		if (id) for (const e of [this.byId.get(id)?.el, this.visibleEl(id)]) e?.classList.add('mg-cmp-hide');
	}

	/** #copyOf() - a passage as it reads, without Claude's notes on it, labels, buttons and marks. */
	#copyOf(el) {
		const c = el.cloneNode(true);
		for (const x of c.querySelectorAll('.mg-note, .mg-draw, .mg-scene, .mg-run, .mg-def, .mg-by, .mg-cmp, .mg-btn, .mg-x')) x.remove();
		for (const g of c.querySelectorAll('.mg-gloss, .mg-phrase')) g.replaceWith(...g.childNodes);
		for (const x of [c, ...c.querySelectorAll('*')]) {
			for (const a of ['id', 'data-mg', 'data-edit', 'data-t', 'tabindex']) x.removeAttribute(a);
			if (/\bmg/.test(x.className)) x.setAttribute('class', String(x.className).split(/\s+/).filter(k => !/^mg(-|$)/.test(k)).join(' '));
		}
		c.normalize();
		return c;
	}

	/**
	 * versions() - the states of one passage, oldest first: the author's text, then each rewrite, also one the filter hides.
	 *
	 * Return: [{id: edit id, '' for the author's text; t, question; now: it is the one that shows;
	 * copy(): its rendering, a new element}]. A list item or definition comes in a list of its kind.
	 */
	versions(id) {
		const b = this.byId.get(id); if (!b) return [];
		const recs = [...this.edits.values()].filter(r => r.target === id && r.edit.tag === 'rewrite' && r.el && !r.writing).sort((x, y) => x.edit.t - y.edit.t);
		const shown = this.shownRewrite?.get(id) || null;
		const dress = el => { if (!el.matches('li, dd')) return el; const p = b.el.parentElement.cloneNode(false); p.removeAttribute('id'); p.append(el); return p; };
		const body = r => {
			if (b.el.matches('table')) { const w = this.dom.createElement('div'); w.append(...this.#copyOf(r.el).querySelector('div')?.childNodes || []); return w; }
			const c = this.#copyOf(r.el), s = c.querySelector(':scope > span'); if (s) s.replaceWith(...s.childNodes);
			return dress(c);
		};
		return [{ id: '', t: 0, question: '', now: !shown, copy: () => dress(this.#copyOf(b.el)) }, ...recs.map(r => ({ id: r.edit.id, t: r.edit.t, question: r.edit.question || '', now: r === shown, copy: () => body(r) }))];
	}

	/**
	 * choose() - make one version of a passage the one that shows.
	 * @version: an edit id, or '' for the author's text.
	 *
	 * The newest choice or rewrite wins (refreshFilter()), so a rewrite asked for later shows again by itself.
	 * Return: [{id, patch}], the fields to store with the edits.
	 */
	choose(id, version) {
		const recs = [...this.edits.values()].filter(r => r.target === id && r.edit.tag === 'rewrite');
		const at = Math.max(Date.now(), ...recs.map(r => Math.max(r.edit.t, r.edit.pick || 0, r.edit.undone || 0) + 1));
		const out = version ? [{ id: version, patch: { pick: at } }] : recs.map(r => ({ id: r.edit.id, patch: { undone: at } }));
		for (const { id: e, patch } of out) Object.assign(this.edits.get(e)?.edit || {}, patch);
		if (version && this.edits.get(version)?.off) this.peek.add(id);
		this.refreshFilter();
		return out;
	}

	/** #peekAt() - show the hidden edits of one passage until the filter changes. @keyboard: the tick was pressed by key. */
	#peekAt(blockId, keyboard) {
		this.peek.add(blockId);
		this.refreshFilter();
		const first = this.#stops().find(s => s.edit && s.block === blockId);
		this.clicked = { id: blockId, t: Date.now() };
		this.setFocus(blockId, keyboard ? 'key' : 'click', first ? { edit: first.edit } : {});
		for (const r of this.edits.values()) if (r.target === blockId && this.#shown(r)) this.flash(r.edit.id);
		if (first) { if (keyboard) first.el.focus(KEYBOARD); this.reveal(first.el); }      // the tick is gone: the keyboard moves to what it stood for
		this.hooks.onPeek?.(blockId);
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
		// Before and after of one passage are open: a question is about that passage.
		if (this.comparing && this.byId.has(this.comparing.id)) return { block: this.byId.get(this.comparing.id), source: 'click', confidence: 1, alternatives: [] };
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
		// A stop of nextEdit() holds the focus like a click, also for the moment the view takes to scroll to it.
		const c = this.clicked;
		if (c && now - c.t < 120e3 && (this.#onScreen(c.id) || (c.coming && now - c.t < 1500))) return { block: this.byId.get(c.id), source: 'click', confidence: 0.95, alternatives: [] };
		if (this.hover && now - this.hover.t < 8e3 && this.#onScreen(this.hover.id)) return { block: this.byId.get(this.hover.id), source: 'pointer', confidence: 0.7, alternatives: [] };
		const b = this.blockAtY(w.innerHeight * 0.38);
		return b ? { block: b, source: 'reading line', confidence: 0.4, alternatives: [] } : null;
	}
	#onScreen(id) {
		const h = this.win.innerHeight, on = r => !!r && r.bottom > 0 && r.top < h;
		const rec = this.focus?.id === id ? this.edits.get(this.focus.edit) : null;      // the marked edit stands for its passage
		return on(this.rectOf(id)) || (this.#shown(rec) && on(rec.el.getBoundingClientRect()));
	}

	/** context() - what Claude is told about a block: the block, its neighbours, its section, edits near it. */
	context(id) {
		const b = this.byId.get(id); if (!b) return null;
		const slim = x => ({ id: x.id, tag: x.tag, text: x.said || x.text });
		const near = this.blocks.slice(Math.max(0, b.index - 3), b.index + 4).filter(x => x.id !== id);
		const ids = new Set([id, ...near.map(x => x.id)]);
		return { block: slim(b), nearby: near.map(slim), position: b.section, edits: [...this.edits.values()].filter(r => !(r.edit.tag === 'rewrite' && r.old)).map(r => r.edit).filter(e => ids.has(e.anchor?.block)).sort((a, c) => a.t - c.t) };      // of a passage's versions, the one that shows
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

	/** #chrome() - what a block edit carries from its first letter: its id, its time, and the label that says who wrote it. */
	#chrome(rec) {
		const { el, edit } = rec, d = this.dom;
		el.dataset.edit = edit.id; el.dataset.t = edit.t;
		el.tabIndex = -1;                                                     // nextEdit() puts the keyboard here; Tab does not stop
		if (edit.tag !== 'rewrite') el.setAttribute('role', 'note');          // a rewrite stays the paragraph, item or heading it replaces
		const by = d.createElement('span'); by.className = 'mg-by'; by.textContent = byline(edit.tag, edit.t); by.title = this.#about(edit);
		el.appendChild(by); rec.by = by;
	}
	#about(edit) { return `Claude · ${fullTime(edit.t)}${edit.question ? ` · “${edit.question.slice(0, 90)}”` : ''}`; }

	/**
	 * #controls() - the buttons of a finished edit: "original" on a rewrite, and the remove control.
	 * @host: the element that receives the remove control.
	 *
	 * They are added when the edit is complete: an edit that is still being written is stopped, not removed.
	 */
	#controls(rec, host) {
		const d = this.dom;
		if (rec.edit.tag === 'rewrite') {
			const o = d.createElement('button'); o.type = 'button'; o.className = 'mg-btn mg-orig-btn'; o.textContent = 'original';
			o.title = 'Show the author’s text above this rewrite'; o.setAttribute('aria-pressed', 'false');
			rec.by.after(o); rec.origBtn = o;
			const c = d.createElement('button'); c.type = 'button'; c.className = 'mg-btn mg-cmp-btn'; c.textContent = 'compare'; c.title = 'Before and after, side by side, and every earlier version (v)';
			o.after(c);                                                           // after "original" in the Tab order
		}
		const x = d.createElement('button'); x.className = 'mg-x'; x.type = 'button'; x.setAttribute('aria-label', 'Remove this edit'); x.title = 'Remove this edit';      // its cross is drawn by the style sheet: the text of the page stays the text
		host.appendChild(x);
	}

	/**
	 * #insertAfter() - place a block edit made at time @t: after its block, in the order the edits were written.
	 * On a list item it goes inside the item, so that the list keeps its shape: see #rehome().
	 */
	#insertAfter(el, where, t) {
		const { block, before } = where;
		const host = block.el;
		if (before) { host.before(el); return; }
		const later = n => n.matches(BLOCK_EDIT) && +n.dataset.t > t;         // an edit that is brought back takes its old place among the others
		if (host.matches('li, dd')) { const home = this.#visibleEl(block); home.insertBefore(el, [...home.children].find(later) || null); return; }
		let ref = host;                                                       // stack after earlier edits on the same block; rewrites stay next to it
		while (ref.nextElementSibling?.classList.contains('mg-rewrite')) ref = ref.nextElementSibling;
		while (ref.nextElementSibling?.classList.contains('mg') && !later(ref.nextElementSibling)) ref = ref.nextElementSibling;
		ref.after(el);
	}

	/**
	 * begin() - start rendering an op while it streams.
	 * @edit: {id, t, tag, attrs, anchor, question, live}; content arrives through update().
	 * @o:    {restored: the edit was removed and is put back}.
	 *
	 * Return: {update(content), commit(content) -> edit|null, cancel()}, or null if the op has
	 * no place in the document (point, codelink).
	 */
	begin(edit, { restored = false } = {}) {
		const d = this.dom;
		const where = this.#resolve(edit.anchor);
		if (!where && edit.tag !== 'gloss') return null;
		let el = null, body = null;
		// A rewrite stands for the block it was written for. When the file has changed and that block is gone, the rewrite
		// must not take the place of a neighbour: it is shown as a note there. Code and figures are explained, not replaced.
		const table = !!where?.block.el.matches('table');
		const tag = edit.tag === 'rewrite' && !(where.block.id === edit.anchor?.block && (table || where.block.el.matches(TEXTUAL))) ? 'note' : edit.tag;
		const fresh = !!edit.live || restored;                                // written or put back while the reader watches
		const rec = { edit: { ...edit, tag }, el: null, target: where?.block.id, off: false, old: false, open: fresh, writing: true };
		// The answer to a question shows where it is written, whatever the filter hides at that moment.
		if (fresh && where) this.peek.add(where.block.id);
		if (tag === 'note' || tag === 'ask') {
			el = d.createElement('aside'); el.className = 'mg mg-note mg-live' + (tag === 'ask' ? ' mg-ask' : '');
			body = d.createElement('div');
		} else if (tag === 'expand') {
			// What the note leaves out, for a reader who wants it: closed until opened, and open from then on (edit.opened).
			el = d.createElement('details'); el.className = 'mg mg-note mg-expand mg-live';
			const sum = d.createElement('summary'); sum.textContent = 'Expand: ' + (norm(edit.attrs?.title || '') || 'more');
			el.appendChild(sum); rec.sum = sum;
			el.open = !!edit.opened;
			el.addEventListener('toggle', () => { if (el.open && !rec.edit.opened && !rec.writing) { rec.edit.opened = true; this.hooks.onExpand?.(rec.edit); } });
			body = d.createElement('div');
		} else if (tag === 'rewrite') {
			el = table ? d.createElement('div') : where.block.el.cloneNode(false); el.removeAttribute('data-mg'); el.removeAttribute('id'); el.classList.remove('mg-replaced', 'mg-orig', 'mg-flash', 'mg-step', 'mg-at'); el.classList.add('mg', 'mg-rewrite');
			body = d.createElement(table ? 'div' : 'span');
		} else if (tag === 'draw' || tag === 'scene') {
			el = d.createElement(tag === 'draw' ? 'figure' : 'div'); el.className = `mg mg-${tag}`;
			body = d.createElement('div'); body.textContent = tag === 'draw' ? 'drawing …' : 'preparing explainer …';
		} else if (tag === 'run') {
			el = d.createElement('div'); el.className = 'mg mg-run'; body = d.createElement('code');
		} else if (tag !== 'gloss') return null;
		if (el) {
			rec.el = el; this.#chrome(rec);
			body.classList.add('mg-body'); el.appendChild(body);
			if (tag === 'rewrite') {
				let ref = where.block.el; while (ref.nextElementSibling?.classList.contains('mg-rewrite') && !(+ref.nextElementSibling.dataset.t > edit.t)) ref = ref.nextElementSibling;
				ref.after(el);
			} else this.#insertAfter(el, where, edit.t);
		}
		this.edits.set(edit.id, rec);
		let pending = null, raf = 0;
		const paint = () => {
			raf = 0;
			if (pending == null || !body) return;
			if (tag === 'note' || tag === 'ask' || tag === 'rewrite' || tag === 'expand') body.innerHTML = cleanHtml(dropPartialTag(pending));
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
				rec.writing = false;
				// opened while it was being written: stored open (the edit is saved after this), and counted
				if (tag === 'expand' && el.open && !rec.edit.opened) { rec.edit.opened = true; this.hooks.onExpand?.(rec.edit, { unsaved: true }); }
				if (el) this.#controls(rec, rec.sum || el);
				this.refreshFilter();
				return rec.edit;
			},
			cancel: () => { if (raf) this.win.cancelAnimationFrame(raf); el?.remove(); this.edits.delete(edit.id); },
		};
	}

	#finish(rec, body, where) {
		const { edit, el } = rec, d = this.dom;
		const content = String(edit.content ?? '').trim();
		if (edit.tag === 'note' || edit.tag === 'ask' || edit.tag === 'expand') {
			body.innerHTML = cleanHtml(/<\w+[\s>]/.test(content) ? content : `<p>${escapeHtml(content)}</p>`);
			el.classList.remove('mg-live');
			return !!norm(body.textContent);
		}
		if (edit.tag === 'rewrite' && where.block.el.matches('table')) {
			body.innerHTML = cleanHtml(/<\w+[\s>]/.test(content) ? content : `<p>${escapeHtml(content)}</p>`);
			const t = body.querySelector('table');
			if (t) { t.className = where.block.el.className.replace(/\bmg-\S+/g, '').trim(); this.#labelCells(body); }
			else { edit.tag = 'note'; el.className = 'mg mg-note'; }              // words about the table: the table stays
			return !!norm(body.textContent);
		}
		if (edit.tag === 'rewrite') { body.innerHTML = cleanHtml(content.replace(/^<p>([\s\S]*)<\/p>$/i, '$1')); return !!norm(body.textContent); }
		if (edit.tag === 'draw') {
			const svg = cleanSvg(content.slice(content.indexOf('<svg')));
			if (!/<svg[\s>]/.test(svg)) return false;
			body.innerHTML = svg;
			const s = body.querySelector('svg'); if (s && !s.getAttribute('viewBox') && s.getAttribute('width')) s.setAttribute('viewBox', `0 0 ${parseFloat(s.getAttribute('width'))} ${parseFloat(s.getAttribute('height')) || 300}`);
			s?.removeAttribute('width'); s?.removeAttribute('height'); s?.setAttribute('role', 'img');
			return !!s;
		}
		if (edit.tag === 'scene') { body.textContent = ''; return this.hooks.mountScene ? this.hooks.mountScene(body, content, edit) : false; }
		if (edit.tag === 'run') {
			body.textContent = content;
			const b = d.createElement('button'); b.className = 'mg-btn'; b.type = 'button'; b.dataset.run = content; b.textContent = 'Put in terminal'; el.appendChild(b);
			return !!content;
		}
		if (edit.tag === 'gloss') {
			const blk = where?.block || this.byId.get(edit.anchor?.block), meaning = norm(content.replace(/<[^>]+>/g, ''));
			if (!blk || !meaning) return false;
			const span = this.#wrapPhrase(this.#visibleEl(blk), edit.attrs?.phrase || '') || this.#wrapPhrase(blk.el, edit.attrs?.phrase || '');
			if (!span) return false;
			// The author's words become a button that keeps their colour; the meaning is Claude's and stands after them.
			const def = d.createElement('span'); def.className = 'mg mg-def'; def.id = 'mg-def-' + edit.id; def.dataset.for = edit.id; def.title = this.#about(edit);
			def.textContent = ` (${meaning})`;
			span.className = 'mg mg-gloss'; span.dataset.edit = edit.id; span.dataset.t = edit.t; span.dataset.def = meaning;
			span.setAttribute('aria-controls', def.id);
			span.toggleAttribute('data-open', rec.open);                          // a new gloss shows its answer; a stored one waits closed
			span.after(def);
			rec.el = span; rec.def = def; rec.target = blk.id;
			this.#controls(rec, def);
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
				if (n.parentElement.closest('.mg-gloss, .mg-def, .mg-by, button, script, style')) continue;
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

	/**
	 * apply() - render a complete edit (stored, or just finished). Return: true if it was placed.
	 * @o: {quiet: do not flash it, restored: it was removed and is put back, so it shows and a gloss is open}.
	 */
	apply(edit, { quiet = false, restored = false } = {}) {
		if (this.edits.has(edit.id)) return true;
		const h = this.begin(edit, { restored });
		if (!h) return false;
		const done = h.commit(edit.content);
		if (done && !quiet) this.flash(edit.id);
		return !!done;
	}

	flash(editId) { const el = this.edits.get(editId)?.el; if (el) { el.classList.remove('mg-flash'); void el.offsetWidth; el.classList.add('mg-flash'); } }
	/** flashBlock() - flash a passage of the document itself: a goto or the step of a walk arrived there. */
	flashBlock(id) { const b = this.byId.get(id), el = b && this.#visibleEl(b); if (el) { el.classList.remove('mg-flash'); void el.offsetWidth; el.classList.add('mg-flash'); } }
	/**
	 * markBlock() - outline the passage a walk stands at ('step') or the code being typed belongs to ('at').
	 * @kind: 'step' or 'at'; each marks one passage at a time.
	 * @id: the block; null takes the mark of that kind away.
	 * @phrase: words of the passage to pick out.
	 *
	 * Return: true if the block is there. The outline takes no room: the text does not move.
	 */
	markBlock(kind, id, phrase) {
		const old = (this.marked ||= {})[kind];
		if (old) { old.el.classList.remove('mg-' + kind); if (old.span?.isConnected) { const p = old.span.parentNode; old.span.replaceWith(...old.span.childNodes); p.normalize(); } this.marked[kind] = null; }
		const b = id != null && this.byId.get(id); if (!b) return false;
		const el = this.#visibleEl(b), span = phrase ? this.#wrapPhrase(el, phrase) : null;
		el.classList.add('mg-' + kind); if (span) span.className = 'mg-phrase';
		this.marked[kind] = { el, span };
		return true;
	}

	/**
	 * remove() - take an edit out of the document.
	 * An edit that is still being written stays: its answer would go on into nothing and be stored all the same.
	 *
	 * Return: the edit as it was, so that it can be put back, or null.
	 */
	remove(editId) {
		const rec = this.edits.get(editId); if (!rec || rec.writing) return null;
		if (rec.def) { const p = rec.el.parentNode; rec.def.remove(); rec.el.replaceWith(...rec.el.childNodes); p?.normalize(); }      // the author's words, whole again
		else rec.el?.remove();
		this.edits.delete(editId);
		if (this.focus?.edit === editId) delete this.focus.edit;
		this.refreshFilter();
		return rec.edit;
	}

	/**
	 * setFilter() - set which edits are shown (see lib/timefilter.js).
	 * A passage the reader opened through its tick stays open until the filter changes.
	 */
	setFilter(filter) {
		const f = this.filter;
		if (f.mode !== filter.mode || f.amount !== filter.amount || f.unit !== filter.unit) this.peek.clear();
		this.filter = filter; this.refreshFilter();
	}

	/** refreshFilter() - apply the filter to every edit. Return: {total, hidden}. */
	refreshFilter(now = Date.now()) {
		const d = this.dom; if (!d) return { total: 0, hidden: 0 };
		d.documentElement.classList.toggle('mg-hide-all', this.filter.mode === 'none');
		let hidden = 0;
		const shownRewrite = new Map();                                       // block id -> the visible rewrite that was written or chosen last
		const author = new Map(), rank = r => Math.max(r.edit.t, r.edit.pick || 0);      // author: block id -> when the reader chose the author's text
		const lost = new Map();                                               // block id -> how many of its edits the filter hides
		for (const rec of this.edits.values()) {
			rec.off = isHidden(rec.edit.t, this.filter, now) && !this.peek.has(rec.target);
			rec.old = false;
			if (rec.off) { hidden++; if (rec.el && this.byId.has(rec.target)) lost.set(rec.target, (lost.get(rec.target) || 0) + 1); }
			if (rec.edit.tag === 'rewrite' && rec.el && !rec.off) { const cur = shownRewrite.get(rec.target); if (!cur || rank(cur) <= rank(rec)) shownRewrite.set(rec.target, rec); }
			if (rec.edit.undone) author.set(rec.target, Math.max(author.get(rec.target) || 0, rec.edit.undone));
		}
		for (const [id, at] of author) if (shownRewrite.has(id) && at > rank(shownRewrite.get(id))) shownRewrite.delete(id);      // the reader went back to the author's text
		this.shownRewrite = shownRewrite;
		for (const rec of this.edits.values()) {
			if (rec.edit.tag === 'rewrite' && rec.el && !rec.off && shownRewrite.get(rec.target) !== rec) rec.old = true;      // another version of the same block
			this.#show(rec, now);
		}
		for (const b of this.blocks) { const r = shownRewrite.get(b.id); b.el.classList.toggle('mg-replaced', !!r); b.el.classList.toggle('mg-orig', !!r?.original); }
		this.#rehome(shownRewrite);
		this.#setTicks(lost);
		this.#markCurrent();
		this.#placeMarker();
		this.hooks.onEdits?.();
		return { total: this.edits.size, hidden };
	}

	/**
	 * #rehome() - keep the block edits of a list item where the reader sees them.
	 * @shownRewrite: block id -> the rewrite that stands for that block now.
	 *
	 * A note on a list item stands inside the item. A rewrite of the item hides the item and all
	 * that is in it, so while one shows, the notes stand inside the rewrite; they go back when it
	 * is hidden or removed.
	 */
	#rehome(shownRewrite) {
		for (const rec of this.edits.values()) {
			const b = this.byId.get(rec.target), from = rec.el?.parentElement;
			if (!from || !b?.el.matches('li, dd') || rec.edit.tag === 'rewrite' || !rec.el.matches(BLOCK_EDIT)) continue;
			const home = shownRewrite.get(b.id)?.el || b.el;
			if (from !== home && (from === b.el || from.classList.contains('mg-rewrite'))) home.insertBefore(rec.el, [...home.children].find(n => n.matches(BLOCK_EDIT) && +n.dataset.t > rec.edit.t) || null);
		}
	}

	/** #show() - bring one edit's element in line with its state: hidden or not, its label, its buttons. */
	#show(rec, now) {
		const el = rec.el; if (!el) return;
		const off = rec.off || rec.old;
		el.classList.toggle('mg-off', off);
		if (rec.by) { const text = byline(rec.edit.tag, rec.edit.t, now); if (rec.by.textContent !== text) rec.by.textContent = text; }      // "10:47" becomes "19 Dec" after midnight
		rec.origBtn?.setAttribute('aria-pressed', String(!!rec.original));
		if (!rec.def) return;
		// A hidden gloss is the author's plain words again: not a button, not a stop for Tab.
		if (off) for (const a of ['role', 'tabindex', 'aria-expanded']) el.removeAttribute(a);
		else { el.setAttribute('role', 'button'); el.tabIndex = 0; el.setAttribute('aria-expanded', String(el.hasAttribute('data-open'))); }
	}

	/**
	 * #setTicks() - one tick per passage that holds hidden edits, in the left gutter, outside the text flow.
	 * @lost: block id -> number of its edits the filter hides.
	 */
	#setTicks(lost) {
		let added = false;
		for (const [id, tick] of this.ticks) if (!lost.has(id)) { tick.remove(); this.ticks.delete(id); }
		for (const [id, n] of lost) {
			let tick = this.ticks.get(id);
			if (!tick) { tick = this.dom.createElement('button'); tick.type = 'button'; tick.className = 'mg-tick'; tick.dataset.block = id; this.ticks.set(id, tick); added = true; }
			const text = `${n} edit${n > 1 ? 's' : ''} by Claude hidden`;
			if (tick.title !== text) { tick.title = text; tick.setAttribute('aria-label', text); }
		}
		// Tab walks the ticks in the order of the passages. Re-attaching one drops the keyboard from it, so only when the set grew.
		if (added) this.tickLayer.replaceChildren(...[...this.ticks].sort((a, b) => this.byId.get(a[0]).index - this.byId.get(b[0]).index).map(([, tick]) => tick));
		this.#placeTicks();
	}
	#placeTicks() {
		if (!this.ticks.size) return;
		const w = this.win, at = [];
		for (const [id, tick] of this.ticks) { const el = this.#visibleEl(this.byId.get(id)); at.push([tick, el.getBoundingClientRect(), el.checkVisibility()]); }      // read every box before moving any tick
		for (const [tick, r, rendered] of at) {
			tick.hidden = !rendered;                                            // the passage is folded away (a closed <details>)
			Object.assign(tick.style, { left: Math.max(0, r.left + w.scrollX - 30) + 'px', top: r.top + w.scrollY + Math.min(r.height, 28) / 2 - 12 + 'px' });
		}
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
		this.win.scrollBy({ top: dy, behavior: smooth && !this.calm() ? 'smooth' : 'auto' });
		return dy;
	}
}
