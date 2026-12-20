/**
 * api.js - talk to a running Margin server over HTTP, with no browser.
 *
 * The page is one client of the server; a test of the protocol is another. These helpers do what
 * the page does on the wire: open a document, send its block list, listen to its event stream.
 */
import { sleep } from './harness.js';

/**
 * events() - subscribe to a document's event stream.
 * @server: from startServer().  @id: document id.
 *
 * Return: {all: every event so far, wait(test, ms): the first event (past or future) for which
 * test(ev) is true, since(n): events after the first n, close()}.
 */
export async function events(server, id) {
	const ctl = new AbortController();
	const res = await server.api(`/api/doc/${id}/events`, { signal: ctl.signal });
	if (res.status !== 200) throw new Error(`event stream: status ${res.status}`);
	const all = [], waiters = [];
	const dec = new TextDecoder();
	let buf = '', open = true;
	(async () => {
		try {
			for await (const chunk of res.body) {
				buf += dec.decode(chunk, { stream: true });
				let i;
				while ((i = buf.indexOf('\n\n')) >= 0) {
					const frame = buf.slice(0, i); buf = buf.slice(i + 2);
					if (!frame.startsWith('data: ')) continue;                       // ": connected", ": beat"
					const ev = JSON.parse(frame.slice(6)); ev.at = performance.now();
					all.push(ev);
					for (const w of [...waiters]) if (w.test(ev)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(ev); }
				}
			}
		} catch { /* closed */ }
		open = false;
	})();
	// The server writes ": connected" once the subscription exists; give that frame time to arrive.
	for (let i = 0; i < 100 && !buf.includes(': connected') && !all.length; i++) await sleep(5);
	return {
		all,
		since: n => all.slice(n),
		wait: (test, ms = 10e3) => {
			const hit = all.find(test);
			if (hit) return Promise.resolve(hit);
			return new Promise((resolve, reject) => {
				const w = { test, resolve };
				waiters.push(w);
				// cleared when the event arrives: a pending timer would keep the test process alive
				w.timer = setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); reject(new Error(`no such event within ${ms} ms; got ${all.length}: ${JSON.stringify(all.slice(-4)).slice(0, 600)}`)); } }, ms);
			});
		},
		close: () => { ctl.abort(); return open; },
	};
}

/** post() - POST JSON; Return: {status, json (or null), headers}. */
export async function post(server, path, body, method = 'POST') {
	const res = await server.api(path, { method, body: JSON.stringify(body ?? {}) });
	const text = await res.text();
	let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
	return { status: res.status, json, headers: res.headers, text };
}

/**
 * openDoc() - open a document the way the page does and send its block list.
 * @blocks: [{id, tag, text, section}] as web/doc.js would find them.
 *
 * Return: {id, doc, work}.
 */
export async function openDoc(server, file, blocks = []) {
	const r = await post(server, '/api/open', { path: file });
	if (r.status !== 200) throw new Error(`open ${file}: ${r.status} ${r.text}`);
	const id = r.json.doc.id;
	if (blocks.length) { const b = await post(server, `/api/doc/${id}/blocks`, { blocks }); if (b.status !== 200) throw new Error(`blocks: ${b.status} ${b.text}`); }
	return { id, doc: r.json.doc, work: r.json.doc.work };
}

/**
 * ask() - a direct question; Return: the events of that turn up to and including turn_end.
 * @ms: how long to wait for the end of the turn; the real service needs more than the stand-in.
 */
export async function ask(server, stream, id, question, extra = {}, ms = 20e3) {
	const turn = 't' + Math.random().toString(36).slice(2, 9);
	const t0 = performance.now();
	const r = await post(server, `/api/doc/${id}/ask`, { turn, question, focus: { block: { id: 'b1', tag: 'p', text: 'A passage.' }, source: 'click', confidence: 0.95 }, ...extra });
	if (r.status !== 200) throw new Error(`ask: ${r.status} ${r.text}`);
	const end = await stream.wait(e => e.turn === turn && e.type === 'turn_end', ms);
	const evs = stream.all.filter(e => e.turn === turn);
	return { turn, t0, end, events: evs, ops: evs.filter(e => e.type === 'end') };
}
