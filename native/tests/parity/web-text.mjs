/**
 * web-text.mjs - the text the web reader hashed for each block, to find why an id differs.
 *
 *     MARGIN_BIN=path/to/margin MARGIN_E2E_DISK=1 \
 *         flock browser.lock node native/tests/parity/web-text.mjs FILE
 *
 * Prints one {id, el, inner, content} line per block: el.innerText and el.textContent.
 */
import path from 'node:path';
import { startServer, startBrowser, Reader } from '../../../test/e2e/harness.js';

const [file] = process.argv.slice(2);
if (!file) { console.error('usage: web-text.mjs FILE'); process.exit(2); }
const server = await startServer();
const browser = await startBrowser({ width: 1280, height: 900 });
try {
	const r = await Reader.open(browser, server, path.resolve(file));
	const rows = await r.doc(() => [...document.querySelectorAll('[data-mg]')].map(el => ({ id: el.dataset.mg, el: el.localName, inner: el.innerText, content: el.textContent })));
	for (const x of rows) console.log(JSON.stringify(x));
	await r.page.close();
} finally {
	await browser.close();
	await server.stop();
}
