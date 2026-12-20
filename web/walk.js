/**
 * walk.js - the guide row above the ask line: a walk through the document, and the way back after a goto.
 *
 *   <step> <step> <step>  ─▶  one walk: the row shows step 1 and WAITS
 *                              Next (Right, Enter) ─▶ the next step   Back (Left) ─▶ the one before   End (Esc)
 *   <goto block>          ─▶  the passage is brought into view and flashed; the row offers "Back" for 30 s
 *
 * A step outlines its passage, brings it into view, and hands its lines of code to the Workspace
 * (hook onStep), which marks them without taking the keyboard. Nothing moves by a timer: the reader
 * presses Next. The row is part of the ask bar, so it takes room from the document and covers no text.
 */
export function initWalk(app) {
	const $ = id => document.getElementById(id);
	const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
	const bar = el('div'); bar.id = 'guide'; bar.hidden = true; bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Guide');
	const n = el('span', 'g-n'), text = el('span', 'g-t'), chip = el('button', 'chip g-code'), prev = el('button', 'ghost g-prev', 'Back'), next = el('button', 'chip g-next', 'Next'), end = el('button', 'ghost g-end', 'End'), back = el('button', 'chip g-back', 'Back to where you were');
	text.setAttribute('aria-live', 'polite');
	prev.title = 'The step before (Left)'; next.title = 'The next step (Right or Enter)'; end.title = 'End the walk (Esc)'; back.title = 'Scroll the document back to where it was';
	bar.append(n, text, chip, back, prev, next, end); $('askbar').prepend(bar);
	const G = { steps: [], i: -1, turn: null, went: null, timer: 0, backMs: 30000 };
	const view = () => app.view;
	/** show() - the row first, the scroll after: the row takes room from the document, and the place is settled two frames later. */
	const reveal = (block, flash) => requestAnimationFrame(() => requestAnimationFrame(() => { view().reveal(block); if (flash) view().flashBlock(block); }));
	const short = id => { const b = view().block(id); return b ? (b.text || '').replace(/\s+/g, ' ').trim().slice(0, 48) : ''; };

	function draw() {
		const walk = G.i >= 0, s = G.steps[G.i];
		bar.hidden = !walk && !G.went; bar.dataset.kind = walk ? 'walk' : 'went';
		for (const b of [n, chip, prev, next, end]) b.hidden = !walk;
		back.hidden = walk || !G.went;
		if (walk) {
			n.textContent = `Step ${G.i + 1} of ${G.steps.length}`;
			text.textContent = ''; if (s.title) text.appendChild(el('b', '', s.title + ' ')); text.appendChild(document.createTextNode(s.text));
			text.title = s.text;
			chip.hidden = !s.file; if (s.file) { chip.textContent = `${s.file.split('/').pop()}:${s.start}`; chip.title = `Show lines ${s.start} to ${s.end} of ${s.file} in the Workspace`; }
			prev.disabled = G.i === 0; next.disabled = G.i >= G.steps.length - 1;
		} else if (G.went) { text.textContent = `Went to “${short(G.went.block)}${short(G.went.block).length >= 48 ? '…' : ''}”`; text.title = ''; }
	}
	function at(i) {
		const s = G.steps[i]; if (!s) return;
		G.i = i; app.voice?.stopSpeaking?.(); draw();
		view().markBlock('step', s.block, s.phrase); reveal(s.block, true);
		for (const x of app.extensions) x.onStep?.(s, { n: i + 1, of: G.steps.length });
		app.voice?.speak?.({ text: (s.title ? s.title + '. ' : '') + s.text });          // only when the reader has audio on
	}
	function clearWent() { clearTimeout(G.timer); if (G.went) { G.went = null; if (G.i < 0) view().markBlock('step', null); } }

	const W = {
		get open() { return G.i >= 0; },
		get state() { return { open: G.i >= 0, i: G.i, n: G.steps.length, went: !!G.went }; },
		set backMs(v) { G.backMs = v; },
		/**
		 * step() - a <step> of an answer. The steps of one answer form one walk; the first opens it.
		 * @s: {block, phrase, file, start, end, title, text}. Return: false if the passage is not in the document.
		 */
		step(s, turn) {
			if (!view().block(s.block)) return false;
			if (turn !== G.turn || G.i < 0) { clearWent(); G.steps = []; G.turn = turn; G.i = -1; }
			G.steps.push(s);
			if (G.i < 0) at(0); else draw();
			return true;
		},
		next() { if (G.i >= 0 && G.i < G.steps.length - 1) at(G.i + 1); },
		prev() { if (G.i > 0) at(G.i - 1); },
		end() {
			if (G.i < 0) return false;
			G.i = -1; G.steps = []; G.turn = null; app.voice?.stopSpeaking?.(); view().markBlock('step', null); draw();
			for (const x of app.extensions) x.onStep?.(null);
			return true;
		},
		/**
		 * go() - bring a passage into view and flash it; offer the way back for 30 s.
		 * Return: false if the passage is not in the document.
		 */
		go(block, phrase) {
			const v = view(); if (!v.block(block)) return false;
			if (G.i >= 0) { reveal(block, true); return true; }          // a walk is open: its row stays
			clearWent();
			G.went = { block, y: v.win.scrollY }; draw();
			v.markBlock('step', block, phrase); reveal(block, true);
			G.timer = setTimeout(() => { clearWent(); draw(); }, G.backMs);
			return true;
		},
		/** reset() - another document: nothing of the last one stays. */
		reset() { clearTimeout(G.timer); G.went = null; G.i = -1; G.steps = []; G.turn = null; draw(); },
	};
	prev.addEventListener('click', () => W.prev()); next.addEventListener('click', () => W.next()); end.addEventListener('click', () => W.end());
	// The row goes first and the scroll comes two frames later: the frame grows when the row goes, and app.js then puts the reader's place back.
	back.addEventListener('click', () => { const w = G.went; clearWent(); draw(); if (w) requestAnimationFrame(() => requestAnimationFrame(() => view().win.scrollTo({ top: w.y, behavior: app.calm() ? 'instant' : 'smooth' }))); });
	chip.addEventListener('click', () => { const s = G.steps[G.i]; if (s?.file) for (const x of app.extensions) x.onStep?.(s, { n: G.i + 1, of: G.steps.length, show: true }); });
	return W;
}
