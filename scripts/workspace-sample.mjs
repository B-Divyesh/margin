/**
 * workspace-sample.mjs - print the <workspace> section that goes to Claude with a question (README section 7.6).
 *
 *   node scripts/workspace-sample.mjs
 *
 * A small project is made in a temporary directory; Claude is replaced by the test stand-in.
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { startServer, startBrowser, Reader, FIXTURES, sleep } from '../test/e2e/harness.js';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'margin-sample-'));
const proj = path.join(dir, 'shop');
fs.mkdirSync(path.join(proj, '.git'), { recursive: true }); fs.mkdirSync(path.join(proj, 'shop')); fs.mkdirSync(path.join(proj, 'docs'));
fs.writeFileSync(path.join(proj, '.git/HEAD'), 'ref: refs/heads/main\n');
fs.writeFileSync(path.join(proj, 'shop/cart.py'), 'import math\n\ndef cart_total(items):\n    return sum(i.price * i.qty for i in items)\n');
fs.writeFileSync(path.join(proj, 'shop/address.py'), 'def validate_address(a):\n    return bool(a)\n');
fs.copyFileSync(path.join(FIXTURES, 'prd.md'), path.join(proj, 'docs/prd.md'));
const once = path.join(dir, 'once.json'); fs.writeFileSync(once, JSON.stringify({ kind: 'spec', summary: 's', links: [], flow: { title: 't', steps: [] }, commands: [] }));
const server = await startServer({ dir: path.join(dir, 'srv'), env: { MOCK_CLAUDE_ONCE: once, SHELL: '/bin/sh', MARGIN_SSH_CONFIG: '/nonexistent' } });
const browser = await startBrowser({ width: 1500, height: 860 });
const r = await Reader.open(browser, server, path.join(proj, 'docs/prd.md'));
await r.ev(() => window.__margin.statusReady);
await r.page.waitForFunction(() => window.__margin.sideOpen && document.querySelector('.ed-text')?.value.length > 0, { timeout: 5000 });
await r.page.click('#side-tabs button:nth-child(2)');
await r.page.waitForFunction(() => window.__margin.extensions.find(e => e.workspace).workspace.term?.text().includes('$'), { timeout: 8000 });
await r.page.keyboard.type('python -c "import shop.cart as c; print(c.cart_total([]))"\n', { delay: 4 }); await sleep(900);
await r.page.click('#side-tabs button:nth-child(1)');
const blk = await r.doc(() => [...document.querySelectorAll('p[data-mg]')].find(e => e.textContent.includes('The total is computed by')).dataset.mg);
await r.ev(id => window.__margin.view.setFocus(id, 'click'), blk); await sleep(1200);
await r.page.click('.ed-alts button'); await sleep(500);
await r.ask('why is the total zero');
const turn = server.mockLog().filter(l => l.turn).pop().turn;
console.log(turn.slice(turn.indexOf('<workspace>'), turn.indexOf('</workspace>') + 12).replaceAll(dir, '~/src'));
// The same with unsaved text in the editor: the lines come from the editor, and the caret line is named.
const b = await r.ev(() => { const q = document.querySelector('.ed-body').getBoundingClientRect(); return { x: q.left + 200, y: q.bottom - 30 }; });
await r.page.mouse.click(b.x, b.y); await r.page.keyboard.type('TAX = 0.2', { delay: 4 }); await sleep(300);
const n = await r.turnsDone();
await r.page.click('#ask-input'); await r.page.keyboard.type('and with tax', { delay: 4 }); await r.page.keyboard.press('Enter');
await r.page.waitForFunction(n => (window.__margin.turnsDone || 0) > n, { timeout: 15e3 }, n);
const t2 = server.mockLog().filter(l => l.turn).pop().turn;
console.log('\n' + t2.slice(t2.indexOf('the editor shows'), t2.indexOf('the terminal shows')).trimEnd());
await browser.close(); await server.stop(); fs.rmSync(dir, { recursive: true, force: true });
