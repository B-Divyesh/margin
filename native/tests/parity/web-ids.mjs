/**
 * web-ids.mjs - block ids as Margin's web reader gives them, for the native parity check.
 *
 *     MARGIN_BIN=path/to/margin MARGIN_E2E_DISK=1 \
 *         flock browser.lock node native/tests/parity/web-ids.mjs OUTDIR FILE...
 *
 * Opens every FILE in the web reader (test/e2e/harness.js: own server, own data directories,
 * headless browser) and writes OUTDIR/<name>.jsonl: one {id, el} line per block, in page order.
 */
import fs from 'node:fs';
import path from 'node:path';
import { startServer, startBrowser, Reader } from '../../../test/e2e/harness.js';

const [out, ...files] = process.argv.slice(2);
if (!out || !files.length) { console.error('usage: web-ids.mjs OUTDIR FILE...'); process.exit(2); }
fs.mkdirSync(out, { recursive: true });
const server = await startServer();
const browser = await startBrowser({ width: 1280, height: 900 });
try {
	for (const f of files) {
		const r = await Reader.open(browser, server, path.resolve(f));
		const ids = await r.doc(() => [...document.querySelectorAll('[data-mg]')].map(el => ({ id: el.dataset.mg, el: el.localName })));
		const name = path.basename(f).replace(/\.[^.]+$/, '');
		fs.writeFileSync(path.join(out, name + '.jsonl'), ids.map(x => JSON.stringify(x)).join('\n') + '\n');
		console.log(`${name}: ${ids.length} blocks`);
		await r.page.close();
	}
} finally {
	await browser.close();
	await server.stop();
}
