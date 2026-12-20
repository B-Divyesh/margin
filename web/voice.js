/**
 * voice.js (client) - speaking and listening.
 *
 * Speaking happens only while audio is on: each finished note is read aloud, in order. A note
 * is spoken in pieces (first one sentence, then groups of sentences): the first piece starts
 * as soon as it is synthesised and the next is fetched while it plays.
 *
 * Listening is push-to-talk: hold Space, speak, release. A short tap of Space still scrolls.
 */
const HOLD_MS = 230;          // Space held longer than this is talking, shorter is a page scroll

export class Voice {
	/** @api: function(path, init) -> Promise<Response> with the session cookie. @ui: {status(text, cls), toast(text)} */
	constructor(api, ui) {
		this.api = api; this.ui = ui;
		this.audioOn = false; this.queue = []; this.playing = null; this.gen = 0;
		this.available = false;
		this.stats = { spoken: 0, firstAudioMs: [] };
	}

	setAudio(on) {
		this.audioOn = !!on;
		if (on) this.warm(); else this.stopSpeaking();
	}

	/** warm() - open the connection to the speech service before it is needed. */
	warm() { if (this.available) this.api('/api/voice/warm', { method: 'POST' }).catch(() => {}); }

	/**
	 * speak() - read text aloud if audio is on.
	 * @payload: {text} or {html}.
	 *
	 * Return: Promise that resolves when this utterance has finished or was cancelled, or null
	 * when audio is off.
	 */
	speak(payload) {
		if (!this.audioOn || !this.available) return null;
		return new Promise(resolve => { this.queue.push({ payload, resolve, gen: this.gen, t0: performance.now() }); this.#pump(); });
	}

	async #json(path, body) {
		const r = await this.api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
		if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'speech failed');
		return r;
	}
	async #audio(text) { return URL.createObjectURL(await (await this.#json('/api/tts', { text })).blob()); }

	async #pump() {
		if (this.playing) return;
		const item = this.queue.shift(); if (!item) return;
		this.playing = item;
		const live = () => item.gen === this.gen && this.audioOn;
		try {
			const p = item.payload;
			const chunks = p.text && p.text.length < 200 ? [p.text] : (await (await this.#json('/api/tts/plan', p)).json()).chunks;
			let next = chunks.length ? this.#audio(chunks[0]) : null;
			for (let i = 0; i < chunks.length && live(); i++) {
				const url = await next;
				next = i + 1 < chunks.length ? this.#audio(chunks[i + 1]) : null;        // fetched while this piece plays
				next?.catch(() => {});
				if (live()) {
					await new Promise(done => {
						const a = new Audio(url); item.audio = a; item.done = done;
						a.onended = a.onerror = done;
						a.onplaying = () => { if (i === 0) this.stats.firstAudioMs.push(Math.round(performance.now() - item.t0)); };
						a.play().catch(done);
					});
					this.stats.spoken++;
				}
				URL.revokeObjectURL(url);
			}
			if (next) next.then(u => URL.revokeObjectURL(u), () => {});
		} catch (err) { if (live()) this.ui.toast?.(String(err.message || err)); }
		item.resolve(); this.playing = null;
		this.#pump();
	}

	stopSpeaking() {
		this.gen++;
		for (const q of this.queue) q.resolve();
		this.queue = [];
		const p = this.playing; if (p?.audio) { p.audio.pause(); p.done?.(); }
	}

	// ------------------------------------------------------------------------- listening

	/**
	 * bindTalkKey() - wire push-to-talk.
	 * @o: {isTyping(event) -> bool, onTap(dir) (page: 1 down, -1 up), onText(text) (transcribed
	 *      speech), onStart(), onEnd()}
	 *
	 * Space alone: a short press pages down, a held one talks. Shift+Space pages up. Without a
	 * speech key there is nothing to hold for, so Space pages at once and repeats while held.
	 * Space with Ctrl, Alt or the logo key belongs to the system and is never taken.
	 *
	 * Return: {keydown(event), keyup(event), cancel()} to attach to every document that can have focus.
	 */
	bindTalkKey(o) {
		let downAt = 0, timer = 0, rec = null, chunks = [], stream = null, recording = false, cancelled = false, starting = false;
		const begin = async () => {
			if (!this.available) return;
			starting = true;
			this.warm();
			try {
				stream = stream || await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
			} catch { starting = false; this.ui.status?.('Microphone is not available.', 'bad'); return; }
			starting = false;
			if (!downAt) return;                                             // released while the permission prompt was open
			this.stopSpeaking();
			chunks = []; cancelled = false;
			const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find(m => MediaRecorder.isTypeSupported(m)) || '';
			rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : {});
			rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
			rec.onstop = async () => {
				recording = false; o.onEnd?.();
				const type = (rec.mimeType || 'audio/webm').split(';')[0];
				const blob = new Blob(chunks, { type });
				if (cancelled) { this.ui.status?.(''); return; }
				if (blob.size < 1200) { this.ui.status?.('Too short. Hold Space while you speak.', 'bad'); return; }
				this.ui.status?.('transcribing …');
				try {
					const t0 = performance.now();
					const r = await this.api('/api/stt', { method: 'POST', headers: { 'Content-Type': type }, body: blob });
					const j = await r.json();
					if (!r.ok) throw new Error(j.error || 'transcription failed');
					this.stats.sttMs = Math.round(performance.now() - t0);
					if (j.text) o.onText(j.text); else this.ui.status?.('Heard nothing.', 'bad');
				} catch (err) { this.ui.status?.(String(err.message || err), 'bad'); }
			};
			rec.start(); recording = true;
			this.ui.status?.('listening … release Space to ask, Esc to cancel', 'listening');
			o.onStart?.();
		};
		const end = () => { if (rec && rec.state !== 'inactive') rec.stop(); };
		return {
			keydown: e => {
				if (e.code === 'Escape' && recording) { cancelled = true; end(); return true; }
				if (e.code !== 'Space' || e.ctrlKey || e.altKey || e.metaKey || o.isTyping(e)) return false;
				e.preventDefault();
				if (e.shiftKey || !this.available) { o.onTap?.(e.shiftKey ? -1 : 1); return true; }
				if (e.repeat || downAt) return true;
				downAt = performance.now();
				timer = setTimeout(begin, HOLD_MS);
				return true;
			},
			keyup: e => {
				if (e.code !== 'Space' || !downAt) return false;
				e.preventDefault();
				const held = performance.now() - downAt; downAt = 0; clearTimeout(timer);
				if (recording) end(); else if (held < HOLD_MS && !starting) o.onTap?.(1);
				return true;
			},
			/** cancel() - drop what is being recorded: the window lost the keyboard, the key's release will not arrive here. */
			cancel: () => { clearTimeout(timer); downAt = 0; if (recording) { cancelled = true; end(); } },
			release: () => { stream?.getTracks().forEach(t => t.stop()); stream = null; },
			get recording() { return recording; },
		};
	}
}
