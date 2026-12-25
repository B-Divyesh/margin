/**
 * dlgfocus.mjs - where each control of the settings dialog is when Tab reaches it, against the
 * dialog's footer (Done, Cancel), which stays at the foot while the dialog scrolls.
 *
 *   node scripts/dlgfocus.mjs [--unpadded] [DIR]      DIR: pictures of two stops at 944x504
 *
 * Opens a Markdown page (it follows the colour scheme, so the dialog is shown light and dark),
 * opens the dialog at 944x504 (a quarter tile) and 1280x800, and presses Tab from the first
 * control to Cancel. Prints per stop: the control's top and bottom with its focus ring, the
 * footer's top, how far the dialog has scrolled, and "under" when the ring passes the footer's
 * top or the point at the control's centre is not the control. --unpadded takes the dialog's
 * scroll padding away, which is how the dialog was before it had one.
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from '../test/e2e/harness.js';

const unpadded = process.argv.includes('--unpadded');
const out = process.argv.slice(2).find(a => !a.startsWith('--'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-dlgfocus-'));
fs.copyFileSync(path.join(FIXTURES, 'lesson.md'), path.join(home, 'lesson.md'));
const server = await startServer({ env: { HOME: home } });
const browser = await startBrowser();
try {
	const r = await Reader.open(browser, server, path.join(home, 'lesson.md'));
	if (unpadded) await r.page.addStyleTag({ content: 'dialog,dialog:has(.dlg-end){scroll-padding:0 !important}' });
	for (const scheme of ['light', 'dark']) for (const [w, h] of [[944, 504], [1280, 800]]) {
		await r.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
		await r.page.setViewport({ width: w, height: h }); await sleep(200);
		await r.ev(() => { const d = document.getElementById('settings-dlg'); d.showModal(); d.scrollTop = 0; document.getElementById('set-model').focus(); });
		await sleep(100);
		console.log(`${scheme} ${w}x${h}`);
		for (let i = 0; i < 20; i++) {
			await r.page.keyboard.press('Tab');
			const s = await r.ev(() => {
				const d = document.getElementById('settings-dlg'), e = document.activeElement, q = e.getBoundingClientRect(), foot = d.querySelector('.dlg-end').getBoundingClientRect().top;
				const cs = getComputedStyle(e), ring = cs.outlineStyle === 'none' ? 0 : parseFloat(cs.outlineWidth) + parseFloat(cs.outlineOffset);
				const hit = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2);
				return { id: e.id || e.tagName, inDlg: d.contains(e), inFoot: !!e.closest('.dlg-end'), top: q.top - ring, bottom: q.bottom + ring, foot, scrolled: d.scrollTop, under: !e.closest('.dlg-end') && (q.bottom + ring > foot + 0.5 || !(hit === e || e.contains(hit))) };
			});
			if (!s.inDlg) break;
			console.log(`  ${s.id.padEnd(12)} ${String(Math.round(s.top)).padStart(4)} to ${String(Math.round(s.bottom)).padStart(4)}   footer top ${Math.round(s.foot)}   scrolled ${String(Math.round(s.scrolled)).padStart(3)}${s.inFoot ? '   (in the footer)' : ''}${s.under ? '   UNDER' : ''}`);
			if (out && w === 944 && /^(set-capture|rec-start)$/.test(s.id)) { fs.mkdirSync(out, { recursive: true }); await r.page.screenshot({ path: path.join(out, `${unpadded ? 'unpadded-' : ''}${scheme}-${s.id}.png`) }); }
			if (s.id === 'set-cancel') break;
		}
		await r.ev(() => document.getElementById('settings-dlg').close());
	}
} finally { await browser.close(); await server.stop(); fs.rmSync(home, { recursive: true, force: true }); }
