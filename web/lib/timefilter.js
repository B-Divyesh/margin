/**
 * timefilter.js - which of Claude's edits are shown.
 *
 * A filter is {mode, amount, unit}:
 *   mode 'all'     every edit is shown
 *   mode 'none'    no edit is shown; the document reads as its author wrote it
 *   mode 'recent'  edits made in the last `amount` `unit`s are hidden, older ones are shown:
 *                  the document as it stood that long ago
 */
export const UNIT_MS = { min: 60e3, hour: 3.6e6, day: 8.64e7, week: 6.048e8, month: 30.4375 * 8.64e7 };
export const UNIT_LABEL = { min: 'min', hour: 'h', day: 'd', week: 'wk', month: 'mo' };

/** windowMs() - length of the hidden window. Invalid input gives 0. */
export function windowMs(amount, unit) {
	const n = Number(amount);
	return Number.isFinite(n) && n > 0 && UNIT_MS[unit] ? n * UNIT_MS[unit] : 0;
}

/**
 * isHidden() - whether an edit made at time @t is hidden.
 * @t: creation time of the edit, ms since the epoch.  @filter: see above.  @now: current time.
 */
export function isHidden(t, filter, now = Date.now()) {
	if (!filter || filter.mode === 'all') return false;
	if (filter.mode === 'none') return true;
	return now - t < windowMs(filter.amount, filter.unit);
}

/**
 * nextChange() - ms until the first hidden edit ages out of the window, or null.
 * @times: creation times of all edits.
 */
export function nextChange(times, filter, now = Date.now()) {
	if (!filter || filter.mode !== 'recent') return null;
	const w = windowMs(filter.amount, filter.unit);
	let best = null;
	for (const t of times) { const left = t + w - now; if (left > 0 && (best === null || left < best)) best = left; }
	return best;
}

export function normalize(f) {
	const mode = ['all', 'none', 'recent'].includes(f?.mode) ? f.mode : 'all';
	const unit = UNIT_MS[f?.unit] ? f.unit : 'min';
	const amount = Math.min(999, Math.max(1, Math.round(Number(f?.amount) || 30)));
	return { mode, amount, unit };
}
