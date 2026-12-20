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

## 3. Hiding edits

The toolbar control has three positions.

| Position | Shows |
|----------|-------|
| Show | The document with every edit. |
| Hide last N unit | Edits older than N units. N is typed; the unit is min, hours, days, weeks or months. |
| Hide all | The original document only. |

An edit made 12 minutes ago is hidden by "Hide last 30 min" and shown by "Hide last 10 min". The
view updates by itself at the moment an edit ages past the limit.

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

## 6. Eye tracking

Key points:

- The estimate is a point on the SCREEN, computed from eye and head features by a model that
  scales with the reader's distance. Leaning, sliding, turning and nodding are followed after
  one calibration of about 40 seconds, and every click on a word or a button corrects it.
- The page scrolls in short glides when the gaze rests below the reader's own reading line,
  and never while the reader types or looks at the question line (6.6). When the estimate is
  unsure the page stops scrolling from gaze and says so on the **Eyes** button.
- Every accuracy figure here is simulation. **Settings ▸ Record a test…** and
  `node scripts/gaze-eval.mjs` measure it on the reader's own eyes in three minutes (6.10).

**Eyes** opens the camera at 640×480 and reduces each frame to a record of seven numbers: the
position of the irises in the eyes, the eye opening, three head-pose measures and the distance
between the eyes in the picture. Frames are not stored and do not leave the page.

    camera frame ─▶ face landmarks ─▶ frame record ─▶ fan model + offset ─▶ point on the screen ─▶ point in the window
      640×480        (MediaPipe,        h v ear          learn.js             ± expected error          ├─▶ focus for questions
      10 per s        unsmoothed)       yaw pitch roll                        confidence 0..1           └─▶ scroll rules (6.6)
                           │            iod                    ▲
                           └─▶ blink detector                  └── clicks (anchors), calibration frames

Signal chain:

Camera size
:   **Settings ▸ Camera detail**: low 320×240, medium 640×480 (default), high 1280×720. The
    size the camera actually gave is recorded with the calibration.

No smoothing in the face model
:   MediaPipe low-passes its landmarks when frames arrive at video rate. Margin stamps frames
    100 s apart, which switches that filter off and keeps face tracking. Program output,
    `MARGIN_BIN=target/debug/margin node scripts/gaze-step.mjs` (measured in a headless browser
    on a still portrait, no camera; share of an iris jump visible in the first frame after it):

    | Iris jump | Video timestamps 100 ms apart | As Margin stamps frames | Single images |
    |-----------|------------------------------:|------------------------:|--------------:|
    | 0.71 px sideways (about 1°) | 35 % | 90 % | 118 % |
    | 0.71 px up or down | 55 % | 107 % | 111 % |
    | 2.13 px sideways (about 3°) | 64 % | 85 % | 105 % |
    | 2.13 px up or down | 79 % | 107 % | 98 % |

    Values above 100 % are noise: one frame scatters by 0.1 to 0.4 of a 1° jump. Other runs of
    the first row gave 40 to 43 % and 91 to 98 %.

Frame times
:   Each record carries the time the camera took the frame (`requestVideoFrameCallback`).

Pose matrix and blendshapes
:   Not computed while reading. A test recording switches them on (6.10).

| Section | Subject |
|---------|---------|
| 6.1 to 6.3 | calibration, the model, learning from clicks |
| 6.4, 6.5 | confidence; where the window is on the screen |
| 6.6 | scrolling: the rule, what counts as reading, holds, simulated behaviour |
| 6.7 | the triple-blink gesture |
| 6.8 | simulated accuracy of the estimate |
| 6.9 | which passage is in focus |
| 6.10 | recording yourself; the evaluator and the tuner |

Warning: no part of this was measured on a person. All accuracy figures are simulation under
an assumed noise level until `node scripts/gaze-eval.mjs` has run on a real recording (6.10).

### 6.1 Calibration

Three steps, about 40 seconds (`web/gaze/calib.js`; the screen is `web/gaze/screen.js`).

    1. nine dots, 1 s to settle + 1 s sampled each           where the eyes point
    2. one dot at the centre; the reader moves the head:      how the picture changes when the head moves
       lean in, lean back, slide left, slide right,
       turn left, turn right, chin up, chin down
       (four bars fill: in and back, left and right, turn, nod; ends when full or after 20 s)
    3. four other dots                                        measures the error, shown to the reader

Step 2 can be skipped (key S); the result then says that leaning is followed and turning is
not. Frames are dropped within 150 ms of a blink, when the face is under 60 px wide, in the
first second after a dot moves, when the head moves fast, and when they lie more than three
median deviations from their dot's median. A dot needs 8 frames, a calibration 7 dots.

The result is given in the reader's units (here for a simulated reader):

    Calibrated
    Single estimates scatter by about ±97 px up and down (3 lines of text, 10 % of the window
    height) and ±121 px sideways; held for a second the position is about 0.6 of that.

Above 15 % of the window height it reads "Calibrated, but roughly".

**Calibrate** later adds to what is stored. It offers a top-up of 10 seconds (head movement on
one dot, then three dots), the full procedure, or **Start over**, which clears everything. A
calibration is kept for 14 days after its last extension and for the same screen. One stored by
an earlier version is not used; the calibration screen says why in one line.

### 6.2 The model

The gaze point is where a ray from the eye meets the screen. Seen from the camera, the same eye
rotation moves that point further the further away the reader sits: the rays fan out. The model
states this directly, so distance is not something the regression has to discover.

    x = cx + Z · ( cos ρ · (wx·b) + sin ρ · (wy·b) )
    y = cy + Z · ( −sin ρ · (wx·b) + cos ρ · (wy·b) )

where

- (x, y): the estimate, logical pixels from the top-left corner of the screen;
- (cx, cy): the point all rays start from, fitted; held near the camera's place above the screen;
- Z = iodRef / iodc: the reader's distance relative to the calibration distance;
- iodc = iod / cos(atan(1.571 · yaw)): distance between the eyes in the picture, with the
  shortening by a head turn taken out; iodRef is its median during calibration;
- ρ: the tilt of the head (roll), radians: tilting the head turns the answer with it;
- b = [1, h, v, ear, yaw, pitch]: iris offset sideways and up-down in eye widths, eye opening,
  nose offset sideways and down in eye distances; each minus its calibration mean, over its spread;
- wx, wy: six fitted coefficients each; wx·b = Σⱼ wxⱼ·bⱼ, the sum over the six entries.

Fourteen numbers are fitted (wx, wy, cx, cy) by one ridge system of 14 × 14 = 196 numbers, on
averages per dot and per 300 ms of head movement. Frames whose residual exceeds three times the
median are dropped and the fit repeated once. The error shown to the reader comes from the
check dots, which the fit has not seen.

Program output, `node scripts/gaze-sim.mjs frame`:

    SIMULATION. One frame: person 1, 75 cm from the screen, looking at screen pixel (1400, 300).
    features   h -0.0142  v 0.0045  ear 0.2946  yaw 0.0218  pitch 0.5759  roll 0.0646 rad  iod 0.0848 image heights
    distance   iodc = 0.0848 / cos(atan(1.571 x 0.0218)) = 0.0849;  Z = iodRef / iodc = 0.1036 / 0.0849 = 1.221   (true: 75 / 60 = 1.25)
    b          [1, -0.57, -1.36, 0.18, 0.05, -0.57]   (each feature minus its calibration mean, over its spread)
    wx         [-3.3, -426.3, 27.7, 22.4, -113.2, -7.0]
    wy         [628.2, -14.3, 161.9, -115.3, -5.3, 73.3]
    wx . b     -3.3 x 1.00 + -426.3 x -0.57 + 27.7 x -1.36 + 22.4 x 0.18 + -113.2 x 0.05 + -7.0 x -0.57 = 205.3
    wy . b     352.6
    x          cx + Z (cos(roll) wx.b + sin(roll) wy.b) = 938.3 + 1.221 x (0.9979 x 205.3 + 0.0646 x 352.6) = 1216
    y          cy + Z (-sin(roll) wx.b + cos(roll) wy.b) = -94.1 + 1.221 x (-0.0646 x 205.3 + 0.9979 x 352.6) = 319
    estimate   (1216, 319); the reader looks at (1400, 300): off by -184 px sideways, 19 px vertically
    posture    turn 2.0 degrees, nod measure 51.8 degrees; seen in calibration: turn -7.4 to 10.4, nod 45.8 to 56.3, ln Z -0.18 to 0.17
    fit        322 frames in 46 groups, 14 coefficients; one 14 x 14 system of 196 numbers
    cost       one estimate 14 microseconds; one fit 1.2 ms; the fit with its leave-one-out error 24 ms (Node, one core)

The old model (ten features, plain regression to pixels) had no Z. In simulation its error
after leaning back to 85 cm is 1869/1071 px per look where this model has 105/97 (section 6.8).

### 6.3 Learning in use

A click is a look: the reader looks where they click (assumed for four clicks in five).

Rule 1, at once
:   The frames 500 to 100 ms before the click give the estimate e for that look. A click
    further than 350 px or three calibration errors from e is ignored. Otherwise an offset o,
    in pixels at Z = 1, moves a tenth of the way:

        o ← o + 0.1 · ((click − e) / Z − o)         estimate = model + Z · o

Rule 2, later
:   The look is stored in a cell by distance, head turn and region of the screen (four per
    cell, 240 in all; the oldest is replaced; stored with the calibration). When 12 looks span
    two distances or two head turns, the model is fitted again with the looks appended. Every
    look is predicted by a fit that has not seen it (three folds). The refit is adopted only if
    the median error falls by 10 % and 7 looks in 10 are predicted better.

The **Eyes** tooltip and Settings show "Learned from N looks at M distances; last refit …".

Note: two rules differ from the first design, on the evidence of section 6.8. The offset
takes 0.1 of a residual, not 0.3: with a click every 8th look, 0.3 made the error worse than
not learning (105 → 113 px) where 0.1 does not (105 → 104). And a refit is not judged on a
held-out 30 % of the looks: of a dozen looks that is four, and the median of four moves by
10 % by chance. Every look is predicted once, and 7 in 10 must improve.

### 6.4 Confidence

Each estimate carries a confidence: the product of five factors between 0 and 1.

| Factor | Falls when |
|--------|-----------|
| pose | the head is outside the distances, turns and nods the fit has seen; the edge is wider the more it has seen |
| anchors | five of the last six clicks (within ten minutes) missed the estimate by 2.5 calibration errors |
| screen | more than 5 % of the last 30 s of estimates fell 100 px off the screen to the sides or above |
| face | the face is under 60 px wide in the picture (45 px at 320×240) |
| eyes | the lids are open less than 0.7 of the reader's usual |

Below 0.5 (and until it is back above 0.6) the page does not scroll from gaze, the passage in
focus follows the pointer, the gaze dot fades, and the button reads "Eyes: unsure" or
"Eyes: low light". The tooltip gives the reason. After 4 s a top-up is offered once. Nothing
is recalibrated without the reader asking.

### 6.5 Where the window is

The model and every stored sample are relative to the screen, so moving the window to another
tile or resizing it needs no new calibration: only the window's origin changes
(`web/gaze/geometry.js`).

    screen x = ox + k · window x        ox, oy: the window's top-left corner on the screen
    screen y = oy + k · window y        k: screen pixels per page pixel (1 unless zoomed)

The page asks `GET /api/sys/window` → `{x, y, w, h, screen: {w, h, mmW, mmH}}` on start, on
resize, on focus and every 4 s. `app.eyes.useGeometry(fn)` replaces that source.

Warning: without that route the page falls back to the browser's own numbers and assumes
96 px per inch. On Wayland a page cannot see where its window is: the window is then taken to
be centred on the screen, which is exact only when it fills the screen. After moving such a
window, calibrate again; the page says so once.

### 6.6 Scrolling

Key points:

- The page moves in short eased glides when the gaze rests below the reader's own reading
  line, and comes back when the gaze goes back up the text. Every level is measured in the
  estimate's own space, so a compressed or offset estimate shifts all of them together.
- Nothing moves while the hands or the eyes are busy elsewhere: caret in a field, a key in the
  last 2 s, the question line, speech, a dialog, a selection, low confidence. After a question
  nothing moves until the gaze has rested in the text again.
- A scroll by hand always wins and teaches the reading line. There is no setting for it.

Source files: `web/gaze/scroll.js` (the rules, no DOM), `web/gaze/scrollui.js` (page state,
the **Eyes** tooltip, the edge glow). Numbers: `scripts/gaze-scroll.mjs`.

#### 6.6.1 The rule

    ─────────────────  top edge = max(home − Un, loObs + 0.08 h)
      │   looking up   the gaze went back up the text by Jup or more and rests above the top
      │                edge: the page comes back down, a glide at a time
    home
      │   quiet        nothing moves
    home + Dn
      │   follow       the level rests here: the page moves up by level − home

level
:   Median of the estimates of the last second. An estimate further than a jump (0.20 h, and at
    least 2.5 times the stated error) from the level is held aside; five of them within 0.6 s
    make a new level. A glance or a bad frame moves nothing.

home
:   The reader's reading line in estimate space: 0.38 h at first, then learned (6.6.5).

base
:   Where the reader was reading before the gaze moved up, as a place in the text: level plus
    the pixels scrolled since. A look up is measured against it.

loObs
:   The highest level this reader has rested at in this document. With a compressed estimate no
    look reaches home − Un; the top edge then lies 0.08 h under what the reader has reached.

The thresholds grow with the noise, so that the page does not hunt:

    Dn  = max(0.12 h, 4.2 sL)        follow when   level − home ≥ Dn
    Jup = max(0.15 h, 3.0 sL)        look up when  base − (level + S) ≥ Jup  and  level ≤ top edge
    sL  = 0.4 σ

where

- h: height of the document pane, px;
- σ: scatter of one estimate around the level, px (1.4826 × the median absolute deviation of
  the last second, slowly averaged);
- sL: standard deviation of the level, a median of about ten estimates;
- S: pixels scrolled by gaze so far (down positive);
- Un = max(0.11 h, 4.2 sL).

A threshold must hold for a dwell time before a glide starts: 0.6 to 1.5 s down (shorter the
further past the threshold), 1.5 s after a jump down, 0.7 to 1.2 s up. A glide moves the text

    S = level − home (+ up to 0.06 h for a fast reader),  56 px ≤ S ≤ 0.30 h
    T = 900 ms · clamp(√(S / 150 px), 0.6, 1.6)
    position(q) = S · (3q² − 2q³),  q = time / T

where position(q) is the smoothstep curve: it starts and ends at rest. Glides are never cut
short except by a hold. No glide goes the other way within 4 s of the last one unless the eyes
themselves jumped. No glide passes an end of the page.

Worked numbers (program output, `node scripts/gaze-scroll.mjs rule`):

    Pane 760 px high. home = 0.38 h = 289 px.
    scatter of one estimate 40 px: sL = 0.4 x 40 = 16 px; Dn = max(0.12 x 760, 4.2 x 16) = max(91.2, 67.2) = 91 px;
      Jup = max(0.15 x 760, 3 x 16) = 114 px; follow from 380 px = 50 % of the height; top edge (home - Un) at 205 px = 27 %
    scatter of one estimate 100 px: sL = 0.4 x 100 = 40 px; Dn = max(0.12 x 760, 4.2 x 40) = max(91.2, 168.0) = 168 px;
      Jup = max(0.15 x 760, 3 x 40) = 120 px; follow from 457 px = 60 % of the height; top edge (home - Un) at 121 px = 16 %
    a glide: level at 430 px, d = 141 px: S = 141 px, T = 900 x sqrt(141 / 150) = 873 ms,
      peak speed 1.5 S / T = 242 px/s = 4.0 px a frame at 60 frames/s
    limits: a glide is 56 px to 0.3 h = 228 px, the longest takes 1440 ms; dwell before one 600 to 1500 ms down,
      700 to 1200 ms up; no turn back for 4000 ms; pause after a scroll by hand 1500 ms

At real scale: 10 estimates a second go in, one decision a frame (60 a second) comes out; the
rule keeps the last second of estimates (about 10 numbers) and a dozen levels.

While a dwell runs, the edge the page will move from glows faintly (`#gaze-cue`).

#### 6.6.2 What counts as reading

Each estimate, unsmoothed and unclipped, is one of:

| Taken as | When | Effect |
|----------|------|--------|
| question line | over the question line, or in a strip of 2 × the stated error above it (at least 0.03 h, at most 0.30 h); or within 1.5 × the error of the level this reader's estimates had while typing | not reading |
| beside | right of the pane (the Workspace), or beside the text column by more than 10 % of the width | not reading |
| outside | more than 0.12 h below the pane or 0.25 h above it | not reading |
| text | everything else, estimates up to 0.25 h above the pane included | goes into the level |

An estimate in the strip is still text when the reader got there by reading down: it lies
within 0.20 h of the level they were last at. The same holds after a scroll by hand or a click
in the text.

Program output, same command: the strip for three stated errors.

    question line at 699 px, stated error 40 px: the strip above it is 80 px, so estimates below 619 px (81 %) count as the question line
    question line at 699 px, stated error 100 px: the strip above it is 200 px, so estimates below 499 px (66 %) count as the question line
    question line at 699 px, stated error 200 px: the strip above it is 228 px, so estimates below 471 px (62 %) count as the question line

#### 6.6.3 Holds

While any of these is true the page does not move by itself, and a glide under way stops. The
**Eyes** tooltip says which (`data-hold` on the button).

| `data-hold` | Condition |
|-------------|-----------|
| `off` | scrolling by gaze is off in Settings, or no document is open |
| `unsure` | confidence under 0.5 (6.4) |
| `drawing` | Claude's pointer walks or draws |
| `talking` | speech is recorded or transcribed |
| `dialog` | a dialog, menu, the calibration or the test recording is open; or a pane set a hold (`app.eyes.holds`, a Set) |
| `selection` | text is selected |
| `typing` | the caret is in a field, the editor or the terminal; or in the question box, unless the box is empty and no key was pressed for 2 s |
| `keys` | a key was pressed in the last 2 s, anywhere (paging keys included) |
| `bar` | the pointer is over the question line and moved in the last 5 s |
| `pointer` | the pointer moved or was pressed in the last second |
| `answer` | the page is scrolling to what Claude wrote |
| `focus` | the window got the focus in the last 1.5 s |
| `rearm` | a question was sent or typing ended: see 6.6.4 |

After a hold ends the rules wait one more second and start from an empty level.

#### 6.6.4 After a question

When typing ends or a question is sent (Enter, the Ask button, speech), scrolling stays held
until six estimates in a row, over 0.8 s or more, are taken as text. A look at the status line
above the question box is in the strip of 6.6.2 and does not count. A scroll by hand or a click
in the text ends the wait at once.

Note: after Enter the caret stays in the empty question box. That alone holds for 2 s only;
the wait above covers the rest. Otherwise scrolling would be dead until the reader clicked
elsewhere, which is what the old rules did.

#### 6.6.5 Scrolling by hand

Wheel, touch, scroll keys, the scrollbar, a link: the rules stop at once and stay silent for
1.5 s. Then they learn: the level the reader settles at in the next second becomes the place
they like to read at,

    home ← home + 0.5 · (level − home),   0.20 h ≤ home ≤ 0.65 h

and nothing moves until that is done (5 s at most). The value is kept between sittings as a
fraction of the height (`margin.gazehome` in the page's storage).

#### 6.6.6 Simulated behaviour

Program output of `node scripts/gaze-scroll.mjs` (about a minute). SIMULATION: scripted readers,
no camera, no person. "old" is the rule set before this work (`test/lib/oldscroll.js`: fixed
zones of the screen, continuous speed), "new" the rules above; both see the same estimates.

    Scrolling by gaze on simulated readers (SIMULATION). Pane 1000 px high, lines of 28 px, 10 estimates a second.
    old = the rules before this work (zones of the screen, continuous speed); new = web/gaze/scroll.js.

    1. Reading for 3 minutes, measured from 60 s, 3 readers per row
       starts/min: times the page starts to move; back: movements against the reading direction; line: where the line being read sits,
       % of the pane height, median (2 % to 98 % of the time); hand: times the reader had to scroll by hand because the line left the pane
       estimate                             s/line | old: starts/min back         line hand | new: starts/min back         line hand
       noise 36 px                               3 |             0.7    0   56 (53-59)    0 |             3.5    0   44 (37-53)    0
       noise 36 px                             0.7 |             0.5    0   60 (57-63)    0 |            11.0    0   47 (37-57)    0
       noise 60 px                               3 |             1.0    0   55 (52-60)    0 |             3.3    0   44 (33-53)    0
       noise 60 px                             0.7 |             0.5    0   60 (56-64)    0 |            10.7    0   47 (35-59)    0
       noise 100 px                              3 |             4.5    0   55 (47-60)    0 |             2.7    0   44 (32-56)    0
       noise 100 px                            0.7 |             0.5    0   60 (53-68)    0 |             8.8    0   48 (33-65)    0
       noise 130 px                              3 |             7.8    0   55 (40-62)    0 |             2.5    0   45 (31-61)    0
       noise 130 px                            0.7 |             0.5    0   61 (50-69)    0 |             8.3    0   50 (31-68)    0
       noise 60 px, compressed to 0.5            3 |             0.8    0   63 (58-68)    0 |             3.2    0   45 (35-56)    0
       noise 60 px, compressed to 0.5          0.7 |             0.5    0   73 (68-78)    0 |            11.7    0   49 (32-66)    0
       noise 60 px, offset +100 px               3 |             1.0    0   45 (42-49)    0 |             3.5    0   34 (23-43)    0
       noise 60 px, offset +100 px             0.7 |             0.5    0   50 (46-54)    0 |            10.5    0   37 (25-49)    0

    2. Looking up: after 2 minutes of reading the reader wants text 400 px above the top edge and looks at 10 % of the pane height for 8 s
       40 conditions: noise 0 or 60 px x compression 1.3, 1, 0.7, 0.5 x offset -150, -50, 0, +50, +150 px; 3 readers each. "works": the page came down by 30 px or more for one of them
       old: works in 22 of 40 conditions; where it works the page starts after 1.6 s and comes down 375 px in the 8 s; fails with noise at compression/offset 1.3/-150, 1.3/-50, 1/+150, 0.7/+50, 0.7/+150, 0.5/0, 0.5/+50, 0.5/+150
       new: works in 34 of 40 conditions; where it works the page starts after 1.6 s and comes down 635 px in the 8 s; fails with noise at compression/offset 0.7/+150, 0.5/+50, 0.5/+150

    3. A typed question: pixels the page moved by itself while the reader reaches for the question line (1.2 s), types (8 s) and watches the
       status above it after sending (4 s); then pixels it followed in the next 30 s of reading. Median of 5 readers. Enter keeps the caret in the box; the Ask button does not.
       estimate                                 | old, Enter             | old, Ask button        | new, Enter             | new, Ask button
                                                | reach type watch then  | reach type watch then  | reach type watch then  | reach type watch then
       noise 40 px                              |     9     0     0    0 |     9     0     0  232 |     0     0     0  168 |     0     0     0  168
       noise 80 px                              |    12     0     0    0 |    12     0   365  108 |     0     0     0  333 |     0     0     0  333
       noise 120 px                             |     9     0     0    0 |     9     0   381  -28 |     0     0     0  279 |     0     0     0  279
       noise 60 px, offset -100 px              |    55     0     0    0 |    55     0   798 -239 |     0     0     0  304 |     0     0     0  304
       noise 60 px, compressed to 0.6           |    59     0     0    0 |    59     0   604    0 |     0     0     0  323 |     0     0     0  323
       noise 60 px, compressed to 0.5, offset -150 px |     0     0     0    0 |     0     0    42   25 |     0     0     0  167 |     0     0     0  167

    4. Things that must move nothing: pixels the page moved by itself, median (largest) of 5 readers, after 2 minutes of reading
                                                          | noise 60 px                      | noise 120 px                     | noise 60 px, compressed to 0.6   | noise 60 px, offset -100 px
                                                          | old             new              | old             new              | old             new              | old             new
       a 3 s look at the question line, hands still       | 265 (363)       0 (183)          | 242 (342)       0 (0)            | 360 (410)       128 (252)        | 494 (569)       0 (128)
       a 1.8 s look at a top-bar button, pointer moving   | 14 (57)         0 (0)            | 14 (204)        0 (0)            | 16 (38)         0 (0)            | 9 (30)          0 (0)
       an 8 s look at the Workspace pane, low down        | 6 (25)          0 (183)          | 6 (132)         0 (0)            | 6 (20)          0 (0)            | 6 (25)          0 (128)
       the reader stops on a line for 20 s                | 48 (69)         0 (183)          | 55 (176)        0 (188)          | 68 (82)         146 (191)        | 48 (69)         0 (128)
       a 56 s stare at a figure in the middle             | 0 (0)           0 (0)            | 12 (31)         168 (242)        | 0 (0)           0 (165)          | 0 (0)           0 (0)
       30 glances of 0.3 to 0.45 s in 10 minutes of reading | 6 wrong         0 wrong          | 11 wrong        0 wrong          | 4 wrong         0 wrong          | 5 wrong         0 wrong

    5. The physical simulator: 16 sittings (8 simulated people x 2), a 1280 x 800 window on a 1920 x 1080 screen; each calibrates as in the page,
       then the fan model's estimates, stated error and confidence drive the rules. Noise 1 = the landmark noise the simulator assumes.
       5.1 Reading for 2 minutes, measured from 30 s
       noise  s/line | old: starts/min back         line hand/min | new: starts/min back         line hand/min
       1.00        3 |             6.3    1   52 (23-83)      0.0 |             2.9    1   47 (14-81)      0.0
       1.00      0.7 |             1.7    1   68 (38-89)      0.8 |             5.0    0   69 (25-90)      4.5
       0.33        3 |             0.8    0   55 (40-67)      0.0 |             4.2    0   43 (21-62)      0.0
       0.33      0.7 |             0.7    0   62 (47-76)      0.0 |            15.7    0   47 (26-66)      0.0
       5.2 The other cases at noise 1 (a stale calibration is simulated by eyes that point at a compressed place)
       looking up, estimate as calibrated           old: 12 of 16 sittings, 118 px, wrong way 36 px at most             new: 12 of 16 sittings, 194 px, wrong way 0 px at most
       looking up, compressed to 0.6                old: 2 of 16 sittings, 0 px, wrong way 45 px at most                new: 5 of 16 sittings, 0 px, wrong way 30 px at most
       a typed question (Enter): reach / type / watch old: 35 / 0 / 0 px at most, then follows 0 px                       new: 0 / 0 / 0 px at most, then follows 200 px
       a typed question (Ask button): reach / type / watch old: 35 / 0 / 398 px at most, then follows 175 px                   new: 0 / 0 / 0 px at most, then follows 197 px
       a 3 s look at the question line, hands still old: 16 of 16 sittings moved, median 95 px, largest 223 px          new: 1 of 16 sittings moved, median 0 px, largest 198 px
       the reader stops on a line for 20 s          old: 15 of 16 sittings moved, median 99 px, largest 251 px          new: 7 of 16 sittings moved, median 0 px, largest 365 px

Reading of these tables:

- Typing: the new rules move nothing in any phase and follow again afterwards. The old rules
  crept while the reader reached for the box, ran up to 798 px while they watched the status
  after the Ask button, and after Enter never followed again.
- Looking up works in 34 of 40 distortions against 22. The six failures have the estimate both
  compressed and pushed down: the reader's line then sits near the top and a look up is a small
  move.
- Reading: the page moves in 3 to 4 glides a minute at 3 s a line instead of creeping, and the
  line sits near 45 % of the height instead of 55 to 60 %.
- At the noise the physical simulator assumes (part 5) a reader at 3 s a line is followed
  without a scroll by hand. A reader who skims at 0.7 s a line (40 px/s) has to scroll by hand
  4.5 times a minute, against 0.8 with the old rules: the thresholds that keep the page from
  hunting make it late. Looking up works in 12 of 16 sittings, and in 5 of 16 when the
  estimate is also compressed to 0.6.
- Not solved: a look at the question line with still hands still moved the page in some runs
  with a compressed estimate (128 px median), a 56 s stare at noise 120 px caused one glide
  (168 px), and a reader who stops low on the page gets one last glide.
- Not solved, compressed estimate: with the estimate compressed to 0.6, a look from the reading
  line itself to the top of a 760 px pane is a move of about 100 px in the estimate (level
  241 px against home 343 px in the browser test), under Jup = 114 px. In four runs of a test
  variant that looked up straight after a glide the page did not come back (three of them
  with a rule change that was withdrawn later); the reader looks down and up again, or
  scrolls by hand. From three lines below the reading line it comes back (3 of 3 runs, 86 to
  114 px after 1.7 to 2.0 s). The thresholds are fractions of the pane and do not shrink with
  the estimate; scaling them by the measured shift of the level per page pixel scrolled
  would, and is not done.
- A look up made while a glide is under way counts when the eyes jump by 0.20 h or more in the
  estimate. Accepting shorter jumps gave 8 wrong upward glides in 24 minutes of simulated
  reading at the assumed noise, against 1, and was not kept.

Differences from the research rule (`research-scroll-intent`), each made on evidence from the
physical simulator:

| Research rule | Here | Why |
|---------------|------|-----|
| look up when level ≤ home − Un | look up when the gaze went back up the text by Jup and is above the top edge | at the assumed noise the level crossed home − Un by itself: 13 to 17 wrong upward glides in 12 minutes of reading; now 0 to 1 |
| jump = 0.20 h | jump = max(0.20 h, 2.5 × stated error) | single noisy estimates were taken for jumps and the level starved |
| after a scroll by hand, follow again after 1.5 s; learn home after 4 s of rest | nothing moves until home is learned, about 3 s | following at once pulled back the text the hand had just placed |
| pointer over the question line holds | holds for 5 s after the pointer last moved | a pointer left there after the click into the box held scrolling for ever |
| no turn back within 4 s unless the eyes jumped | a jump made while a glide ran is noticed when the glide ends, and counts | a look up during a glide was held back for 4 s |
| low confidence: relative cue allowed | everything holds | as stated in 6.4 and in the interface |

### 6.7 Triple blink

Three blinks whose first and third onsets lie within 1000 ms pause every eye feature; three
more resume them. While paused the camera stays on, only to see the next gesture. The **Eyes**
button switches the camera off.

### 6.8 Simulated accuracy

Warning: every figure in this section is SIMULATION, with the noise level ASSUMED. The
simulator (`test/lib/sim3d.js`) is a geometric head with two eyeballs, lids and a camera; its
landmark noise is set to 0.5 px of the face model's 256 px crop plus 0.2 px of the camera
picture, with a slow drift of 0.3 of that. No real face was measured. Published accuracy for
webcam trackers on real faces: WebGazer 4.2° (175 px on its screens); landmark features with
a regression fitted at a still head, 4° to 8°; the best calibrated systems with free head
movement, 2° to 3°. On this screen 4° is 272 px. The simulation gives 1.6° per frame, two to
five times better. Expect a real camera to be nearer the published range. The reader's own
recording decides (the recorder and evaluator of this release); these figures show what the
model does when the head moves, not what a webcam delivers.

Program output, `node scripts/gaze-sim.mjs` (16 simulated people, 59 s). Errors are medians in
pixels, sideways/vertical, on a 1920×1080 screen of 29.4 × 16.5 cm at 60 cm (1° = 68 px).

    1. Check of the port: 320x240 picture, 34.5 x 19.4 cm screen, nine dots + 16 s of head movement, 16 people
       same posture: one frame 127/112 (research program: 127/112), look of 1 s 69/71 (69/71)
       45 cm: look 51/67 (51/67)    85 cm: look 125/124 (125/124)

    2. After calibration, the reader changes posture (640x480 picture)
    posture                                     same     45 cm     55 cm     70 cm     85 cm    side 8   up/dn 5  turn 10°  turn 15°   nod 10°    slouch
    old model, nine dots, one frame          138/166   566/936   221/291   924/551 1862/1067   686/977   759/439   308/337   426/472   173/280   716/567
    old model, nine dots, look of 1 s         95/136   565/943   199/284   909/543 1869/1071   674/971   762/412   296/319   416/445   142/260   712/553
    new model, three steps, one frame        112/103     84/80    102/94   138/128   182/163   111/103   110/105   112/106   116/112   115/110   123/115
    new model, three steps, look of 1 s        66/66     54/51     63/57     80/83    105/97     68/65     60/66     70/67     71/82     72/71     63/68
      head movement skipped, one frame       121/115     89/87   109/102   152/148   214/192   124/119   125/121   182/174   226/240   210/153   164/143
      head movement skipped, look of 1 s       75/75     59/54     71/63     93/98   137/132     80/79     83/76   132/158   161/237   183/117    114/92
      head moved half as far, one frame      111/101     83/80     98/91   141/123   178/157   112/100   107/103   113/102   118/109   117/116   122/113
      head moved half as far, look of 1 s      62/62     52/56     59/54     84/75     96/93     69/61     61/66     73/60     75/73     72/84     65/67
    confidence, three steps                     1.00      1.00      1.00      1.00      1.00      1.00      1.00      1.00      1.00      1.00      1.00
    confidence, movement skipped                1.00      0.94      1.00      1.00      0.84      1.00      1.00      0.32      0.00      0.00      1.00
    confidence, moved half as far               1.00      1.00      1.00      1.00      1.00      1.00      1.00      1.00      0.57      0.67      1.00
    new model, look, 95 % under              185/196   174/158   176/161   230/231   327/286   188/186   184/190   193/196   199/220   211/211   204/209
       in degrees at 60 cm, same posture: one frame 1.6 / 1.5, look of 1 s 1.0 / 1.0

    3. The calibration itself
       duration 40.6 s (39.5 to 43.1); skipped: 26.1 s; moving half as far: 48.7 s
       frames kept: 117 on nine dots, 136 while the head moves, 57 on four check dots
       error shown to the reader (check dots): ±113 px sideways, ±98 px vertical; measured afterwards on 40 looks: ±112 / ±103
       coverage bars full at the end: 16 of 16 people; moving half as far: 0 of 16

    4. Head movement on one dot or on two (320x240 picture, 34.5 x 19.4 cm screen; look of 1 s)
    procedure                                      same pose     45 cm     85 cm  turn 10°   nod 10°
    one dot at the centre, 16 s                        69/71     51/67   125/124     93/82     75/75
    two dots, 8 s each                                 67/71     52/63   130/125     97/82     74/76
    two dots, 16 s each (32 s)                         67/73     55/58   123/116     80/78     68/71
    one dot, no tilting, 13.6 s                        70/75     52/64   128/115     81/86     77/77

Two dots give nothing that one dot does not at equal time; the step uses one dot and no tilt.

    5. Camera picture size (new model, three steps; look of 1 s / one frame, both axes together)
       low, 320x240       same posture  116 /  201    85 cm  210 /  360    45 cm   90 /  139
       medium, 640x480    same posture   93 /  153    85 cm  142 /  245    45 cm   74 /  116
       high, 1280x720     same posture   83 /  138    85 cm  125 /  210    45 cm   71 /  111

    6. Learning from clicks: error per look of 1 s, both axes together, without learning -> with learning
       one click in five at a random place; a click every 3rd look         108 ->   96   (112 of 640 clicks refused by the gate)
         the next sitting, offset set back to zero -> offset kept          109 ->  108
         a click every 8th look                                            105 ->  104
           the same if the offset took 0.3 of a residual instead of 0.1    105 ->  113
         posture changing every 10 looks (0, +11, -11 degrees, 50 cm)      106 ->   96
         iris picture shifted by 0.25 / 0.3 crop px after calibration      145 ->   98
           the next sitting, offset set back to zero -> offset kept        149 ->  109
         no click is wrong                                                 107 ->   95
         every click at a random place                                     108 ->  115   (refits adopted: 0 of 0 tried)
       head movement skipped, then work in changing postures               159 ->  117   (refits adopted: 12 of 187 tried)
         at a head turn of 10 degrees on fresh looks afterwards            238 ->  102

    7. Scrolling with these estimates: node scripts/gaze-scroll.mjs (the old and the present rules on the same simulated readers)

Scrolling under this noise is section 6.6.6.

| Case (simulated) | Result |
|------------------|--------|
| Natural blinking, 10 hours, 10,522 blinks | 0 false triple blinks |
| Deliberate triple blink, 150 trials | 150 recognised at 10 frames/s; 130 at 7; 42 at 5 |

The whole pipeline in the real page, the simulated reader as the camera (program output,
`test/e2e/gaze.test.js`; simulation):

    calibration took 39.6 s (nine dots 21.1 s); coverage bars dist 100 %, side 100 %, turn 100 %, nod 92 %;
      the page reports ±96 px vertical (3 lines, 12 % of the height), ±122 px horizontal
    stored: 334 frames, 53926 bytes, screen 1920x1080
    the reader looks at 314 px; the estimate says 316 px and gives its own scatter as ±96 px
    4 s of looking 8 px inside a passage: the passage in focus changed 2 time(s) among 2 passage(s)
    the typed question went with the passage 31 px from the one looked at (stated scatter ±96 px)
    window at 600,240: estimate off by 57 px sideways, 75 px vertically;
      after the move to 20,40 (580 px left, 200 px up): 56 px, 52 px
    a click where the reader looks moved the offset to -11.0, 10.6 px; a click 895 px from the look was ignored
    head turned 32 degrees: confidence 0.47 when the button changes, 0.08 a moment later (pose); focus comes from "click"
    top-up at 29 degrees took 11.7 s; confidence there now 1.00; 458 frames from 2 sessions
    [noise ÷3] 16 s of reading at 40 px/s: page moved 511 px by itself; speed over the last 8 s 31 px/s;
      backward steps 0; largest step in one frame 4 px; line being read stayed between 34 % and 54 % of the
      height
    [noise ÷3] the reader stops and looks at one line: the page drifts 0 px more and is at rest after 0.0 s
    [noise ÷3] 22 s of reading while leaning in to 49 cm and back to 73 cm: the passage read was the focus or an
      alternative in 42 of 44 samples (44 from the eyes); the page moved 434 px for 411 px read, 0 backward
      steps, line between 34 % and 53 % of the height
    a typed question: 0 px scrolled by gaze while reaching, typing and watching (reasons shown: typing, rearm);
      back in the text the page followed again (136 px, noise ÷3)
    [noise ÷3, estimate compressed to 0.6] a look at the top of the pane: the page came down 114 px, starting
      1.7 s after the eyes went up (1500 -> 1386; a glide under way added 0 px first); 0 steps the other way
      afterwards
    window 1000 x 700 at (100, 300): the reader looks at 221 px, the estimate says 223 px (stated ±99 px)
    back at 1280 x 800 at (600, 240): the reader looks at 221 px, the estimate says 201 px (stated ±96 px)
    recorded at double speed: 1349 frames, 0.40 MB (simulated landmarks compress far better than real ones);
      evaluator, fitted at one posture and scored at the others: old model 993 px, fan model 158 px, model A 199
      px; triple blinks found in the blink step: 3

Lines marked "noise ÷3" ran at a third of the landmark noise the simulator assumes; the others
at the assumed noise. The lines from the reading test on come from one run of the file;
the lines before them from an earlier one.

### 6.9 Which passage is in focus

One estimate alone picks the block nearest to it. With noise the nearest block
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

A real move to another block is followed after 300 to 400 ms (median 300 ms, 20 runs).

Note: ±17 px is the noise of the flat synthetic face. With the physical simulator's noise
(±90 to ±100 px per estimate, section 6.8) 4 s of looking 8 px inside a passage changed the
focus 2 times between 2 passages in the browser test, and a typed question went with a
passage 31 px from the one looked at. While the caret is in the question box
gaze does not pick the passage: the one in focus when the box was entered is kept.

Note: the first column is the estimate fed straight to the choice. In the page the estimate
is smoothed first, so the page before this change flickered less than the table's middle
column; it did flicker, which is how the defect was found (a question went to the passage
next to the one looked at, in 1 of 4 runs of the browser tests).

### 6.10 Recording yourself and measuring the result

Key points:

- **Settings ▸ Record a test…** guides the reader through three minutes of known looks and
  stores what the camera saw of them: face landmarks, not pictures.
- `node scripts/gaze-eval.mjs` reads the newest recording and prints the error of the old
  model, the shipped model and a second model, each fitted at one posture and scored at the
  others, and what the scroll rules would have done.
- Until that command has run on a recording of a person, every accuracy figure in this
  document is simulation.

Source files: `web/gaze/rec.js` (protocol and file format), `web/gaze/recui.js` (the screen),
`src/gazerec.rs` (storage), `test/lib/replay.js`, `test/lib/modela.js`, `test/lib/recsim.js`,
`scripts/gaze-eval.mjs`, `scripts/gaze-tune.mjs`.

#### 6.10.1 The three minutes

1. Sit where you read, in the light you read in. Open **Settings**, press **Record a test…**.
   Eyes need not be on, and no calibration is needed: the camera is started for the test and
   released after it.
2. Follow the text on the screen. Each step says what to do and counts down at the bottom
   left. Blink as you need to. **Esc** cancels and keeps nothing.

| Step | Time | What you do |
|------|-----:|-------------|
| 1, 4, 7 | 5 s each | take the posture: as usual; leaning in by about a hand; leaning back in the chair |
| 2, 5, 8 | 13.5 s each | look at the dot; it visits nine places, 1.5 s each |
| 3, 6, 9 | 10 s each | keep looking at the dot and slowly turn the head left, right, up, down |
| 10 | 45 s | at ease: read the text; every 10 s a bar asks you to click the word you are reading |
| 11 | 30 s | look at one dot until it goes away |
| 12 | 15 s | type the sentence shown into the box at the bottom |
| 13 | 12 s | look at the dot; each time it flashes, blink three times quickly (three flashes) |

3. The last screen names the file and the command. Press **Close**.
4. In the Margin source directory run the one command:

       node scripts/gaze-eval.mjs

   It evaluates the newest recording in `~/.local/share/margin/gaze/` (or under
   `$MARGIN_DATA_DIR`, `$XDG_DATA_HOME/margin`). Name files to evaluate others.

The total is 187.5 s (program output, `node --test test/unit/gaze-rec.test.js`). No tape measure
is needed: the three postures only have to differ.

While a test is recorded the estimator is off, nothing scrolls, and three blinks do not pause.

#### 6.10.2 What is stored, and where

One line of JSON per kept frame (20 a second while a dot is followed, 10 a second otherwise),
gzip-compressed in the page and appended by the server:

| Line | Fields |
|------|--------|
| `head` | version, start time, screen size and pixels per cm, camera place, window place and size and how it was found, camera size and rate, the steps |
| `f` | time, step, the target on the screen (device pixels) and how long it has been shown, the 478 landmarks x, y, z as float32 (base64), the 16 numbers of the facial transformation matrix, the 52 blendshape scores, the picture's aspect |
| `ev` | step changes, clicks on words (where, and the word's centre), key presses (count only, no text), blink cues, window changes |
| `end` | frame count |

Size (program output, `test/e2e/gaze.test.js`, real landmarks of a still face video through the
real face model; MEASURED):

    80 frames as lines of a recording: 8149 bytes a frame, 5921 bytes gzip-compressed; a test of 2,700 frames is about 16.0 MB

Float32 mantissas do not compress; a simulated recording, whose landmarks are mostly a fill
value, is 0.8 MB.

Also keep the video (stays on this computer)
:   Off by default. When on, the camera's video is stored beside the landmarks as
    `rec-<time>.webm`. It allows running the face model again later at other camera sizes,
    which landmarks alone do not.

Storage
:   `<data dir>/gaze/rec-<unix ms>.jsonl.gz`, mode 0600. The server issues the name from its
    clock; an id from the page is accepted only in that form. Limits: 96 MB of landmarks and
    512 MB of video per recording, 50 recordings. Routes under `/api/gaze/rec`, behind the
    session token like every other route. Nothing is uploaded anywhere.

List and delete
:   The same Settings section lists each recording with its size and a **Delete** button.

#### 6.10.3 What the evaluator prints

Every model is fitted on the dots of one posture and scored on the dots of another. No figure
is an error on data a model was fitted on.

| Column | Model | Fitted on |
|--------|-------|-----------|
| (a) | the model before this work (`test/lib/oldmodel.js`) | nine dots |
| (b) | the shipped fan model after its first calibration | nine dots and the head-movement step |
| (c) | (b) with learning in use: every second look acts as a click, the others are scored | the same |
| (d) | model A of the literature study (`test/lib/modela.js`): head place and turn from the transformation matrix, linear, with an errors-in-variables correction | the same |

Then: error by third of the window, the clicks on words while reading, jitter (scatter within
one look), drift over the 30 s stare, the scroll-zone confusion (which third a look was in
against which third its estimate fell in), what the scroll rules would have done while
reading, staring and typing, and whether the three triple blinks were found.

The first line says where the recording came from. Program output of
`node scripts/gaze-eval.mjs --sim 1 1`, which lets the simulator record and then evaluates
that. SIMULATION:

    simulated person 1, sitting 1: SIMULATION (the simulator made this recording; no person, no camera)
      2699 frames with usable eyes (0 without) in 187.5 s; screen 1920 x 1080 px at 65.3 px/cm; window 1280 x 800 at (320, 140), position server; camera 640 x 480; simulated person 1, sitting 1, noise 1

      1. Error of single estimates against the dot looked at: median / 90th percentile, pixels (degrees of visual angle)
         Each model is fitted on the nine dots of one posture (the fan model and model A also on its head-movement step) and scored on the dots of another.
         (a) the old model   (b) the fan model after its first calibration   (c) the same with learning: every second look is a click, scored on the others   (d) model A
         fitted at     scored at     frames  (a) old model, 9 dots          (b) fan model                  (c) fan model + learning       (d) model A
         normal        leaning in       146  469 / 773 px (7.9 / 12.8°)     134 / 227 px (2.3 / 3.8°)      125 / 223 px (2.2 / 3.8°)      135 / 231 px (2.3 / 3.9°)
         normal        leaning back     134  808 / 1132 px (9.3 / 13.0°)    240 / 381 px (2.8 / 4.5°)      242 / 379 px (2.8 / 4.4°)      212 / 331 px (2.5 / 3.8°)
         normal        at ease, stare    291  494 / 761 px (6.7 / 10.3°)     188 / 335 px (2.6 / 4.6°)      one look: not applicable       173 / 322 px (2.4 / 4.4°)
         leaning in    normal           137  266 / 419 px (3.8 / 5.8°)      161 / 280 px (2.2 / 3.9°)      148 / 240 px (2.0 / 3.4°)      147 / 275 px (2.1 / 3.9°)
         leaning in    leaning back     134  309 / 468 px (3.6 / 5.5°)      230 / 398 px (2.7 / 4.6°)      231 / 393 px (2.7 / 4.6°)      233 / 380 px (2.7 / 4.4°)
         leaning in    at ease, stare    291  232 / 391 px (3.2 / 5.3°)      185 / 340 px (2.5 / 4.6°)      one look: not applicable       182 / 335 px (2.5 / 4.6°)
         leaning back  normal           137  1533 / 1808 px (20.5 / 23.8°)  157 / 272 px (2.2 / 3.8°)      153 / 248 px (2.2 / 3.4°)      161 / 285 px (2.3 / 4.0°)
         leaning back  leaning in       146  1532 / 2048 px (24.3 / 31.5°)  144 / 233 px (2.5 / 3.9°)      147 / 225 px (2.5 / 3.8°)      142 / 239 px (2.4 / 4.1°)
         leaning back  at ease, stare    291  719 / 1028 px (9.7 / 13.8°)    165 / 314 px (2.3 / 4.3°)      one look: not applicable       162 / 288 px (2.2 / 3.9°)
         all pairs of different postures     627 / 1697 px (8.8 / 24.3°)    167 / 327 px (2.4 / 4.1°)      161 / 326 px (2.3 / 3.9°)      164 / 309 px (2.4 / 4.0°)

      2. By part of the window: fitted at the normal posture, scored on the dots of the two others; median / 90th percentile px (degrees); then the median signed error x, y (estimate minus dot)
         top      old 644 / 976 px (9.0 / 13.4°)     [ -310, -84]   fan 193 / 363 px (2.8 / 4.4°)      [   49, -34]   model A 189 / 321 px (2.5 / 4.4°)      [    39, 31]
         middle   old 576 / 1110 px (8.1 / 12.8°)    [ -319, 197]   fan 165 / 310 px (2.3 / 4.0°)      [    12, -5]   model A 152 / 298 px (2.3 / 3.7°)      [    10, 16]
         bottom   old 624 / 1034 px (8.8 / 12.5°)    [ -301, 504]   fan 180 / 366 px (2.5 / 4.3°)      [  -41, -43]   model A 155 / 322 px (2.3 / 3.8°)      [  -46, -29]
         left     old 650 / 1001 px (8.8 / 13.0°)    [ -359, 372]   fan 194 / 366 px (2.9 / 4.2°)      [   50, -58]   model A 175 / 321 px (2.4 / 4.2°)      [   47, -24]
         centre   old 623 / 1110 px (9.3 / 13.1°)    [ -301, 337]   fan 168 / 335 px (2.6 / 4.3°)      [  -27, -15]   model A 166 / 322 px (2.6 / 3.8°)      [   -13, 22]
         right    old 554 / 1033 px (8.0 / 12.4°)    [ -210, 336]   fan 173 / 327 px (2.4 / 3.8°)      [   -19, -8]   model A 136 / 301 px (2.2 / 3.7°)      [   -24, 24]

      3. Clicks on the word being read (4): the fan model fitted at the normal posture, median estimate of the 0.4 s before each click minus the word, px: (-196, 77) (98, 117) (-123, -86) (-7, 6)

      4. Jitter: scatter of single estimates within one look, standard deviation, median of 18 looks: 127 px across, 137 px down
         Drift over the 29 s stare: 34 px/min across, -89 px/min down (line through the medians of each second); last 5 s minus first 5 s: 37, -63 px; one-second medians scatter by 48 px down

      5. Scrolling. Third of the window a look was in (rows) against the third its median estimate fell in (columns: top, middle, bottom); looks of the two other postures
         top         6   0   0
         middle      0   6   0
         bottom      0   1   5
         What the scroll rules would have done (the page is assumed to carry the text with it; an upward glide while reading down is a direction error):
         reading, 45 s                                              0 glides down, 0 up; 0 px down, 0 px up; estimates taken as text 376, question line 38, beside 19, outside 2, held 0
         the stare, 30 s (any movement is wrong)                    0 glides down, 0 up; 0 px down, 0 px up; estimates taken as text 279, question line 15, beside 2, outside 0, held 0
         typing, 15 s, as in the page (caret in the box)            0 glides down, 0 up; 0 px down, 0 px up; estimates taken as text 0, question line 0, beside 0, outside 0, held 147
         typing, if the caret and the keys were not known           3 glides down, 0 up; 518 px down, 0 px up; estimates taken as text 71, question line 53, beside 0, outside 23, held 0

      6. Triple-blink gesture: fired 3 times in the blink step (3 asked for) and 0 times elsewhere (0 wanted)

`node scripts/gaze-tune.mjs` chooses the free parameters of the fan model (ridge penalty, how
far the camera prior may move) and of model A on some recordings and reports the error on
others; with one recording it chooses on the looks at one posture and reports on another. It
prints no error on data that chose a parameter. Program output of
`node scripts/gaze-tune.mjs --sim 8`. SIMULATION:

    SIMULATION: 8 recordings made by the simulator
    Chosen on the first 4, reported on the other 4; in each, a model is fitted at one posture and scored on the dots of the two others.
    fan model: chosen {"lambda":0.02,"sigmaC":30}; in use {"lambda":0.006,"sigmaC":60}
      error on the held-out part, median / 90th percentile px over 3346 estimates: in use 172 / 328; chosen 169 / 323
    model A: chosen {"eiv":0.8,"sigma":120}; in use {"eiv":0.8,"sigma":60}
      error on the held-out part, median / 90th percentile px over 3346 estimates: in use 237 / 500; chosen 220 / 425
    A chosen value that is not better on the held-out part by more than the scatter between recordings is no reason to change the value in use.

`node scripts/gaze-eval.mjs --write-sim <dir> 8` writes simulated recordings as files, in the
same format.

Warning: all accuracy figures in sections 6.6, 6.8 and here come from simulators whose noise
level is an assumption. They say how the methods compare under that assumption. They do not
say how well eye tracking works for a given person, camera and room. The recording above is
the way to find out.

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
| Model time per frame at 640×480, graphics hardware | 25 to 32 ms (6 runs of `test/e2e/gaze.test.js`, headless) |
| Model time per frame at 640×480, software renderer | 40 to 50 ms |
| Model time per frame at 320×240 | 20 to 24 ms and 36 to 40 ms (before the camera size was raised) |
| Processor time of the whole browser, eyes off | 14.8 % of one core |
| The same, eyes on at 320×240, graphics hardware | 36.8 to 40.8 % |
| The same, eyes on at 320×240, software renderer path | 47.5 to 49.9 % |
| One estimate; one fit of 322 frames; the fit with its leave-one-out error | 14 µs; 1.2 ms; 24 ms (`node scripts/gaze-sim.mjs frame`, Node) |
| Stored calibration | 334 frames in 53,926 bytes of JSON (161 bytes a frame) |

Note: the whole-browser figures were measured at 320×240 and not again at 640×480, where the
model takes 5 to 9 ms longer per frame, that is 5 to 9 % of one core more at 10 frames per second.

Eye tracking therefore costs a quarter to a third of one core on this laptop. It costs nothing when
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

    cargo test                            # 39 tests: HTTP parser, reply parser, store, speech text,
                                          #   terminal, document triage, index, links, credential hiding,
                                          #   recording storage
    node --test test/unit/                # 77 tests: time filter, placement, scenes, gaze (simulator, model, learning,
                                          #   scroll rules, test recording and evaluator), focus vote, highlighter
    node --test --test-concurrency=1 test/e2e/     # 67 browser and launcher tests
    MARGIN_E2E_LIVE=1 node --test test/e2e/live.test.js    # 4 tests against the real services

| File | Tests | Subject |
|------|-------|---------|
| `test/e2e/core.test.js` | 13 | open, ask, the six kinds of edit, hiding by time, security headers |
| `test/e2e/voice.test.js` | 8 | audio on and off, hold Space to talk |
| `test/e2e/draw.test.js` | 5 | pointer, caption placement, animated scenes |
| `test/e2e/gaze.test.js` | 20 | three-step calibration, gaze focus, tile change, clicks, unsure state and top-up, scrolling, leaning while reading, typing and the question line, looking up with a compressed estimate, window resize, triple blink, the test recording and its evaluator, old stored calibration, camera path, the face model's smoothing |
| `test/e2e/work.test.js` | 16 | triage, code links, moved code, editor, terminal, failed command, machine, plugins, flow card, lesson |
| `test/e2e/launch.test.js` | 5 | the `margin` command: start, reuse, errors, stop; the install script in a home of its own |

The browser tests drive the built binary with real mouse and key events. Claude is replaced by
`test/mock-claude.js`, the speech service by a local server, the microphone by a WAV file, the
camera by a video of a still face or by a simulated reader (`test/lib/simreader.js` on the
physical simulator `test/lib/sim3d.js`), the browser of the launcher test
by a script that records its arguments. Unit tests never write to the reader's own
directories.

## 11. Limits

- Eye tracking was not tested on a real face: every accuracy figure is simulation with an
  assumed noise level (section 6.8). Webcam gaze estimation is accurate to a paragraph, not to
  a line.
- Scrolling by gaze, at the noise the simulator assumes (section 6.6.6): a reader at 3 s a line
  is followed; a reader who skims at 0.7 s a line scrolls by hand 4.5 times a minute; looking
  up works in 12 of 16 simulated sittings, and in 5 of 16 with an estimate compressed to 0.6;
  from the reading line itself it does not work with such an estimate at any noise.
  A look at the question line with still hands and a compressed estimate can still move the page.
- The test recording keeps 478 landmarks as float32 per frame: about 16 MB for three minutes.
- The model-time limit of the camera test (45 ms a frame on graphics hardware) fails when the
  machine is busy with other work.
- Without a window position from the system (Wayland, no `/api/sys/window`), a window that
  does not fill the screen is taken to be centred (section 6.5).
- A posture where the estimate is off by more than 350 px is not corrected by clicks, which are
  then refused as looks elsewhere; it needs the top-up that the unsure state offers.
- The face-model library tries to send a usage log to its maker when a model is closed. The
  page's security policy refuses the connection (a line in the browser console).
- Face-model inference runs on the page's main thread and blocks it for 30 to 50 ms per frame.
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
- Papoutsaki, Sangkloy, Laskey, Daskalova, Huang, Hays. "WebGazer: Scalable Webcam Eye Tracking
  Using User Interactions." IJCAI 2016. (4.17° in the laboratory, 175 px online; clicks as
  calibration points.)
- Claude Code headless mode. https://code.claude.com/docs/en/headless
- Mistral audio API. https://docs.mistral.ai/api/
