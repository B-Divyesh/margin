/**
 * place.js - where to put something that floats over the document.
 *
 * A callout (pointer caption, flow card) must not cover what the reader is reading. place()
 * tries the four sides of the target, each in three alignments, and returns the position that
 * covers the least of the rectangles to avoid, with a small preference for the right-hand
 * side. A position that covers the target itself is used only when no other exists.
 *
 * Rectangles are {x, y, w, h} in one coordinate system (viewport pixels).
 */
export const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

/**
 * place() - choose a position for a callout.
 * @o.target:   rectangle being pointed at; never covered.
 * @o.size:     {w, h} of the callout.
 * @o.viewport: {w, h} (origin 0,0), or a rectangle {x, y, w, h}.
 * @o.avoid:    [{x, y, w, h, weight}] rectangles to keep clear of, e.g. the text column near
 *              the reader's gaze. weight defaults to 1.
 * @o.gap:      distance from the target, default 12.
 * @o.margin:   distance kept from the viewport edge, default 8.
 *
 * Return: {x, y, side, cost} with side one of right, left, below, above.
 */
export function place({ target, size, viewport, avoid = [], gap = 12, margin = 8 }) {
	const vp = { x: viewport.x || 0, y: viewport.y || 0, w: viewport.w, h: viewport.h };
	const cx = target.x + target.w / 2, cy = target.y + target.h / 2;
	// Each side in three alignments: centred on the target, and flush with either end of it.
	const along = (start, len, own) => [[start + len / 2 - own / 2, 0], [start, 6], [start + len - own, 6]];
	const raw = [];
	for (const [y, b] of along(target.y, target.h, size.h)) raw.push({ side: 'right', x: target.x + target.w + gap, y, bias: b }, { side: 'left', x: target.x - gap - size.w, y, bias: 80 + b });
	for (const [x, b] of along(target.x, target.w, size.w)) raw.push({ side: 'below', x, y: target.y + target.h + gap, bias: 40 + b }, { side: 'above', x, y: target.y - gap - size.h, bias: 120 + b });
	let best = null;
	for (const c of raw) {
		const x = clamp(c.x, vp.x + margin, vp.x + vp.w - size.w - margin);
		const y = clamp(c.y, vp.y + margin, vp.y + vp.h - size.h - margin);
		const r = { x, y, w: size.w, h: size.h };
		let cost = c.bias + Math.abs(x - c.x) + Math.abs(y - c.y);          // being pushed by the edge
		cost += overlap(r, target) * 1e6;                                    // covering the target loses to anything else
		for (const a of avoid) cost += overlap(r, a) * (a.weight ?? 1);
		if (!best || cost < best.cost) best = { x, y, side: c.side, cost };
	}
	return best;
}

/**
 * freeMargin() - the widest empty strip beside a text column, for docking a card.
 * @viewport: {w, h}.  @column: {x, w} of the text.  @minWidth: least useful width.
 *
 * Return: {x, w, side} or null when neither side is wide enough.
 */
export function freeMargin(viewport, column, minWidth = 220) {
	const left = column.x, right = viewport.w - (column.x + column.w);
	if (Math.max(left, right) < minWidth) return null;
	return right >= left ? { x: column.x + column.w, w: right, side: 'right' } : { x: 0, w: left, side: 'left' };
}
