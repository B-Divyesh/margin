/**
 * vote.js - which block the reader is on, from noisy gaze estimates.
 *
 * One estimate alone picks the nearest block, and near a boundary between two blocks the
 * nearest one changes from frame to frame. FocusVote adds up the weights of recent estimates
 * and changes the block in focus only when another block is clearly ahead.
 */

/**
 * weightsNear() - how likely each block is the one looked at.
 * @rects: [{id, top, bottom}] in the order of the page.  @y: estimated line.  @sigma: its error in px.
 *
 * The weight of a block is the share of a bell curve around @y that falls between its top and bottom.
 * Return: [{id, weight}] sorted by weight, weights summing to 1.
 */
export function weightsNear(rects, y, sigma = 40) {
	const cdf = v => 0.5 * (1 + Math.tanh(((v - y) / sigma) * 0.8));        // smooth step, close to a normal CDF
	const out = [];
	for (const r of rects) {
		if (r.bottom <= r.top || r.bottom < y - 3 * sigma) continue;
		if (r.top > y + 3 * sigma) break;
		const w = cdf(r.bottom) - cdf(r.top);
		if (w > 0.02) out.push({ id: r.id, weight: w });
	}
	const sum = out.reduce((s, o) => s + o.weight, 0) || 1;
	return out.map(o => ({ id: o.id, weight: o.weight / sum })).sort((a, b) => b.weight - a.weight);
}

export class FocusVote {
	/**
	 * @tau:    scores lose 63 % of their value in this many ms.
	 * @margin: another block takes the focus when its score is this many times the current block's.
	 */
	constructor({ tau = 450, margin = 1.3 } = {}) { this.tau = tau; this.margin = margin; this.reset(); }
	reset() { this.scores = new Map(); this.current = null; this.t = 0; }

	/**
	 * push() - take one estimate into account.
	 * @near: [{id, weight}] from weightsNear().  @t: time of the estimate, ms.
	 *
	 * Return: {id, confidence, others: [id]} for the block in focus, or null when nothing is near.
	 */
	push(near, t) {
		if (this.t && t - this.t > 1500) this.reset();          // the eyes were away: start again
		const k = this.t ? Math.exp(-Math.max(0, t - this.t) / this.tau) : 1;
		this.t = t;
		for (const [id, s] of this.scores) { const v = s * k; if (v < 0.01) this.scores.delete(id); else this.scores.set(id, v); }
		for (const n of near) this.scores.set(n.id, (this.scores.get(n.id) || 0) + n.weight);
		const ranked = [...this.scores].sort((a, b) => b[1] - a[1]);
		if (!ranked.length) { this.current = null; return null; }
		const cur = this.scores.get(this.current) || 0;
		if (ranked[0][0] !== this.current && ranked[0][1] > cur * this.margin) this.current = ranked[0][0];
		const sum = ranked.reduce((s, r) => s + r[1], 0);
		return { id: this.current, confidence: (this.scores.get(this.current) || 0) / sum, others: ranked.filter(r => r[0] !== this.current).slice(0, 3).map(r => r[0]) };
	}
}
