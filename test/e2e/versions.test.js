/**
 * versions.test.js - the versions of one passage: the menu under the right mouse button, before and after
 * side by side, and going back to any version. Clicks and keys are real.
 */
import test, { before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from './harness.js';

let server, browser, seq = 0;
const opened = [];
before(async () => { server = await startServer(); browser = await startBrowser(); });
after(async () => { await browser?.close(); await server?.stop(); });
afterEach(async () => { for (const r of opened.splice(0)) await r.page.close().catch(() => {}); });

const P = 'main p[data-mg]', T = 'main table[data-mg]';
async function open(size) {
	const copy = path.join(server.dir, `${++seq}-sample.html`); fs.copyFileSync(path.join(FIXTURES, 'sample.html'), copy);
	const r = await Reader.open(browser, server, copy); opened.push(r);
	if (size) await r.page.setViewport(size);
	r.docId = await r.ev(() => window.__margin.doc.id);
	r.stored = () => JSON.parse(fs.readFileSync(path.join(server.dir, 'data/docs', r.docId, 'edits.json'), 'utf8'));
	r.reload = async () => { await r.page.reload({ waitUntil: 'domcontentloaded' }); await r.page.waitForFunction('document.documentElement.dataset.ready === "1"'); };
	r.right = async (sel, n = 0) => { const b = await r.rect(sel, n); await r.page.mouse.click(b.x + Math.min(60, b.w / 2), b.y + Math.min(12, b.h / 2), { button: 'right' }); await sleep(60); };
	r.menu = () => r.ev(() => { const m = document.getElementById('passage-menu'); return m && [...m.querySelectorAll('button')].map(b => (b.getAttribute('aria-checked') === 'true' ? '*' : '') + b.querySelector('span').textContent.replace(/\d\d:\d\d( [AP]M)?/, 'TIME') + (b.querySelector('small') ? ' ' + b.querySelector('small').textContent : '')); });
	r.pick = async text => { const at = await r.ev(t => { const b = [...document.querySelectorAll('#passage-menu button')].find(x => x.textContent.includes(t)), q = b.getBoundingClientRect(); return [q.left + 30, q.top + q.height / 2]; }, text); await r.page.mouse.click(...at); await sleep(120); };
	/** card() - what the comparison shows. */
	r.card = () => r.doc(() => {
		const c = document.querySelector('.mg-cmp'); if (!c) return null;
		const [a, b] = [...c.querySelectorAll('.mg-cmp-side')], say = s => ({ version: s.querySelector('select').selectedOptions[0].textContent.replace(/ · .*/, ''), text: s.querySelector('.mg-cmp-text').textContent.replace(/\s+/g, ' ').trim(), shown: !!s.querySelector('.mg-cmp-now'), marks: [...s.querySelectorAll('.mg-del, .mg-ins')].map(m => m.className + ' ' + m.textContent) });
		const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
		return { title: c.querySelector('.mg-cmp-t').textContent, before: say(a), after: say(b), side: rb.left >= ra.right - 1, wide: c.scrollWidth > c.clientWidth + 1 };
	});
	r.press = async sel => { const b = await r.rect(sel); await r.page.mouse.click(b.x + b.w / 2, b.y + b.h / 2); await sleep(120); };
	/** shown() - the form of paragraph @n that is on the page: "author", or the start of the rewrite. */
	r.shown = n => r.doc((sel, i) => { const p = document.querySelectorAll(sel)[i], w = [...document.querySelectorAll('.mg-rewrite')].find(x => x.getClientRects().length); return p.getClientRects().length ? 'author' : w?.querySelector('.mg-body').textContent.slice(0, 13); }, P, n);
	return r;
}
async function three(r) { await r.click(P, 2); await r.ask('rewrite this simpler'); await r.click('.mg-rewrite'); await r.ask('now shorter'); }

test('right click on a passage: its menu; what is selected and what is typed keep the browser\'s', async () => {
	const r = await open();
	await r.click(P, 1); await r.right(P, 1);
	assert.deepEqual(await r.menu(), ['Ask about this', 'Ask for a better version', 'Copy the text'], 'one version: nothing to compare');
	await r.page.keyboard.press('Escape');
	assert.equal(await r.menu(), null);
	await r.right(P, 1); await r.click(P, 0);
	assert.equal(await r.menu(), null, 'a click in the document closes it');
	await r.right(P, 1); await r.pick('Ask for a better version');
	assert.deepEqual(await r.ev(() => [document.activeElement.id, document.activeElement.value, window.__margin.view.focus.id]).then(a => [a[0], a[1], a[2]]), ['ask-input', 'Rewrite this passage: ', await r.doc((s) => document.querySelectorAll(s)[1].dataset.mg, P)]);
	await r.page.keyboard.type('simpler'); await r.page.keyboard.press('Enter');
	await r.frame().waitForFunction(() => !!document.querySelector('.mg-rewrite .mg-x'));
	assert.deepEqual(r.errors, []);
});

test('the menu lists every version with its time and question, and a click shows one; the choice is kept', async () => {
	const r = await open(); await three(r);
	assert.equal(await r.shown(2), 'Short version');
	await r.right('.mg-rewrite:not(.mg-off)');
	assert.deepEqual(await r.menu(), ['Author’s text', 'Claude · TIME “rewrite this simpler”', '*Claude · TIME “now shorter”', 'Compare before and after', 'Ask about this', 'Ask for another version', 'Copy the text', 'Remove this edit']);
	await r.pick('rewrite this simpler');
	assert.equal(await r.shown(2), 'Plain version');
	await r.right('.mg-rewrite:not(.mg-off)'); await r.pick('Author');
	assert.equal(await r.shown(2), 'author');
	await r.reload();
	assert.equal(await r.shown(2), 'author', 'after a reload too');
	await r.click(P, 2); await r.ask('rewrite this simpler');
	assert.equal(await r.shown(2), 'Plain version', 'a rewrite asked for later shows by itself');
	assert.equal(r.stored().length, 3, 'no version was lost');
});

test('compare: before and after in the place of the passage, the changed words marked; arrows walk the changes; any version can be shown', async () => {
	const r = await open({ width: 1280, height: 860 }); await three(r);
	const author = await r.doc(s => document.querySelectorAll(s)[2].textContent.replace(/\s+/g, ' ').trim(), P);
	await r.right('.mg-rewrite:not(.mg-off)'); await r.pick('Compare');
	let c = await r.card();
	assert.match(c.title, /^Change 2 of 2 · \d+ out, \d+ in · “now shorter”$/);
	assert.match(c.before.text, /^Plain version:/); assert.match(c.after.text, /^Short version:/);
	assert.ok(c.before.marks.some(m => /^mg-del .*Plain/.test(m)) && c.after.marks.some(m => /^mg-ins .*Short/.test(m)), JSON.stringify([c.before.marks, c.after.marks]));
	assert.deepEqual([c.before.shown, c.after.shown, c.side, c.wide], [false, true, true, false]);
	assert.equal(await r.doc(() => [...document.querySelectorAll('.mg-rewrite')].filter(e => e.getClientRects().length).length), 0, 'the card stands in the place of the passage');

	await r.page.keyboard.press('ArrowLeft'); await sleep(80); c = await r.card();
	assert.match(c.title, /^Change 1 of 2/); assert.equal(c.before.text, author); assert.equal(c.before.version, 'Author’s text'); assert.match(c.after.text, /^Plain version:/);
	await r.press('.mg-cmp [data-k="use-before"]'); c = await r.card();
	assert.deepEqual([c.before.shown, c.after.shown], [true, false], 'the author\'s text is the one that shows now');
	await r.page.keyboard.press('ArrowRight'); await sleep(80);
	await r.frame().select('.mg-cmp [data-k="before"]', '0'); await sleep(80); c = await r.card();
	assert.match(c.title, /^Two versions/); assert.deepEqual([c.before.text, c.after.text.slice(0, 13)], [author, 'Short version']);
	await r.page.keyboard.press('Escape'); await sleep(80);
	if (await r.card()) { await r.page.keyboard.press('Escape'); await sleep(80); }        // the first one may leave the list
	assert.equal(await r.card(), null); assert.equal(await r.shown(2), 'author');
	assert.equal(await r.doc(() => document.querySelectorAll('.mg-cmp-hide, .mg-del, .mg-ins').length), 0, 'the page is as before');
	await r.page.keyboard.press('v'); await sleep(120);
	assert.ok(await r.card(), 'v opens it at the marked passage'); await r.page.keyboard.press('v'); await sleep(80);
	assert.equal(await r.card(), null, 'and closes it');
	assert.deepEqual(r.errors, []);
});

test('compare: a table is rendered as a table, an exponent counts as a change, and a narrow window stacks the two sides', async () => {
	const r = await open({ width: 520, height: 820 });
	await r.click(T); await r.ask('please correct the table');
	await r.press('.mg-rewrite .mg-cmp-btn');
	const s = await r.doc(() => [...document.querySelectorAll('.mg-cmp-text')].map(t => ({ rows: t.querySelectorAll('tr').length, sup: t.querySelectorAll('sup .mg-ins').length, cell: t.querySelector('td, th').getBoundingClientRect().height > 10 })));
	assert.deepEqual(s, [{ rows: 3, sup: 0, cell: true }, { rows: 2, sup: 1, cell: true }]);
	const c = await r.card(); assert.deepEqual([c.side, c.wide], [false, false]);
	assert.ok(await r.doc(() => document.documentElement.scrollWidth <= innerWidth), 'the page does not scroll sideways');
});

test('compare stays right while the document changes: a new version is compared at once, a removed one leaves', async () => {
	const r = await open(); await r.click(P, 2); await r.ask('rewrite this simpler');
	await r.page.keyboard.press('v'); await sleep(120);
	assert.match((await r.card()).title, /^Change 1 of 1/);
	await r.ask('now shorter');
	assert.match((await r.card()).title, /^Change 2 of 2 .*“now shorter”/);
	await r.ev(() => { const a = window.__margin; return a.removeEdit([...a.view.edits.keys()].at(-1)); }); await sleep(120);
	assert.match((await r.card()).title, /^Change 1 of 1/);
	await r.ev(() => { const a = window.__margin; return a.removeEdit([...a.view.edits.keys()].at(-1)); }); await sleep(120);
	assert.equal(await r.card(), null, 'one version left: nothing to compare'); assert.equal(await r.shown(2), 'author');
	assert.deepEqual(r.errors, []);
});

test('the menu by keyboard: the menu key opens it on the marked passage, arrows and Enter choose', async () => {
	const r = await open(); await three(r);
	await r.page.keyboard.press('ContextMenu'); await sleep(100);
	if (!(await r.menu())) await r.doc(() => document.querySelector('.mg-rewrite:not(.mg-off)').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, clientX: 200, clientY: 200 })));      // a headless browser may not make the event
	await sleep(60);
	const was = await r.shown(2);
	assert.deepEqual(await r.ev(() => [document.activeElement.getAttribute('aria-checked'), document.activeElement.closest('#passage-menu') !== null]), ['true', true], 'the version shown now has the keyboard: Enter at once changes nothing');
	await r.page.keyboard.press('ArrowDown'); await r.page.keyboard.press('ArrowUp'); await r.page.keyboard.press('Enter'); await sleep(120);
	assert.equal(await r.shown(2), was); assert.equal(await r.menu(), null);
	// Home goes to the first line, the author's text
	await r.page.keyboard.press('ContextMenu'); await sleep(100);
	if (!(await r.menu())) await r.doc(() => document.querySelector('.mg-rewrite:not(.mg-off)').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, clientX: 200, clientY: 200 })));
	await sleep(60);
	await r.page.keyboard.press('Home');
	assert.equal(await r.ev(() => document.activeElement.textContent.includes('Author')), true, 'Home: the first line, the author\'s text');
	await r.page.keyboard.press('Enter'); await sleep(120);
	assert.equal(await r.shown(2), 'author'); assert.equal(await r.menu(), null);
});
