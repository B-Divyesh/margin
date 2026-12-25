/**
 * gaze/screen.js - the calibration screen. It draws what a CalSession (calib.js) says and hands it
 * the frames; the procedure itself is in calib.js and runs unchanged in the unit tests.
 *
 *   intro ─▶ dots ─▶ "now move your head" ─▶ one dot + prompt + four coverage bars ─▶ four dots ─▶ result
 */
import { CalSession } from './calib.js';
import { toScreen } from './geometry.js';

const STYLE = `
#calib .msg p{margin:var(--s-2) 0 0}
#calib .msg ol{margin:var(--s-3) 0 0;padding-left:var(--s-6);text-align:left}
#calib .msg li{margin:0 0 var(--s-2)}
#calib .msg .small{font:var(--t-meta);color:var(--ink2)}
#calib .top{position:absolute;top:14%;left:0;right:0;text-align:center;font:var(--t-input);padding:0 var(--s-6)}
#calib .top button{margin-left:var(--s-3)}
#calib .move{position:absolute;left:50%;top:50%;transform:translate(-50%,var(--s-8));text-align:center;width:var(--w-cue)}
#calib .prompt{font:var(--t-h2);min-height:var(--s-8)}
#calib .bars{display:grid;grid-template-columns:auto 1fr;gap:var(--s-1) var(--s-2);align-items:center;margin-top:var(--s-3);font:var(--t-meta);text-align:right;color:var(--ink2)}
#calib .bar{height:var(--s-1);border-radius:var(--s-0_5);background:var(--hover);overflow:hidden}
#calib .bar i{display:block;height:100%;width:0;background:var(--accent);transition:width .15s linear}
`;
const PROMPT = { in: 'Lean in', back: 'Lean back', left: '← Slide left', right: 'Slide right →', turnL: '↶ Turn your head left', turnR: 'Turn your head right ↷', up: '↑ Chin up', down: '↓ Chin down' };
const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/**
 * resultText() - what the reader is told after a calibration (HTML).
 * @r: CalSession result.  @k: logical pixels per CSS pixel.  @h: window height, CSS px.  @lineH: height of a line of text, px.
 */
export function resultText(r, k, h, lineH = 28) {
	const y = r.val.y / k, x = r.val.x / k, lines = Math.max(1, Math.round(y / lineH)), share = Math.round(100 * y / h), rough = y > 0.15 * h, c = r.cover;
	const seen = r.skipped ? 'Head movement was skipped: leaning in and back is followed, turning the head is not until you calibrate again.'
		: `Head movement seen: distance ×${c.near.toFixed(2)} to ×${c.far.toFixed(2)}, turn ${Math.round(c.turn[0])}° to +${Math.round(c.turn[1])}°, nod ${Math.round(c.nod[0])}° to +${Math.round(c.nod[1])}°.`;
	return `<b>${rough ? 'Calibrated, but roughly' : 'Calibrated'}</b>Single estimates scatter by about ±${Math.round(y)} px up and down (${lines} line${lines > 1 ? 's' : ''} of text, ${share} % of the window height) and ±${Math.round(x)} px sideways; held for a second the position is about 0.6 of that.`
		+ (rough ? '<p>Scrolling will be approximate. More light on your face and a larger window help.</p>' : '')
		+ `<p class="small">${seen}</p><p class="small">While eye tracking is on, every click on a word or a button corrects it a little: you look where you click. Blink three times quickly to pause or resume.</p>`
		+ '<button class="primary" id="calib-ok">Start reading</button>';
}

/**
 * runCalibration() - show the screen and run one calibration.
 * @c.gaze:     () -> the Gaze to extend (a copy: it is thrown away when the reader cancels)
 * @c.fresh:    () -> an empty Gaze ("Start over")
 * @c.geo:      () -> the present geometry (geometry.js)
 * @c.aspect:   () -> camera picture width / height
 * @c.stored:   a calibration exists, so a top-up can be offered
 * @c.note:     a line to show first (why the reader is asked again)
 * @c.topUp:    open on the top-up choice (offered because confidence is low)
 * @c.hook:     (fn or null): install fn(rec) to receive every frame record while the screen is up
 * @c.keys:     (fn or null): install fn(e) as the only key handler while the screen is up, wherever the keyboard is
 *
 * Return: Promise of {ok, gaze, result}; ok false when cancelled. The promise carries cancel().
 */
export function runCalibration(c) {
	if (!document.getElementById('calib-style')) { const st = document.createElement('style'); st.id = 'calib-style'; st.textContent = STYLE; document.head.appendChild(st); }
	let cancel = () => {};
	const p = new Promise(done => {
		const el = document.createElement('div'); el.id = 'calib';
		el.innerHTML = '<div class="msg"></div><div class="top" hidden></div><div class="dot" hidden></div><div class="move" hidden><div class="prompt"></div><div class="bars">'
			+ ['dist', 'side', 'turn', 'nod'].map(b => `<span>${{ dist: 'in and back', side: 'left and right', turn: 'turn', nod: 'nod' }[b]}</span><div class="bar" data-bar="${b}"><i></i></div>`).join('') + '</div></div>';
		document.body.appendChild(el);
		const q = s => el.querySelector(s), msg = q('.msg'), top = q('.top'), dot = q('.dot'), move = q('.move'), prompt = q('.prompt');
		let ses = null, gaze = null, raf = 0, timer = 0, stage = 'intro', lastPhase = '';
		const finish = (ok, result = null) => { cancelAnimationFrame(raf); clearTimeout(timer); c.hook(null); el.remove(); c.keys?.(null); removeEventListener('keydown', onKey, true); removeEventListener('resize', onResize); done({ ok, gaze: ok ? gaze : null, result }); };
		const intro = (failed = '') => {
			stage = 'intro'; ses = null; c.hook(null); dot.hidden = true; move.hidden = true; top.hidden = true; msg.hidden = false; el.dataset.phase = 'intro';
			const note = failed || (c.note ? `<p class="small">${esc(c.note)}</p>` : '');
			msg.innerHTML = c.stored
				? `<b>Calibrate eye tracking</b>${c.topUp ? 'Eye tracking is unsure in this posture. ' : ''}A top-up takes 10 seconds: keep looking at one dot while you move your head a little, then look at three dots. It adds to what is stored.${note}<br><button class="primary" id="calib-go">Top up</button> <button class="ghost" id="calib-full">Full, 45 s</button> <button class="ghost" id="calib-over">Start over</button> <button class="ghost" id="calib-no">Cancel</button>`
				: `<b>Calibrate eye tracking</b>Three steps, about 45 seconds. Sit as you do when reading.<ol><li>Look at each of nine dots until it moves on.</li><li>Keep looking at one dot and move your head as asked. This is what lets you lean and turn afterwards.</li><li>Four more dots measure the result.</li></ol>${note}<button class="primary" id="calib-go">${failed ? 'Try again' : 'Start'}</button> <button class="ghost" id="calib-no">${failed ? 'Close' : 'Cancel'}</button>`;
		};
		const begin = mode => {
			gaze = mode === 'over' ? c.fresh() : c.gaze();
			const g = c.geo();
			ses = new CalSession(gaze, { mode: mode === 'topup' ? 'topup' : 'full', aspect: c.aspect(), place: (fx, fy) => toScreen(g, fx * innerWidth, fy * innerHeight) });
			stage = 'run'; msg.hidden = true; lastPhase = '';
			c.hook(rec => { ses.frame(rec); ses.tick(Math.max(ses.t, rec.t)); });
			ses.begin(performance.now());
			cancelAnimationFrame(raf); raf = requestAnimationFrame(draw);
		};
		const draw = () => {
			if (stage !== 'run') return;
			raf = requestAnimationFrame(draw);
			ses.tick(Math.max(ses.t, performance.now()));
			const v = ses.view;
			el.dataset.phase = v.phase;
			if (v.phase === 'failed') return intro(`<p><b>That did not work.</b> ${ses.result.why === 'eyes' ? 'Your eyes were not visible for most dots. Check the light on your face and that the camera sees you.' : 'The measurements did not fit together.'}</p>`);
			if (v.phase === 'done') {
				stage = 'done'; dot.hidden = true; move.hidden = true; top.hidden = true; msg.hidden = false;
				msg.innerHTML = resultText(ses.result, c.geo().k, innerHeight);
				timer = setTimeout(() => finish(true, ses.result), 15e3);
				return;
			}
			if (v.dot) { dot.hidden = false; dot.style.left = v.dot.fx * innerWidth + 'px'; dot.style.top = v.dot.fy * innerHeight + 'px'; dot.dataset.k = v.dot.k; dot.classList.toggle('sampling', !!v.dot.sampling || v.phase === 'move'); } else dot.hidden = true;
			if (v.phase !== lastPhase) {
				lastPhase = v.phase;
				top.hidden = !(v.phase === 'pause' || v.phase === 'move');
				if (!top.hidden) top.innerHTML = ses.o.mode === 'topup' ? 'Keep looking at the dot and move your head a little in every direction.' : 'Now keep looking at the dot and move your head as asked. <button class="ghost" id="calib-skip">Skip</button>';
				move.hidden = v.phase !== 'move';
			}
			if (v.phase === 'move') {
				const text = v.prompt ? PROMPT[v.prompt] : ''; if (prompt.textContent !== text) prompt.textContent = text;
				prompt.dataset.move = v.prompt || '';
				for (const b of move.querySelectorAll('.bar')) b.firstChild.style.width = Math.round(100 * v.bars[b.dataset.bar]) + '%';
			}
		};
		const act = id => {
			if (id === 'calib-no') finish(false);
			else if (id === 'calib-ok') finish(true, ses.result);
			else if (id === 'calib-skip') ses?.skip();
			else if (stage === 'intro' && id === 'calib-go') begin(c.stored ? 'topup' : 'full');
			else if (stage === 'intro' && id === 'calib-full') begin('full');
			else if (stage === 'intro' && id === 'calib-over') begin('over');
		};
		const onKey = e => {
			const go = e.key === 'Enter' || e.key === ' ';
			if (e.key === 'Escape') finish(false);
			else if (go && stage === 'intro') act('calib-go');
			else if (go && stage === 'done') act('calib-ok');
			else if (e.key.toLowerCase() === 's' && stage === 'run') act('calib-skip');
			else if (!go) return;
			e.preventDefault(); e.stopPropagation();
		};
		// The dots are placed in the window as it is now: a window that changes size mid-way would put them elsewhere on the screen.
		const onResize = () => { if (stage === 'run') intro('<p><b>The window changed size.</b> Calibration was stopped; nothing was changed.</p>'); };
		addEventListener('keydown', onKey, true); addEventListener('resize', onResize); c.keys?.(onKey);
		el.addEventListener('click', e => { if (e.target.id) act(e.target.id); });
		intro();
		cancel = () => finish(false);
	});
	p.cancel = () => cancel();
	return p;
}
