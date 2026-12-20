#!/usr/bin/env node
/**
 * mock-claude.js - a stand-in for the `claude` command, for tests.
 *
 * It speaks the same stream-json protocol on stdin and stdout and answers from the question's
 * wording, so every kind of edit can be produced on demand and the tests need no account.
 * Select it with MARGIN_CLAUDE_CMD="node test/mock-claude.js".
 *
 *   question contains   reply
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
 *   anything else       <note>
 */
import fs from 'node:fs';
const argv = process.argv.slice(2);
const log = o => { if (process.env.MOCK_CLAUDE_LOG) fs.appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify(o) + '\n'); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
const flag = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };

if (argv[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'mock', subscriptionType: 'mock' })); process.exit(0); }
log({ argv, cwd: process.cwd() });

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
	return { text: `<note after="${id}"><p>Mock answer to <b>${q.replace(/[<>&]/g, '').slice(0, 60)}</b>.</p><p>The sum adds one term per input: w<sub>1</sub>x<sub>1</sub> + w<sub>2</sub>x<sub>2</sub>.</p></note>` };
}

if (argv.includes('json') && !argv.includes('stream-json')) {       // one-shot: claude -p --output-format json
	let input = ''; for await (const c of process.stdin) input += c;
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
