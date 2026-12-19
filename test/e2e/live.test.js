/**
 * live.test.js - the same gestures against the real services. Opt-in.
 *
 *   MARGIN_E2E_LIVE=1                      use the signed-in `claude` command (a few small questions)
 *   MARGIN_LIVE_VOICE_ENV=/path/to/file    env file holding MISTRAL_API_KEY, to test real speech too
 *
 * The test prints the latencies it measures. Nothing here runs by default.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from './harness.js';
import { CACHE } from './fixtures.js';

const LIVE = !!process.env.MARGIN_E2E_LIVE, VOICE = process.env.MARGIN_LIVE_VOICE_ENV;
const SAMPLE = path.join(FIXTURES, 'sample.html'), P = 'main p[data-mg]';
let server, browser, r;
const lastTurn = () => r.ev(() => { const t = [...window.__margin.turns.values()].pop(); return { ok: t.result.ok, error: t.result.error, firstMs: t.result.firstMs, ms: t.result.ms, model: t.result.model, clientMs: Math.round(t.ms), made: t.made.length, text: t.result.text }; });

before(async () => {
	if (!LIVE) return;
	const dir = fs.mkdtempSync(path.join(CACHE, 'live-'));
	fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
	if (VOICE) fs.writeFileSync(path.join(dir, 'config/config.json'), JSON.stringify({ voice: { envFiles: [VOICE] } }));
	server = await startServer({ live: true, dir, env: { MISTRAL_API_KEY: '' } });
	let audio;
	if (VOICE) {                                         // the microphone will play a sentence synthesised by the same service
		audio = path.join(CACHE, 'live-question.wav');
		if (!fs.existsSync(audio)) {
			const res = await server.api('/api/tts', { method: 'POST', body: JSON.stringify({ text: 'Why is a bias added to the weighted sum?' }) });
			assert.equal(res.status, 200, 'real text to speech answered');
			const mp3 = path.join(CACHE, 'live-question.mp3');
			fs.writeFileSync(mp3, Buffer.from(await res.arrayBuffer()));
			execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', mp3, '-af', 'apad=pad_dur=1.5', '-ac', '2', '-ar', '48000', '-sample_fmt', 's16', audio]);
		}
	}
	browser = await startBrowser({ audio });
	r = await Reader.open(browser, server, SAMPLE);
	await r.ev(() => window.__margin.statusReady);
});
after(async () => { await browser?.close(); await server?.stop(); });

test('real Claude: a typed question becomes a note in the text', { skip: !LIVE }, async () => {
	const st = await r.ev(() => window.__margin.server.claude);
	assert.equal(st.loggedIn, true, 'Claude Code is signed in');
	await sleep(6000);                                   // the process started when the document opened; let it finish booting
	const target = await r.click(P, 2);
	await r.ask('Why is a bias added? Answer in two sentences.', { timeout: 120e3 });
	const t = await lastTurn();
	console.log(`  [live] warm process: first text ${t.firstMs} ms, done ${t.ms} ms, model ${t.model}`);
	assert.equal(t.ok, true, t.error || '');
	const edits = await r.edits();
	assert.ok(edits.length >= 1, 'an edit was made');
	const note = edits.find(e => /mg-note|mg-rewrite/.test(e.cls));
	assert.ok(note && note.text.length > 30, `the answer has text: ${note?.text.slice(0, 120)}`);
	assert.match(note.text, /bias/i);
	console.log(`  [live] note: ${note.text.slice(0, 160)}`);
	assert.ok(t.firstMs < 20e3, `first text within 20 s (${t.firstMs} ms)`);
	void target;
});

test('real Claude: "what does X mean" and "rewrite" produce the right kind of edit', { skip: !LIVE }, async () => {
	await r.click(P, 13);                                // "A positive gradient means ..."
	await r.ask('Rewrite this sentence in simpler words.', { timeout: 120e3 });
	let t = await lastTurn();
	console.log(`  [live] rewrite: first text ${t.firstMs} ms, done ${t.ms} ms`);
	assert.equal(t.ok, true, t.error || '');
	assert.ok((await r.doc(() => document.querySelectorAll('.mg-rewrite').length)) >= 1, `a rewrite was made; reply was: ${t.text.slice(0, 200)}`);
	await r.click(P, 20);
	await r.ask('Where in this document is the learning rate first mentioned? Point to it.', { timeout: 120e3 });
	t = await lastTurn();
	console.log(`  [live] point: first text ${t.firstMs} ms, done ${t.ms} ms; reply: ${t.text.slice(0, 200).replace(/\n/g, ' ')}`);
	assert.equal(t.ok, true, t.error || '');
	assert.deepEqual(r.errors, []);
});

test('real speech: the note is read aloud when audio is on; a spoken question is transcribed and answered', { skip: !LIVE || !VOICE }, async () => {
	assert.equal(await r.ev(() => window.__margin.voice.available), true, 'the key was found in the env file');
	await r.page.click('#audio');
	await r.click(P, 6);
	await r.ask('What is ReLU for? One sentence.', { timeout: 120e3 });
	await r.page.waitForFunction(() => window.__margin.voice.stats.spoken >= 1, { timeout: 30e3 });
	const first = await r.ev(() => window.__margin.voice.stats.firstAudioMs.at(-1));
	console.log(`  [live] speech: audio started ${first} ms after the note was finished`);
	await r.page.waitForFunction(() => !window.__margin.voice.playing, { timeout: 60e3 });
	await r.page.click('#audio');
	// push-to-talk: hold Space while the microphone plays the question
	const target = await r.click(P, 2);
	const before = await r.turnsDone();
	await r.page.keyboard.down('Space');
	await r.page.waitForFunction(() => document.getElementById('ask-status').classList.contains('listening'), { timeout: 5000 });
	await sleep(4500);
	await r.page.keyboard.up('Space');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 120e3 }, before);
	const heard = await r.ev(() => [...window.__margin.turns.values()].pop().question);
	const stt = await r.ev(() => window.__margin.voice.stats.sttMs);
	console.log(`  [live] heard: "${heard}" (transcribed in ${stt} ms)`);
	assert.match(heard.toLowerCase(), /bias|weighted|sum/);
	const t = await lastTurn();
	assert.equal(t.ok, true, t.error || '');
	void target;
});
