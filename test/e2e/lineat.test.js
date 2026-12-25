/**
 * lineat.test.js - the line of code a gaze question names (DocView.lineAt(), README 6.9).
 *
 * Annotated code comes in three forms: a grid of code lines (.c), kernel-doc lines (.kd) and
 * notes (.nt) with each note beside its line; the same grid with each note under its line (a
 * narrow window); and the older table, one row per line. A line is read together with its own
 * note; y on a note that stands under its line means that line. A table row and a plain <pre>
 * read as before. The fixture is synthetic (test/fixtures/annotated.html).
 *
 * Run: node --test test/e2e/lineat.test.js
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES } from './harness.js';

let server, browser;
before(async () => { server = await startServer(); browser = await startBrowser(); });
after(async () => { await browser?.close(); await server?.stop(); });

test('a line of annotated code is read with its own note, beside or under it; table rows and pre as before', async () => {
	const copy = path.join(server.dir, 'annotated.html');
	fs.copyFileSync(path.join(FIXTURES, 'annotated.html'), copy);
	const r = await Reader.open(browser, server, copy);
	const got = await r.ev(() => {
		const v = window.__margin.view, d = v.dom;
		const id = sel => d.querySelector(sel).closest('[data-mg]').dataset.mg;
		const mid = el => { const q = el.getBoundingClientRect(); return q.top + q.height / 2; };
		const at = (block, sel, n = 0) => v.lineAt(id(block), mid(d.querySelectorAll(sel)[n]));
		const box = sel => d.querySelector(sel).getBoundingClientRect();
		const pre = d.querySelector("#pre"), cs = v.win.getComputedStyle(pre), q = pre.getBoundingClientRect();
		return {
			tags: ['#side', '#stacked', '#table', '#pre'].map(s => v.byId.get(id(s)).tag),
			beside: box('#side .nt').left >= box('#side .c').right && Math.abs(box('#side .nt:nth-child(4)').top - box('#side .c').top) < 1,
			under: box('#stacked .nt').top >= box('#stacked .c').bottom - 1,
			sideKd: at('#side', '#side .kd'),
			side1: at('#side', '#side .c', 0),
			side2: at('#side', '#side .c', 1),
			sideNote: at('#side', '#side .nt', 1),
			sideCaption: at('#side', '#side .cap'),
			stacked1: at('#stacked', '#stacked .c', 0),
			stackedNote: at('#stacked', '#stacked .nt', 0),
			stacked2: at('#stacked', '#stacked .c', 1),
			table: at('#table', '#table tr', 1),
			tableText: d.querySelectorAll('#table tr')[1].textContent.replace(/\s+/g, ' ').trim(),
			pre2: v.lineAt(id('#pre'), q.top + parseFloat(cs.paddingTop) + 1.5 * parseFloat(cs.lineHeight)),
			notCode: v.lineAt(d.querySelector('p').dataset.mg, mid(d.querySelector('p'))),
		};
	});
	assert.deepEqual(got.tags, ['code', 'code', 'code', 'code']);
	assert.ok(got.beside, 'in the first block each note stands beside its line');
	assert.ok(got.under, 'in the second block each note stands under its line');
	assert.equal(got.sideKd, 'forward() - one layer kernel-doc line', 'a kernel-doc line with its note');
	assert.equal(got.side1, 'a = 1 set a', 'a line with its note');
	assert.equal(got.side2, 'b = 2', 'a line without a note');
	assert.equal(got.sideNote, 'a = 1 set a', 'y on a note beside its line: that line');
	assert.equal(got.sideCaption, '', 'the caption is no line');
	assert.equal(got.stacked1, 'x = w @ h multiply the weights by the input');
	assert.equal(got.stackedNote, 'x = w @ h multiply the weights by the input', 'y on a note under its line: that line');
	assert.equal(got.stacked2, 'y = x + b');
	assert.equal(got.table, got.tableText, 'a table row reads as it did');
	assert.equal(got.table, 'q = z * 2twice z');
	assert.equal(got.pre2, 'second = 2', 'a line of plain code');
	assert.equal(got.notCode, '', 'a paragraph has no lines');
	assert.deepEqual(r.errors, []);
	await r.page.close();
});
