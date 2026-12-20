/**
 * promptsize.mjs - the size of the two system prompts, before and after a change.
 *
 *   node scripts/promptsize.mjs [BASE]        BASE: the commit to compare with, default 51f6e7a
 *
 * Characters are counted. Tokens are ESTIMATED: characters divided by the characters-per-token
 * ratio that was measured once for a prompt of the same kind with the real model (Claude Code
 * 2.1.353, Haiku 5.5, input tokens of a call with the prompt minus those of a call without):
 *
 *   direct prompt at 51f6e7a   4,093 characters = 1,531 tokens  ->  2.673 characters a token
 *   coach prompt, first draft  1,742 characters =   579 tokens  ->  3.009 characters a token
 *
 * The script calls no model. An estimate is marked "~".
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs'; import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const base = process.argv[2] || '51f6e7a';
const RATIO = { SYSTEM_PROMPT: 4093 / 1531, COACH_PROMPT: 1742 / 579 };
const MEASURED = { SYSTEM_PROMPT: { chars: 4093, tokens: 1531 } };

/** constant() - the text of a `pub const NAME: &str = r#"…"#;` in a Rust source. */
const constant = (src, name) => new RegExp(`pub const ${name}: &str = r#"([\\s\\S]*?)"#;`).exec(src)?.[1] ?? null;
const now = fs.readFileSync(path.join(root, 'src/prompt.rs'), 'utf8');
let before = '';
try { before = execFileSync('git', ['-C', root, 'show', `${base}:src/prompt.rs`], { encoding: 'utf8' }); } catch { console.log(`(commit ${base} is not in this checkout: no "before" column)`); }

const n = x => x.toLocaleString('en-US');
console.log(`prompt          version    characters   tokens`);
for (const name of ['SYSTEM_PROMPT', 'COACH_PROMPT']) {
	for (const [label, src] of [[base, before], ['now', now]]) {
		const text = src && constant(src, name);
		if (text == null) { if (src) console.log(`${name.padEnd(15)} ${label.padEnd(10)} ${'-'.padStart(10)}   (not in that version)`); continue; }
		const chars = [...text].length;
		const m = MEASURED[name];
		const tokens = m && m.chars === chars ? `${n(m.tokens).padStart(6)}  measured` : `~${n(Math.round(chars / RATIO[name])).padStart(5)}  estimated at ${RATIO[name].toFixed(3)} characters a token`;
		console.log(`${name.padEnd(15)} ${label.padEnd(10)} ${n(chars).padStart(10)}   ${tokens}`);
	}
}
// The line that goes with every question, at its longest: 40 names.
const names = Array.from({ length: 39 }, (_, i) => `src/module_${String(i).padStart(2, '0')}.py`).join(' ');
const line = `<workspace-state root="~/src/project" kind="repository" pane="open" tab="code" file="src/module_00.py" files="${names} @scratch/scratch.py" more="261"/>`;
const short = `<workspace-state root="~/course" kind="folder" pane="closed" files="01_mlp.py 02_attn.py @scratch/scratch.py"/>`;
console.log(`\n<workspace-state/> line, sent with every question:`);
console.log(`  a folder of two lesson files      ${n(short.length).padStart(5)} characters  ~${Math.round(short.length / RATIO.SYSTEM_PROMPT)} tokens (estimated)`);
console.log(`  40 names of 16 characters each    ${n(line.length).padStart(5)} characters  ~${Math.round(line.length / RATIO.SYSTEM_PROMPT)} tokens (estimated)`);
