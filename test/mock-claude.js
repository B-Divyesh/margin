#!/usr/bin/env node
/**
 * mock-claude.js - a stand-in for the `claude` command, for tests.
 *
 * It speaks the same stream-json protocol on stdin and stdout and answers from the question's
 * wording, so every kind of edit can be produced on demand and the tests need no account.
 * Select it with MARGIN_CLAUDE_CMD="node test/mock-claude.js".
 *
 *   question contains   reply
 *   correct the table   <rewrite> of the focus block with a table in it; with "in words", without one
 *   shorter             another <rewrite>, in other words
 *   rewrite, simpl      <rewrite> of the focus block
 *   mean, gloss         <gloss> on the first words of the focus block
 *   draw                <draw> with a small SVG
 *   animate, scene      <scene> with three steps
 *   point, where        two <point> ops: a neighbour, then the focus
 *   codelink            <codelink> into the attached project
 *   command             <run>
 *   unclear             <ask>
 *   raw                 plain text without tags (tests the fallback)
 *   what went wrong     <note> and <run> (the question the Terminal tab asks about a failed command)
 *   fail                an error result
 *   slow                a note streamed over about 6 s (tests Stop)
 *   open                <open>: the first file of <workspace-state>, or file=NAME from the question;
 *                       "open the terminal" opens that tab; "open outside" names paths outside the
 *                       workspace, followed by a note
 *   propose, starter    <propose> with code that holds "<", "</note>" and "<hint>"
 *   hint                <hint>
 *   goto                <goto> written without "/", then a note
 *   walk                three <step> ops
 *   nothing             <none/>
 *   anything else       <note>
 *
 * A coach turn (one-shot, the coach system prompt) is answered from the code it is sent:
 *
 *   the code holds      reply
 *   MOCK_HINT           one <hint> on that line, longer than 140 characters; level 2 when
 *                       <hints> lists a level-1 hint on the same line
 *   MOCK_EXTRA          a hint, and tags a coach turn may not use: open, propose, run, step, a second hint
 *   MOCK_GOTO           a short hint and a <goto> to the passage
 *   MOCK_NOTE           a <note> after the passage
 *   MOCK_BADBLOCK       goto, note and hint that name a block the document does not have
 *   MOCK_CHAT           plain text without tags
 *   MOCK_SLOW           the reply comes after 5 s (tests stopping; SIGTERM is recorded as {killed})
 *   none of these       <none/>; for the event "asked" a hint on the caret line; for "fail" a
 *                       hint on the line the terminal names
 *
 * Every start records {argv, cwd, env} in MOCK_CLAUDE_LOG. With MOCK_CLAUDE_NEEDS_SETTINGS=1 a
 * start with --setting-sources fails to sign in; with MOCK_CLAUDE_OLD_CLI=1 the flag is unknown.
 */
import fs from 'node:fs';
const argv = process.argv.slice(2);
const log = o => { if (process.env.MOCK_CLAUDE_LOG) fs.appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify(o) + '\n'); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
const flag = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };

if (argv[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'mock', subscriptionType: 'mock' })); process.exit(0); }
log({ argv, cwd: process.cwd(), env: { DISABLE_PROMPT_CACHING: process.env.DISABLE_PROMPT_CACHING ?? null, MARGIN: process.env.MARGIN ?? null } });
process.on('SIGTERM', () => { log({ killed: 'SIGTERM' }); process.exit(143); });
if (process.env.MOCK_CLAUDE_OLD_CLI && argv.includes('--setting-sources')) { console.error("error: unknown option '--setting-sources'"); process.exit(1); }
// A setup whose sign-in lives in a settings file: without the files there is no account.
const signedOut = !!process.env.MOCK_CLAUDE_NEEDS_SETTINGS && argv.includes('--setting-sources');

const sid = flag('--resume') || 'mock-' + Math.random().toString(36).slice(2, 10);
const delay = Number(process.env.MOCK_CLAUDE_DELAY ?? 4);

function reply(text) {
	const question = (/<question[^>]*>([\s\S]*?)<\/question>/.exec(text)?.[1] || text).toLowerCase();
	const q = { includes: w => new RegExp(`\\b${w}`).test(question), replace: (...a) => question.replace(...a), toString: () => question };
	const focus = /<focus[^>]*>\s*\[([^\]]+)\] \((\w+)\) ([\s\S]*?)\n<\/focus>/.exec(text);
	const id = focus?.[1] || 'b0', body = focus?.[3] || '';
	const near = [...(/<nearby>([\s\S]*?)<\/nearby>/.exec(text)?.[1] || '').matchAll(/^\[([^\]]+)\]/gm)].map(m => m[1]);
	const words = body.replace(/ …$/, '').split(/\s+/);
	if (q.includes('what went wrong')) return { text: `<note after="${id}"><p>The directory does not exist. <b>List the parent</b> to see what is there.</p></note><run>ls /</run>` };
	if (q.includes('fail')) return { error: 'mock failure' };
	if (q.includes('raw')) return { text: 'This reply has no tags at all.' };
	if (q.includes('correct the table')) return { text: `<rewrite block="${id}">${q.includes('in words') ? 'The table is right as it stands.' : '<table><tr><th>Layer</th><th>Weights</th></tr><tr><td>hidden</td><td><i>A</i><sup>T</sup></td></tr></table>'}</rewrite>` };
	if (q.includes('shorter')) return { text: `<rewrite block="${id}">Short version: <b>${words.slice(0, 4).join(' ')}</b>.</rewrite>` };
	if (q.includes('rewrite') || q.includes('simpl')) return { text: `<rewrite block="${id}">Plain version: <b>${words.slice(0, 6).join(' ')}</b> and so on, in simpler words.</rewrite>` };
	if (q.includes('mean') || q.includes('gloss')) return { text: `<gloss block="${id}" phrase="${words.slice(0, 2).join(' ').replace(/"/g, '')}">a short definition of the term</gloss>` };
	if (q.includes('draw')) return { text: `<draw after="${id}"><svg viewBox="0 0 320 120" onload="window.__pwned=1"><script>window.__pwned=1</script><rect x="10" y="30" width="110" height="50" fill="none" stroke="currentColor"/><text x="65" y="60" text-anchor="middle" font-size="14" fill="currentColor">input</text><path d="M120 55H200" stroke="var(--mg-accent)" stroke-width="2"/><rect x="200" y="30" width="110" height="50" fill="none" stroke="currentColor"/><text x="255" y="60" text-anchor="middle" font-size="14" fill="currentColor">output</text></svg></draw>` };
	if (q.includes('animate') || q.includes('scene')) return { text: `<scene after="${id}">${JSON.stringify({ w: 640, h: 200, items: [{ id: 'x', type: 'box', x: 40, y: 70, w: 120, h: 44, text: 'x = 2' }, { id: 'w', type: 'box', x: 260, y: 70, w: 120, h: 44, text: 'w = 3' }, { id: 'y', type: 'circle', x: 520, y: 92, r: 30, text: '?' }, { id: 'a1', type: 'arrow', from: 'x', to: 'w' }, { id: 'a2', type: 'arrow', from: 'w', to: 'y' }], steps: [{ say: 'The input x enters.', show: ['x'] }, { say: 'It is multiplied by the weight w.', show: ['w', 'a1'], highlight: ['w'] }, { say: 'The product is 6.', show: ['y', 'a2'], set: { y: '6' }, highlight: ['y'] }] })}</scene>` };
	if (q.includes('point') || q.includes('where')) return { text: `<point block="${near[0] || id}">It is introduced here.</point>\n<point block="${id}" phrase="${words[0].replace(/"/g, '')}">And used here.</point>` };
	if (q.includes('codelink')) return { text: `<codelink block="${id}" file="${/file=(\S+)/.exec(question)?.[1] || 'README.md'}" start="3" end="6">the code this passage describes</codelink><note after="${id}"><p>The code is open beside the document.</p></note>` };
	if (q.includes('command')) return { text: `<run>echo margin-mock-ok</run>` };
	if (q.includes('unclear')) return { text: `<ask>Which part: the sum or the weights?</ask>` };
	if (q.includes('xss')) return { text: `<note after="${id}"><p>Safe text.</p><img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script><a href="javascript:window.__pwned=1">link</a><p onclick="window.__pwned=1" style="position:fixed">styled</p></note>` };
	if (q.includes('slow')) return { text: `<note after="${id}"><p>${'This note arrives slowly, one small piece at a time. '.repeat(12)}</p></note>`, delay: 40 };
	if (q.includes('wrong id')) return { text: `<note after="b_nope"><p>Anchored to an id that does not exist.</p></note>` };
	// the workspace: what <workspace-state> lists is what can be opened
	const state = /<workspace-state [^>]*>/.exec(text)?.[0] || '';
	const file = /file=(\S+)/.exec(question)?.[1] || / file="([^"]+)"/.exec(state)?.[1] || (/ files="([^"]*)"/.exec(state)?.[1] || '').split(' ')[0] || '';
	if (q.includes('open')) {
		if (q.includes('outside')) return { text: `<open file="../../etc/passwd" line="1"/>\n<propose file="/etc/cron.d/margin" at="new" label="outside">* * * * * true\n</propose>\n<note after="${id}"><p>Those paths lie outside the workspace.</p></note>` };
		if (q.includes('terminal')) return { text: `<open tab="term"/>` };
		return { text: file ? `<open tab="code" file="${file}" line="3" end="6"/>` : `<open tab="code"/>` };
	}
	if (q.includes('propose') && /replace=(\d+(-\d+)?)/.test(question)) return { text: `<propose file="${file}" replace="${/replace=(\d+(-\d+)?)/.exec(question)[1]}" label="one step a line">    acts = [x]\n    for w in weights:\n        z = acts[-1] @ w\n        acts.append(np.tanh(z))\n</propose>` };
	if (q.includes('propose') && q.includes('long')) return { text: `<propose file="${file}" at="end" label="a long one">${'more = 1\n'.repeat(80)}</propose>`, delay: 40 };
	if (q.includes('propose') && q.includes('new')) return { text: `<propose file="03_new.py" at="new" label="a new file">import numpy as np\n</propose>` };
	if (q.includes('propose') || q.includes('starter')) return { text: `<propose file="${file || 'starter.py'}" at="end" label="starter for total()">def total(a, b):\n    if a < b and b > 0:\n        return "</note> and <hint> stay as typed"\n    return a + b\n</propose>` };
	if (q.includes('hint') && q.includes('level 2')) return { text: `<hint file="${file}" line="${/line (\d+)/.exec(question)?.[1] || 3}" level="2" block="${id}">The passage defines the product by rows: the left side must have as many columns as the right side has rows.</hint>` };
	if (q.includes('hint')) return { text: `<hint file="${file}" line="3" level="1" block="${id}">Compare this line with the passage.</hint>` };
	if (q.includes('goto')) return { text: `<goto block="${near[0] || id}">\n<note after="${id}"><p>The passage is in view.</p></note>` };
	if (q.includes('walk')) return { text: `<step block="${near[0] || id}" file="${file}" start="1" end="2" title="Mock walk">First, the inputs.</step>\n<step block="${id}" file="${file}" start="3" end="4">Then the sum.</step>\n<step block="${id}">Last, the result.</step>` };
	if (q.includes('nothing')) return { text: `<none why="the context already answers it"/>` };
	return { text: `<note after="${id}"><p>Mock answer to <b>${q.replace(/[<>&]/g, '').slice(0, 60)}</b>.</p><p>The sum adds one term per input: w<sub>1</sub>x<sub>1</sub> + w<sub>2</sub>x<sub>2</sub>.</p></note>` };
}

/** coachReply() - the reply to a coach message, chosen by markers in its <code> section. */
function coachReply(input) {
	const event = /<coach event="(\w+)"/.exec(input)?.[1] || 'pause';
	const file = /<file path="([^"]*)"/.exec(input)?.[1] || '';
	const caret = +(/ caret="(\d+):/.exec(input)?.[1] || 0);
	const block = /<passage block="([^"]+)"/.exec(input)?.[1] || /<outline>\n(\S+) /.exec(input)?.[1] || '';
	const code = /<code[^>]*>\n([\s\S]*?)\n<\/code>/.exec(input)?.[1] || '';
	const at = word => { const l = code.split('\n').find(l => l.includes(word)); return l ? +/^.\s*(\d+)/.exec(l)[1] : 0; };
	const hint = (line, level, words) => `<hint file="${file}" line="${line}" level="${level}"${block ? ` block="${block}"` : ''}>${words}</hint>`;
	const long = 'Compare the shapes on both sides of the product on this line with the formula in the comment above it: the rows of the first must match the rows of the second, and here they do not.';
	const had = line => new RegExp(`, line ${line}, level 1, `).test(/<hints>([\s\S]*?)<\/hints>/.exec(input)?.[1] || '');
	if (code.includes('MOCK_SLOW')) return { text: '<none/>', delay: 5000 };
	if (code.includes('MOCK_CHAT')) return { text: 'You are doing well. Keep going!' };
	if (code.includes('MOCK_EXTRA')) { const n = at('MOCK_EXTRA'); return { text: `<open tab="code" file="${file}"/>\n<propose file="${file}" at="${n}" label="fix">fixed = True\n</propose>\n${hint(n, 1, 'Look at the right-hand side of this line.')}\n<run>rm -rf build</run>\n<step block="${block}">A step nobody asked for.</step>\n${hint(n, 2, 'A second hint.')}` }; }
	if (code.includes('MOCK_BADBLOCK')) { const n = at('MOCK_BADBLOCK'); return { text: `<goto block="b_nope"/>\n<note after="b_nope"><p>Nowhere.</p></note>\n<hint file="${file}" line="${n}" level="1" block="b_nope">The block named here does not exist.</hint>` }; }
	if (code.includes('MOCK_GOTO')) return { text: `${hint(at('MOCK_GOTO'), 1, 'Compare this line with the passage.')}\n<goto block="${block}"/>` };
	if (code.includes('MOCK_NOTE')) return { text: `<note after="${block}"><p>The sum runs over the rows, <b>not</b> the columns.</p></note>` };
	if (code.includes('MOCK_HINT')) { const n = at('MOCK_HINT'); return { text: hint(n, had(n) ? 2 : 1, long) }; }
	if (event === 'asked') return { text: hint(caret, had(caret) ? 2 : 1, 'Start from what this line must produce.') };
	if (event === 'fail') return { text: hint(+(/<terminal[\s\S]*line (\d+)/.exec(input)?.[1] || caret), 1, 'The failure is raised on this line.') };
	return { text: '<none/>' };
}

if (argv.includes('json') && !argv.includes('stream-json')) {       // one-shot: claude -p --output-format json
	let input = ''; for await (const c of process.stdin) input += c;
	if (signedOut) { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', session_id: sid })); process.exit(1); }
	if ((flag('--system-prompt') || '').startsWith('You are the coach of Margin')) {
		log({ coach: input });
		const r = coachReply(input);
		await sleep(r.delay ?? Number(process.env.MOCK_CLAUDE_ONCE_DELAY ?? 30));
		console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: r.text, session_id: sid, total_cost_usd: 0 }));
		process.exit(0);
	}
	log({ once: input.slice(0, 4000) });
	let data = null;
	try { const f = process.env.MOCK_CLAUDE_ONCE; data = f ? JSON.parse(fs.readFileSync(f, 'utf8')) : null; } catch { /* none */ }
	if (data && data.__error) { console.log(JSON.stringify({ type: 'result', is_error: true, result: data.__error })); process.exit(0); }
	await sleep(Number(process.env.MOCK_CLAUDE_ONCE_DELAY ?? 30));
	console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: data ? JSON.stringify(data) : 'ok', structured_output: data, session_id: sid, total_cost_usd: 0 }));
	process.exit(0);
}

let buf = '', chain = Promise.resolve(), started = false, live = true;
process.on('SIGINT', () => { live = false; process.exit(130); });
async function turn(m) {
	const text = (m.message?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
	const images = (m.message?.content || []).filter(c => c.type === 'image').length;
	log({ turn: text, images });
	if (signedOut) { out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', session_id: sid }); return; }
	if (!started) { started = true; out({ type: 'system', subtype: 'init', session_id: sid, model: 'mock-model', tools: (flag('--tools') || '').split(','), permissionMode: flag('--permission-mode') }); }
	const r = reply(text);
	if (r.error) { out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: r.error, session_id: sid }); return; }
	const step = Number(process.env.MOCK_CLAUDE_CHUNK ?? 9);
	for (let i = 0; i < r.text.length && live; i += step) {
		out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: r.text.slice(i, i + step) } }, session_id: sid });
		const d = r.delay ?? delay; if (d) await sleep(d);
	}
	out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: r.text }] }, session_id: sid });
	out({ type: 'result', subtype: 'success', is_error: false, result: r.text, session_id: sid, total_cost_usd: 0 });
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
	buf += d; let i;
	while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let m; try { m = JSON.parse(line); } catch { continue; } if (m.type === 'user') chain = chain.then(() => turn(m)); }
});
process.stdin.on('end', () => chain.then(() => process.exit(0)));
