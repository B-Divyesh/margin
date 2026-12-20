/**
 * voice.test.js - speech: talking only when audio is on, push-to-talk with the Space key.
 *
 * The speech service is a local mock. The microphone is a WAV file the browser plays as its
 * capture device. Key presses are real: Space is held down, time passes, Space is released.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, startBrowser, startMistral, Reader, FIXTURES, sleep } from './harness.js';
import { toneMp3, speechWav } from './fixtures.js';

const KEY = 'test-key-0123456789abcdef';
let server, browser, mistral, r;
const P = 'main p[data-mg]';
const speechCalls = () => mistral.calls.filter(c => c.path === '/v1/audio/speech');
const sttCalls = () => mistral.calls.filter(c => c.path === '/v1/audio/transcriptions');

before(async () => {
	mistral = await startMistral({ audio: fs.readFileSync(toneMp3()), heard: 'I am lost here, say it another way' });
	server = await startServer({ env: { MARGIN_MISTRAL_URL: mistral.url, MISTRAL_API_KEY: KEY } });
	browser = await startBrowser({ audio: speechWav() });
	r = await Reader.open(browser, server, path.join(FIXTURES, 'sample.html'));
	await r.ev(() => window.__margin.statusReady);
});
after(async () => { await browser?.close(); await server?.stop(); await mistral?.stop(); });

test('audio is off by default: an answer is written and nothing is spoken', async () => {
	assert.equal(await r.ev(() => document.getElementById('audio').getAttribute('aria-pressed')), 'false');
	await r.click(P, 2);
	await r.ask('why is there a bias');
	assert.equal((await r.edits()).length, 1);
	await sleep(300);
	assert.equal(mistral.calls.length, 0, 'no request reached the speech service');
});

test('with audio on, what Claude wrote is read aloud, first sentence first', async () => {
	await r.page.click('#audio');
	assert.equal(await r.ev(() => document.getElementById('audio').getAttribute('aria-pressed')), 'true');
	await r.click(P, 5);
	await r.ask('why is that');
	await r.page.waitForFunction(() => window.__margin.voice.stats.spoken >= 2 && !window.__margin.voice.playing, { timeout: 10e3 });
	const said = speechCalls().map(c => c.body.input);
	assert.deepEqual(said, ['Mock answer to why is that.', 'The sum adds one term per input: w 1 x 1 + w 2 x 2.'], 'the note is spoken in two pieces, in order');
	assert.equal(speechCalls()[0].body.voice_id, 'voice-2', 'the configured voice (Paul - Neutral) was resolved');
	assert.equal(speechCalls()[0].body.model, 'voxtral-mini-tts-2603');
	assert.ok(mistral.calls.every(c => c.auth === 'Bearer ' + KEY));
	const first = await r.ev(() => window.__margin.voice.stats.firstAudioMs.at(-1));
	assert.ok(first < 1500, `first audio after ${first} ms`);
	// the key stays on the server
	const status = await (await server.api('/api/status')).text();
	assert.ok(!status.includes(KEY));
	assert.equal(await r.ev(k => document.documentElement.outerHTML.includes(k) || JSON.stringify(localStorage).includes(k), KEY), false);
});

test('the same sentence is not synthesised twice (disk cache)', async () => {
	const n = speechCalls().length;
	await r.click(P, 5);
	await r.ask('why is that');
	await r.page.waitForFunction(() => window.__margin.voice.stats.spoken >= 4 && !window.__margin.voice.playing, { timeout: 10e3 });
	assert.equal(speechCalls().length, n, 'both pieces came from the cache');
	assert.equal(fs.readdirSync(path.join(server.dir, 'cache/tts')).length, 2);
});

test('turning audio off stops speech at once and nothing more is requested', async () => {
	await r.click(P, 8);
	await r.ask('a different question about the layer', { wait: true });
	await r.page.waitForFunction(() => !!window.__margin.voice.playing?.audio, { timeout: 5000 });
	await r.page.click('#audio');
	assert.equal(await r.ev(() => document.getElementById('audio').getAttribute('aria-pressed')), 'false');
	assert.equal(await r.ev(() => !!window.__margin.voice.playing), false);
	const n = mistral.calls.length;
	await r.click(P, 9);
	await r.ask('one more');
	await sleep(300);
	assert.equal(mistral.calls.length, n, 'silent again');
});

test('holding Space records the microphone; releasing asks what was said about the passage under the pointer', async () => {
	const target = await r.click(P, 12);
	const turns0 = server.mockLog().filter(l => l.turn).length;
	const before = await r.turnsDone();
	await r.page.keyboard.down('Space');
	await r.page.waitForFunction(() => document.getElementById('ask-status').classList.contains('listening'), { timeout: 3000 });
	await sleep(2500);                                    // speaking
	await r.page.keyboard.up('Space');
	await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 15e3 }, before);
	const stt = sttCalls();
	assert.equal(stt.length, 1);
	assert.equal(stt[0].fields.model, 'voxtral-mini-latest'); assert.equal(stt[0].fields.language, 'en');
	assert.match(stt[0].file.type, /^audio\/(webm|ogg)$/);
	assert.ok(stt[0].file.bytes > 4000, `recording uploaded: ${stt[0].file.bytes} bytes`);
	const turn = server.mockLog().filter(l => l.turn).slice(turns0).pop().turn;
	assert.match(turn, /<question spoken="true">I am lost here, say it another way<\/question>/);
	assert.ok(turn.includes(`[${target.id}]`), 'the question is about the paragraph that was clicked');
	const note = (await r.edits()).find(e => /Mock answer to i am lost here, say it another way/.test(e.text));
	assert.equal(note?.prev, target.id, 'the answer is written right after that paragraph');
	const sttMs = await r.ev(() => window.__margin.voice.stats.sttMs);
	assert.ok(sttMs < 2000, `transcription round trip ${sttMs} ms`);
});

test('a short tap of Space scrolls one page, as in any reader', async () => {
	await r.doc(() => window.scrollTo(0, 0));
	await r.click(P, 0);
	const n = sttCalls().length;
	const y0 = await r.doc(() => window.scrollY);
	await r.page.keyboard.press('Space', { delay: 60 });
	await r.settle();
	const y1 = await r.doc(() => window.scrollY);
	assert.ok(y1 - y0 > 300, `scrolled ${y1 - y0}px`);
	assert.equal(sttCalls().length, n, 'no recording was made');
});

test('Space types a space inside the ask box; Esc cancels a recording', async () => {
	await r.page.keyboard.press('/');
	await r.page.keyboard.type('two words');
	assert.equal(await r.ev(() => document.getElementById('ask-input').value), 'two words');
	await r.ev(() => { const i = document.getElementById('ask-input'); i.value = ''; i.blur(); });
	await r.click(P, 3);
	const n = sttCalls().length, turns = await r.turnsDone();
	await r.page.keyboard.down('Space');
	await r.page.waitForFunction(() => document.getElementById('ask-status').classList.contains('listening'), { timeout: 3000 });
	await sleep(600);
	await r.page.keyboard.press('Escape');
	await r.page.keyboard.up('Space');
	await sleep(500);
	assert.equal(sttCalls().length, n, 'a cancelled recording is not uploaded');
	assert.equal(await r.turnsDone(), turns);
	assert.deepEqual(r.errors, []);
});

test('without a key, audio says why it stays off and Space only pages', async () => {
	const s2 = await startServer({ env: { MISTRAL_API_KEY: '', MARGIN_CONFIG_DIR: path.join(server.dir, 'nokey') } });
	const r2 = await Reader.open(browser, s2, path.join(FIXTURES, 'sample.html'));
	await r2.ev(() => window.__margin.statusReady);
	await r2.page.click('#audio');
	assert.equal(await r2.ev(() => document.getElementById('audio').getAttribute('aria-pressed')), 'false');
	assert.match(await r2.ev(() => document.getElementById('toast').textContent), /needs a Mistral API key/);
	// Talking is not offered where it cannot work: the ask line does not mention it, and Space is the page key and nothing else.
	assert.equal(await r2.ev(() => document.getElementById('ask-input').placeholder), 'Ask about the marked passage…  / to type');
	await r2.click(P, 1);
	const y0 = await r2.doc(() => window.scrollY);
	await r2.page.keyboard.down('Space'); await sleep(500); await r2.page.keyboard.up('Space');
	await r2.settle();
	assert.ok(await r2.doc(() => window.scrollY) - y0 > 300, 'a held Space pages');
	assert.equal(await r2.ev(() => document.getElementById('ask-status').textContent), '', 'and nothing is said about a key the reader did not ask to use');
	await r2.page.close(); await s2.stop();
});
