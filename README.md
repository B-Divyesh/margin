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
- One 1.65 MB binary serves the whole interface. Idle it uses 5.8 MB of memory.

## Map

      ┌──────────────────────── browser window (--app) ────────────────────────┐
      │ toolbar: Edits [Show|Hide last N unit|Hide all]   Audio  Eyes  Workspace│
      │ ┌───────────── document (iframe, scripts off) ──────────┐ ┌─ side ────┐ │
      │ │ original text                                         │ │ (section 7)│ │
      │ │ ▌note written by Claude, second colour                │ │           │ │
      │ │ original text   ◀ pointer + caption                   │ │           │ │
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
    install -Dm755 target/release/margin ~/.local/bin/margin
    margin path/to/document.html          # starts the server if needed, opens a window
    margin status | stop                  # server state; stop it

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

## 7. Workspace

Not built yet in this revision. Planned: a side pane with a small editor, a terminal and a
system monitor; detection of the kind of document and of the repository it refers to; links
from passages to code.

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

## 9. Measurements

All numbers are from one laptop (Intel i7-8550U, 8 GB, Linux). `scripts/measure.sh` prints 9.1.

### 9.1 Size and start-up (program output)

    binary size:        1651232 bytes
    web UI embedded:    531926 bytes of source, gzip-compressed inside the binary
    process start:      2.13 ms (median of 20 runs of --version)
    server listening:   2.39 ms after exec (median of 5)
    server idle memory: 5800 kB resident, 3 threads

The first version of the server was written for Node.js: 70.5 MB resident, 93 ms to start. A Go
build of the same probe was 7.1 MB on disk and 10.3 MB resident. Rust was chosen on these numbers.

### 9.2 Latency (real services, `MARGIN_E2E_LIVE=1`)

| Step | Measured |
|------|----------|
| Question to first text, Claude Code started for this question | 1974, 2321, 3182 ms (median 2321) |
| Question to first text, Claude Code started in advance | 2422, 1434, 2358 ms (median 2358) |
| Question to finished note, two sentences | 2.0 to 3.9 s |
| Finished note to first sound (Voxtral) | 2697 ms (one run) |
| Spoken question to text (Voxtral) | 276 ms (one run) |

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

## 10. Tests

    cargo test                            # 22 tests: HTTP parser, reply parser, store, speech text
    node --test test/unit/                # 35 tests: time filter, placement, scenes, gaze simulation
    node --test --test-concurrency=1 test/e2e/     # 34 browser tests in a headless browser
    MARGIN_E2E_LIVE=1 node --test test/e2e/live.test.js    # 3 tests against the real services

The browser tests drive the built binary with real mouse and key events. Claude is replaced by
`test/mock-claude.js`, the speech service by a local server, the microphone by a WAV file and
the camera by a video of a still face or by the synthetic face.

## 11. Limits

- Eye tracking was not tested on a real face. Webcam gaze estimation is typically accurate to
  a paragraph, not to a line.
- The scroll controller keeps gliding for a few seconds after a reader stops (section 6.4).
- Face-model inference runs on the page's main thread and blocks it for 20 to 40 ms per frame.
- Linux only. The window is the user's Chromium-based browser in app mode, not a native window.

## References

- Casiez, Roussel, Vogel. "1€ Filter: A Simple Speed-based Low-pass Filter for Noisy Input in
  Interactive Systems." CHI 2012.
- MediaPipe Face Landmarker. https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker
- Claude Code headless mode. https://code.claude.com/docs/en/headless
- Mistral audio API. https://docs.mistral.ai/api/
