/**
 * window.js - a Margin plugin: let Claude see one window of another program.
 *
 *   mkdir -p ~/.config/margin/plugins && cp share/plugins/window.js ~/.config/margin/plugins/
 *
 * Needs Hyprland and grim. A "Window" tab in the side pane lists the windows of other programs
 * (GET /api/sys/windows; Margin's own are never listed). The one chosen there is photographed
 * once per question (`grim -T <stableId> -`) and goes to Claude with it. Nothing is captured
 * while "None" is chosen, and nothing between questions.
 *
 * The choice follows the rule of the screen chip: while a window is chosen a chip in the ask line
 * says so ("+ window: <title>"), with the Workspace closed too, and its x switches it off. Another
 * document starts with "None": nothing is remembered.
 */
export function init(app) {
	let chosen = '', title = '', on = false, host = null;
	const el = (tag, text) => { const e = document.createElement(tag); if (text) e.textContent = text; return e; };
	const cut = (t, n) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
	/** sync() - the tab's dot, its rows and the chip of the ask line all say the same. */
	const sync = () => {
		app.markPane('window', on);
		for (const pick of host?.querySelectorAll('input[name="mg-window"]') || []) pick.checked = pick.value === (on ? chosen : '');
		app.refreshExtras?.();
	};
	async function draw() {
		const { hyprland, windows } = await app.getJson('/api/sys/windows').catch(() => ({ hyprland: false, windows: [] }));
		// one block inside the pane: the pane itself is a grid that would stretch every row over its height
		const box = el('div');
		box.style.cssText = 'padding:12px 14px;overflow:auto;line-height:1.45';
		// The page takes Space (talk) and the arrow keys (scroll) wherever nothing is typed; on a row they choose, as in any list of options.
		box.addEventListener('keydown', e => { if (e.target.type === 'radio' && /^( |Arrow.+)$/.test(e.key)) e.stopPropagation(); });
		host.replaceChildren(box);
		if (!windows.some(w => w.stableId === chosen)) { chosen = ''; on = false; sync(); }      // the chosen window was closed
		const lead = el('p', hyprland ? 'Claude sees the chosen window with each question: one picture, taken when you ask.' : 'Hyprland is not running: one window cannot be captured here.');
		lead.style.margin = '0 0 10px';
		box.append(lead);
		if (!hyprland) return;
		for (const w of [{ stableId: '', title: 'None' }, ...windows]) {
			const row = el('label'), pick = el('input');
			row.style.cssText = 'display:flex;gap:8px;align-items:baseline;padding:4px 0;cursor:pointer';
			pick.type = 'radio'; pick.name = 'mg-window'; pick.value = w.stableId; pick.checked = w.stableId === (on ? chosen : '');
			pick.addEventListener('change', () => { chosen = w.stableId; title = w.title; on = !!chosen; sync(); });
			const name = el('span', w.stableId ? `${w.title} (${w.class}, workspace ${w.workspace})` : w.title);
			name.style.cssText = 'min-width:0;overflow-wrap:anywhere';      // a title without spaces wraps too: nothing is cut off at the side
			row.append(pick, name);
			box.append(row);
		}
		const again = el('button', 'Refresh the list'); again.className = 'toggle'; again.style.marginTop = '10px'; again.addEventListener('click', () => draw().then(() => host.querySelector('button')?.focus()));      // the new button takes the focus the old one had
		box.append(again);
	}
	app.addPane({ id: 'window', title: 'Window', mount: h => { host = h; }, onShow: draw });        // drawn each time the tab is shown: windows come and go
	return {
		onDoc: () => { chosen = ''; on = false; sync(); },
		// The chip is the switch: a picture goes with a question only while the chip says so.
		onAsk: () => (chosen ? { ...(on ? { screen: chosen } : {}), chips: [{ key: 'window', label: `window: ${cut(title, 18)}`, title: `one picture of the window "${cut(title, 60)}", taken when you ask`, on, set: v => { on = v; sync(); } }] } : null),
		// the server says why a window could not be taken; it never sends the whole screen instead
		onEvent: ev => { if (ev.type === 'screen_error') app.toast(`No picture was sent: ${ev.error}`, 6000); },
	};
}
