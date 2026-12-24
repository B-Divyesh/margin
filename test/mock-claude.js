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
 *   expand              <note> and an <expand> of 40 words; "two expands" sends two, the first of 200 words
 *   search the document a tool call: mcp__margin__search_doc with the words after "for", then a note
 *                       that quotes the tool's first line
 *   read block          mcp__margin__read_block of the focus block, then a note with its length
 *   i know              mcp__margin__reader_profile {said} (not pre-allowed: asks can_use_tool first)
 *   my key              Read of ~/.ssh/id_ed25519: the PreToolUse hook decides (the reader is asked)
 *   usage limit         a rate_limit_event "rejected" and a failed result that names the limit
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
 * A connectors session (system prompt "You look up facts") answers with one fact and a source;
 * with "send" in the question it first asks can_use_tool for mcp__claude_ai_Gmail__send_message.
 *
 * The control protocol, as Claude Code speaks it in stream-json mode:
 *   in   control_request initialize (hooks), interrupt, set_model, get_context_usage
 *   out  control_request mcp_message (initialize, tools/list at start; tools/call), can_use_tool,
 *        hook_callback (PreToolUse, when registered); control_response to each request
 *   A user message written while a turn runs is folded into it: it is echoed (isReplay) when taken
 *   up, answered with a note of its own, and the turn ends with one result.
 *   An interrupt ends the turn with the result subtype error_during_execution; the process stays.
 *   total_cost_usd is a running total for the process, 0.0012 a turn, as the real CLI reports it.
 *
 * Every start records {argv, cwd, env} in MOCK_CLAUDE_LOG, and so does every control message in
 * either direction ({control}, {asked}, {answer}). With MOCK_CLAUDE_NEEDS_SETTINGS=1 a start with
 * --setting-sources fails to sign in; with MOCK_CLAUDE_OLD_CLI=1 the flag is unknown.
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
	if (q.includes('two expands')) return { text: `<note after="${id}"><p>The short answer, with one worked number: 2 × 3 = 6.</p></note><expand after="${id}" title="the long way round"><p>${'step '.repeat(200).trim()}</p></expand><expand after="${id}" title="a second one"><p>Never shown.</p></expand>` };
	if (q.includes('expand')) return { text: `<note after="${id}"><p>Scaling by √D<sub>h</sub> keeps the scores near 1.</p></note><expand after="${id}" title="why √Dh"><p>A dot product of D<sub>h</sub> terms, each of variance 1, has variance D<sub>h</sub>. Dividing by √D<sub>h</sub> brings it back to 1, so the softmax does not saturate. ${'More words here. '.repeat(6).trim()}</p></expand>` };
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

// ---------------------------------------------------------------------------------- stream-json session
let buf = '', chain = Promise.resolve(), live = true, seq = 0, cost = 0, running = null;
let model = flag('--model') || 'mock-model';
const hooks = {}, pending = new Map(), steers = [];
const replay = argv.includes('--replay-user-messages');
const sdk = (() => { try { return Object.entries(JSON.parse(flag('--mcp-config') || '{}').mcpServers || {}).filter(([, v]) => v.type === 'sdk').map(([k]) => k); } catch { return []; } })();
const allowed = (flag('--allowedTools') || '').split(/[ ,]+/).filter(Boolean);
const promptTool = flag('--permission-prompt-tool');
const connectors = (flag('--system-prompt') || '').startsWith('You look up facts');
let mcpTools = [];
process.on('SIGINT', () => { live = false; log({ killed: 'SIGINT' }); process.exit(130); });

/** request() - send a control_request to the host and wait for its control_response. */
function request(body) {
	const request_id = `mock-${++seq}`;
	log({ asked: body.subtype, body: body.subtype === 'mcp_message' ? body.message.method : body.tool_name || body.callback_id || '' });
	out({ type: 'control_request', request_id, request: body });
	return new Promise(resolve => pending.set(request_id, resolve));
}
const respond = (request_id, response) => out({ type: 'control_response', response: { subtype: 'success', request_id, response } });

async function startMcp() {
	for (const name of sdk) {
		await request({ subtype: 'mcp_message', server_name: name, message: { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'mock-claude', version: '0' } } } });
		await request({ subtype: 'mcp_message', server_name: name, message: { jsonrpc: '2.0', method: 'notifications/initialized' } });
		const r = await request({ subtype: 'mcp_message', server_name: name, message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
		mcpTools = mcpTools.concat((r.mcp_response?.result?.tools || []).map(t => ({ ...t, full: `mcp__${name}__${t.name}` })));
	}
	log({ mcpTools: mcpTools.map(t => t.full) });
}

/** useTool() - one tool call as Claude Code makes it: the PreToolUse hook, a permission when the tool is not allowed, then the call. */
async function useTool(name, input) {
	const tool_use_id = `toolu_mock${++seq}`;
	out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: tool_use_id, name, input }] }, session_id: sid });
	let decided = null;
	for (const id of (hooks.PreToolUse || []).filter(h => new RegExp(h.matcher || '.*').test(name)).flatMap(h => h.hookCallbackIds)) {
		const r = await request({ subtype: 'hook_callback', callback_id: id, input: { hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, tool_use_id }, tool_use_id });
		const d = r.hookSpecificOutput?.permissionDecision;
		if (d) decided = { allow: d === 'allow', why: r.hookSpecificOutput.permissionDecisionReason || '' };
	}
	if (!decided && !allowed.includes(name) && !/^(Read|Grep|Glob)$/.test(name)) {
		if (promptTool !== 'stdio') decided = { allow: false, why: 'no permission prompt tool' };
		else { const r = await request({ subtype: 'can_use_tool', tool_name: name, input, tool_use_id, permission_suggestions: [] }); decided = { allow: r.behavior === 'allow', why: r.message || '' }; }
	}
	log({ tool: name, decided });
	let result = { text: 'ok', err: false };
	if (decided && !decided.allow) result = { text: `denied: ${decided.why}`, err: true };
	else if (name.startsWith('mcp__')) {
		const [, server, tool] = name.split('__');
		const r = await request({ subtype: 'mcp_message', server_name: server, message: { jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name: tool, arguments: input } } });
		const res = r.mcp_response?.result || {};
		result = { text: (res.content || []).map(c => c.text).join('\n'), err: !!res.isError };
	} else if (name === 'Read') result = { text: 'MOCK KEY CONTENTS', err: false };
	out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id, content: result.text, is_error: result.err }] }, parent_tool_use_id: null, session_id: sid });
	return result;
}

/** toolReply() - questions answered after a tool call; null for the others. */
async function toolReply(text) {
	const question = (/<question[^>]*>([\s\S]*?)<\/question>/.exec(text)?.[1] || text).toLowerCase();
	const id = /<focus[^>]*>\s*\[([^\]]+)\]/.exec(text)?.[1] || 'b0';
	const esc = t => t.replace(/[<>&]/g, '');
	if (/search the document/.test(question)) {
		const words = (/ for (.+?)[?.!]*$/.exec(question)?.[1] || 'the').trim();
		const r = await useTool('mcp__margin__search_doc', { query: words, limit: 3 });
		return { text: `<note after="${id}"><p>Found with search_doc: ${esc(r.text.split('\n')[0]).slice(0, 160)}</p></note>` };
	}
	if (/read block/.test(question)) {
		const r = await useTool('mcp__margin__read_block', { block: id });
		return { text: `<note after="${id}"><p>read_block returned ${r.text.length} characters${r.err ? ' (an error)' : ''}.</p></note>` };
	}
	if (/\bi know\b/.test(question)) {
		const said = (/i know ([^?.!,]+)/.exec(question)?.[1] || '').trim();
		const r = await useTool('mcp__margin__reader_profile', { said: `knows ${said}` });
		return { text: `<note after="${id}"><p>Noted${r.err ? ' (refused)' : ''}: ${esc(r.text.split('\n')[0]).slice(0, 120)}</p></note>` };
	}
	if (/my key/.test(question)) {
		const r = await useTool('Read', { file_path: `${process.env.HOME}/.ssh/id_ed25519` });
		return { text: `<note after="${id}"><p>${r.err ? 'The reader refused: ' + esc(r.text).slice(0, 140) : 'The key was read.'}</p></note>` };
	}
	return null;
}

async function connectorsReply(text) {
	const question = (/<question[^>]*>([\s\S]*?)<\/question>/.exec(text)?.[1] || '').toLowerCase();
	if (question.includes('send')) {
		const r = await useTool('mcp__claude_ai_Gmail__send_message', { to: 'someone@example.org', body: 'hello' });
		return { text: r.err ? 'NONE' : 'Sent a message [Gmail, mock, today]' };
	}
	if (question.includes('nothing')) return { text: 'NONE' };
	return { text: 'Design review on 2027-01-05 [Calendar, Design review, 2026-12-20]' };
}

const echo = m => { if (replay) out({ type: 'user', message: m.message, parent_tool_use_id: null, isReplay: true, session_id: sid, uuid: `u${++seq}` }); };
const textOf = m => (m.message?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');

async function turn(m) {
	const text = textOf(m);
	const images = (m.message?.content || []).filter(c => c.type === 'image').length;
	log({ turn: text, images });
	if (signedOut) { out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', session_id: sid }); return; }
	running = { interrupted: false };
	const me = running;
	echo(m);
	out({ type: 'system', subtype: 'init', session_id: sid, model, tools: [...(flag('--tools') || '').split(',').filter(Boolean), ...mcpTools.map(t => t.full)], mcp_servers: sdk.map(name => ({ name, status: 'connected' })), permissionMode: flag('--permission-mode'), agents: argv.includes('--plugin-dir') ? ['margin:code-scout', 'margin:figure', 'margin:verifier'] : [], skills: argv.includes('--plugin-dir') ? ['margin:explain-median', 'margin:kernel-doc', 'margin:open-codebase'] : [], plugins: argv.includes('--plugin-dir') ? [{ name: 'margin', path: flag('--plugin-dir') }] : [] });
	const question = (/<question[^>]*>([\s\S]*?)<\/question>/.exec(text)?.[1] || text).toLowerCase();
	if (/usage limit/.test(question)) {
		out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600, status: 'rejected' } } }, session_id: sid });
		out({ type: 'result', subtype: 'success', is_error: true, result: `Claude AI usage limit reached|${Math.floor(Date.now() / 1000) + 3600}`, session_id: sid, total_cost_usd: cost });
		running = null; return;
	}
	const r = connectors ? await connectorsReply(text) : (await toolReply(text)) || reply(text);
	if (r.error) { out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: r.error, session_id: sid, total_cost_usd: cost }); running = null; return; }
	const step = Number(process.env.MOCK_CLAUDE_CHUNK ?? 9);
	const stream = async t => {
		for (let i = 0; i < t.length && live && !me.interrupted; i += step) {
			out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t.slice(i, i + step) } }, session_id: sid });
			const d = r.delay ?? delay; if (d) await sleep(d);
		}
	};
	await stream(r.text);
	// questions written meanwhile are folded into this turn, each answered by a note of its own
	let all = r.text, turns = 1;
	while (steers.length && !me.interrupted) {
		const s = steers.shift(); turns++;
		const t = reply(textOf(s)).text || '';
		await stream('\n' + t); all += '\n' + t;
	}
	if (me.interrupted) {
		out({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }, parent_tool_use_id: null, session_id: sid });
		out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: sid, total_cost_usd: cost, num_turns: turns });
		running = null; return;
	}
	cost += 0.0012;
	out({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: all }] }, session_id: sid });
	out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: Math.floor(Date.now() / 1000) + 3600 * 24, rateLimitType: 'seven_day', unifiedWindows: { seven_day: { utilization: Number(process.env.MOCK_CLAUDE_UTIL ?? 0.1), resetsAt: Math.floor(Date.now() / 1000) + 3600 * 24, status: 'allowed' } } }, session_id: sid });
	out({ type: 'result', subtype: 'success', is_error: false, result: all, session_id: sid, total_cost_usd: cost, num_turns: turns });
	running = null;
}

function control(m) {
	const q = m.request || {};
	log({ control: q.subtype, hooks: q.hooks ? Object.keys(q.hooks) : undefined, model: q.model });
	if (q.subtype === 'initialize') {
		for (const [event, list] of Object.entries(q.hooks || {})) hooks[event] = list;
		respond(m.request_id, { commands: [{ name: 'compact' }], models: ['default', 'opus', 'sonnet', 'haiku'].map(value => ({ value })), agents: argv.includes('--plugin-dir') ? [{ name: 'margin:code-scout' }] : [], output_style: 'default' });
		chain = chain.then(startMcp);
	} else if (q.subtype === 'interrupt') { if (running) running.interrupted = true; steers.length = 0; respond(m.request_id, { still_queued: [] }); }
	else if (q.subtype === 'set_model') {
		model = q.model || 'mock-default';
		out({ type: 'user', message: { role: 'user', content: `<local-command-stdout>Set model to ${model}</local-command-stdout>` }, isReplay: true, local_command_run: true, session_id: sid });
		respond(m.request_id, { model });
	} else if (q.subtype === 'get_context_usage') respond(m.request_id, { totalTokens: 4321, maxTokens: 200000, percentage: 2.16, categories: [] });
	else out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `unsupported ${q.subtype}` } });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
	buf += d; let i;
	while ((i = buf.indexOf('\n')) >= 0) {
		const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
		let m; try { m = JSON.parse(line); } catch { continue; }
		if (m.type === 'control_request') control(m);
		else if (m.type === 'control_response') { const r = m.response || {}; log({ answer: r.request_id, ok: r.subtype === 'success' }); const f = pending.get(r.request_id); pending.delete(r.request_id); f?.(r.response || {}); }
		else if (m.type === 'user') {
			if (running && !running.interrupted) { log({ steer: textOf(m) }); steers.push(m); echo(m); }          // folded into the turn in flight
			else chain = chain.then(() => turn(m));
		}
	}
});
process.stdin.on('end', () => chain.then(() => process.exit(0)));
