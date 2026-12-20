# Margin

    Date:          2026-12-19
    Source files:  src/*.rs (server), web/ (user interface), test/ (tests)
    Platform:      Linux, a Chromium-based browser, the Claude Code command line tool

Margin is a document reader in which Claude writes inside the document. This file describes what
it does, how it is built, how to run it, and what was measured.

**Key points**

- Open an HTML, Markdown or text file. Click a passage (or look at it), ask, and the answer is
  written between the lines in a second colour. Everything Claude wrote can be hidden at once, or
  only what it wrote in the last N minutes, hours, days, weeks or months.
- Answers come from the Claude account already signed into Claude Code on this machine. Margin
  holds no Claude API key.
- One 1.87 MB binary serves the whole interface. Idle it uses 5.8 MB of memory.

## Map

      ┌──────────────────────── browser window (--app) ────────────────────────┐
      │ toolbar: Edits [Show|Hide last N unit|Hide all]   Audio  Eyes  Workspace│
      │ ┌───────────── document (iframe, scripts off) ──────────┐ ┌─ side ────┐ │
      │ │ original text                                         │ │ code      │ │
      │ │ ▌note written by Claude, second colour                │ │ terminal  │ │
      │ │ original text   ◀ pointer + caption                   │ │ machine   │ │
      │ └────────────────────────────────────────────────────────┘ └───────────┘ │
      │ ask bar: [passage in focus]  type, or hold Space and talk               │
      └───────────────┬──────────────────────────────────────────────────────────┘
                      │ HTTP + server-sent events, 127.0.0.1 only, token cookie
      ┌───────────────┴───────────────┐
      │ margin (Rust, one process)    │──stdin/stdout──▶ claude -p (stream-json)   your subscription
      │ files, edits, sessions        │──HTTPS─────────▶ Mistral Voxtral           only when used
      └───────────────────────────────┘

| Section | Subject |
|---------|---------|
| 1 | Install and run |
| 2 | Reading and asking |
| 3 | Hiding edits |
| 4 | Speech |
| 5 | Pointer and animated explainers |
| 6 | Eye tracking |
| 7 | Workspace |
| 8 | Design and security |
| 9 | Measurements |
| 10 | Tests |
| 11 | Limits |

## 1. Install and run

Requirements: Rust 1.80 or later, a Chromium-based browser (Brave, Chromium, Chrome), and
`claude` (Claude Code) signed in. Node.js is needed only to run the tests and to fetch the
eye-tracking model.

    cargo build --release                 # produces target/release/margin
    scripts/install.sh                    # ~/.local/bin/margin and an "Open with" entry
    margin path/to/document.html          # starts the server if needed, opens a window
    margin status | stop                  # server state; stop it

`scripts/install.sh` writes only inside the home directory. It adds Margin to the "Open with"
list of file managers and does not change what opens a file on double click.

| Option | Effect |
|--------|--------|
| (none) | Copy the binary and the eye-tracking files. |
| `--link` | Link to the checkout instead, so a rebuild is live at once. |
| `--markdown` | Offer Margin for Markdown files even when that makes it their default. |
| `--remove` | Take everything out again. Notes are kept. |

Note: a desktop entry in the home directory becomes the default for every file type it lists
that has no default set. The script checks each type after installing and takes back those
where Margin became the default. On a machine with a default browser and no default for
Markdown, Margin is therefore offered for HTML files only, unless `--markdown` is given.
`margin FILE` opens any HTML, Markdown or text file regardless.

Optional parts:

    npm install && npm run vendor         # eye tracking: downloads the face model (17 MB, not in git)
    echo 'MISTRAL_API_KEY=...' > ~/.config/margin/env && chmod 600 ~/.config/margin/env    # speech

Configuration is `~/.config/margin/config.json`; every key is optional.

| Key | Default | Meaning |
|-----|---------|---------|
| `claude.effort` | `"low"` | Reasoning effort for ordinary questions. The **Deeper** button uses `high` for one question. |
| `claude.model` | `""` | Model alias passed to Claude Code; empty means its default. |
| `claude.prewarm` | `false` | Start Claude Code when a document opens. Measured to save nothing (section 9.2) while holding 146 MB. |
| `claude.idleMinutes` | `10` | Close an unused Claude Code process after this long. |
| `voice.envFiles` | `["~/.config/margin/env"]` | Files searched for `MISTRAL_API_KEY`. |
| `voice.voice` | `"Paul - Neutral"` | Voxtral voice name. |
| `port` | `47821` | Fixed, so the browser remembers camera and microphone permission. |
| `browser` | `""` | Browser command; empty means the first of brave, chromium, google-chrome found. |
| `projectRoots` | `[]` | Directories that hold your repositories, searched for the project a document refers to (section 7.1). |
| `editor` | `"builtin"` | Command for **Open in editor**, with `{file}` and `{line}`. |
| `follow.enabled`, `follow.maxPerHour` | `true`, `40` | Background Claude calls that link a specification to code (section 7.3). |
| `remote.shareHosts` | `false` | Whether ssh host aliases may be named in what Claude is told. |
| `screen.command` | `"grim -"` | Screenshot command for the opt-in screen sharing; must write a PNG to standard output. |

## 2. Reading and asking

Block
: A paragraph, heading, list item, table, figure or code block of the document. Margin gives
  each block an identifier derived from its text.

Focus
: The block the next question is about. Chosen in this order: selected text, a fresh gaze
  estimate, the last click, the mouse pointer, the line at 38 % of the window height.

Edit
: Something Claude added. Six kinds exist.

| Edit | Effect |
|------|--------|
| note | New text after a block. |
| rewrite | A clearer version of a block. The original is kept and shown struck through on demand. |
| gloss | A phrase is underlined; its meaning appears beside it. |
| draw | An inline SVG figure after a block. |
| scene | An animated explainer after a block (section 5). |
| point | Nothing is stored: a pointer flies to a phrase and captions it (section 5). |

Keys: `/` focuses the ask box, `Enter` asks, `Esc` stops, `h` hides or shows all edits, `Space`
held talks (section 4), `Space` tapped pages down. Each edit has a `×` that removes it.

The document is never modified on disk. Edits are stored in
`~/.local/share/margin/docs/<id>/edits.json` and re-applied when the document is opened again.

### 2.1 How an edit is marked

**Key points**

- One second colour, the accent, marks what Claude wrote and nothing else. The marker of the
  block in focus is grey.
- No edit is marked by colour alone: each has a rule, an underline or a label as well.
- The colours are chosen from the page as it is painted, light or dark. Every text of Claude's
  reaches a contrast of 4.5:1 (section 2.3).

      The author's paragraph.
      ▌CLAUDE · 10:47  A note stands after the block it answers.                 [×]
      ▌CLAUDE REWROTE · 10:52  A rewrite stands in place of its block.  [original] [×]
      The author's words, some underlined (their meaning, in line) [×] and the rest.
    ⋮ A block whose edits are hidden by the filter (section 3).

| Edit | Mark besides the colour | Label | Controls |
|------|-------------------------|-------|----------|
| note | rule on the left, tinted ground | `Claude · 10:47` | `×` |
| rewrite | rule on the left, tinted ground | `Claude rewrote · 10:47` | `original`, `×` |
| gloss | dotted underline; the words keep the author's colour | none: the meaning follows the words | the phrase is a button; `×` after the open meaning |
| draw, scene | rule on the left, tinted ground | `Claude · 10:47`, on a line of its own | `×` |
| command (section 7.5) | rule on the left, tinted ground | `Claude · 10:47` | `Put in terminal`, `×` |
| question back | dashed rule, tinted ground | `Claude asks · 10:47` | `×` |

Label
: Who wrote the edit and when. It is set in the face of the text around it and run in with the
  first line, so it costs no line. An edit of today shows the time, an older one the date
  ("17 Dec"), one of another year the year too. The full date and the question are in its
  tooltip. The label cannot be selected: copying a note copies Claude's words only.

Gloss
: A new gloss arrives open: the meaning stands after the phrase, on Claude's ground. A click on
  the phrase closes and opens it; so do `Enter` and `Space` while the phrase holds the
  keyboard. A gloss loaded from the store is closed; the pointer on it shows the meaning in a
  box.

original
: A button on every rewrite. It shows the author's block, struck through, above the rewrite,
  and hides it again. The state belongs to the edit and is not stored.

A note on a list item stands inside the item, so the list keeps its shape. A rewrite hides the
item it replaces; while one shows, the notes of the item stand inside the rewrite.

The `×` is a target of 24 × 24 px. It shows on the edit under the pointer, on the edit under the
focus marker and on the edit that holds the keyboard. An edit that is still being written has
none and cannot be removed: `Esc` stops it.

### 2.2 Removing an edit and bringing it back

Removing an edit shows "Edit removed. Undo (u)" for 8 s. The button in that message brings the
edit back to its place with its original time. Removals are undone newest first, also after
the message is gone, until the window is closed.

The store never deletes a record. A removed edit keeps its record with `"removed": true`.
Undo sends `PATCH /api/doc/<id>/edits/<edit>` with `{"removed": false}`; the store drops the
key, and the record is what it was before the removal.

The key table of the interface calls three functions.

| Function | Effect | Return |
|----------|--------|--------|
| `view.nextEdit(dir)` | Moves the focus marker and the keyboard to the next (`dir` = 1) or the previous (-1) edit in page order and scrolls it into view. While a filter hides edits, the ticks are stops too (section 3). An edit in a folded part of the page is not a stop. | `false` at the last or first stop |
| `app.removeEdit(id)` | Removes an edit. Without `id`: the edit under the focus marker, `view.editAtFocus()`. | a promise of `true`, or of `false` when there is no such edit or it is still being written |
| `app.undoRemove()` | Brings back the edit removed last in this document. | a promise of `true`, or of `false` when none is left |

### 2.3 Colours

Claude's palette is chosen from the page as it is painted, not from the colour scheme the page
declares: a page that is dark by its own style sheet declares nothing.

`measureTone()` walks up from the content to the first opaque background and computes its
relative luminance. A page that paints no background stands on the browser's canvas, whose
colour is read. A colour the page wrote in another colour space (`oklch()`, `lab()`,
`color(display-p3 ...)`) is converted to sRGB by the browser first. The measurement is repeated
when the colour scheme of the desktop changes.

Relative luminance states how light a colour is, from 0 (black) to 1 (white).

    L = 0.2126 R + 0.7152 G + 0.0722 B

where

- R, G, B: red, green and blue of the colour, each made linear: `c / 12.92` for `c ≤ 0.04045`,
  else `((c + 0.055) / 1.055)^2.4`, with c the channel divided by 255.

The contrast of two colours is the ratio of their luminances, each raised by 0.05.

    ratio = (L₁ + 0.05) / (L₂ + 0.05)

where

- L₁: the luminance of the lighter colour.
- L₂: the luminance of the darker colour.

A ground with L < 0.18 gets the dark palette, any other the light one. At L = 0.179 white text
and black text have the same contrast: `1.05 / (L + 0.05) = (L + 0.05) / 0.05`.

Program output of `node scripts/contrast.mjs` (text needs 4.5, a rule or a marker 3):

    ground   what                                  L     palette
    #ffffff  white paper                         1.0000  light
    #767676  mid grey, just above the limit      0.1812  light
    #757575  mid grey, just below the limit      0.1779  dark
    #121212  the browser's dark canvas           0.0060  dark
    #111111  test/fixtures/dark.html             0.0056  dark

    #111111: c = 17/255 = 0.0667; linear = ((c + 0.055)/1.055)^2.4 = 0.00561; L = (0.2126 + 0.7152 + 0.0722) x 0.00561 = 0.0056
    #4f1f80 on #f7f1fc: L = 0.0420 and 0.8971; ratio = (0.8971 + 0.05)/(0.0420 + 0.05) = 10.29

    tone   pair                                        colours               ratio  needs
    light  text of a note, a rewrite, an open gloss    #4f1f80 on #f7f1fc    10.29  4.5
    light  label "Claude · 10:47"                      #6d28a8 on #f7f1fc     7.52  4.5
    light  code inside a note                          #4f1f80 on #efe4f8     9.31  4.5
    light  "original", pressed                         #f7f1fc on #6d28a8     7.52  4.5
    light  labels inside an explainer (80 %)           #4f1f80 on #f7f1fc     6.09  4.5
    light  step counter of an explainer (75 %)         #4f1f80 on #f7f1fc     5.31  4.5
    light  hint under a pointer caption (70 %)         #4f1f80 on #f7f1fc     4.64  4.5
    light  rule, underline, tick on the page           #6d28a8 on #ffffff     8.34  3
    light  rule against Claude's ground                #6d28a8 on #f7f1fc     7.52  3
    light  marker of the passage in focus (90 %)       #5f6b7a on #ffffff     4.37  3
    dark   text of a note, a rewrite, an open gloss    #dcc6fb on #261c36    10.38  4.5
    dark   label "Claude · 10:47"                      #c9a0f7 on #261c36     7.57  4.5
    dark   code inside a note                          #dcc6fb on #1b1326    11.57  4.5
    dark   "original", pressed                         #261c36 on #c9a0f7     7.57  4.5
    dark   labels inside an explainer (80 %)           #dcc6fb on #261c36     7.13  4.5
    dark   step counter of an explainer (75 %)         #dcc6fb on #261c36     6.44  4.5
    dark   hint under a pointer caption (70 %)         #dcc6fb on #261c36     5.79  4.5
    dark   rule, underline, tick on the page           #c9a0f7 on #121212     8.79  3
    dark   rule against Claude's ground                #c9a0f7 on #261c36     7.57  3
    dark   marker of the passage in focus (90 %)       #9aa7b5 on #121212     6.39  3

`test/e2e/edits.test.js` measures the same in a browser: on a white page, on a page that is dark
by its own style sheet and on a page with no colours in the dark scheme, the contrast of every
piece of text in every kind of edit is computed from the painted colours and is at least 4.5.

Warning: a page whose background is a picture or a gradient cannot be measured. It is judged by
the colour of its text: light text means a dark page.

## 3. Hiding edits

The toolbar control has three positions.

| Position | Shows |
|----------|-------|
| Show | The document with every edit. |
| Hide last N unit | Edits older than N units. N is typed; the unit is min, hours, days, weeks or months. |
| Hide all | The original document only. |

An edit made 12 minutes ago is hidden by "Hide last 30 min" and shown by "Hide last 10 min". The
view updates by itself at the moment an edit ages past the limit.

Tick
: Three accent dots in the left gutter of a block that holds hidden edits, titled
  "2 edits by Claude hidden". A click on it shows the edits of that block; so do `Enter` and
  `Space` while it holds the keyboard. They stay shown until the filter changes.

A block in a folded part of the page (a closed `<details>`) shows its tick when that part is
opened.

The ticks lie outside the text flow. Under "Hide all" the text of the page, and the position and
size of every block, are the author's; `test/e2e/edits.test.js` compares them block by block
with the page before any edit.

An answer that arrives while a filter hides edits is shown: the reader has just asked for it. It
is hidden like the others when the filter changes or the document is opened again.

## 4. Speech

Speech is off until **Audio** is pressed. With audio off, no request is sent to the speech
service. With audio on, each finished note is read aloud; the first sentence is requested alone
so that sound starts early, and identical sentences are served from a disk cache.

Holding `Space` for 230 ms or longer records the microphone; releasing it sends the recording
for transcription and asks the transcribed question about the block in focus. `Esc` cancels.

Note: the key is read at run time from the environment or from `voice.envFiles`. It stays in
the server process: it is not sent to the page, not logged, and not written to any file.

## 5. Pointer and animated explainers

When Claude refers to a place ("it is defined here"), a pointer flies there along an eased,
slightly bowed path, outlines the phrase, and shows a caption beside it. The caption is placed
on the side that covers neither the phrase nor the lines the reader is looking at.

A scene is a small storyboard: boxes, circles, arrows, text and matrices, shown and changed
step by step with a caption per step. It plays at 1.5× by default; the control cycles 1×, 1.5×,
2×, and Prev, Play and Next step through it. With audio on, each caption is spoken and the
picture waits for the voice.

Note: when the system asks for reduced motion (`prefers-reduced-motion: reduce`), the pointer
appears at its target without a flight, the view jumps to a new edit instead of gliding, and a
scene waits for Play.

## 6. Eye tracking

**Eyes** opens the camera at 320×240 and reduces each frame to ten numbers: the position of the
irises in the eyes, the eye opening, and stand-ins for head pose. Frames are not stored and do
not leave the page.

    camera frame ─▶ face landmarks ─▶ 10 numbers ─▶ calibration ─▶ point on the page
                                         │                             ├─▶ focus for questions
                                         └─▶ blink detector            └─▶ scroll controller

### 6.1 Calibration

Nine dots are shown in turn, about 20 seconds in all. Ridge regression maps the ten numbers to
screen coordinates. The model is then tested on each dot with that dot left out, and the median
error is shown to the reader ("about ±36 px up and down"). The calibration is kept for 14 days
and for the same window size.

### 6.2 Scrolling

The window is divided into three zones. Gaze resting between 25 % and 55 % of the height moves
nothing. Below it the page scrolls down, above it up.

    speed = pace + push
    push  = 0.35·x + 0.006·x²   px/s     x: pixels outside the quiet band
    pace  : the reader's own speed, learned while the line being read keeps sinking below the band

where

- pace makes the page glide at the reading speed instead of moving in steps;
- the position used is the median of the last second of gaze, and a far-away look counts only
  after 600 ms, so a glance or a bad frame moves nothing;
- turning the wheel, pressing a scroll key or dragging the scrollbar silences the controller
  for 1.5 s. Manual scrolling always works.

### 6.3 Triple blink

Three blinks whose first and third onsets lie within 1000 ms pause every eye feature; three
more resume them. While paused the camera stays on, only to see the next gesture. The **Eyes**
button switches the camera off.

### 6.4 Measured on simulated eyes

Warning: the numbers below come from a synthetic face (`test/lib/simeye.js`) driven by a
simulated reader. They show that the arithmetic is stable. They do not show accuracy on a real
face, which was not measured.

Program output, `node --test test/unit/gaze.test.js`, 5 seeds × 4 minutes per row, 10 frames/s:

| Signal | Reader | Line in view | Line position | Reversals | Stop-starts per min | Speed variation |
|--------|--------|-------------:|---------------|----------:|--------------------:|----------------:|
| good (±16 px) | 4.5 s per line | 100 % | 56 % (52–59) | 0 | 0.6 | 40 % |
| good | 3 s per line | 100 % | 56 % (52–61) | 0 | 0.3 | 29 % |
| good | 1.5 s per line | 100 % | 58 % (55–63) | 0 | 0.3 | 20 % |
| good | 0.6 s per line | 100 % | 62 % (58–68) | 0 | 0.3 | 13 % |
| typical (±36 px) | 4.5 s per line | 100 % | 55 % (48–62) | 0 | 3.9 | 82 % |
| typical | 3 s per line | 100 % | 56 % (48–64) | 0 | 0.9 | 59 % |
| typical | 1.5 s per line | 100 % | 58 % (52–67) | 0 | 0.3 | 39 % |
| typical | 0.6 s per line | 100 % | 64 % (55–75) | 0 | 0.3 | 26 % |
| poor (±72 px) | 4.5 s per line | 100 % | 54 % (38–65) | 0 | 6.1 | 180 % |
| poor | 3 s per line | 100 % | 55 % (36–70) | 0 | 5.4 | 147 % |
| poor | 1.5 s per line | 100 % | 59 % (42–72) | 0 | 1.7 | 87 % |
| poor | 0.6 s per line | 95.3 % | 66 % (44–84) | 0 | 0.3 | 57 % |

Before the controller learned the pace, the same test gave 13 to 18 stop-starts per minute at
3 to 4.5 s per line.

| Case (simulated) | Result |
|------------------|--------|
| Natural blinking, 10 hours, 10,522 blinks | 0 false triple blinks |
| Deliberate triple blink, 150 trials | 150 recognised at 10 frames/s; 130 at 7; 42 at 5 |
| Glance of 300–450 ms away from the text | scroll speed changes by at most 14 px/s |
| 56 s stare at mid-screen from rest | page moves 2 px or less |
| Reader stops (3 s per line) | page drifts 60 px more, at rest after 9.3 s |
| Reader stops (1.5 s per line) | page drifts 106 px more, at rest after 12 s |

The same pipeline in the real page, with the synthetic face as the camera (program output,
`test/e2e/gaze.test.js`):

    calibration took 22.5 s; the page reports ±17 px vertical, ±21 px horizontal
    16 s of reading at 40 px/s: page moved 391 px by itself; steady speed 39 px/s; backward steps 0;
      largest step in one frame 1 px; line being read stayed between 63 % and 69 % of the height
    the reader stops and looks at one line: the page drifts 95 px more and is at rest after 3.5 s

### 6.5 Which passage is in focus

One estimate alone picks the block nearest to it. With ±17 px of noise the nearest block
changes from frame to frame, most of all near the boundary between two blocks. Each estimate
therefore only votes: the weights of recent estimates are added, with a time constant of
450 ms, and the block in focus changes only when another block's sum is 1.3 times higher
(`web/lib/vote.js`).

Program output, `node --test test/unit/vote.test.js`: blocks 60 px high, noise ±17 px, 10
estimates per second, mean of 5 runs of 1 minute.

| Reader's line, px inside the block | Changes of focus per minute, one estimate | With the vote | Time on the true block, one estimate | With the vote |
|-----------------------------------:|------------------------------------------:|--------------:|-------------------------------------:|--------------:|
| 30 (the middle) | 96.6 | 0.0 | 92 % | 100 % |
| 15 | 186.6 | 0.8 | 81 % | 100 % |
| 8 | 266.2 | 6.8 | 67 % | 95 % |
| 3 | 295.4 | 20.0 | 57 % | 76 % |

A real move to another block is followed after 300 to 400 ms (median 300 ms, 20 runs). In the
real page, 4 s of looking 8 px inside a passage changed the focus 0 times.

Note: the first column is the estimate fed straight to the choice. In the page the estimate
is smoothed first, so the page before this change flickered less than the table's middle
column; it did flicker, which is how the defect was found (a question went to the passage
next to the one looked at, in 1 of 4 runs of the browser tests).

## 7. Workspace

**Key points**

- When a document opens, Margin decides what kind of document it is and which repository it
  refers to. This step is local: no Claude call, 7 to 35 ms (section 9.4). The toolbar chip shows
  the result, for example `spec · shop`; its tooltip lists the reasons.
- With a project, the side pane shows the code a passage probably refers to and follows the
  passage in focus (click or gaze). Without one, it holds a scratch file in the language of the
  document's own code.
- The pane also has a terminal in the project directory and the machine's load. A question asked
  while the pane is open tells Claude what the editor and the terminal show.

    open document
         │  analyse(): keyword weights, file name, git ancestry, file paths named in the text
         ▼
    kind + project ───────────▶ chip "spec · shop"
         │
         ├─ project, kind spec ──▶ pane opens on the first file the text names;
         │                         one background Claude call links passages to code (7.3)
         ├─ project, other kind ─▶ chip only; a click opens the pane
         └─ no project ──────────▶ scratch directory: scratch file, terminal, run command

### 7.1 What a document is

kind
: One of `spec`, `learning`, `reference`, `ops`, or none. Each kind has a list of weighted
  phrases ("acceptance criteria" 4, "worked example" 3, "runbook" 4, ...). A phrase counts at
  most 6 times. A telling file name (`prd`, `design`, `tutorial`, `readme`, `runbook`, ...) adds 6.
  A kind is stated only when its score is 6 or more and at least 1.5 times the runner-up;
  otherwise the chip says `document` and nothing is assumed.

project
: The repository the document refers to. Each candidate repository collects points; the best
  one with 3 or more points is taken.

| Signal | Points |
|--------|--------|
| The document lies inside the repository | 5 |
| A file path named in the text exists there (per file, at most 10 files) | 2 |
| The text holds a `github.com/owner/name` address equal to the repository's origin | 6 |
| The text names the repository's directory | 2 |

Candidates are the repository the document lies in, the repositories in the document's
directory and in its parent, and the repositories under each `projectRoots` entry.

mode
: `project` when a project was found, else `learning`. In learning mode the workspace is a
  scratch directory, `<data>/work/<document>/`, with one file: `scratch.py`, `scratch.js`,
  `scratch.rs` or `scratch.sh`, chosen by counting language words in the document's text. The
  **Try this code** button adds the code block in focus to that file; the terminal offers the
  command that runs it.

Note: the keyword guess is replaced by Claude's reading when a map is made (7.3). The tooltip
then says "Claude read it as spec".

### 7.2 Code links

The index lists the project's source and text files and its build files such as `Makefile` (at most 4,000; `.git`, `node_modules`, `target`, `dist`,
`build`, `vendor` and hidden directories are skipped) and the line of each definition: a line
that starts with `fn`, `def`, `class`, `function`, `struct`, `enum`, `trait`, `impl`, `func`,
`type`, `interface`, `const`, `static` or `mod`, after optional `pub`, `async`, `export`. The
index is brought up to date when it is more than 3 seconds old; only files whose modification
time changed are read again.

A passage links to:

- the definition of each identifier it writes like code: `name(`, `snake_case` or `camelCase`,
  4 letters or more;
- each file path it names, at the line given (`src/main.rs:42`) or at the start.

When the focus rests on a passage for 700 ms, the editor opens the first link, marks the lines
and states the reason, for example `probably: defines cart_total (lines 3–4)`. Other links are
one click away. The editor does not follow while the reader types in it.

### 7.3 The map: one Claude call per document

Local links cover only passages that name code. For the rest, Margin asks Claude once, in the
background, with the document's blocks and the project's file list. Claude reads the project
with `Read`, `Grep` and `Glob` and answers in a fixed JSON form:

| Field | Content |
|-------|---------|
| `kind` | Claude's reading of the kind of document |
| `links` | passage, file, first and last line, reason (at most 30) |
| `flow` | the main path the document is about: 3 to 7 steps, each with file and lines |
| `commands` | shell commands the project's own files declare (build, test, run) |

Every entry is checked before it is used. A file must exist inside the project. Lines are
limited to the file's length. A command that holds a line break is refused. The text of each
link's first line is stored; when the file changes later, the range moves to the nearest line
with that text, and the link is dropped when no such line is left.

The links are stored for the document (`<data>/docs/<id>/map.json`). The flow and the commands
are stored for the project (`<data>/bundles/<id>.json`) and reused by every document that
refers to it.

The call is made without being asked only for a `spec` with a project, when the document has
no map or the project's HEAD commit changed since. `follow.enabled` turns this off;
`follow.maxPerHour` (default 40) limits it. The **Link to code** button always works.

Measured on the test project with the real service (program output of the last of three runs):

    live map: 10801 ms; kind spec; 6 links; flow "Checkout: address validation and cart total" with 4 steps; commands ["make test","python -m pytest -q"]

### 7.4 The flow card

The flow is drawn as a card of numbered steps. The step whose lines the editor shows, or with
the pane closed the step the passage in focus refers to, is marked. A click on a step shows its
code.

Placement:

- The card sits in the empty margin beside the text column, when that margin is at least
  230 px wide. It never lies on the text.
- It is in the half of the window the reader is not in. It changes half only when the reading
  line passes 62 % (going down) or 38 % (going up) of the height, and at most once in 1.2 s.
- With no margin wide enough, the card is not shown; the same steps sit above the code in the
  pane.

### 7.5 Editor, terminal, machine

| Tab | What it is |
|-----|------------|
| Code | A text area over a syntax-coloured layer (`web/lib/hl.js`, 48 lines). `Ctrl+S` saves. Unsaved text is kept per file while the editor moves between files. A save is refused when the file changed on disk; **Revert** loads the file as it is. **Open in editor** runs the `editor` command, e.g. `alacritty -e nvim +{line} {file}`. |
| Terminal | `$SHELL` on a pseudo-terminal in the project (or scratch) directory. The terminal library is loaded on first use. Commands appear as chips: those the project declares (`Cargo.toml`, `package.json` scripts, `Makefile` targets, `go.mod`, pytest) and those from the map. |
| Machine | Processor and memory load, and each GPU that reports load (`nvidia-smi`, AMD sysfs). With no such GPU, the host aliases of `~/.ssh/config` are offered as `ssh <host>` chips. |

Note: a chip, and a command Claude suggests in a note, is typed onto the prompt. It is never
run for the reader: the reader presses Enter.

When a command's output holds a sign of failure (`Traceback`, `error:`, `command not found`,
`No such file or directory`, `CUDA out of memory`, `FAILED`, ...), the Terminal tab shows an
**Ask about this error** chip. One click asks Claude what went wrong; the last lines of the
terminal go with the question. Nothing is sent before that click. Only output that follows
Enter is read, so text being typed is not taken for a failure.

Screen sharing is off by default. When switched on in the Machine tab, one screenshot is taken
per question with `screen.command` (default `grim -`) and sent with it.

### 7.6 What Claude is told

With the pane open, each question carries a `<workspace>` section (program output of
`scripts/workspace-sample.mjs`):

    <workspace>
    project: shop at /home/me/src/shop (document kind: spec)
    the editor shows shop/cart.py, lines 1-4 of 4:
        1  import math
        2  
        3  def cart_total(items):
        4      return sum(i.price * i.qty for i in items)
    the terminal shows (last lines):
    sh-5.3$ python -c "import shop.cart as c; print(c.cart_total([]))"
    0
    sh-5.3$
    machine: cpu 17.0% of 8 cores; memory 3458 of 7679 MB; gpu: none that reports load
    </workspace>

Host aliases are not included unless `remote.shareHosts` is true. Text that looks like a
credential is replaced by `[hidden]` before it is sent: a word with a well-known key prefix
(`sk-`, `ghp_`, `AKIA`, ...), the word after `Bearer`, the password in `scheme://user:password@host`,
and, in terminal output and settings files, the value after a name such as `API_KEY=` or
`password:`.

Warning: this hiding is a pattern match, not a guarantee. The last 40 lines of the terminal go
with every question asked while the pane is open. Close the pane to send none of it.

### 7.7 Plugins

A plugin is a JavaScript module in `~/.config/margin/plugins/`. The page loads each one after
its own modules and calls `init(app)`. A plugin that fails to start is reported and skipped.

    // ~/.config/margin/plugins/blender.js                    JavaScript
    export function init(app) {
        app.addPane({ id: 'blender', title: 'Blender',        // a tab in the side pane
                      mount: host => { host.textContent = 'scene: Cube, Light, Camera'; } });
        return {
            onDoc: doc => { /* a document opened: doc.title, doc.work.kind, doc.work.project */ },
            onFocus: block => { /* the passage in focus changed */ },
            onAsk: () => ({ extra: [{ name: 'blender', text: 'active object: Cube; mode: EDIT' }] }),
        };
    }

| Hook | Called when | May return |
|------|-------------|------------|
| `onDoc(doc)` | a document opens | |
| `onFocus(block, source)` | the passage in focus changes (`click`, `gaze`, ...) | |
| `onAsk()` | a question is sent | `{ extra: [{ name, text }] }`: text Claude is told with the question (3,000 characters per entry, 6 entries) |
| `onRun(cmd)` | the reader presses a command Claude suggested | `true` if handled |
| `onCodeLink(link)` | Claude points at code | |
| `onEvent(ev)` | the server sends an event for this document | |

Warning: a plugin runs with the page's rights. It can read the open document and send
requests to the local server. Install only plugins you wrote or read.

No Blender plugin is included. The example above is the one the tests load; it shows the
parts such a plugin needs: a pane, text added to every question, and the screenshot option.

## 8. Design and security

- The server is one Rust process: a thread-per-connection HTTP/1.1 server on the standard
  library, `ureq` for HTTPS, `pulldown-cmark` for Markdown, `serde_json`. The interface is plain
  JavaScript modules with no framework and no build step, compressed into the binary.
- It listens on 127.0.0.1 only. Every request needs the token (HttpOnly, SameSite=Strict
  cookie, compared in constant time). The Host header is checked; writes check Origin.
- A document is displayed with `script-src 'none'`: its own scripts never run. Everything
  Claude writes passes through DOMPurify before it reaches the page.
- Claude Code is started with `--tools "Read,Grep,Glob"`, `--permission-mode dontAsk` and no
  MCP servers: it can read files, not change them or run commands.
- The workspace reads and writes files only inside the project or scratch directory (checked
  after resolving symbolic links). The terminal is the reader's own shell with the reader's
  rights; Margin types into it only what the reader clicked, and never presses Enter.

## 9. Measurements

All numbers are from one laptop (Intel i7-8550U, 8 GB, Linux). `scripts/measure.sh` prints 9.1.

### 9.1 Size and start-up (program output)

    binary size:        1867104 bytes
    web UI embedded:    568712 bytes of source, gzip-compressed inside the binary
    process start:      2.53 ms (median of 20 runs of --version)
    server listening:   7.13 ms after exec (median of 5)
    server idle memory: 5768 kB resident, 3 threads

The time to listening varied between 2.4 and 8.8 ms over four runs of the script on this day.

The `margin FILE` command returns in 12 ms when it has to start the server first (one run,
`test/e2e/launch.test.js`).

The first version of the server was written for Node.js: 70.5 MB resident, 93 ms to start. A Go
build of the same probe was 7.1 MB on disk and 10.3 MB resident. Rust was chosen on these numbers.

### 9.2 Latency (real services, `MARGIN_E2E_LIVE=1`)

| Step | Measured |
|------|----------|
| Question to first text, Claude Code started for this question | 1974, 2321, 3182 ms (median 2321) |
| Question to first text, Claude Code started in advance | 2422, 1434, 2358 ms (median 2358) |
| Question to finished note, two sentences | 2.0 to 3.9 s |
| Finished note to first sound (Voxtral) | 2697 and 2386 ms (two runs) |
| Spoken question to text (Voxtral) | 276 and 299 ms (two runs) |

### 9.3 Eye tracking cost

| Measurement | Value |
|-------------|-------|
| Frames processed while reading | 10 per second (20 for half a second after a blink, 4 with no face) |
| Model time per frame, graphics hardware | 20 to 24 ms |
| Model time per frame, software renderer | 36 to 40 ms |
| Processor time of the whole browser, eyes off | 14.8 % of one core |
| The same, eyes on, graphics hardware | 36.8 to 40.8 % |
| The same, eyes on, software renderer path | 47.5 to 49.9 % |

Eye tracking therefore costs about a quarter of one core on this laptop. It costs nothing when
**Eyes** is off: the model is not loaded.

### 9.4 Workspace (program output of `scripts/worktime.mjs`)

Local steps, timed over HTTP from a second process, on two repositories of this machine.

| Step | 820 indexed files | 54 indexed files |
|------|-------------------|------------------|
| Open the document, classify it, find its project | 28.2 and 35.4 ms (two runs) | 6.8 and 28.0 ms (two runs) |
| Index: first build (files and definitions) | 33.6 and 78.5 ms (two runs) | 7.2 ms |
| Index: refresh with nothing changed | 8.0 and 17.3 ms (two runs) | 4.0 ms |
| Links for one passage | median 0.6 ms, 95th percentile 1.4 ms (39 passages) | median 0.8 ms, 95th percentile 1.9 ms (56 passages) |
| Machine state | median 1.1 ms | median 0.7 ms |

The first machine-state request takes 121 ms: processor load is the difference of two samples
120 ms apart. Later requests use the time since the previous one.

The background map call (section 7.3) took 11.8, 9.8 and 10.8 s with the real service (three runs).

## 10. Tests

    cargo test                            # 36 tests: HTTP parser, reply parser, store, speech text,
                                          #   terminal, document triage, index, links, credential hiding
    node --test test/unit/                # 48 tests: time filter, placement, scenes, gaze simulation, focus vote, highlighter, marks
    node --test --test-concurrency=1 test/e2e/     # 74 browser and launcher tests
    MARGIN_E2E_LIVE=1 node --test test/e2e/live.test.js    # 4 tests against the real services

| File | Tests | Subject |
|------|-------|---------|
| `test/e2e/core.test.js` | 13 | open, ask, the six kinds of edit, hiding by time, security headers |
| `test/e2e/edits.test.js` | 18 | marks and labels, gloss as a button, original of a rewrite, notes on a rewritten list item, remove and undo, an edit still being written, ticks, next edit, a folded part of the page, palette and contrast on three pages, pages with a gradient or colours in oklch, reduced motion |
| `test/e2e/voice.test.js` | 8 | audio on and off, hold Space to talk |
| `test/e2e/draw.test.js` | 5 | pointer, caption placement, animated scenes |
| `test/e2e/gaze.test.js` | 9 | calibration, gaze focus, scrolling, triple blink, camera path |
| `test/e2e/work.test.js` | 16 | triage, code links, moved code, editor, terminal, failed command, machine, plugins, flow card, lesson |
| `test/e2e/launch.test.js` | 5 | the `margin` command: start, reuse, errors, stop; the install script in a home of its own |

The browser tests drive the built binary with real mouse and key events. Claude is replaced by
`test/mock-claude.js`, the speech service by a local server, the microphone by a WAV file, the
camera by a video of a still face or by the synthetic face, the browser of the launcher test
by a script that records its arguments. Unit tests never write to the reader's own
directories.

Note: the test browser is started with a switch that makes it report reduced motion.
`draw.test.js` and `edits.test.js` ask for normal motion where they watch something move.

## 11. Limits

- Eye tracking was not tested on a real face. Webcam gaze estimation is typically accurate to
  a paragraph, not to a line.
- The scroll controller keeps gliding for a few seconds after a reader stops (section 6.4).
- Face-model inference runs on the page's main thread and blocks it for 20 to 40 ms per frame.
- Linux only. The window is the user's Chromium-based browser in app mode, not a native window.
- The kind of a document is a keyword guess until Claude has read it. Definitions are found by
  the first word of a line, not by parsing: a definition written in another form is not indexed.
- Not verified: a real screenshot command on a desktop, a GPU that reports load, an ssh
  connection to a remote machine, any plugin for a third-party program such as Blender. The
  tests use a stand-in screenshot command and a stand-in editor.

## References

- Casiez, Roussel, Vogel. "1€ Filter: A Simple Speed-based Low-pass Filter for Noisy Input in
  Interactive Systems." CHI 2012.
- MediaPipe Face Landmarker. https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker
- Claude Code headless mode. https://code.claude.com/docs/en/headless
- Mistral audio API. https://docs.mistral.ai/api/
