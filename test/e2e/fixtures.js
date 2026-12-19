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

/**
 * faceVideo() - a video of a still face for the fake camera, or null when no source image is present.
 * The image is test/.cache/portrait.jpg (any front-facing portrait; not committed).
 */
export function faceVideo() {
	const img = path.join(CACHE, 'portrait.jpg'), f = path.join(CACHE, 'face.y4m');
	if (!fs.existsSync(img)) return null;
	if (!fs.existsSync(f)) run('ffmpeg', ['-y', '-loglevel', 'error', '-loop', '1', '-i', img, '-t', '2', '-r', '30', '-vf', 'scale=640:480:force_original_aspect_ratio=increase,crop=640:480', '-pix_fmt', 'yuv420p', f]);
	return f;
}

/** simEyeSource() - source text of the synthetic face, to be evaluated inside the page. */
export function simEyeSource() { return fs.readFileSync(path.join(ROOT, 'test/lib/simeye.js'), 'utf8').replace('export function makeSimEye', 'function makeSimEye'); }
