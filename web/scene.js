/**
 * scene.js - draws and plays an animated explainer inside the document.
 *
 * mountScene() turns a scene (see lib/scene.js) into an SVG stage with a caption and controls.
 * Playback advances one step at a time; each step stays for the reading time of its caption,
 * or for as long as the caption takes to speak when audio is on.
 */
import { normalizeScene, stateAt, stepSeconds, bounds, connect, cellSize } from '/lib/scene.js';

export const SCENE_STYLE = `
.mg-scene{padding:var(--mg-s3) var(--mg-s8) var(--mg-s2) var(--mg-s4)}
.mg-scene svg{display:block;width:100%;height:auto;max-width:var(--mg-w-figure);color:var(--mg-ink);font-family:inherit}
.mg-scene .it{transition:opacity .45s ease,transform .6s cubic-bezier(.4,0,.2,1)}
.mg-scene .it[data-on="0"]{opacity:0}
.mg-scene .shape{fill:none;stroke:currentColor;stroke-width:1.5;transition:stroke .3s,stroke-width .3s,fill .3s}
.mg-scene .it[data-hi="1"] .shape{stroke:var(--mg-accent);stroke-width:3;fill:color-mix(in srgb,var(--mg-accent) 14%,transparent)}
.mg-scene .it[data-hi="1"] line.shape{fill:none}
.mg-scene text{fill:currentColor;font:var(--mg-t-figure)}
.mg-scene .it[data-hi="1"] text{font-weight:600}
.mg-scene .lbl{font:var(--mg-t-meta);opacity:.8}
.mg-scene .cap{min-height:2.9em;margin:var(--mg-s2) 0 var(--mg-s1);font-size:1em;line-height:1.45}
.mg-scene .ctl{display:flex;gap:var(--mg-s2);align-items:center;font:var(--mg-t-meta)}
.mg-scene .ctl .n{margin-left:auto;opacity:.75;font-variant-numeric:tabular-nums}
.mg-scene .bar{height:var(--mg-s0_5);background:var(--mg-rule);margin:0 0 var(--mg-s2);border-radius:var(--mg-s0_5);overflow:hidden}
.mg-scene .bar i{display:block;height:100%;width:0;background:var(--mg-accent);transition:width .3s}
@media (prefers-reduced-motion:reduce){.mg-scene .it{transition:none}}
`;

const NS = 'http://www.w3.org/2000/svg';
const RATES = [1, 1.5, 2];

/**
 * mountScene() - build a scene player.
 * @host:  element inside the document that receives the player.
 * @input: scene JSON (text or object).
 * @ctx:   {id, speak(text) -> Promise|null, autoplay: bool}
 *
 * Return: the player {play(), pause(), go(i), destroy(), scene}, or null if the scene is invalid.
 */
export function mountScene(host, input, ctx = {}) {
	const { ok, scene } = normalizeScene(input);
	if (!ok) return null;
	const d = host.ownerDocument, w = d.defaultView;
	const el = (name, attrs = {}, parent) => { const n = d.createElementNS(NS, name); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); parent?.appendChild(n); return n; };
	const uid = 'mgs' + (ctx.id || Math.random().toString(36).slice(2, 8)).replace(/\W/g, '');

	host.textContent = '';
	const svg = el('svg', { viewBox: `0 0 ${scene.w} ${scene.h}`, role: 'img', 'aria-label': scene.title || 'Animated explainer' }, host);
	const defs = el('defs', {}, svg);
	for (const [name, color] of [['a', 'currentColor'], ['h', 'var(--mg-accent)']]) {
		const m = el('marker', { id: `${uid}-${name}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, defs);
		el('path', { d: 'M0 0L10 5L0 10z', fill: color }, m);
	}
	const nodes = new Map();
	for (const it of scene.items) {
		const g = el('g', { class: 'it', 'data-on': 0, 'data-hi': 0 }, svg);
		const n = { g, it };
		if (it.type === 'box') { n.shape = el('rect', { class: 'shape', x: it.x, y: it.y, width: it.w, height: it.h, rx: 5 }, g); n.text = el('text', { x: it.x + it.w / 2, y: it.y + it.h / 2, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, g); }
		else if (it.type === 'circle') { n.shape = el('circle', { class: 'shape', cx: it.x, cy: it.y, r: it.r }, g); n.text = el('text', { x: it.x, y: it.y, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, g); }
		else if (it.type === 'text') { n.text = el('text', { x: it.x, y: it.y, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, g); }
		else if (it.type === 'matrix') {
			const b = bounds(it), top = it.y + (it.label ? 20 : 0), hgt = b.h - (it.label ? 20 : 0);
			if (it.label) el('text', { class: 'lbl', x: it.x, y: it.y + 12 }, g).textContent = it.label;
			n.shape = el('path', { class: 'shape', d: `M${it.x + 6} ${top}h-5v${hgt}h5M${it.x + b.w - 6} ${top}h5v${hgt}h-5` }, g);
			it.rows.forEach((row, r) => row.forEach((v, c) => { el('text', { x: it.x + 6 + c * cellSize.w + cellSize.w / 2, y: top + 4 + r * cellSize.h + cellSize.h / 2, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, g).textContent = v; }));
		} else {
			n.shape = el('line', { class: 'shape' }, g);
			n.text = el('text', { class: 'lbl', 'text-anchor': 'middle' }, g);
		}
		nodes.set(it.id, n);
	}

	const bar = d.createElement('div'); bar.className = 'bar'; const fill = d.createElement('i'); bar.appendChild(fill); host.appendChild(bar);
	const cap = d.createElement('p'); cap.className = 'cap'; cap.setAttribute('aria-live', 'polite'); host.appendChild(cap);
	const ctl = d.createElement('div'); ctl.className = 'ctl'; host.appendChild(ctl);
	const btn = (label, title, fn) => { const b = d.createElement('button'); b.type = 'button'; b.className = 'mg-btn'; b.textContent = label; b.title = title; b.addEventListener('click', e => { e.stopPropagation(); fn(); }); ctl.appendChild(b); return b; };
	const count = d.createElement('span'); count.className = 'n';

	let i = -1, playing = false, timer = 0, rate = 1.5, token = 0;

	const render = () => {
		const st = stateAt(scene, Math.max(0, i));
		const boxOf = id => { const it = nodes.get(id).it, s = st.get(id); return bounds({ ...it, x: s.x, y: s.y }); };
		for (const [id, n] of nodes) {
			const s = i < 0 ? { visible: false, highlight: false, text: n.it.text, x: n.it.x, y: n.it.y } : st.get(id);
			n.g.dataset.on = s.visible ? 1 : 0; n.g.dataset.hi = s.highlight ? 1 : 0;
			if ('from' in n.it || 'x1' in n.it) {
				const c = 'from' in n.it ? connect(boxOf(n.it.from), boxOf(n.it.to)) : n.it;
				if (!c) { n.g.dataset.on = 0; continue; }
				for (const k of ['x1', 'y1', 'x2', 'y2']) n.shape.setAttribute(k, c[k]);
				if (n.it.type === 'arrow') n.shape.setAttribute('marker-end', `url(#${uid}-${s.highlight ? 'h' : 'a'})`);
				n.text.setAttribute('x', (c.x1 + c.x2) / 2); n.text.setAttribute('y', (c.y1 + c.y2) / 2 - 6); n.text.textContent = s.text;
			} else {
				if (n.text) n.text.textContent = s.text;
				n.g.style.transform = `translate(${s.x - n.it.x}px,${s.y - n.it.y}px)`;
			}
		}
		const k = Math.max(0, i);
		cap.textContent = scene.steps[k].say;
		count.textContent = `${k + 1} / ${scene.steps.length}`;
		fill.style.width = `${((k + 1) / scene.steps.length) * 100}%`;
		playBtn.textContent = playing ? 'Pause' : (i >= scene.steps.length - 1 ? 'Replay' : 'Play');
	};

	const schedule = () => {
		w.clearTimeout(timer);
		if (!playing) return;
		const my = ++token, step = scene.steps[i];
		const minMs = (stepSeconds(step) / rate) * 1000;
		const spoken = step.say && ctx.speak ? ctx.speak(step.say) : null;
		const wait = Promise.all([new Promise(r => { timer = w.setTimeout(r, spoken ? Math.min(minMs, 1200) : minMs); }), spoken?.catch?.(() => {}) ?? null]);
		wait.then(() => {
			if (my !== token || !playing) return;
			if (i >= scene.steps.length - 1) { playing = false; render(); return; }
			i++; render(); schedule();
		});
	};

	const api = {
		scene,
		play() { if (i >= scene.steps.length - 1) i = -1; if (i < 0) i = 0; playing = true; render(); schedule(); },
		pause() { playing = false; token++; w.clearTimeout(timer); render(); },
		go(k) { api.pause(); i = Math.min(scene.steps.length - 1, Math.max(0, k)); render(); },
		destroy() { api.pause(); host.textContent = ''; },
		get index() { return i; }, get playing() { return playing; },
	};
	btn('Prev', 'Previous step', () => api.go(i - 1));
	const playBtn = btn('Play', 'Play or pause', () => (playing ? api.pause() : api.play()));
	btn('Next', 'Next step', () => api.go(i + 1));
	const rateBtn = btn('1.5×', 'Playback speed', () => { rate = RATES[(RATES.indexOf(rate) + 1) % RATES.length]; rateBtn.textContent = rate + '×'; if (playing) schedule(); });
	ctl.appendChild(count);

	i = 0; render();
	if (ctx.autoplay && !w.matchMedia('(prefers-reduced-motion: reduce)').matches) api.play();      // less motion asked for: the reader starts it
	return api;
}
