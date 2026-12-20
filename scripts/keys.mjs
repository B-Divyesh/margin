/**
 * keys.mjs - the list of keys, as the reader's "?" sheet shows it, as a Markdown table.
 *
 *   node scripts/keys.mjs
 *
 * The table of keys lives in one place (web/app.js, read by web/keys.js). This script opens the
 * interface in a headless browser, presses "?", and prints what the sheet lists, so the table
 * in the README is copied from the program and not typed. test/e2e/ux.test.js fails when the
 * README and the sheet differ.
 */
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES } from '../test/e2e/harness.js';

/**
 * rows() - the rows of the key sheet of an open document
 * @r: a Reader with a document open
 * Return: [[keys, what it does], ...] in the order of the sheet
 */
export async function rows(r) {
	await r.click('p', 1);
	await r.page.keyboard.press('?');
	await r.page.waitForSelector('#keys-sheet');
	const out = await r.ev(() => [...document.querySelectorAll('#keys-sheet dl > div')].map(d => [d.querySelector('dt').textContent, d.querySelector('dd').textContent]));
	await r.page.keyboard.press('Escape');
	return out;
}

/**
 * line() - one row of the Markdown table
 */
export const line = ([keys, what]) => `| ${keys.split(', ').map(k => '`' + k + '`').join(', ')} | ${what} |`;

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
	const server = await startServer({}), browser = await startBrowser({});
	const r = await Reader.open(browser, server, path.join(FIXTURES, 'sample.html'));
	console.log('| Key | Effect |\n|-----|--------|');
	for (const row of await rows(r)) console.log(line(row));
	await browser.close(); await server.stop();
}
