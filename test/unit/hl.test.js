import test from 'node:test';
import assert from 'node:assert/strict';
import { highlight } from '../../web/lib/hl.js';

const strip = html => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const spans = html => [...html.matchAll(/<span class="(\w)">([^<]*)<\/span>/g)].map(m => `${m[1]}:${m[2]}`);

test('the output has exactly the input characters', () => {
	const samples = ['def f(x):\n    return "a<b" # c & d\n', 'fn main() { let s = "x"; /* <c> */ }', 'if (a < b && c > d) { `t${x}` }', "let c = 'a'; fn f<'a>(x: &'a str) {}", '"unterminated\nnext', '/* open', '"""doc\nstring"""', ''];
	for (const [i, s] of samples.entries()) assert.equal(strip(highlight(s, ['python', 'rust', 'javascript', 'rust', 'javascript', 'c', 'python', 'text'][i])), s);
	let seed = 3; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
	const alphabet = 'ab_1 "\'`#/*\n<>&(){}:=.\\$def fn ';
	for (let k = 0; k < 400; k++) { let s = ''; for (let i = 0; i < 60; i++) s += alphabet[Math.floor(rnd() * alphabet.length)]; for (const lang of ['python', 'rust', 'javascript', 'text']) assert.equal(strip(highlight(s, lang)), s, JSON.stringify(s)); }
});

test('comments, strings, numbers, keywords and defined names are marked', () => {
	assert.deepEqual(spans(highlight('def cart_total(items):  # sum\n    return 2.5 * len("ab")', 'python')), ['k:def', 'f:cart_total', 'c:# sum', 'k:return', 'n:2.5', 's:"ab"']);
	assert.deepEqual(spans(highlight('pub fn run(port: u16) -> bool { // go\n    true }', 'rust')), ['k:pub', 'k:fn', 'f:run', 'k:bool', 'c:// go', 'k:true']);
	assert.deepEqual(spans(highlight('const x1 = `a ${b}`; /* c */ class Reader {}', 'javascript')), ['k:const', 's:`a ${b}`', 'c:/* c */', 'k:class', 'f:Reader']);
	assert.deepEqual(spans(highlight('#!/bin/sh\necho "hi" # there', 'shell')), ['c:#!/bin/sh', 'k:echo', 's:"hi"', 'c:# there']);
	assert.deepEqual(spans(highlight("x = '#not a comment'", 'python')), ["s:'#not a comment'"]);
	assert.deepEqual(spans(highlight('a // b', 'python')), [], 'floor division is not a comment in Python');
});
