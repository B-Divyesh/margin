/**
 * coach.mjs - the numbers of the coach and where its outputs go, as Markdown tables.
 *
 *   node scripts/coach.mjs
 *
 * The numbers live in one place (web/lib/coach.js: DEFAULTS, EAGER, PAGE) and the places are
 * decided by placeOf() there. This script prints both, so the tables of README section 7.10 are
 * copied from the program and not typed. The server's ceilings are taken at their defaults
 * (coach.maxPerHour 20, coach.minGapSeconds 15).
 */
import { configFor, placeOf } from '../web/lib/coach.js';

const server = { maxPerHour: 20, minGapSeconds: 15 };
const calm = configFor('calm', server), eager = configFor('eager', server);
const s = ms => (ms % 60000 === 0 && ms >= 120000 ? `${ms / 60000} min` : `${ms / 1000} s`);
/** [name in web/lib/coach.js, how to print it, what it is] */
const ROWS = [
	['typingMs', s, 'A key within this time: the reader is typing. Nothing is asked, nothing new is drawn.'],
	['pauseMs', s, 'No key for this long after typing: a pause.'],
	['pauseMinLines', String, 'Lines changed since the last coach turn that make a pause worth a turn.'],
	['saveMinLines', String, 'The same for a save.'],
	['saveWindowMs', s, 'A save counts for this long.'],
	['failSettleMs', s, 'The terminal is quiet this long after a failed command.'],
	['minGapMs', s, 'From any coach request to the next one at a pause or a save.'],
	['minGapFailMs', s, 'From any coach request to one after a failed command.'],
	['maxPerHour', String, 'Requests at a pause or a save, in any 60 minutes.'],
	['maxFailPerHour', String, 'Requests after a failed command, in any 60 minutes.'],
	['shownGapMs', s, 'From one hint nobody asked for to the next.'],
	['maxShownPerHour', String, 'Hints shown at a pause or a save, in any 60 minutes.'],
	['holdFailMs', s, 'A hint after a failure that arrives while the reader types waits this long at most.'],
	['replyTimeoutMs', s, 'A request without a reply is given up.'],
	['backoffDismiss', v => `x${v}`, 'A hint closed with x: the pause and the gaps grow by this factor.'],
	['backoffIgnore', v => `x${v}`, 'A hint left alone until it goes: the same, smaller.'],
	['pauseMaxMs', s, 'The pause never grows beyond this.'],
	['gapMaxMs', s, 'The gap never grows beyond this.'],
	['quietAfter', String, 'Hints closed with x ...'],
	['quietWindowMs', s, '... within this time ...'],
	['quietMs', s, '... make the coach quiet for this long.'],
	['awayMs', s, 'No input for this long: the reader is away. Nothing is asked.'],
	['passageMs', s, 'The caret rests this long before the passage of its code is looked up.'],
	['followGapMs', s, 'The document is scrolled to follow the code at most once in this time.'],
	['followHoldMs', s, 'After the reader scrolled the document by hand it is not scrolled for this long.'],
	['hintMs', s, 'A hint nobody touched goes after this long (ignored).'],
	['acceptMs', s, 'The hinted line edited within this time: accepted.'],
	['linkMs', s, 'A passage offered as a link stays this long.'],
	['backMs', s, 'The way back after a scroll is offered this long.'],
	['notesPerHour', String, 'Notes a coach turn may write into the document, in any 60 minutes.'],
];
console.log('| Name | calm | eager | Meaning |\n|------|------|-------|---------|');
for (const [k, f, what] of ROWS) console.log(`| \`${k}\` | ${f(calm[k])} | ${eager[k] === calm[k] ? '' : f(eager[k])} | ${what} |`);
const missing = Object.keys(calm).filter(k => typeof calm[k] === 'number' && !ROWS.some(r => r[0] === k));
if (missing.length) { console.error('not in the table: ' + missing.join(', ')); process.exit(1); }

/** [the output, what the page knows, in words] */
const CASES = [
	[{ tag: 'hint', file: 'a.py' }, { coach: true, file: 'a.py', codeShown: true }, 'the file is on screen'],
	[{ tag: 'hint', file: 'b.py' }, { coach: true, file: 'a.py', codeShown: true }, 'another file is on screen'],
	[{ tag: 'hint', file: 'a.py' }, { coach: true, file: 'a.py', codeShown: false }, 'the Terminal or the Machine tab is in front'],
	[{ tag: 'goto', block: 'b2' }, { coach: true, side: 'side', scrollOk: true }, 'coach turn; the reader works in the Workspace'],
	[{ tag: 'goto', block: 'b2' }, { coach: true, side: 'doc', scrollOk: true }, 'coach turn; the reader is in the document'],
	[{ tag: 'goto', block: 'b2' }, { coach: true, side: 'side', scrollOk: false }, 'coach turn; the reader scrolled the document by hand less than 20 s ago'],
	[{ tag: 'goto', block: 'b2' }, { coach: true, side: null, scrollOk: true }, 'coach turn; where the reader is cannot be told'],
	[{ tag: 'goto', block: 'b2' }, { coach: false, side: 'doc' }, 'the reader asked'],
	[{ tag: 'note', block: 'b2' }, { reading: ['b7', 'b8', 'b9'] }, 'coach turn; the reader reads another passage, or is in the Workspace'],
	[{ tag: 'note', block: 'b8' }, { reading: ['b7', 'b8', 'b9'] }, 'coach turn; the reader reads that passage or one beside it'],
];
console.log('\n| Output | Situation | `place` | `mark` |\n|--------|-----------|---------|--------|');
for (const [out, at, words] of CASES) { const p = placeOf(out, at); console.log(`| \`${out.tag}\` | ${words} | \`${p.place}\` | ${p.mark ? `\`${p.mark}\`` : ''} |`); }
