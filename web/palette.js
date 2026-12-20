/**
 * palette.js - one line to type in with a list under it.
 *
 * The same box serves every "pick one of many" task of the reader: run a command, open a
 * document (with completion of the path), go to a heading. Picker is the box and its list
 * wherever they stand (the start screen has them in the page); Palette is a Picker in a panel
 * near the top of the window. A task is described by a mode:
 *
 *   { prompt:  word shown before the typed text ("open", "go to", ":"),
 *     hint:    line under the list,
 *     value:   text the box starts with,
 *     items(query):  array, or promise of an array, of
 *                    {label, detail, key, at: [matched letters], fill, run(picker), keep, dead, current},
 *     enter(query, picker):  called when Enter is pressed and the list is empty,
 *     tab(query, items, selected):  what Tab puts in the box (default: the selected item's fill),
 *     below(picker):  called when Down is pressed and the list is empty,
 *     digit(n):  called when 1-9 is typed into an empty box; true if it took the key }
 *
 *   label    the line.          detail  greyer text after it.     key   shortcut shown at the right.
 *   fill     what Tab puts in the box instead of running the item (a directory, a command stem).
 *   keep     true: the box stays open after run() (the item changed the query).
 *   dead     true: a remark, not a choice.     current   true: selected when the list is first shown.
 */
import { rank, common, marked } from './lib/fuzzy.js';

export class Picker {
	/** @input: the text box.  @list: the <ul> under it.  @hint: element for the line under the list, if any. */
	constructor(input, list, hint = null) {
		this.input = input; this.list = list; this.hint = hint;
		this.items = []; this.sel = 0; this.seq = 0; this.mode = null;
		input.addEventListener('input', () => this.refresh());
		input.addEventListener('keydown', e => this.key(e));
		list.addEventListener('mousemove', e => { const li = e.target.closest('li'); if (li && +li.dataset.i !== this.sel) this.select(+li.dataset.i, false); });
		list.addEventListener('mousedown', e => e.preventDefault());          // a click on the list must not take the caret out of the box
		list.addEventListener('click', e => { const li = e.target.closest('li'); if (li) this.run(+li.dataset.i); });
	}

	/** use() - serve @mode from now on. */
	use(mode) { this.mode = mode; this.note(mode?.hint || ''); return this.refresh(); }
	/** set() - put @text in the box, caret at its end, and list what fits it. */
	set(text) { this.input.value = text; this.input.setSelectionRange(text.length, text.length); return this.refresh(); }
	/** note() - the line under the list; @bad marks it as an error to be read out. */
	note(text, bad = false) { if (!this.hint) return; this.hint.textContent = text; this.hint.classList.toggle('bad', bad); if (bad) this.hint.setAttribute('role', 'alert'); else this.hint.removeAttribute('role'); }
	/** clear() - no list. */
	clear() { this.seq++; this.items = []; this.#draw(); }

	/** refresh() - ask the mode for the items that fit what is typed and draw them. A slower, older answer never replaces a newer one. */
	refresh() { return (this.fresh = this.#refresh()); }
	/**
	 * #fits() - do @act once the list is the one for the text in the box now.
	 *
	 * A listing takes a moment (the path mode asks the server). Until it is there the list on screen belongs to
	 * an earlier text: Enter pressed right after the last letter of a path ran the entry of a directory on the
	 * way to it, and the typed path was gone. Enter and Tab wait for the list they are meant for. If the reader
	 * types on in that moment, the key counts for nothing.
	 */
	#fits(act) {
		const text = this.input.value, mode = this.mode;
		Promise.resolve(this.fresh).then(() => { if (mode === this.mode && text === this.input.value) act(); });
	}
	async #refresh() {
		const mode = this.mode, seq = ++this.seq; if (!mode) return;
		let items;
		try { items = await mode.items(this.input.value, this); } catch (e) { items = [{ label: String(e.message || e), dead: true }]; }
		if (seq !== this.seq || mode !== this.mode) return;
		this.items = items || [];
		this.#draw();
	}
	#draw() {
		this.list.textContent = '';
		this.items.forEach((it, i) => {
			const li = document.createElement('li'); li.setAttribute('role', 'option'); li.dataset.i = i; li.id = this.list.id + '-' + i; if (it.dead) li.className = 'dead';
			const l = document.createElement('span'); l.className = 'l'; l.append(it.at?.length ? marked(it.label, it.at) : it.label);
			li.appendChild(l);
			if (it.detail) { const s = document.createElement('span'); s.className = 'd'; s.textContent = it.detail; li.appendChild(s); }
			if (it.key) { const k = document.createElement('kbd'); k.textContent = it.key; li.appendChild(k); }
			this.list.appendChild(li);
		});
		if (this.list.hasAttribute('data-inline')) this.list.hidden = !this.items.length;
		this.input.setAttribute('aria-expanded', String(this.items.length > 0));
		const cur = this.items.findIndex(it => it.current);
		this.select(cur >= 0 ? cur : this.items.findIndex(it => !it.dead), cur >= 0);
	}
	select(i, scroll = true) {
		const n = this.items.length;
		if (!n || i < 0) { this.sel = -1; this.input.removeAttribute('aria-activedescendant'); return; }
		this.sel = (i + n) % n;
		for (const li of this.list.children) li.setAttribute('aria-selected', String(+li.dataset.i === this.sel));
		this.input.setAttribute('aria-activedescendant', this.list.id + '-' + this.sel);
		if (scroll) this.list.children[this.sel]?.scrollIntoView({ block: 'nearest' });
	}
	/** step() - move the selection by @d, over remarks. */
	step(d) {
		const n = this.items.length; if (!n) return;
		let i = this.sel;
		for (let k = 0; k < n; k++) { i = (i + d + n) % n; if (!this.items[i].dead) break; }
		this.select(i);
	}
	run(i) {
		const it = this.items[i], mode = this.mode;
		if (!it || it.dead) return;
		if (!it.keep) this.done?.();
		it.run?.(this);
		if (it.keep && mode === this.mode) this.input.focus();
	}
	key(e) {
		const k = e.key, ctrl = e.ctrlKey && !e.altKey && !e.metaKey, plain = !e.ctrlKey && !e.altKey && !e.metaKey, mode = this.mode;
		if (!mode || e.isComposing) return;
		const live = this.items.some(it => !it.dead);
		if ((plain && k === 'ArrowDown') || (ctrl && k === 'n')) { e.preventDefault(); if (live) this.step(1); else mode.below?.(this); }
		else if ((plain && k === 'ArrowUp') || (ctrl && k === 'p')) { e.preventDefault(); if (live) this.step(-1); }
		else if (plain && k === 'PageDown' && live) { e.preventDefault(); this.select(Math.min(this.items.length - 1, this.sel + 8)); }
		else if (plain && k === 'PageUp' && live) { e.preventDefault(); this.select(Math.max(0, this.sel - 8)); }
		else if (plain && k === 'Tab' && !e.shiftKey) {
			if (!this.input.value && !live) return;                      // nothing to complete: Tab moves on as usual
			e.preventDefault();
			this.#fits(() => {
				const it = this.items[this.sel]; const fill = mode.tab ? mode.tab(this.input.value, this.items, it) : it?.fill;
				if (fill != null && fill !== this.input.value) this.set(fill);
			});
		}
		else if (plain && k === 'Enter') {
			e.preventDefault();
			this.#fits(() => { if (this.items.some(it => !it.dead) && this.sel >= 0) this.run(this.sel); else mode.enter?.(this.input.value, this); });
		}
		else if (plain && /^[1-9]$/.test(k) && !this.input.value && mode.digit?.(+k)) e.preventDefault();
		else if (ctrl && k === 'g') { e.preventDefault(); this.cancel?.(); }          // Emacs: C-g quits
	}
}

export class Palette extends Picker {
	constructor() {
		const d = document.createElement('dialog');
		d.id = 'palette'; d.setAttribute('aria-label', 'Command line');
		d.innerHTML = '<div class="pal-line"><span class="pal-prompt"></span><input type="text" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="true" aria-controls="pal-list" aria-autocomplete="list" aria-label="Command line"></div><ul id="pal-list" class="pick" role="listbox"></ul><div class="pal-hint"></div>';
		document.body.appendChild(d);
		super(d.querySelector('input'), d.querySelector('ul'), d.querySelector('.pal-hint'));
		this.el = d; this.promptEl = d.querySelector('.pal-prompt');
		this.done = this.cancel = () => this.close();
		d.addEventListener('click', e => { if (e.target === d) this.close(); });          // a click beside the panel
		d.addEventListener('cancel', e => { e.preventDefault(); this.close(); });          // Esc
		d.addEventListener('close', () => { if (!d.open) this.#closed(); });          // not the late event of an earlier closing, after the panel was opened again
	}
	// Once per closing, and at once when the page closes it: what runs next may put the caret somewhere.
	#closed() { const m = this.mode; if (!m) return; this.mode = null; this.seq++; m.closed?.(); this.onClose?.(); }
	get open() { return this.el.open; }

	/** show() - open the panel for @mode (see the top of this file). */
	show(mode) {
		this.promptEl.textContent = mode.prompt || ':';
		this.input.value = mode.value || ''; this.input.placeholder = mode.placeholder || '';
		if (!this.el.open) this.el.showModal();
		this.input.focus(); this.input.setSelectionRange(this.input.value.length, this.input.value.length);
		return this.use(mode);
	}
	close() { if (this.el.open) this.el.close(); this.#closed(); }
}

// ------------------------------------------------------------------------------- paths

/** tilde() - @path with the home directory @home written as "~". */
export const tilde = (path, home) => home && (path === home || path.startsWith(home + '/')) ? '~' + path.slice(home.length) : path;

/**
 * elide() - @path in at most @n characters, cut in the middle so the file name stays:
 * "~/a/…/docs/index.html". The last two parts are kept, then as many leading parts as fit.
 */
export function elide(path, n) {
	if (path.length <= n) return path;
	const parts = path.split('/'), tail = parts.slice(-2).join('/');
	if (parts.length < 3 || tail.length + 2 > n) return '…' + path.slice(path.length - Math.max(1, n - 1));
	const head = [];
	for (const p of parts.slice(0, -2)) { if ([...head, p].join('/').length + 3 + tail.length > n) break; head.push(p); }
	return (head.length ? head.join('/') + '/' : '') + '…/' + tail;
}

/** ago() - how long ago @t (ms since the epoch) was, in one unit: "now", "5 min ago", "2 h ago", "3 d ago". */
export function ago(t, now = Date.now()) {
	const s = Math.max(0, now - t) / 1000;
	for (const [unit, len, max] of [['min', 60, 60], ['h', 3600, 24], ['d', 86400, 14], ['wk', 604800, 9], ['mo', 2629800, 12], ['yr', 31557600, Infinity]]) {
		if (s < len) return 'now';
		if (s / len < max) return `${Math.floor(s / len)} ${unit} ago`;
	}
}

/**
 * pathMode() - open a document by typing its path, completed as a shell completes it.
 * @o: {ls(prefix) -> Promise<{dir, leaf, entries: [{name, dir}], more, error}>   the server's listing,
 *      open(path, picker)   open the file; the box stays until open() closes it, so a failure can be said in place,
 *      recent() -> [{title, path, shown}]   documents opened before, offered first (optional),
 *      empty: true to list the home directory while nothing is typed}
 *
 * Enter opens a file or goes into a directory. Tab fills in what all names that start with the
 * typed letters share, or else the selected entry.
 */
export function pathMode(o) {
	let last = null, asked = 0;      // the listing the items on screen came from; the number of the newest request
	const full = (r, e) => r.dir + e.name + (e.dir ? '/' : '');
	return {
		prompt: 'open', placeholder: '~/notes/file.md', hint: 'Tab completes · Enter opens a file or enters a directory · Esc closes',
		...o.mode,
		async items(q) {
			const out = [];
			if (o.recent) {
				const docs = o.recent();
				for (const r of rank(q, docs, d => d.title, q.trim() ? 4 : 9)) out.push({ label: r.item.title, at: r.at, detail: r.item.shown, keep: true, run: p => o.open(r.item.path, p) });
			}
			const n = ++asked; last = null;
			if (!q.trim() && !o.empty) return out;
			const r = await o.ls(q);
			if (n !== asked) return out;                 // a slower answer to older text: the newer request owns the list, and Tab
			last = r;
			for (const m of rank(r.leaf, r.entries, e => e.name, 200)) {
				const path = full(r, m.item);
				out.push({ label: m.item.name + (m.item.dir ? '/' : ''), at: m.at, fill: path, keep: true, run: p => (m.item.dir ? p.set(path) : o.open(path, p)) });
			}
			if (r.error && !out.length) out.push({ label: `${r.dir}: ${r.error}`, dead: true });
			if (r.more) out.push({ label: 'more than 500 entries here; type to narrow', dead: true });
			return out;
		},
		tab(q, items, sel) {
			const r = last; if (!r) return sel?.fill;
			let names = r.entries.filter(e => e.name.startsWith(r.leaf));
			if (!names.length) names = r.entries.filter(e => e.name.toLowerCase().startsWith(r.leaf.toLowerCase()));
			const c = common(names.map(e => e.name));
			if (names.length === 1) return full(r, names[0]);
			if (c.length > r.leaf.length) return r.dir + c;
			return sel?.fill;
		},
		enter: (q, p) => { if (q.trim()) o.open(q.trim(), p); },
	};
}
