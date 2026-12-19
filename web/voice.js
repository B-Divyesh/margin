/**
 * voice.js (client) - speaking and listening.
 *
 * Speaking happens only while audio is on: each finished note is read aloud, in order.
 * Listening is push-to-talk: hold Space, speak, release. A short tap of Space still scrolls.
 */
const HOLD_MS = 230;          // Space held longer than this is talking, shorter is a page scroll

export class Voice {
	/** @api: function(path, init) -> Promise<Response> with the session cookie. @ui: {status(text, cls), toast(text)} */
	constructor(api, ui) {
		this.api = api; this.ui = ui;
		this.audioOn = false; this.queue = []; this.playing = null; this.gen = 0;
		this.available = false;
	}

	setAudio(on) {
		this.audioOn = !!on;
		if (!on) this.stopSpeaking();
	}

	/**
	 * speak() - read text aloud if audio is on.
	 * @payload: {text} or {html}.
	 *
	 * Return: Promise that resolves when this utterance has finished or was cancelled, or null
	 * when audio is off.
	 */
	speak(payload) {
		if (!this.audioOn || !this.available) return null;
		return new Promise(resolve => { this.queue.push({ payload, resolve, gen: this.gen }); this.#pump(); });
	}

	async #pump() {
		if (this.playing) return;
		const item = this.queue.shift(); if (!item) return;
		this.playing = item;
		try {
			const r = await this.api('/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(item.payload) });
			if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'speech failed');
			const url = URL.createObjectURL(await r.blob());
			if (item.gen === this.gen && this.audioOn) {
				await new Promise(done => {
					const a = new Audio(url); item.audio = a;
					a.onended = a.onerror = done; item.done = done;
					a.play().catch(done);
				});
			}
			URL.revokeObjectURL(url);
		} catch (err) { this.ui.toast?.(String(err.message || err)); }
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
	 * @o: {isTyping(event) -> bool, onTap() (short press), onText(text) (transcribed speech),
	 *      onStart(), onEnd()}
	 *
	 * Return: {keydown(event), keyup(event)} to attach to every document that can have focus.
	 */
	bindTalkKey(o) {
		let downAt = 0, timer = 0, rec = null, chunks = [], stream = null, recording = false, cancelled = false;
		const begin = async () => {
			if (!this.available) { this.ui.status?.('Talking needs a Mistral key (see README). Type your question instead.', 'bad'); return; }
			try {
				stream = stream || await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
			} catch { this.ui.status?.('Microphone is not available.', 'bad'); return; }
			if (!downAt) return;                                             // released while the permission prompt was open
			this.stopSpeaking();
			chunks = []; cancelled = false;
			const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find(m => MediaRecorder.isTypeSupported(m)) || '';
			rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : {});
			rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
			rec.onstop = async () => {
				recording = false; o.onEnd?.();
				const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
				if (cancelled || blob.size < 1200) { this.ui.status?.(cancelled ? '' : 'Too short. Hold Space while you speak.', cancelled ? '' : 'bad'); return; }
				this.ui.status?.('transcribing …');
				try {
					const r = await this.api('/api/stt', { method: 'POST', headers: { 'Content-Type': (rec.mimeType || 'audio/webm').split(';')[0] }, body: blob });
					const j = await r.json();
					if (!r.ok) throw new Error(j.error || 'transcription failed');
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
				if (e.code !== 'Space' || o.isTyping(e)) return false;
				e.preventDefault();
				if (e.repeat || downAt) return true;
				downAt = performance.now();
				timer = setTimeout(begin, HOLD_MS);
				return true;
			},
			keyup: e => {
				if (e.code !== 'Space' || !downAt) return false;
				e.preventDefault();
				const held = performance.now() - downAt; downAt = 0; clearTimeout(timer);
				if (recording) end(); else if (held < HOLD_MS) o.onTap?.();
				return true;
			},
			release: () => { stream?.getTracks().forEach(t => t.stop()); stream = null; },
			get recording() { return recording; },
		};
	}
}
