/**
 * fixtures.js - media files the tests feed to the browser in place of real devices.
 *
 * They are generated on first use into test/.cache/ (not committed):
 *   tone.mp3    0.6 s tone, returned by the mock speech service as "synthesised speech"
 *   speech.wav  a spoken sentence (espeak-ng), played to the browser as the microphone
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './harness.js';

export const CACHE = path.join(ROOT, 'test/.cache');
fs.mkdirSync(CACHE, { recursive: true });
const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });

export function toneMp3(seconds = 0.6) {
	const f = path.join(CACHE, `tone-${seconds}.mp3`);
	if (!fs.existsSync(f)) run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-ac', '1', '-ar', '24000', '-q:a', '9', f]);
	return f;
}

export function speechWav(text = 'I do not really get what that means. Can you explain it more simply?') {
	const f = path.join(CACHE, 'speech.wav');
	if (!fs.existsSync(f)) {
		const raw = path.join(CACHE, 'speech-raw.wav');
		run('espeak-ng', ['-s', '150', '-w', raw, text]);
		run('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-ac', '2', '-ar', '48000', '-sample_fmt', 's16', f]);     // the format Chromium's fake microphone expects
		fs.rmSync(raw);
	}
	return f;
}
