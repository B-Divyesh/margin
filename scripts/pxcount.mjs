/**
 * pxcount.mjs - count the lengths in the interface's style sheets that do not come from the design tokens.
 *
 *   node scripts/pxcount.mjs          the working tree
 *   node scripts/pxcount.mjs REF      the files as they are in git commit REF
 *   node scripts/pxcount.mjs -v       and every stray length, with its declaration
 *
 * A "stray" length is a pixel value written into a rule: not 0, not a 1 px hairline, not a media or
 * container condition, not inside a calc() of tokens. The style sheets are web/app.css and the
 * style strings the modules put into the page and the document. One line per file, then per kind
 * of declaration; the last line is the total. Program output, for README section 9.
 */
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2), verbose = args.includes('-v'), ref = args.find(a => a !== '-v');
const read = f => (ref ? execFileSync('git', ['show', `${ref}:${f}`], { cwd: ROOT, encoding: 'utf8' }) : fs.readFileSync(path.join(ROOT, f), 'utf8'));
const FILES = ['web/app.css', 'web/connections.css', 'web/doc.js', 'web/versions.js', 'web/draw.js', 'web/scene.js', 'web/gaze/screen.js', 'web/gaze/recui.js'];

/** css() - the style text of @file: the whole of a .css, the template strings and quoted rules of a module. */
function css(file, text) {
	if (file.endsWith('.css')) return text;
	const parts = [...text.matchAll(/(?:STYLE|CSS)\s*=\s*(`[\s\S]*?`|(?:'[^']*'\s*\+?\s*)+);/g)].map(m => m[1]);
	return parts.join('\n');
}

const stray = (decl) => {
	const v = decl.replace(/var\([^)]*\)/g, '');
	return [...v.matchAll(/(-?\d*\.?\d+)px/g)].map(m => +m[1]).filter(n => n !== 0 && Math.abs(n) !== 1);
};

let total = 0, all = 0;
const kinds = new Map(), sizes = new Set(), pads = new Set();
for (const f of FILES) {
	let text; try { text = css(f, read(f)); } catch { continue; }
	text = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@(media|container)[^{]*\{/g, '{');
	let n = 0, m = 0;
	for (const [, prop, val] of text.matchAll(/([a-z-]+)\s*:\s*([^;{}]+)/g)) {
		if (prop.startsWith('--')) continue;
		const s = stray(val); n += s.length; m += [...val.matchAll(/\d*\.?\d+px/g)].length;
		if (s.length) kinds.set(prop, (kinds.get(prop) || 0) + s.length);
		if (s.length && verbose) console.log(`  ${f}: ${prop}:${val.trim().slice(0, 90)}`);
		if (prop === 'font-size') sizes.add(val.trim());
		const fs = /^font$/.test(prop) && /(\d*\.?\d+px)/.exec(val); if (fs) sizes.add(fs[1]);
		if (prop.startsWith('padding')) pads.add(val.trim());
	}
	total += n; all += m;
	console.log(`${f.padEnd(22)} ${String(n).padStart(4)} stray of ${String(m).padStart(4)} pixel values`);
}
console.log('by property: ' + [...kinds].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ${v}`).join(', '));
console.log(`distinct font sizes written as px: ${sizes.size}; distinct padding declarations: ${pads.size}`);
console.log(`total: ${total} stray pixel values of ${all}${ref ? ` (at ${ref})` : ''}`);
