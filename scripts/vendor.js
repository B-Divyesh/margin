#!/usr/bin/env node
/**
 * vendor.js - refresh web/vendor/ from node_modules. Development only.
 *
 * The small browser libraries are committed, so `cargo build` needs nothing else. This script
 * updates them after a dependency bump, and installs the eye-tracking files, which are too
 * large to commit (17 MB) and are loaded from disk only when eye tracking is turned on.
 *
 *   web/vendor/purify.min.js           DOMPurify: sanitises everything Claude writes
 *   web/vendor/xterm.mjs, xterm.css    terminal (loaded when the terminal pane first opens)
 *   web/vendor/mediapipe/              face landmarks: JS, WebAssembly, model (not committed)
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const nm = (...p) => path.join(root, 'node_modules', ...p);
const out = (...p) => path.join(root, 'web', 'vendor', ...p);
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const kb = f => (fs.statSync(f).size / 1024).toFixed(0).padStart(6) + ' kB';

function copy(from, to) {
	fs.mkdirSync(path.dirname(to), { recursive: true });
	fs.copyFileSync(from, to);
	console.log(kb(to), ' ', path.relative(root, to));
}

copy(nm('dompurify/dist/purify.min.js'), out('purify.min.js'));
copy(nm('dompurify/LICENSE'), out('licenses/dompurify.txt'));
copy(nm('@xterm/xterm/lib/xterm.mjs'), out('xterm.mjs'));
copy(nm('@xterm/xterm/css/xterm.css'), out('xterm.css'));
copy(nm('@xterm/addon-fit/lib/addon-fit.mjs'), out('xterm-fit.mjs'));
copy(nm('@xterm/xterm/LICENSE'), out('licenses/xterm.txt'));
copy(nm('@mediapipe/tasks-vision/vision_bundle.mjs'), out('mediapipe/vision_bundle.mjs'));
copy(nm('@mediapipe/tasks-vision/LICENSE'), out('mediapipe/LICENSE'));
for (const f of ['vision_wasm_internal.js', 'vision_wasm_internal.wasm']) copy(nm('@mediapipe/tasks-vision/wasm', f), out('mediapipe/wasm', f));

const model = out('mediapipe/face_landmarker.task');
if (fs.existsSync(model) && fs.statSync(model).size > 1e6) console.log(kb(model), ' ', 'web/vendor/mediapipe/face_landmarker.task (present)');
else {
	try {
		const r = await fetch(MODEL_URL);
		if (!r.ok) throw new Error('HTTP ' + r.status);
		fs.writeFileSync(model, Buffer.from(await r.arrayBuffer()));
		console.log(kb(model), ' ', 'web/vendor/mediapipe/face_landmarker.task (downloaded)');
	} catch (err) {
		console.warn(`could not download the face-landmark model (${err.message}). Eye tracking stays disabled until this script succeeds.`);
	}
}
