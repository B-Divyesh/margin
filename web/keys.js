/**
 * keys.js - the keys of the reader, in one table.
 *
 * app.js builds the table and hands it to Keys. The key handler, the "?" sheet, the command
 * palette and the tooltips of the controls are all drawn from it, so they cannot disagree.
 *
 *   { keys:   ['w'] or ['Space', 'PageDown'] - names as chord() gives them; each does the same,
 *     when:   'reading'  a single key, taken only while the reader is not typing in a field
 *             'always'   taken in the capture phase, so also inside the editor and the terminal
 *             'field'    listed in the sheet only: the key belongs to a text field,
 *     label:  what it does, for the sheet and the palette,
 *     run:    function(event); absent for keys handled elsewhere (Space, Esc),
 *     at:     CSS selector of the controls whose tooltip ends with this key,
 *     doc:    false if it also works with no document open,
 *     repeat: true if holding the key repeats it,
 *     active: function(event): the key is taken only while this returns true (the keys of a walk);
 *             a key may be in the table more than once, and the first row that applies takes it }
 *
 * No key uses Super: the compositor owns it.
 */

const NAMED = { ' ': 'Space', ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Escape: 'Esc' };

/**
 * chord() - the name of the key an event stands for: "w", "N", "?", "Shift+Space", "Ctrl+k",
 * "Alt+Shift+Left". A printed character already says whether Shift was held, so Shift is
 * named only with keys that print nothing.
 */
export function chord(e) {
	let k = e.code === 'Space' ? 'Space' : NAMED[e.key] || e.key || '';
	const named = k.length > 1;
	if (!named && (e.ctrlKey || e.altKey)) k = k.toLowerCase();
	return (e.ctrlKey ? 'Ctrl+' : '') + (e.altKey ? 'Alt+' : '') + (e.shiftKey && named ? 'Shift+' : '') + k;
}

/**
 * capsInto() - write @text ("Space, PageDown", "hold Space", "Ctrl+K") into @el as key caps: each key a <kbd>,
 * the commas and words between them as text, so that the element's text is @text unchanged.
 */
function capsInto(el, text) {
	text.split(', ').forEach((part, i) => {
		if (i) el.append(', ');
		const m = /^(hold )(.+)$/.exec(part);
		if (m) el.append(m[1]);
		const k = document.createElement('kbd'); k.textContent = m ? m[2] : part; el.append(k);
	});
}

export class Keys {
	constructor(table) {
		this.table = table; this.map = new Map(); this.sheetEl = null;
		for (const k of table) for (const c of k.keys) this.map.set(c, [...(this.map.get(c) || []), k]);
	}

	/**
	 * take() - act on a key event if the table has its key for @when.
	 * @hasDoc: a document is open.
	 *
	 * Return: true if the key was taken (the event is then cancelled).
	 */
	take(e, when, hasDoc) {
		if (e.metaKey) return false;
		const k = (this.map.get(chord(e)) || []).find(k => k.when === when && k.run && (!k.active || k.active(e)));
		if (!k || (k.doc !== false && !hasDoc)) return false;
		e.preventDefault();
		if (!e.repeat || k.repeat) k.run(e);          // a held key does not flicker a toggle
		return true;
	}

	/** tips() - end the tooltip of every control the table names with its key, in parentheses. */
	tips() {
		for (const k of this.table) {
			if (!k.at) continue;
			const tail = ` (${k.tip || k.keys[0]})`;
			for (const el of document.querySelectorAll(k.at)) {
				const t = el.title || el.textContent.trim();
				if (!t.endsWith(tail)) el.title = t + tail;
			}
		}
	}

	/** watchTips() - keep the keys in the tooltips when another module rewrites a tooltip under @roots. */
	watchTips(...roots) {
		this.tips();
		const mo = new MutationObserver(() => this.tips());
		for (const r of roots) mo.observe(r, { subtree: true, attributes: true, attributeFilter: ['title'] });
	}

	get sheetOpen() { return !!this.sheetEl; }

	/**
	 * sheet() - show (or with @on false, hide) the list of keys. A click or leaving the window
	 * hides it; so does any key, which the page's key handlers pass to sheetKey() first.
	 */
	sheet(on = !this.sheetEl) {
		if (!on) {
			const el = this.sheetEl; if (!el) return;
			this.sheetEl = null; this.unsheet?.();          // first: removing the focused list is itself a "blur"
			el.remove(); this.onSheet?.(false);
			return;
		}
		if (this.sheetEl) return;
		const el = this.sheetEl = document.createElement('div');
		el.id = 'keys-sheet'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Keys'); el.tabIndex = -1;
		const h = document.createElement('h2'); h.textContent = 'Keys'; el.appendChild(h);
		const dl = document.createElement('dl');
		for (const k of this.table) {
			if (k.sheet === false) continue;
			const row = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
			capsInto(dt, k.shown || k.keys.join(', ')); dd.textContent = k.label; row.append(dt, dd); dl.appendChild(row);
		}
		const p = document.createElement('p'); p.textContent = 'Any key closes this list.';
		el.append(dl, p); document.body.appendChild(el);
		el.focus();                                   // keys now arrive in this window, not in the document's frame
		const close = e => { if (e.type !== 'blur' || e.target === window) this.sheet(false); };
		// Not in this turn of the event loop: the focus change above is itself a "blur" of the frame the key came from.
		const t = setTimeout(() => { for (const type of ['pointerdown', 'blur']) addEventListener(type, close, true); }, 0);
		this.unsheet = () => { clearTimeout(t); for (const type of ['pointerdown', 'blur']) removeEventListener(type, close, true); };
		this.onSheet?.(true);
	}

	/**
	 * sheetKey() - while the list of keys is shown, a key closes it and does nothing else.
	 *
	 * Return: true if the list was open (the event is then spent).
	 */
	sheetKey(e) {
		if (!this.sheetEl) return false;
		if (!['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'].includes(e.key)) { e.preventDefault(); this.sheet(false); }
		return true;
	}
}

// ------------------------------------------------------------------------------- text fields

const ALNUM = /[\p{L}\p{N}_]/u;
let killed = '';          // what Ctrl+W, Ctrl+U, Ctrl+K or Alt+D took out last; Ctrl+Y puts it back

/** isTextField() - an element the reader types a line of text into (not the terminal, which has its own keys). */
export function isTextField(t) {
	if (!t?.matches || t.closest('.xterm')) return false;
	return t.matches('textarea') || (t.matches('input') && /^(text|search|url|tel|)$/.test(t.getAttribute('type') || ''));
}

/**
 * readline() - the editing keys of a shell, in a text field of the page.
 *
 *   Ctrl+A / Ctrl+E   start / end of the line        Ctrl+B / Ctrl+F   one character back / on
 *   Alt+B / Alt+F     one word back / on             Ctrl+D / Ctrl+H   delete forward / back
 *   Ctrl+W            delete back to a blank or "/"  Alt+Backspace, Alt+D   delete a word back / on
 *   Ctrl+U / Ctrl+K   delete to the start / the end  Ctrl+Y            put back what was deleted last
 *
 * Without this the keys reach the browser: Ctrl+W closes the window with the half-typed
 * question, Ctrl+U opens the page source, Ctrl+K and Ctrl+L go to an address bar. Deletions go
 * through execCommand so that Ctrl+Z still undoes them and the field's `input` event fires.
 *
 * Return: true if the event was one of these keys (it is then cancelled).
 */
export function readline(e) {
	const t = e.target;
	if (!isTextField(t) || e.metaKey || e.shiftKey || e.ctrlKey === e.altKey) return false;
	const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
	if (!(e.ctrlKey ? 'aebfdhwuky' : 'bfd').includes(k) && !(e.altKey && k === 'Backspace')) return false;
	e.preventDefault();
	const v = t.value, a = t.selectionStart, b = t.selectionEnd;
	const ls = v.lastIndexOf('\n', a - 1) + 1, nl = v.indexOf('\n', b), le = nl < 0 ? v.length : nl;      // the line the caret is in
	const back = (i, stop) => { while (i > ls && stop(v[i - 1])) i--; while (i > ls && !stop(v[i - 1])) i--; return i; };
	const on = (i, stop) => { while (i < le && stop(v[i])) i++; while (i < le && !stop(v[i])) i++; return i; };
	const notWord = c => !ALNUM.test(c), blank = c => c === ' ' || c === '\t' || c === '/';
	const move = i => t.setSelectionRange(i, i);
	const kill = (from, to, keep = true) => {
		if (from === to) return;
		if (keep) killed = v.slice(from, to);
		t.setSelectionRange(from, to);
		if (!document.execCommand('delete')) { t.setRangeText('', from, to, 'end'); t.dispatchEvent(new Event('input', { bubbles: true })); }
	};
	if (e.altKey) {
		if (k === 'b') move(back(a, notWord));
		else if (k === 'f') move(on(b, notWord));
		else if (k === 'd') kill(b, on(b, notWord));
		else kill(back(a, notWord), a);
	}
	else if (k === 'a') move(ls);
	else if (k === 'e') move(le);
	else if (k === 'b') move(Math.max(ls, a - 1));
	else if (k === 'f') move(Math.min(le, b + 1));
	else if (k === 'd') kill(a, a === b ? Math.min(le, b + 1) : b, false);
	else if (k === 'h') kill(a === b ? Math.max(ls, a - 1) : a, b, false);
	else if (k === 'w') kill(back(a, blank), a);
	else if (k === 'u') kill(ls, a);
	else if (k === 'k') kill(a, le);
	else if (k === 'y' && killed && !document.execCommand('insertText', false, killed)) { t.setRangeText(killed, a, b, 'end'); t.dispatchEvent(new Event('input', { bubbles: true })); }
	return true;
}
