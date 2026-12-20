#!/usr/bin/env node
/**
 * gaze-step.mjs - measure whether MediaPipe smooths the landmarks itself, and that the way
 * Margin calls it (web/gaze/index.js: timestamps STAMP_MS apart) switches that off.
 *
 *   MARGIN_BIN=target/debug/margin node scripts/gaze-step.mjs [portrait.jpg]
 *
 * Needs a front-facing portrait (default test/.cache/portrait.jpg, not in the repository) and the
 * vendored model (npm run vendor). Runs a headless browser; no camera, no window.
 */
import path from 'node:path';
import fs from 'node:fs';
import { startServer, startBrowser, Reader, FIXTURES, ROOT } from '../test/e2e/harness.js';
import { stepResponse } from '../test/lib/stepresponse.js';

const portrait = process.argv[2] || path.join(ROOT, 'test/.cache/portrait.jpg');
if (!fs.existsSync(portrait)) { console.error(`No portrait at ${path.relative(process.cwd(), portrait)}. Put any front-facing photograph of a face there.`); process.exit(2); }
const server = await startServer(), browser = await startBrowser();
try {
	const r = await Reader.open(browser, server, path.join(FIXTURES, 'sample.html'));
	await r.ev(() => window.__margin.statusReady);
	const pc = v => (100 * v).toFixed(0).padStart(4) + ' %';
	console.log('Measured in a headless browser on a still portrait, 640x480 frames, face 160 px wide (no camera).');
	console.log('Share of an iris jump that shows in the frames after it; mean of 6 jumps.\n');
	for (const [axis, jump] of [['h', 0.05], ['v', 0.05], ['h', 0.15], ['v', 0.15]]) {
		const s = await stepResponse(r.page, portrait, { axis, jump });
		console.log(`${axis === 'h' ? 'sideways' : 'up/down'} jump of ${jump} iris diameters (${(jump * s.irisPx).toFixed(2)} px, about ${jump === 0.05 ? 1 : 3} degree${jump === 0.05 ? '' : 's'})   1st frame (spread)   2nd     3rd    scatter at rest / jump`);
		for (const q of s.rows) console.log(`  ${q.name.padEnd(48)} ${pc(q.first)} (±${(100 * q.sd).toFixed(0).padStart(2)})        ${pc(q.second)}  ${pc(q.third)}    ${q.noise.toFixed(2)}`);
	}
} finally { await browser.close(); await server.stop(); }
