/**
 * versions.js - the versions of one passage: a menu on the passage, and before and after side by side.
 *
 *   right click on a passage ─▶ menu:  Compare before and after                 v
 *                                      ○ Author’s text
 *                                      ○ Claude · 10:47   “make it simpler”
 *                                      ● Claude · 10:52   “and shorter”         a click shows that version
 *                                      Ask about this · Ask for another version · Copy · Remove
 *
 *   compare ─▶ a card in the place of the passage, in the document's own style:
 *              ┌ ‹  Change 2 of 2 · “and shorter” · 3 words out, 1 in  ›                 Close ┐
 *              │ BEFORE [Claude · 10:47 v] [Show this]  │ AFTER [Claude · 10:52 v]  shown now  │
 *              │ the passage, words taken out struck    │ the passage, new words underlined    │
 *              └────────────────────────────────────────┴──────────────────────────────────────┘
 *
 * Either side can be set to any version, and either can be made the one the document shows. Nothing is
 * lost by that: a version is never deleted by choosing another (doc.js, choose()), and the choice is
 * stored with the edits.
 */
import { TOKEN, diff } from '/lib/diff.js';
import { stamp } from '/lib/mark.js';

/** The card stands in the document, so its style goes into the document (DocView, extraStyle). */
export const VERSION_STYLE = `
.mg-cmp{container-type:inline-size;margin:12px 0 16px;border:1px solid var(--mg-accent);border-radius:5px;background:none;color:inherit;font-size:1em;clear:both;list-style:none;text-align:start;max-width:none;overflow:hidden}
.mg-cmp-hide{display:none !important}
.mg-cmp-bar,.mg-cmp-who{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;font:13px/1.35 system-ui,sans-serif;color:var(--mg-ink);background:var(--mg-bg)}
.mg-cmp-bar{padding:6px 8px;border-bottom:1px solid var(--mg-rule)}
.mg-cmp-t{flex:1 1 12ch;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mg-cmp-cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
.mg-cmp-side{min-width:0}.mg-cmp-side+.mg-cmp-side{border-inline-start:1px solid var(--mg-rule)}
.mg-cmp-who{padding:5px 10px;background:none}
.mg-cmp-who>b{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--mg-accent)}
.mg-cmp-text{padding:2px 12px 10px;overflow-x:auto}
.mg-cmp-text>*{max-width:none;margin-block:.3em}.mg-cmp-text>:is(ul,ol){padding-inline-start:1.4em}
.mg-cmp .mg-btn,.mg-cmp select{box-sizing:border-box;min-height:26px;font:13px/1 system-ui,sans-serif}
.mg-cmp select{max-width:24ch;color:var(--mg-ink);background:var(--mg-bg);border:1px solid var(--mg-rule);border-radius:4px;padding:2px 4px}
.mg-cmp select:focus-visible{outline:2px solid var(--mg-accent);outline-offset:1px}
.mg-cmp .mg-btn:disabled{opacity:.4;cursor:default}
.mg-cmp-now{font-size:12px;line-height:26px;color:var(--mg-ink)}
.mg-del{text-decoration:line-through;text-decoration-thickness:1px;background:color-mix(in srgb,#d0342c 17%,transparent);border-radius:2px}
.mg-ins{text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:.18em;text-decoration-color:#2a8a4a;background:color-mix(in srgb,#2a8a4a 17%,transparent);border-radius:2px}
@media (max-width:600px){.mg-orig-btn{display:none}}
@container (max-width:560px){.mg-cmp-cols{grid-template-columns:minmax(0,1fr)}.mg-cmp-side+.mg-cmp-side{border-inline-start:0;border-top:1px solid var(--mg-rule)}}
`;

/** words() - the tokens under @root, each with its text node and place. An exponent is not the same token as a full-size letter. */
function words(root) {
	const out = [], walk = root.ownerDocument.createTreeWalker(root, 4);
	for (let n = walk.nextNode(); n; n = walk.nextNode()) {
		const s = n.parentElement.closest('sub, sup'), mark = s && root.contains(s) ? s.localName + ' ' : '';
		for (const m of n.data.matchAll(TOKEN)) out.push({ key: mark + m[0], n, at: m.index, end: m.index + m[0].length });
	}
	return out;
}
/** paint() - wrap the tokens of @list that are not in @kept; neighbours in one text node share a mark. Return: how many words that is. */
function paint(list, kept, cls) {
	const runs = []; let count = 0;
	list.forEach((w, i) => {
		if (kept[i]) return;
		if (/[\p{L}\p{N}]/u.test(w.key)) count++;
		const r = runs.at(-1);
		if (r && r.n === w.n && r.last === i - 1) { r.end = w.end; r.last = i; } else runs.push({ n: w.n, at: w.at, end: w.end, last: i });
	});
	for (const r of runs.reverse()) {                                           // from the end: a mark splits its text node
		const t = r.n.splitText(r.at); t.splitText(r.end - r.at);
		const s = t.ownerDocument.createElement('span'); s.className = cls; t.replaceWith(s); s.append(t);
	}
	return count;
}

export function initVersions(app) {
	const view = () => app.view;
	const V = { block: null, before: 0, after: 0, card: null, count: 0, menu: null };
	const who = v => (v.id ? `Claude · ${stamp(v.t)}` : 'Author’s text');
	const asked = v => (v.question ? `“${v.question.length > 60 ? v.question.slice(0, 59) + '…' : v.question}”` : '');

	// ------------------------------------------------------------------------------ before and after
	/** open() - compare the versions of a passage; first the last change. Return: false if it has only one. */
	function open(block) {
		const all = view().versions(block); if (all.length < 2) return false;
		close();
		V.block = block; V.count = all.length; last(all);
		draw(); view().reveal(V.card);
		return true;
	}
	const last = all => { const now = Math.max(1, all.findIndex(v => v.now)); V.after = now; V.before = now - 1; };
	function close() {
		if (!V.block) return false;
		view().hideForCompare(null); V.card?.remove(); V.card = V.block = null;
		return true;
	}
	/** step() - the change before (@by -1) or after (1): each is one version against the one it was made from. */
	function step(by) { const to = Math.min(V.count - 1, Math.max(1, V.after + by)); V.after = to; V.before = to - 1; draw(); }
	/** show() - make a version the one the document shows, and store that choice. */
	function show(block, v) {
		const d = app.doc.id;
		for (const { id, patch } of view().choose(block, v.id)) app.postJson(`/api/doc/${d}/edits/${id}`, patch, 'PATCH').catch(e => app.toast('Could not save the choice: ' + e.message));
	}

	function draw() {
		const all = view().versions(V.block), d = view().dom;
		if (all.length < 2) { close(); return; }
		const hold = V.card?.contains(d.activeElement) ? d.activeElement.dataset.k : null;
		const el = (tag, cls, text) => { const e = d.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
		const button = (k, text, title, run, off) => { const b = el('button', 'mg-btn', text); b.type = 'button'; b.title = title; b.dataset.k = k; b.disabled = !!off; b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); run(); }); return b; };
		const host = view().visibleEl(V.block), card = el(host.matches('li') ? 'li' : host.matches('dd') ? 'dd' : 'section', 'mg mg-cmp');
		card.setAttribute('role', 'group'); card.setAttribute('aria-label', 'Before and after');

		const pair = [all[V.before], all[V.after]], texts = pair.map(v => { const t = el('div', 'mg-cmp-text'); t.append(v.copy()); return t; });
		const lists = texts.map(words), cmp = diff(...lists.map(l => l.map(w => w.key)));
		let sum = 'the same words';
		if (cmp.same < .2) sum = 'rewritten throughout';                             // marking every word would mark nothing
		else if (cmp.same < 1) sum = `${paint(lists[0], cmp.a, 'mg-del')} out, ${paint(lists[1], cmp.b, 'mg-ins')} in`;

		const bar = el('div', 'mg-cmp-bar'), neighbours = V.after === V.before + 1, title = el('span', 'mg-cmp-t', neighbours ? `Change ${V.after} of ${all.length - 1}` : 'Two versions');
		title.textContent += ` · ${sum}${neighbours && asked(pair[1]) ? ' · ' + asked(pair[1]) : ''}`; title.title = title.textContent; title.setAttribute('aria-live', 'polite');
		bar.append(button('prev', '‹', 'The change before (Left)', () => step(-1), V.after <= 1 && neighbours), title, button('next', '›', 'The next change (Right)', () => step(1), V.after >= all.length - 1 && neighbours), button('close', 'Close', 'Back to the document (Esc)', () => { close(); app.focusDoc(); }));

		const cols = el('div', 'mg-cmp-cols');
		['before', 'after'].forEach((side, i) => {
			const box = el('div', 'mg-cmp-side'), head = el('div', 'mg-cmp-who'), pick = el('select');
			all.forEach((v, k) => { const o = el('option', '', who(v)); o.value = k; o.title = asked(v); pick.append(o); });
			pick.value = V[side]; pick.dataset.k = side; pick.setAttribute('aria-label', side === 'before' ? 'Version on the left' : 'Version on the right');
			pick.addEventListener('change', () => { V[side] = +pick.value; draw(); });
			head.append(el('b', '', side), pick, pair[i].now ? el('span', 'mg-cmp-now', '✓ shown in the document') : button('use-' + side, 'Show this version', 'Make this the version the document shows', () => show(V.block, pair[i])));
			box.append(head, texts[i]); cols.append(box);
		});
		card.append(bar, cols);

		// In the place of the passage; a scrolling box around a wide table stays around the table alone.
		let at = host; while (at.parentElement !== d.body && /auto|scroll/.test(d.defaultView.getComputedStyle(at.parentElement).overflowX)) at = at.parentElement;
		if (V.card?.isConnected) V.card.replaceWith(card); else at.after(card);
		V.card = card; view().hideForCompare(V.block, card);
		if (hold) (card.querySelector(`[data-k="${hold}"]:not(:disabled)`) || card.querySelector('select')).focus({ preventScroll: true });
	}
	/** refresh() - the edits of the document changed: a new version is compared at once, a removed one leaves the lists. */
	function refresh() {
		if (!V.block) return;
		if (!V.card?.isConnected && !view().block(V.block)) { V.card = V.block = null; return; }          // another document
		const all = view().versions(V.block), grew = all.length !== V.count;
		V.count = all.length; if (all.length < 2) { close(); return; }
		if (grew) last(all);
		draw();
	}

	// ------------------------------------------------------------------------------ the menu
	function shut() { if (!V.menu) return false; V.menu.remove(); V.menu = null; return true; }
	/**
	 * menu() - what can be done with one passage.
	 * @x, @y:  where, in the window.
	 * @edit:   the edit under the pointer, if any.
	 * @byKey:  opened with the menu key: the first line takes the keyboard.
	 */
	function menu({ block, x, y, edit, byKey }) {
		shut();
		const b = view().block(block); if (!b) return;
		const all = view().versions(block), m = document.createElement('div'); m.id = 'passage-menu'; m.setAttribute('role', 'menu'); m.setAttribute('aria-label', 'This passage');
		const item = (text, run, o = {}) => {
			const i = document.createElement('button'); i.type = 'button'; i.setAttribute('role', o.role || 'menuitem'); if (o.role) i.setAttribute('aria-checked', String(!!o.on));
			const t = document.createElement('span'); t.textContent = text; i.append(t);
			if (o.more) { const s = document.createElement('small'); s.textContent = o.more; s.title = o.more; i.append(s); }
			if (o.key) { const k = document.createElement('kbd'); k.textContent = o.key; i.append(k); }
			i.addEventListener('click', () => { shut(); run(); }); m.append(i);
		};
		const rule = () => m.append(document.createElement('hr'));
		if (all.length > 1) {
			item('Compare before and after', () => { open(block); app.focusDoc(); }, { key: 'v' });
			for (const v of all) item(who(v), () => { show(block, v); view().reveal(block); view().flashBlock(block); app.focusDoc(); }, { role: 'menuitemradio', on: v.now, more: asked(v) });
			rule();
		}
		const prompt = text => { const a = document.getElementById('ask-input'); if (text && !a.value.trim()) a.value = text; a.focus(); a.setSelectionRange(a.value.length, a.value.length); a.dispatchEvent(new Event('input', { bubbles: true })); };
		item('Ask about this', () => prompt(''), { key: '/' });
		item(all.length > 1 ? 'Ask for another version' : 'Ask for a better version', () => prompt('Rewrite this passage: '));
		item('Copy the text', () => { navigator.clipboard?.writeText(view().visibleText(block)); app.focusDoc(); });
		if (edit) { rule(); item('Remove this edit', () => { app.removeEdit(edit); app.focusDoc(); }, { key: 'x' }); }
		document.body.append(m); V.menu = m;
		const r = m.getBoundingClientRect();
		m.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + 'px';
		m.style.top = Math.max(4, y + r.height + 4 > innerHeight ? Math.max(4, y - r.height) : y) + 'px';
		const first = m.querySelector('button'); if (byKey) first.focus(); else { m.tabIndex = -1; m.focus({ preventScroll: true }); }
	}
	addEventListener('keydown', e => {
		if (!V.menu) return;
		const all = [...V.menu.querySelectorAll('button')], i = all.indexOf(document.activeElement), to = { ArrowDown: i + 1, ArrowUp: i < 0 ? all.length - 1 : i - 1, Home: 0, End: all.length - 1 }[e.key];
		if (to != null) all[(to + all.length) % all.length].focus();
		else if (e.key === 'Escape' || e.key === 'Tab') { shut(); app.focusDoc(); }
		else if ((e.key === 'Enter' || e.key === ' ') && i >= 0) { if (!e.repeat) all[i].click(); }
		else { if (!['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) shut(); return; }          // any other key means what it always means
		e.preventDefault(); e.stopImmediatePropagation();
	}, true);
	addEventListener('pointerdown', e => { if (V.menu && !V.menu.contains(e.target)) shut(); }, true);
	for (const t of ['blur', 'resize']) addEventListener(t, () => { if (!V.menu?.contains(document.activeElement)) shut(); });

	return { open, close, step, menu, shut, refresh, get on() { return !!V.block; }, get menuOpen() { return !!V.menu; } };
}
