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
  one calibration of about 40 seconds.
- Every click on a word or a button is taken as a look at that place and corrects the estimate.
- Each estimate carries its own expected error and a confidence. When confidence is low the
  page stops scrolling from gaze and says so on the **Eyes** button.

**Eyes** opens the camera at 640×480 and reduces each frame to a record of seven numbers: the
position of the irises in the eyes, the eye opening, three head-pose measures and the distance
between the eyes in the picture. Frames are not stored and do not leave the page.

    camera frame ─▶ face landmarks ─▶ frame record ─▶ fan model + offset ─▶ point on the screen ─▶ point in the window
      640×480        (MediaPipe,        h v ear          learn.js             ± expected error          ├─▶ focus for questions
      10 per s        unsmoothed)       yaw pitch roll                        confidence 0..1           └─▶ scroll controller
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
:   Not computed while reading. `G.source.detail(true)` switches them on for a test recording.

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

    7. The scroll controller of web/gaze/core.js fed with these estimates: a reader reads at 40 px/s for 16 s, then stops
       assumed noise                  15 of 24 sittings miss the limits of the browser test (no step back, 26 to 54 px/s, line between 15 % and 80 % of the height, 300 px moved);
                                      speed 37 px/s (19 to 53); line as low as 90 % of the height; after the reader stops the page moves 196 px more (up to 339) and rests after 14.8 s
       a third of the assumed noise   0 of 24 sittings miss the limits of the browser test (no step back, 26 to 54 px/s, line between 15 % and 80 % of the height, 300 px moved);
                                      speed 41 px/s (38 to 45); line as low as 79 % of the height; after the reader stops the page moves 142 px more (up to 191) and rests after 9.7 s

The scroll rules date from the flat synthetic face and do not hold at the assumed noise. They
are being rewritten; until then the three browser tests of the controller run at a third of the
noise, and say so. The table below is that controller on the flat face (`test/lib/simeye.js`,
old model): it shows that its arithmetic is stable, nothing about accuracy.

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
    [noise ÷3] 16 s of reading at 40 px/s: page moved 423 px by itself; steady speed 41 px/s; backward steps 0;
      largest step in one frame 2 px; line being read stayed between 57 % and 66 % of the height
    [noise ÷3] the reader stops and looks at one line: the page drifts 78 px more and is at rest after 4.5 s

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

    cargo test                            # 34 tests: HTTP parser, reply parser, store, speech text,
                                          #   terminal, document triage, index, links, credential hiding
    node --test test/unit/                # 68 tests: time filter, placement, scenes, gaze (simulator, model, learning,
                                          #   scroll controller), focus vote, highlighter
    node --test --test-concurrency=1 test/e2e/     # 61 browser and launcher tests
    MARGIN_E2E_LIVE=1 node --test test/e2e/live.test.js    # 4 tests against the real services

| File | Tests | Subject |
|------|-------|---------|
| `test/e2e/core.test.js` | 13 | open, ask, the six kinds of edit, hiding by time, security headers |
| `test/e2e/voice.test.js` | 8 | audio on and off, hold Space to talk |
| `test/e2e/draw.test.js` | 5 | pointer, caption placement, animated scenes |
| `test/e2e/gaze.test.js` | 14 | three-step calibration, gaze focus, tile change, clicks, unsure state and top-up, scrolling, triple blink, old stored calibration, camera path, the face model's smoothing |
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
- The scroll rules do not hold at the simulator's assumed noise (section 6.8, part 7).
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
