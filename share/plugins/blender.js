/**
 * blender.js - example plugin: a tab that shows what another program reports, and tells Claude.
 *
 * Install:  cp share/plugins/blender.js ~/.config/margin/plugins/
 * Allow its one command in ~/.config/margin/config.json:
 *
 *     "plugins": { "blender": { "commands": { "state": ["cat", "/tmp/margin-blender.json"] } } }
 *
 * The command prints one JSON object: {"object": "Cube", "mode": "EDIT", "selected": ["Cube"]}.
 * Here it reads a file that an add-on in the other program rewrites when the selection changes.
 * Any command will do; the page cannot pass anything to it (README, section 7.7).
 */
export function init(app) {
	const NONE = 'Nothing from Blender yet. Start Blender with the add-on that writes its state.';
	let state = null, seen = '', timer = 0;
	const pane = app.addPane({
		id: 'blender', title: 'Blender',
		empty: NONE,                                         // shown while the pane holds nothing
		when: doc => doc.work?.kind !== 'ops',               // no tab beside a runbook
		mount: () => {},
		onShow: () => { read(); clearInterval(timer); timer = setInterval(read, 2000); },
		onHide: () => clearInterval(timer),
	});
	/** read() - ask the other program for its state through the listed command, and show it. */
	async function read() {
		let next = null;
		try { const r = await app.run('state'); if (r.ok) next = JSON.parse(r.stdout); } catch { /* not listed, not running, or not JSON: no state */ }
		state = next;
		if (!state) { pane.setEmpty(NONE); return; }
		pane.setEmpty(null);
		pane.el.replaceChildren(...[`object: ${state.object}`, `mode: ${state.mode}`, `selected: ${(state.selected || []).join(', ')}`].map(t => Object.assign(document.createElement('div'), { textContent: t })));
		const now = JSON.stringify(state);
		if (now !== seen) { seen = now; pane.badge(true); }  // a ring on the tab until the reader looks
	}
	return {
		onDoc: () => { read(); },
		// Claude is told this with each question; the ask line shows a "+ blender" chip while it is.
		onAsk: () => state ? { extra: [{ name: 'blender', text: `active object: ${state.object}; mode: ${state.mode}` }] } : null,
	};
}
