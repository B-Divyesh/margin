/**
 * live.test.js - the same gestures against the real services. Opt-in.
 *
 *   MARGIN_E2E_LIVE=1                      use the signed-in `claude` command (a few small questions)
 *   MARGIN_LIVE_MODEL=haiku                the model to ask (claude.model); Claude Code's default without it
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
	const config = { ...(VOICE ? { voice: { envFiles: [VOICE] } } : {}), ...(process.env.MARGIN_LIVE_MODEL ? { claude: { model: process.env.MARGIN_LIVE_MODEL } } : {}) };
	if (Object.keys(config).length) fs.writeFileSync(path.join(dir, 'config/config.json'), JSON.stringify(config));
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

test('real Claude: a requirements document is linked to the code of its project in one background call', { skip: !LIVE }, async () => {
	// a small project: two Python files and the requirements document that names them
	const proj = path.join(server.dir, 'shop-project');
	fs.mkdirSync(path.join(proj, '.git'), { recursive: true }); fs.mkdirSync(path.join(proj, 'shop')); fs.mkdirSync(path.join(proj, 'docs'));
	fs.writeFileSync(path.join(proj, '.git/HEAD'), 'ref: refs/heads/main\n');
	fs.writeFileSync(path.join(proj, 'shop/cart.py'), 'import math\n\n# Prices are in cents.\ndef cart_total(items):\n    """Sum of price times quantity."""\n    total = 0\n    for i in items:\n        total += i.price * i.qty\n    return total\n\ndef format_total(cents):\n    return f"{cents / 100:.2f}"\n');
	fs.writeFileSync(path.join(proj, 'shop/address.py'), 'REQUIRED = ["street", "city", "zip"]\n\ndef validate_address(a):\n    for field in REQUIRED:\n        if not a.get(field):\n            return False, field\n    return True, None\n');
	fs.writeFileSync(path.join(proj, 'Makefile'), 'test:\n\tpython -m pytest -q\n');
	fs.copyFileSync(path.join(FIXTURES, 'prd.md'), path.join(proj, 'docs/prd.md'));
	const t0 = Date.now();
	const r2 = await Reader.open(browser, server, path.join(proj, 'docs/prd.md'));
	assert.equal(await r2.ev(() => document.getElementById('ws-chip').textContent), 'spec · shop-project', 'found locally, before any call');
	await r2.page.waitForFunction(() => { const w = window.__margin.extensions.find(e => e.workspace).workspace; return w.maps === 1 || /linking failed/.test(document.querySelector('.ed-why')?.textContent || ''); }, { timeout: 240e3, polling: 500 });
	const ms = Date.now() - t0;
	const id = await r2.ev(() => window.__margin.doc.id);
	const mapFile = path.join(server.dir, 'data/docs', id, 'map.json');
	assert.ok(fs.existsSync(mapFile), 'the call succeeded: ' + await r2.ev(() => document.querySelector('.ed-why').textContent));
	const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
	const bundle = JSON.parse(fs.readFileSync(path.join(server.dir, 'data/bundles', fs.readdirSync(path.join(server.dir, 'data/bundles'))[0]), 'utf8'));
	console.log(`live map: ${ms} ms; kind ${map.kind}; ${map.links.length} links; flow "${map.flow.title}" with ${map.flow.steps.length} steps; commands ${JSON.stringify(bundle.commands.map(c => c.cmd))}`);
	for (const l of map.links) console.log(`  link ${l.block} -> ${l.file}:${l.start}-${l.end}  ${l.why}`);
	for (const s of map.flow.steps) console.log(`  step ${s.label}${s.file ? `  (${s.file}:${s.start}-${s.end})` : ''}`);
	assert.equal(map.kind, 'spec');
	assert.ok(map.links.length >= 1, 'at least one passage is linked');
	const lines = f => fs.readFileSync(path.join(proj, f), 'utf8').split('\n');
	for (const l of map.links) assert.ok(l.start >= 1 && l.end <= lines(l.file).length && l.start <= l.end, `${l.file}:${l.start}-${l.end} lies inside the file`);
	const cart = map.links.find(l => l.file === 'shop/cart.py');
	assert.ok(cart, 'something links to shop/cart.py');
	assert.ok(lines('shop/cart.py').slice(cart.start - 1, cart.end).some(x => x.includes('def cart_total')), 'and its lines hold cart_total');
	assert.ok(map.links.some(l => l.file === 'shop/address.py' && lines(l.file).slice(l.start - 1, l.end).some(x => x.includes('def validate_address'))), 'validate_address is linked too');
	assert.ok(map.flow.steps.length >= 2, 'a flow of at least two steps');
	// the reader clicks the passage: the editor shows the linked lines
	const blk = await r2.doc(() => [...document.querySelectorAll('p[data-mg]')].find(e => e.textContent.includes('The total is computed by')).dataset.mg);
	await r2.ev(id => window.__margin.view.setFocus(id, 'click'), blk);
	await r2.page.waitForFunction(() => !!document.querySelector('.ed-mark:not(.guess)'), { timeout: 5000 });          // until then: the first file the document names, as a guess
	const shown = await r2.ev(() => { const w = window.__margin.extensions.find(e => e.workspace).workspace; return { open: window.__margin.sideOpen, file: w.file, why: document.querySelector('.ed-why').textContent, guess: !!document.querySelector('.ed-mark.guess'), text: document.querySelector('.ed-text').value.split('\n').slice(w.mark.start - 1, w.mark.end).join('\n') }; });
	console.log(`  shown for the passage: ${shown.file}, ${shown.why}`);
	assert.ok(shown.open, 'the Workspace is open beside the document');
	assert.match(shown.file, /^shop\/(cart|address)\.py$/);
	assert.match(shown.text, /def (cart_total|validate_address)/, 'the marked lines hold a function the passage names');
	assert.ok(!shown.guess && !/probably/.test(shown.why), `a link is not called a guess: ${shown.why}`);
	assert.deepEqual(r2.errors, []);
	await r2.page.close();
});
