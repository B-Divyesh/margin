/**
 * scene.js (lib) - the animated-explainer format: validation, geometry and playback state.
 *
 * A scene is a small storyboard Claude writes as JSON:
 *
 *     {"w":720,"h":260,
 *      "items":[{"id":"x","type":"box","x":40,"y":40,"w":120,"h":44,"text":"x = 2"},
 *               {"id":"a","type":"arrow","from":"x","to":"m"}],
 *      "steps":[{"say":"The input enters.","show":["x"]}]}
 *
 * Everything here is pure: no DOM. web/scene.js draws what stateAt() returns.
 */
export const TYPES = ['box', 'circle', 'text', 'arrow', 'line', 'matrix'];
const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const str = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** extractJson() - pull the first JSON object out of text that may carry code fences or prose. */
export function extractJson(text) {
	const s = String(text ?? '');
	const start = s.indexOf('{'); if (start < 0) return null;
	let depth = 0, inStr = false, esc = false;
	for (let i = start; i < s.length; i++) {
		const c = s[i];
		if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
		if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}' && --depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } }
	}
	return null;
}

const CELL = { w: 46, h: 28 };
/** bounds() - the rectangle an item occupies: {x, y, w, h}. Arrows and lines have none. */
export function bounds(it) {
	if (it.type === 'box') return { x: it.x, y: it.y, w: it.w, h: it.h };
	if (it.type === 'circle') return { x: it.x - it.r, y: it.y - it.r, w: 2 * it.r, h: 2 * it.r };
	if (it.type === 'text') { const w = Math.max(20, it.text.length * 7.6); return { x: it.x - w / 2, y: it.y - 11, w, h: 22 }; }
	if (it.type === 'matrix') return { x: it.x, y: it.y, w: (it.rows[0]?.length || 1) * CELL.w + 12, h: it.rows.length * CELL.h + 8 + (it.label ? 20 : 0) };
	return null;
}
export const cellSize = CELL;

/**
 * connect() - end points of a connector between two rectangles, on their edges.
 * Return: {x1, y1, x2, y2}, or null when the rectangles overlap.
 */
export function connect(a, b, pad = 5) {
	const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 }, cb = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
	const dx = cb.x - ca.x, dy = cb.y - ca.y;
	if (!dx && !dy) return null;
	const edge = (r, c, ux, uy) => { const tx = ux ? (r.w / 2 + pad) / Math.abs(ux) : Infinity, ty = uy ? (r.h / 2 + pad) / Math.abs(uy) : Infinity; const t = Math.min(tx, ty); return { x: c.x + ux * t, y: c.y + uy * t }; };
	const len = Math.hypot(dx, dy), ux = dx / len, uy = dy / len;
	const p = edge(a, ca, ux, uy), q = edge(b, cb, -ux, -uy);
	if ((q.x - p.x) * ux + (q.y - p.y) * uy <= 0) return null;                 // boxes touch or overlap
	return { x1: p.x, y1: p.y, x2: q.x, y2: q.y };
}

/**
 * normalizeScene() - validate and repair a scene.
 * @input: object, or text containing JSON.
 *
 * Return: {ok: true, scene} or {ok: false, error}. Bad items are dropped, numbers are clamped
 * to the stage, references to unknown ids are removed.
 */
export function normalizeScene(input) {
	const raw = typeof input === 'string' ? extractJson(input) : input;
	if (!raw || typeof raw !== 'object') return { ok: false, error: 'not JSON' };
	const w = num(raw.w, 720, 240, 960), h = num(raw.h, 260, 120, 600);
	const items = [], ids = new Set();
	let auto = 0;
	for (const r of Array.isArray(raw.items) ? raw.items.slice(0, 60) : []) {
		if (!r || !TYPES.includes(r.type)) continue;
		const id = str(r.id, 40) || `i${items.length}`;
		if (ids.has(id)) continue;
		const it = { id, type: r.type, text: str(r.text, 90) };
		if (r.type === 'arrow' || r.type === 'line') {
			if (r.from != null && r.to != null) { it.from = str(r.from, 40); it.to = str(r.to, 40); }
			else if ([r.x1, r.y1, r.x2, r.y2].every(v => Number.isFinite(Number(v)))) Object.assign(it, { x1: num(r.x1, 0, 0, w), y1: num(r.y1, 0, 0, h), x2: num(r.x2, 0, 0, w), y2: num(r.y2, 0, 0, h) });
			else continue;
		} else {
			const hasPos = Number.isFinite(Number(r.x)) && Number.isFinite(Number(r.y));
			if (r.type === 'box') { it.w = num(r.w, Math.max(70, it.text.length * 8 + 24), 24, w - 8); it.h = num(r.h, 44, 20, h - 8); }
			if (r.type === 'circle') it.r = num(r.r, 24, 6, (Math.min(w, h) - 8) / 2);
			if (r.type === 'matrix') {
				it.rows = (Array.isArray(r.rows) ? r.rows : []).slice(0, 6).map(row => (Array.isArray(row) ? row : [row]).slice(0, 8).map(v => str(typeof v === 'number' ? +v.toFixed(3) : v, 9)));
				if (!it.rows.length) continue;
				it.label = str(r.label, 30);
			}
			it.x = hasPos ? num(r.x, 0, 0, w) : 30 + (auto % 4) * 170 + (r.type === 'circle' || r.type === 'text' ? 60 : 0);
			it.y = hasPos ? num(r.y, 0, 0, h) : 40 + Math.floor(auto / 4) * 80 + (r.type === 'circle' || r.type === 'text' ? 22 : 0);
			if (!hasPos) auto++;
			const b = bounds(it);                                                // keep it on the stage, 4 px from every edge
			it.x += Math.min(Math.max(b.x, 4), Math.max(4, w - 4 - b.w)) - b.x;
			it.y += Math.min(Math.max(b.y, 4), Math.max(4, h - 4 - b.h)) - b.y;
		}
		ids.add(id); items.push(it);
	}
	const shapes = new Set(items.filter(i => i.type !== 'arrow' && i.type !== 'line').map(i => i.id));
	const kept = items.filter(i => !('from' in i) || (shapes.has(i.from) && shapes.has(i.to) && i.from !== i.to));
	if (!kept.length) return { ok: false, error: 'no drawable items' };
	const known = new Set(kept.map(i => i.id));
	const list = v => (Array.isArray(v) ? v : v === 'all' ? [...known] : v != null ? [v] : []).map(x => str(x, 40)).filter(x => known.has(x));
	const steps = [];
	for (const s of Array.isArray(raw.steps) ? raw.steps.slice(0, 12) : []) {
		if (!s || typeof s !== 'object') continue;
		const step = { say: str(s.say, 260), show: list(s.show), hide: list(s.hide), highlight: list(s.highlight), set: {}, move: {} };
		for (const [k, v] of Object.entries(s.set && typeof s.set === 'object' ? s.set : {})) if (known.has(k)) step.set[k] = str(v, 90);
		for (const [k, v] of Object.entries(s.move && typeof s.move === 'object' ? s.move : {})) if (shapes.has(k) && v && Number.isFinite(Number(v.x)) && Number.isFinite(Number(v.y))) step.move[k] = { x: num(v.x, 0, 0, w), y: num(v.y, 0, 0, h) };
		steps.push(step);
	}
	if (!steps.length) steps.push({ say: str(raw.title, 200), show: [...known], hide: [], highlight: [], set: {}, move: {} });
	const everShown = new Set(steps.flatMap(s => s.show));
	if (!everShown.size) steps[0].show = [...known];                           // a scene that shows nothing is a bug in the script
	return { ok: true, scene: { w, h, title: str(raw.title, 80), items: kept, steps } };
}

/**
 * stateAt() - what the stage looks like after step @i (0-based).
 *
 * Return: Map id -> {visible, highlight, text, x, y} for shapes; connectors carry
 * {visible, highlight, text} and are positioned from their end points by the renderer.
 */
export function stateAt(scene, i) {
	const st = new Map(scene.items.map(it => [it.id, { visible: false, highlight: false, text: it.text, x: it.x, y: it.y }]));
	for (let k = 0; k <= Math.min(i, scene.steps.length - 1); k++) {
		const s = scene.steps[k];
		for (const v of st.values()) v.highlight = false;
		for (const id of s.show) st.get(id).visible = true;
		for (const id of s.hide) st.get(id).visible = false;
		for (const [id, t] of Object.entries(s.set)) st.get(id).text = t;
		for (const [id, p] of Object.entries(s.move)) { st.get(id).x = p.x; st.get(id).y = p.y; }
		for (const id of s.highlight) { st.get(id).highlight = true; st.get(id).visible = true; }
	}
	for (const it of scene.items) if ('from' in it) { const s = st.get(it.id); if (s.visible && !(st.get(it.from).visible && st.get(it.to).visible)) s.visible = false; }
	return st;
}

/** stepSeconds() - how long a step stays on screen at speed 1: reading time of its caption. */
export const stepSeconds = step => Math.max(2.2, step.say.split(/\s+/).filter(Boolean).length / 3.0 + 0.8);

/**
 * trajectory() - position of the on-screen pointer at progress @t in [0, 1].
 * The path bows slightly to one side and eases in and out, so the pointer starts and stops
 * gently and never overshoots its target.
 */
export function trajectory(p0, p1, t) {
	t = Math.min(1, Math.max(0, t));
	const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;      // easeInOutCubic
	const dx = p1.x - p0.x, dy = p1.y - p0.y, len = Math.hypot(dx, dy) || 1;
	const bow = Math.min(40, len * 0.12) * Math.sin(Math.PI * e);              // 0 at both ends
	return { x: p0.x + dx * e + (-dy / len) * bow, y: p0.y + dy * e + (dx / len) * bow };
}
export const flightMs = (p0, p1) => Math.min(900, Math.max(320, 260 + Math.hypot(p1.x - p0.x, p1.y - p0.y) * 0.8));
