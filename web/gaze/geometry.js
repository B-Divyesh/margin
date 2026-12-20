/**
 * gaze/geometry.js - where the window is on the screen, so that gaze can be kept in screen coordinates.
 *
 *   screen (sw x sh logical pixels)                 camera: above the middle of the top edge
 *   ┌───────────────────●────────────────────┐
 *   │        (ox, oy)                        │     screen x = ox + k · window x
 *   │           ┌──────── window ──────┐     │     screen y = oy + k · window y
 *   │           │  page (CSS pixels)   │     │     k: logical pixels per CSS pixel (1 unless the page is zoomed)
 *   │           └──────────────────────┘     │
 *   └────────────────────────────────────────┘
 *
 * A calibration and every learned sample are stored relative to the screen. When the window is
 * moved or resized only (ox, oy) changes, and nothing has to be learned again.
 */

/**
 * geometry() - combine what the server and the browser know.
 * @win:  answer of GET /api/sys/window: {x, y, w, h, screen: {w, h, mmW, mmH}} in logical pixels
 *        (mmW, mmH: the panel's physical size when the compositor reports it), or null without the route
 * @page: {innerWidth, innerHeight, outerWidth, outerHeight, screenX, screenY, screen: {width, height}}
 *
 * Without @win the browser's own numbers are used. They are right on X11. On Wayland the window
 * position reads 0, 0 whatever it is; the window is then taken to be centred on the screen, which
 * is exact when it fills the screen and a guess otherwise (source 'assumed').
 *
 * Return: {ox, oy, k, sw, sh, pxCm, cam: {x, y}, source: 'server' | 'browser' | 'assumed'}
 *   pxCm   logical pixels per centimetre: from the panel size, else 96 per inch
 *   cam    the camera as a screen position: above the middle of the top edge by 0.8 cm
 */
export function geometry(win, page) {
	const iw = page.innerWidth, ih = page.innerHeight;
	let g;
	if (win && win.screen && win.w > 0 && win.h > 0) {
		// A zoomed page is smaller in CSS pixels than its window by the same factor both ways; window chrome is not.
		const zx = win.w / iw, zy = win.h / ih, zoomed = Math.abs(zx - zy) < 0.03 * zx && Math.abs(zx - 1) > 0.02;
		const k = zoomed ? (zx + zy) / 2 : 1, side = zoomed ? 0 : Math.max(0, (win.w - iw) / 2), top = zoomed ? 0 : Math.max(0, win.h - ih - side);
		const mm = win.screen.mmW > 0 && win.screen.mmH > 0 ? Math.hypot(win.screen.mmW, win.screen.mmH) : 0;
		g = { ox: win.x + side, oy: win.y + top, k, sw: win.screen.w, sh: win.screen.h, pxCm: mm ? 10 * Math.hypot(win.screen.w, win.screen.h) / mm : 96 / 2.54, source: 'server' };
	} else {
		const sw = page.screen?.width || iw, sh = page.screen?.height || ih, ow = page.outerWidth || iw, oh = page.outerHeight || ih;
		const side = Math.max(0, (ow - iw) / 2), top = Math.max(0, oh - ih - side);
		const known = !!(page.screenX || page.screenY);
		g = known ? { ox: page.screenX + side, oy: page.screenY + top, source: 'browser' } : { ox: Math.max(0, (sw - iw) / 2), oy: Math.max(0, (sh - ih) / 2), source: 'assumed' };
		Object.assign(g, { k: 1, sw, sh, pxCm: 96 / 2.54 });
	}
	g.cam = { x: g.sw / 2, y: -0.8 * g.pxCm };
	return g;
}
/** toScreen() - a point of the page (CSS pixels) as a screen position. */
export const toScreen = (g, x, y) => ({ x: g.ox + g.k * x, y: g.oy + g.k * y });
/** toPage() - a screen position as a point of the page. */
export const toPage = (g, x, y) => ({ x: (x - g.ox) / g.k, y: (y - g.oy) / g.k });
/** sameScreen() - is this the screen a calibration was made on? Sizes within 5 %. */
export const sameScreen = (g, s) => !!s && Math.abs(s.w - g.sw) <= 0.05 * g.sw && Math.abs(s.h - g.sh) <= 0.05 * g.sh;
