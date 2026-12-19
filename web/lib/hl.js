/**
 * hl.js - a small syntax highlighter for the built-in editor.
 *
 * One scanner serves every language: comments, strings, numbers, keywords, and the name that
 * follows a defining keyword. It is not a parser; it colours what can be told from one pass.
 */
const KEYWORDS = new Set(('as async await break case catch class const continue def default del do elif else enum export extends false fn for from func function if impl import in interface is let match mod mut new nil none null pub return self static struct super switch this throw trait true try type use var while with yield ' +
	'and not or lambda pass raise except finally global nonlocal None True False package defer go chan map range select then fi done esac elif echo local unsafe where dyn ref move loop void int char float double bool string').split(' '));
const DEFINERS = new Set(['fn', 'def', 'class', 'function', 'struct', 'enum', 'trait', 'func', 'interface', 'type', 'mod', 'impl']);
const HASH_COMMENT = new Set(['python', 'shell', 'config', 'text']);
const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/**
 * highlight() - HTML for @text with <span class="c|s|n|k|f"> around comments, strings, numbers,
 * keywords and defined names. The output has exactly the characters of the input (escaped).
 */
export function highlight(text, lang = 'text') {
	const hash = HASH_COMMENT.has(lang), slash = !hash || lang === 'text';
	let out = '', i = 0, plain = '', prevWord = '';
	const n = text.length;
	const flush = () => { if (plain) { out += esc(plain); plain = ''; } };
	const span = (cls, s) => { flush(); out += `<span class="${cls}">${esc(s)}</span>`; };
	while (i < n) {
		const c = text[i], d = text[i + 1];
		if ((hash && c === '#') || (slash && c === '/' && d === '/')) { let j = text.indexOf('\n', i); if (j < 0) j = n; span('c', text.slice(i, j)); i = j; continue; }
		if (slash && c === '/' && d === '*') { let j = text.indexOf('*/', i + 2); j = j < 0 ? n : j + 2; span('c', text.slice(i, j)); i = j; continue; }
		if (c === '"' || c === "'" || c === '`') {
			if (c === "'" && lang === 'rust' && !/^'(\\.|[^\\'])'/.test(text.slice(i, i + 4))) { plain += c; i++; continue; }      // a lifetime, not a character
			const triple = lang === 'python' && text.startsWith(c.repeat(3), i);
			const close = triple ? c.repeat(3) : c;
			let j = i + close.length;
			while (j < n && !text.startsWith(close, j)) { if (text[j] === '\\') j++; else if (text[j] === '\n' && !triple && c !== '`') break; j++; }
			j = Math.min(n, j + (text.startsWith(close, j) ? close.length : 0));
			span('s', text.slice(i, j)); i = j; prevWord = ''; continue;
		}
		if (/[0-9]/.test(c) && !/[A-Za-z_]/.test(text[i - 1] || '')) { let j = i + 1; while (j < n && /[0-9a-fA-FxX._]/.test(text[j])) j++; span('n', text.slice(i, j)); i = j; prevWord = ''; continue; }
		if (/[A-Za-z_]/.test(c)) {
			let j = i + 1; while (j < n && /[A-Za-z0-9_]/.test(text[j])) j++;
			const w = text.slice(i, j);
			if (DEFINERS.has(prevWord)) span('f', w); else if (KEYWORDS.has(w)) span('k', w); else plain += w;
			prevWord = w; i = j; continue;
		}
		if (c !== ' ' && c !== '\t') prevWord = '';
		plain += c; i++;
	}
	flush();
	return out;
}
