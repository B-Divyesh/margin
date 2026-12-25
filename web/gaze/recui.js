/**
 * gaze/recui.js - "Record a test" in Settings: the guided recording of the reader's own eyes.
 *
 *   Settings ▸ Record a test ──▶ camera (started here if Eyes is off) ──▶ steps of rec.js plan()
 *        every kept frame ──▶ one line (rec.js encFrame) ──▶ gzip in the page ──▶ POST /api/gaze/rec/<id>/data
 *        optional video ────▶ MediaRecorder ─────────────────────────────────▶ POST /api/gaze/rec/<id>/video
 *
 * The file stays on this computer (src/gazerec.rs). scripts/gaze-eval.mjs reads it. While a test is
 * recorded the estimator is off: frames go to the recorder, and three blinks do not pause anything.
 */
import { plan, at, total, header, encFrame, RATE, READ_TEXT, TYPE_TEXT } from './rec.js';
import { toScreen } from './geometry.js';

const CSS = '#gaze-rec{position:fixed;inset:0;background:var(--canvas);z-index:41;font:var(--t-input)}' +
	'#gaze-rec .say{position:absolute;left:50%;top:22%;transform:translateX(-50%);max-width:48ch;text-align:center}#gaze-rec .say b{display:block;font:var(--t-lead);margin-bottom:var(--s-2)}' +
	'#gaze-rec .say.low{top:auto;bottom:30%}#gaze-rec .say.top{top:var(--s-2);font:var(--t-ui)}#gaze-rec .say.top b{display:inline;font:var(--t-strong);margin:0 var(--s-2) 0 0}' +
	'#gaze-rec .dot{position:absolute;width:var(--h-sm);height:var(--h-sm);margin:calc(var(--h-sm) / -2) 0 0 calc(var(--h-sm) / -2);border-radius:50%;background:var(--accent);transition:left .35s cubic-bezier(.4,0,.2,1),top .35s cubic-bezier(.4,0,.2,1)}' +
	'#gaze-rec .dot::after{content:"";position:absolute;inset:var(--s-2);border-radius:50%;background:var(--canvas)}#gaze-rec .dot.cue{box-shadow:0 0 0 var(--s-3) color-mix(in srgb,var(--accent) 35%,transparent)}' +
	'#gaze-rec .bar{position:absolute;left:var(--s-4);bottom:var(--s-4);font:var(--t-ui);opacity:.7}#gaze-rec .quit{position:absolute;right:var(--s-4);bottom:var(--s-3)}' +
	'#gaze-rec .text{position:absolute;left:50%;top:var(--s-16);transform:translateX(-50%);width:min(var(--measure-wide),calc(100% - var(--s-12)));font:var(--t-body)}#gaze-rec .text p{margin:0 0 var(--s-4)}' +
	'#gaze-rec .text span{cursor:pointer;border-radius:var(--r-sm)}#gaze-rec .text.ask span:hover{background:color-mix(in srgb,var(--accent) 25%,transparent)}' +
	'#gaze-rec .prompt{position:absolute;left:50%;bottom:var(--s-12);transform:translateX(-50%);padding:var(--s-2) var(--s-4);border-radius:var(--r-md);background:var(--accent);color:var(--on-accent);font-weight:600}' +
	'#gaze-rec .type{position:absolute;left:50%;top:93%;transform:translate(-50%,-50%);width:min(var(--w-figure),calc(100% - var(--s-8)))}#gaze-rec .type input{width:100%;font:inherit;padding:var(--s-2) var(--s-3)}' +
	'#gaze-rec .done{position:absolute;inset:0;display:grid;place-items:center}#gaze-rec .done div{max-width:60ch;text-align:center}#gaze-rec code{display:block;margin:var(--s-3) 0;padding:var(--s-2) var(--s-3);border:var(--l-hair) solid var(--rule);border-radius:var(--r-md);user-select:all}' +
	'#set-rec{margin-top:var(--s-3)}#set-rec label{display:flex;gap:var(--s-2);align-items:center;margin:var(--s-2) 0}#rec-list{list-style:none;padding:0;margin:var(--s-2) 0}#rec-list li{display:flex;justify-content:space-between;gap:var(--s-3);align-items:center;padding:var(--s-0_5) 0}';
const mb = n => (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + ' MB';
const gzip = async text => new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());

/**
 * attachRecorder() - add the recorder to the Settings dialog.
 * @app: the application (app.eyes must exist).  @G: the gaze module's state.
 * Return: {record(o), list()}. record() resolves with {id, frames, bytes} or null when cancelled or failed.
 */
export function attachRecorder(app, G) {
	const $ = id => document.getElementById(id);
	const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
	const box = document.createElement('div'); box.id = 'set-rec';
	box.innerHTML = '<button id="rec-start" class="chip" type="button">Record a test…</button>' +
		'<label><input type="checkbox" id="rec-video"> Also keep the video (stays on this computer)</label>' +
		'<p class="muted" id="rec-note">Three minutes: dots in three postures, reading, a stare, typing, blinks. The file holds face landmarks, not pictures, and stays on this computer; <code style="display:inline;border:0;padding:0;margin:0">node scripts/gaze-eval.mjs</code> measures the eye tracking on it. With the video kept, the face model can be run again later at other camera sizes.</p><ul id="rec-list"></ul>';
	$('set-eyes').appendChild(box);

	/** list() - show the recordings kept, each with its size and a Delete button. */
	async function list() {
		let j; try { j = await app.getJson('/api/gaze/rec'); } catch { return null; }
		// An unchanged list is left alone: rebuilding it under the pointer loses a click that is half made.
		const ul = $('rec-list'), sig = JSON.stringify(j); if (ul.dataset.sig === sig) return j; ul.dataset.sig = sig; ul.textContent = '';
		for (const r of j.recs) {
			const li = document.createElement('li'), b = document.createElement('button');
			li.textContent = `${new Date(r.time).toLocaleString()} · ${mb(r.bytes)}${r.video ? ` + video ${mb(r.video)}` : ''}`; li.dataset.id = r.id;
			b.type = 'button'; b.className = 'ghost'; b.textContent = 'Delete';
			b.addEventListener('click', async () => { await app.api(`/api/gaze/rec/${r.id}`, { method: 'DELETE' }); list(); });
			li.appendChild(b); ul.appendChild(li);
		}
		if (j.recs.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = `In ${j.dir}`; ul.appendChild(li); }
		return j;
	}
	$('settings').addEventListener('click', list);
	const api = { record, list, scale: 1 };                             // scale: tests run the protocol faster
	$('rec-start').addEventListener('click', () => { $('settings-dlg').close(); record({ video: $('rec-video').checked, scale: api.scale }); });

	let busy = false;
	/**
	 * record() - run the protocol and store the recording.
	 * @o.video: also keep the camera's video.  @o.scale: multiply every duration (tests).
	 */
	async function record(o = {}) {
		if (busy || G.calibrating) return null;
		busy = true;
		const own = G.state === 'off';                                     // Eyes was off: start the camera for the test and release it afterwards
		try {
			if (own) await app.eyes.start({ bare: true });
			if (G.state === 'off' || !G.source) return null;
			try { await G.source.detail?.(true); } catch { /* a source without the matrix: recorded as null */ }
			const g = await app.eyes.refreshGeo();
			const { id } = await app.postJson('/api/gaze/rec', { video: !!o.video });
			return await run(id, g, o);
		} catch (e) { app.toast(`The test could not be recorded: ${e?.message || e}`, 7000); return null; }
		finally {
			try { await G.source?.detail?.(false); } catch { /* the camera is gone */ }
			if (own && G.state !== 'off') app.eyes.stop();
			busy = false;
		}
	}

	function run(id, geo, o) {
		return new Promise(resolve => {
			const steps = plan({ scale: o.scale }), all = total(steps), t0 = performance.now(), src = G.source;
			const el = document.createElement('div'); el.id = 'gaze-rec'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', 'Eye tracking test');
			el.innerHTML = '<div class="say"></div><div class="dot" hidden></div><div class="text" hidden></div><div class="prompt" hidden>Click the word you are reading now</div><div class="type" hidden><div class="muted"></div><input type="text" autocomplete="off" spellcheck="false" aria-label="Type the sentence"></div><div class="bar"></div><button class="ghost quit" type="button">Cancel (Esc)</button>';
			document.body.appendChild(el);
			const q = s => el.querySelector(s), say = q('.say'), dot = q('.dot'), text = q('.text'), prompt = q('.prompt'), type = q('.type');
			for (const para of READ_TEXT) { const p = document.createElement('p'); for (const w of para.split(' ')) { const s = document.createElement('span'); s.textContent = w; p.append(s, ' '); } text.appendChild(p); }
			q('.type .muted').textContent = TYPE_TEXT;

			// ---- the file: lines are gathered and sent compressed, a few seconds at a time, one request after another
			let lines = [], frames = 0, bytes = 0, sending = Promise.resolve(), failed = null, lastKept = -1e9, cur = -1, target = null, tgAt = 0, raf = 0, over = false, mr = null;
			const post = (kind, body) => { sending = sending.then(async () => { if (failed) return; const r = await app.api(`/api/gaze/rec/${id}/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body }); if (!r.ok) failed = (await r.json().catch(() => ({}))).error || `HTTP ${r.status}`; else if (kind === 'data') bytes += body.length; }).catch(e => { failed = String(e?.message || e); }); };
			const flush = () => { if (!lines.length) return; const chunk = lines.join('\n') + '\n'; lines = []; sending = sending.then(async () => post('data', await gzip(chunk))); };
			const put = o2 => lines.push(JSON.stringify(o2));
			const now = () => performance.now() - t0;
			const ev = (type, more = {}) => put({ k: 'ev', t: Math.round(now()), type, ...more });
			const scr = (x, y) => { const p = toScreen(G.geo || geo, x, y); return { x: p.x, y: p.y }; };
			const winOf = g => ({ ox: g.ox, oy: g.oy, k: g.k, w: innerWidth, h: innerHeight, source: g.source });
			put(header({ t0: Date.now(), sim: !!src.sim, screen: { w: geo.sw, h: geo.sh, pxCm: geo.pxCm, cam: geo.cam }, win: winOf(geo), k: geo.k, cam: { w: src.size?.[0] || null, h: src.size?.[1] || null, fps: src.fps || null, capture: src.capture || null, delegate: src.delegate || null }, steps, note: navigator.userAgent.replace(/\s*\(.*?\)/, '') }));
			if (o.video && src.stream && window.MediaRecorder) { try { mr = new MediaRecorder(src.stream, { mimeType: 'video/webm' }); mr.ondataavailable = async e => { if (e.data.size) post('video', new Uint8Array(await e.data.arrayBuffer())); }; mr.start(2000); ev('video', { mime: mr.mimeType }); } catch { mr = null; } }

			// ---- frames
			const onFrame = rec => {
				const t = now(), s = at(steps, t); if (s.done) return;
				if (t - lastKept < 1000 / (s.step.fast ? RATE.fast : RATE.slow) - 8) return;
				lastKept = t; frames++;
				put(encFrame(rec, t, s.i, target, t - tgAt));
				if (lines.length >= 60) flush();
			};
			// ---- what the reader sees
			const show = s => {
				const k = s.step.kind;
				say.className = 'say' + (k === 'read' ? ' top' : k === 'type' ? ' low' : s.dot && s.dot.fy < 0.3 ? ' low' : '');
				say.innerHTML = ''; const b = document.createElement('b'); b.textContent = `Step ${s.i + 1} of ${steps.length}`; say.append(b, s.step.say);
				text.hidden = k !== 'read'; type.hidden = k !== 'type'; prompt.hidden = true; text.classList.remove('ask');
				if (k === 'type') q('.type input').focus();
				ev('step', { i: s.i, name: s.step.name });
			};
			let dotN = -1, cues = 0, prompts = 0;
			const frame = () => {
				if (over) return;
				raf = requestAnimationFrame(frame);
				const t = now(), s = at(steps, t);
				if (s.done || failed) return finish(!failed);
				if (s.i !== cur) { cur = s.i; dotN = -1; cues = 0; prompts = 0; show(s); }
				const k = s.step.kind;
				if (s.dot && k !== 'type') {
					if (s.dot.n !== dotN) { dotN = s.dot.n; const x = s.dot.fx * innerWidth, y = s.dot.fy * innerHeight; dot.hidden = false; dot.style.left = x + 'px'; dot.style.top = y + 'px'; target = scr(x, y); tgAt = t; say.classList.toggle('low', s.dot.fy < 0.3); }
				} else { dot.hidden = true; dotN = -1; if (k === 'type') { if (!target || dotN === -1) { const r = q('.type input').getBoundingClientRect(); const p = scr(r.left + r.width / 2, r.top + r.height / 2); if (!target || target.y !== p.y) { target = p; tgAt = t; } } } else target = null; }
				if (cues < s.step.cues.length && s.tIn >= s.step.cues[cues]) { cues++; ev('cue', { n: cues }); dot.classList.add('cue'); setTimeout(() => dot.classList.remove('cue'), 900); }
				if (prompts < s.step.prompts.length && s.tIn >= s.step.prompts[prompts]) { prompts++; prompt.hidden = false; text.classList.add('ask'); ev('prompt', { n: prompts }); }
				q('.bar').textContent = `${Math.max(0, Math.ceil((all - t) / 1000))} s left · ${frames} frames · ${mb(bytes)}`;
			};
			text.addEventListener('click', e => {
				const w = e.target.closest('span'), r = w?.getBoundingClientRect(), c = scr(e.clientX, e.clientY);
				ev('click', { x: +c.x.toFixed(1), y: +c.y.toFixed(1), word: r ? [+scr(r.left + r.width / 2, 0).x.toFixed(1), +scr(0, r.top + r.height / 2).y.toFixed(1)] : null, asked: !prompt.hidden });
				prompt.hidden = true; text.classList.remove('ask');
			});
			q('.type input').addEventListener('keydown', e => { if (e.key !== 'Escape') ev('key', { n: e.target.value.length }); });
			const onResize = async () => { const g = await app.eyes.refreshGeo(); ev('geo', { win: winOf(g) }); dotN = -1; };
			const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); } };
			addEventListener('resize', onResize); addEventListener('keydown', onKey, true); app.screen = onKey;
			q('.quit').addEventListener('click', () => finish(false));

			async function finish(ok) {
				if (over) return; over = true;
				cancelAnimationFrame(raf); removeEventListener('resize', onResize); removeEventListener('keydown', onKey, true); app.screen = null;
				if (G.calibrating?.onFrame === onFrame) G.calibrating = null;
				if (mr && mr.state !== 'inactive') { await new Promise(r => { mr.onstop = r; mr.stop(); }); await new Promise(r => setTimeout(r, 50)); }
				let out = null;
				if (ok) {
					put({ k: 'end', t: Math.round(now()), frames }); flush(); await sending; await sending;
					if (!failed) { const r = await app.api(`/api/gaze/rec/${id}/done`, { method: 'POST' }); if (r.ok) out = { id, frames, bytes }; else failed = (await r.json().catch(() => ({}))).error || `HTTP ${r.status}`; }
				}
				if (!out) { await sending.catch(() => {}); await app.api(`/api/gaze/rec/${id}`, { method: 'DELETE' }).catch(() => {}); }
				const j = await list();
				el.innerHTML = '<div class="done"><div></div></div>'; const d = q('.done div'), h = document.createElement('b'), p = document.createElement('p'), btn = document.createElement('button');
				h.textContent = out ? 'Recorded.' : failed ? 'The test was not stored.' : 'Cancelled. Nothing was kept.';
				if (out) { p.textContent = `${frames} frames, ${mb(bytes)}, kept as ${j?.dir || '<data directory>/gaze'}/${id}.jsonl.gz. To measure the eye tracking on it, run this in the Margin source directory:`; const c = document.createElement('code'); c.textContent = 'node scripts/gaze-eval.mjs'; d.append(h, p, c); }
				else { p.textContent = failed || ''; d.append(h, p); }
				btn.type = 'button'; btn.textContent = 'Close'; btn.className = 'close'; d.appendChild(btn);
				const close = () => { el.remove(); resolve(out); };
				btn.addEventListener('click', close); btn.focus();
				if (!out && !failed) close();
			}
			G.calibrating = { cancel: () => finish(false), onFrame };
			frame();
		});
	}
	return api;
}
