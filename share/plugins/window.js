/**
 * window.js - a Margin plugin: let Claude see one window of another program.
 *
 *   mkdir -p ~/.config/margin/plugins && cp share/plugins/window.js ~/.config/margin/plugins/
 *
 * Needs Hyprland and grim. A "Window" tab in the side pane lists the windows of other programs
 * (GET /api/sys/windows; Margin's own are never listed). The one chosen there is photographed
 * once per question (`grim -T <stableId> -`) and goes to Claude with it. Nothing is captured
 * while "None" is chosen, and nothing between questions.
 */
export function init(app) {
	let chosen = '', host = null;
	const el = (tag, text) => { const e = document.createElement(tag); if (text) e.textContent = text; return e; };
	async function draw() {
		const { hyprland, windows } = await app.getJson('/api/sys/windows').catch(() => ({ hyprland: false, windows: [] }));
		host.textContent = '';
		host.style.cssText = 'padding:12px;overflow:auto';
		if (!hyprland) { host.append(el('p', 'Hyprland is not running: one window cannot be captured here.')); return; }
		if (!windows.some(w => w.stableId === chosen)) chosen = '';            // the chosen window was closed
		host.append(el('p', 'Claude sees the chosen window with each question: one picture, taken when you ask.'));
		for (const w of [{ stableId: '', title: 'None' }, ...windows]) {
			const row = el('label'), pick = el('input');
			row.style.cssText = 'display:block;padding:3px 0';
			pick.type = 'radio'; pick.name = 'mg-window'; pick.value = w.stableId; pick.checked = w.stableId === chosen;
			pick.addEventListener('change', () => { chosen = w.stableId; app.markPane('window', !!chosen); });
			row.append(pick, ' ', w.stableId ? `${w.title} (${w.class}, workspace ${w.workspace})` : w.title);
			host.append(row);
		}
		const again = el('button', 'Refresh the list'); again.className = 'ghost'; again.addEventListener('click', draw);
		host.append(again);
	}
	app.addPane({ id: 'window', title: 'Window', mount: h => { host = h; }, onShow: draw });        // drawn each time the tab is shown: windows come and go
	return {
		onAsk: () => (chosen ? { screen: chosen } : null),
		// the server says why a window could not be taken; it never sends the whole screen instead
		onEvent: ev => { if (ev.type === 'screen_error') app.toast(`No picture was sent: ${ev.error}`, 6000); },
	};
}
