# Margin

    Date:          2026-12-20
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
| 12 | Why a browser engine |

## 1. Install and run

**Key points**

- `margin FILE` opens a window of Margin's own: the installed Chromium-based browser, started
  as a separate instance with its own profile and no extensions. Camera and microphone are
  allowed in advance, for Margin's address and for no other.
- The window has a class of its own, `brave-127.0.0.1__margin-Default` with Brave.
  `margin status` prints it, and a window rule can match it (section 1.2).
- The server stops by itself 10 minutes after the last window closed. Edits are on disk. The
  next `margin FILE` starts it again in 18 ms (section 9.1).

Requirements: Rust 1.80 or later, a Chromium-based browser (Brave, Chromium, Chrome), and
`claude` (Claude Code) signed in. Node.js is needed only to run the tests and to fetch the
eye-tracking model.

    cargo build --release                 # produces target/release/margin
    scripts/install.sh                    # ~/.local/bin/margin and an "Open with" entry (section 1.4)
    margin path/to/document.html          # starts the server if needed, opens a window
    margin status                         # the check after a start: server, profile, class, windows

Optional parts:

    npm install && npm run vendor         # eye tracking: downloads the face model (17 MB, not in git)
    echo 'MISTRAL_API_KEY=...' > ~/.config/margin/env && chmod 600 ~/.config/margin/env    # speech

### 1.1 The margin command

| Command | Effect |
|---------|--------|
| `margin` | Open the start page. |
| `margin FILE ...` | Open each file (HTML, Markdown, text) in a window of its own. The server is started if none runs. |
| `margin -- FILE` | The same for a name that begins with `-`. |
| `margin status` | Print the server state, the browser profile, the window class and, under Hyprland, Margin's windows. |
| `margin stop` | Stop the server. |
| `margin serve [--port N]` | Run the server in the foreground. |
| `margin --wm-class` | Print the window class alone. The install script reads it. |

A file that already has a window is not opened a second time. The command says so, names the
workspace when Hyprland runs, and does not move the focus. An argument that cannot be opened
gets one line and exit status 1; the other arguments are still opened.

    $ margin notes.md                                              program output
    /path/to/notes.md: already open on workspace 3
    $ margin https://example.org/
    margin: https://example.org/: Margin opens local files. Save the page first, then: margin FILE
    $ margin nothing-here.md
    margin: nothing-here.md: No such file or directory (os error 2)

Five windows can be open at a time; the reason is in section 11.

A server started by an earlier version of the program keeps running until `margin stop`. The
launcher notices it (that server has no page list), opens the window at the address that
server answers, and prints how to replace it. `margin status` then prints `pages: not known`.

### 1.2 The window

The window is the installed browser, started as an instance that belongs to Margin. With the
default `window.profile = "own"` the launcher runs:

    <browser> <further words of the "browser" setting>
        --user-data-dir=~/.local/share/margin/browser
        --app=http://127.0.0.1:47821/margin?t=<token>
        --class=margin
        --no-first-run --no-default-browser-check --disable-extensions --disable-sync
        --disable-default-apps --disable-background-networking --disable-component-update
        --password-store=basic
        --disable-features=Translate,MediaRouter,OptimizationHints,SpareRendererForSitePerProcess

| Term | Meaning |
|------|---------|
| Own profile | The directory `~/.local/share/margin/browser`. The instance shares nothing with the reader's everyday browser: no extensions, no sync, none of its permission answers or shield settings. It is 4 MB on disk (section 12.2). Before each start, when no browser holds the profile, the launcher removes `Default/Sessions`, so a window closed earlier is not opened again. |
| Permissions | Before the first start, and again when the port changed, the launcher writes two rules into `Default/Preferences` of the own profile: camera and microphone are allowed for `http://127.0.0.1:47821`. Other keys of the file are kept. **Eyes** and hold-Space then work without a prompt. Another address, a second local program on another port included, must still ask: no switch that answers every prompt is passed. `window.grantMedia = false` takes the rules out again. Nothing is ever written into the everyday profile. |
| Sound and Copy | Need no rule. Measured in `test/e2e/shell.test.js`: a page nobody has touched may not play sound (`NotAllowedError`); after one key or click the same page plays sound and writes the clipboard. Every question starts with a key or a click. |
| Class | On Wayland a Chromium `--app` window takes its class (the xdg app id) from the address, not from `--class`: `<executable>-<host>_<path>-<profile directory>`, with `/` written as `_`. Margin's window is opened at `/margin`, so the class is `brave-127.0.0.1__margin-Default` with Brave and `chrome-127.0.0.1__margin-Default` with Chromium or Chrome. No other local program opens its window at that path, so no other window has this class. `--class=margin` is kept for X11. |
| Links | A link in a document to a web address (`http:`, `https:`, or `//host/...`) opens in the reader's default browser, through `xdg-open` or the `opener` setting; a middle click does what a click does. A link to a file beside the document opens in Margin. |

`margin status` is the check after a start. Under Hyprland it asks the compositor's request
socket for its window list (a query; Margin sends the compositor no command) and prints one
`window:` line per Margin window:

    $ margin status                                                program output
    running on 127.0.0.1:40359
    pages:    0 connected
    profile:  own, <tmp>/data/browser, not in use
    class:    brave-127.0.0.1__margin-Default (expected on Wayland)
    window:   brave-127.0.0.1__margin-Default  1900x1020  workspace 3  "Sample: a small network · Margin"
    window:   brave-127.0.0.1__-Default  1900x1020  workspace 4  "Margin"  (class differs from the expected one)

Note: this output is from a sandbox set up as in `test/e2e/launch.test.js`, which asserts
these lines: `<tmp>` is its directory, the port is a free one, the browser is a stand-in that
opens nothing (hence 0 pages), and the two windows are the recorded reply of
`test/fixtures/hypr-clients.json`. The second window is one opened by an older Margin at
`/`; the remark at its end is what a class other than the expected one looks like.

A window rule for Hyprland 0.55 or later (the only configuration form in 0.57):

    -- ~/.config/hypr/hyprland.lua                                 Lua
    hl.window_rule({
        name  = "margin",
        match = { class = "^.+-127\\.0\\.0\\.1__margin-.+$" },
        workspace = "3 silent",          -- open on workspace 3 without switching to it
    })

Match on the class, not on the title: effects such as `workspace` are decided when the window
opens, and the title is set after that.

Warning: the class is computed from the browser's source (Chromium 154) and from the class
seen for the older address. No window was opened on a live desktop to confirm it (section 11).
If `margin status` prints a `window:` line with another class, use that class in the rule.

With `window.profile = "shared"` the launcher runs `<browser> <further words> --app=<address>`
and nothing else. Section 12.3 states what that gives and what it gives up.

### 1.3 Lifetime

Every page holds one event stream to the server, the start page included. The server reads
the end of that stream when the window closes (1 to 12 ms later in five test runs; it does not
wait for the 20 s heartbeat) and counts the pages. When no page has been connected
for `server.lingerMinutes` and no terminal runs a command, the server closes its terminals and
Claude Code processes, removes its record and exits.

| Across a stop | State |
|---------------|-------|
| Everything Claude wrote, per document | Kept: written to `~/.local/share/margin/` when made. |
| Settings, gaze calibration | Kept: stored by the page in the browser profile. |
| The conversation Claude Code held for a document | Not kept: the next question starts a new one. Claude is still told the edits made so far. |
| Terminals of the Workspace | Closed. A terminal that runs a command keeps the server until the command ends. |

`margin FILE` starts the server again; the command returns in 18 ms (section 9.1).

### 1.4 Open with

`scripts/install.sh` writes only inside the home directory: the command, an icon, and a
desktop entry with `StartupWMClass` set to the class of section 1.2. It offers Margin under
"Open with" for HTML, Markdown and plain text, and does not change what opens a file on
double click.

| Option | Effect |
|--------|--------|
| (none) | Copy the binary and the eye-tracking files. |
| `--link` | Link to the checkout instead, so a rebuild is live at once. |
| `--markdown` | Where nothing opens Markdown yet, let Margin open it on double click. |
| `--remove` | Take everything out again, the lines written to `mimeapps.list` included. Notes are kept. |

A desktop entry that lists a file type can become what opens that type: when the type has no
default, and also when only a parent type has one. Markdown is a kind of plain text; GIO
follows that relation and `xdg-mime` does not. The script therefore reads what opens each
type, registers Margin, and reads again. Where the answer became Margin:

- a program opened the type before: that program is written into `~/.config/mimeapps.list`
  as the default of the type, the line is printed, and `--remove` deletes it again;
- nothing opened the type before: the type is left out of Margin's entry. `margin FILE` opens
  such files regardless.

    $ scripts/install.sh --link                                    program output
    installed: <home>/bin/margin
               <home>/share/applications/margin.desktop
    Open with: Margin is offered for: text/html text/markdown text/x-markdown text/plain
               text/markdown still opens with zeditor.desktop: written as "text/markdown=zeditor.desktop" to <home>/config/mimeapps.list
               text/x-markdown still opens with zeditor.desktop: written as "text/x-markdown=zeditor.desktop" to <home>/config/mimeapps.list
               text/plain still opens with zeditor.desktop: written as "text/plain=zeditor.desktop" to <home>/config/mimeapps.list
               not for application/xhtml+xml: no default is set for it, so Margin would open such files on double click. Open them with: margin FILE
    window:    class brave-127.0.0.1__margin-Default (see README, section 1.2)

Note: this output is from the launcher test's home directory (`<home>`), set up like a usual
desktop: a browser is the default for HTML, an editor (`zeditor.desktop`) is registered for
plain text, and no default is written down for Markdown.

### 1.5 One window of another program for Claude

Optional; needs Hyprland and `grim`. Copy `share/plugins/window.js` to
`~/.config/margin/plugins/`. The Workspace gets a **Window** tab that lists the windows of
other programs (class, title, workspace; Margin's own windows are never listed). The window
chosen there is photographed once per question and sent with it. Nothing is captured while
**None** is chosen, and nothing between questions.

| Step | Command run by the server |
|------|---------------------------|
| The chosen window, by its identifier | `grim -T <stableId> -` |
| If that fails and the window is on a workspace that is shown | `grim -s 1 -g "X,Y WxH" -`: the rectangle of the window, with whatever covers it there |
| If the window is on a workspace that is not shown | Nothing. The page says that no picture was sent and names the window (the first 60 characters of its title). The whole screen is never sent in its place. |

The program is the first word of `screen.command`. Each argument is passed as such; no shell
reads the line. The whole-screen option of the Machine tab (section 7.5) is unchanged.

In the **Window** tab the arrow keys move the choice and Space sets it, as in any list of
options; elsewhere on the page those keys scroll and talk.

Note: each capture raises the compositor's screen-sharing event. A window rule with
`no_screen_share = true` blacks a private window out of every capture. With
`ecosystem.enforce_permissions` on, `grim` needs an allow rule for screen copy; a capture
that is refused comes out black.

### 1.6 Configuration

Configuration is `~/.config/margin/config.json`; every key is optional.

| Key | Default | Meaning |
|-----|---------|---------|
| `claude.effort` | `"low"` | Reasoning effort for ordinary questions. The **Deeper** button uses `high` for one question. |
| `claude.model` | `""` | Model alias passed to Claude Code; empty means its default. |
| `claude.prewarm` | `false` | Start Claude Code when a document opens. Measured to save nothing (section 9.2) while holding 146 MB. |
| `claude.idleMinutes` | `10` | Close an unused Claude Code process after this long. |
| `voice.envFiles` | `["~/.config/margin/env"]` | Files searched for `MISTRAL_API_KEY`. |
| `voice.voice` | `"Paul - Neutral"` | Voxtral voice name. |
| `port` | `47821` | Fixed, so the camera and microphone rule of the own profile stays valid. |
| `browser` | `""` | Browser command, further words allowed; empty means the first of brave, chromium, google-chrome found. |
| `window.profile` | `"own"` | `"own"`: a browser instance and profile of Margin's own. `"shared"`: a window of the everyday browser (section 12.3). |
| `window.grantMedia` | `true` | Allow camera and microphone in advance for Margin's address. Own profile only. |
| `server.lingerMinutes` | `10` | Stop the server this long after the last window closed. `0`: never. |
| `opener` | `"xdg-open"` | Command that opens a web link of a document; the address is added as its last argument. |
| `projectRoots` | `[]` | Directories that hold your repositories, searched for the project a document refers to (section 7.1). |
| `editor` | `"builtin"` | Command for **Open in editor**, with `{file}` and `{line}`. |
| `follow.enabled`, `follow.maxPerHour` | `true`, `40` | Background Claude calls that link a specification to code (section 7.3). |
| `remote.shareHosts` | `false` | Whether ssh host aliases may be named in what Claude is told. |
| `screen.command` | `"grim -s 1 -"` | Screenshot command for the opt-in screen sharing; must write a PNG to standard output. `-s 1` writes one image pixel per logical pixel: a quarter of the pixels on a display scaled by 2. |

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
per question with `screen.command` (default `grim -s 1 -`) and sent with it. Section 1.5
describes how to send one window instead of the whole screen.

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
- The window is a browser instance of Margin's own (section 1.2): its profile is in Margin's
  data directory and it loads no extensions. An extension of the everyday browser is
  therefore not injected into a page that can type into a terminal.
- Camera and microphone are allowed for `http://127.0.0.1:<port>` alone, by two rules in the
  own profile. A page from any other address, another port of 127.0.0.1 included, must ask
  (tested with a second local server). No launch switch answers prompts for every address.
- The token is passed once in the address the window opens (`/margin?t=...`); the server
  answers with the cookie and a redirect to an address without it. While the browser runs,
  the token is in its command line, readable by processes of the same user. Those can read
  the server's record file (mode 0600) as well.
- A web link of a document is handed to the default browser by `POST /api/external`. The
  route takes `http:` and `https:` addresses of at most 4,096 bytes without spaces or control
  characters, and starts the opener with the address as one argument. No shell reads it.
- `GET /api/sys/windows` gives the page the class, title and workspace of other programs'
  windows. One window is photographed only after the reader chose it (section 1.5), once per
  question. Margin asks the compositor two questions (`j/clients`, `j/monitors`) and sends it
  no command.

## 9. Measurements

All numbers are from one laptop (Intel i7-8550U, 8 GB, Linux). `scripts/measure.sh` prints 9.1.

### 9.1 Size and start-up (program output)

    binary size:        1867104 bytes
    web UI embedded:    568712 bytes of source, gzip-compressed inside the binary
    process start:      2.53 ms (median of 20 runs of --version)
    server listening:   7.13 ms after exec (median of 5)
    server idle memory: 5768 kB resident, 3 threads

The time to listening varied between 2.4 and 8.8 ms over four runs of the script on this day.

The `margin FILE` command returns in 18 ms when it has to start the server first (median of
10 runs, 13 to 36 ms) and in 6 ms when a server runs (4 to 19 ms): program output of
`scripts/shell-measure.mjs`, debug build, with a stand-in for the browser. The browser
instance then needs 531 to 595 ms until the document is ready (section 12.2).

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

    cargo test                            # 42 tests: HTTP parser, reply parser, store, speech text,
                                          #   terminal, document triage, index, links, credential hiding,
                                          #   window class, browser arguments, profile, links that leave
    node --test test/unit/                # 42 tests: time filter, placement, scenes, gaze simulation, focus vote, highlighter
    node --test --test-concurrency=1 test/e2e/     # 69 browser and launcher tests
    MARGIN_E2E_LIVE=1 node --test test/e2e/live.test.js    # 4 tests against the real services

| File | Tests | Subject |
|------|-------|---------|
| `test/e2e/core.test.js` | 13 | open, ask, the six kinds of edit, hiding by time, security headers |
| `test/e2e/voice.test.js` | 8 | audio on and off, hold Space to talk |
| `test/e2e/draw.test.js` | 5 | pointer, caption placement, animated scenes |
| `test/e2e/gaze.test.js` | 9 | calibration, gaze focus, scrolling, triple blink, camera path |
| `test/e2e/work.test.js` | 16 | triage, code links, moved code, editor, terminal, failed command, machine, plugins, flow card, lesson |
| `test/e2e/launch.test.js` | 13 | the `margin` command: own profile and arguments, already open, several files, the page limit, shared profile, a server of an earlier version, status, stop; the install script in a home of its own |
| `test/e2e/shell.test.js` | 5 | camera and microphone allowed in advance for one address, lifetime of the server, web links, one window of another program |

The browser tests drive the built binary with real mouse and key events. Claude is replaced by
`test/mock-claude.js`, the speech service by a local server, the microphone by a WAV file, the
camera by a video of a still face or by the synthetic face, the browser of the launcher test
by a script that records its arguments, Hyprland by a socket that replays a recorded reply
(`test/lib/hypr.js`), `xdg-open` and `grim` by scripts that record theirs. Unit tests never write to the reader's own
directories.

## 11. Limits

- Eye tracking was not tested on a real face. Webcam gaze estimation is typically accurate to
  a paragraph, not to a line.
- The scroll controller keeps gliding for a few seconds after a reader stops (section 6.4).
- Face-model inference runs on the page's main thread and blocks it for 20 to 40 ms per frame.
- Linux only. The window is the installed Chromium-based browser in app mode, not a native
  window (section 12).
- The kind of a document is a keyword guess until Claude has read it. Definitions are found by
  the first word of a line, not by parsing: a definition written in another form is not indexed.
- Not verified: a real screenshot command on a desktop, a GPU that reports load, an ssh
  connection to a remote machine, any plugin for a third-party program such as Blender. The
  tests use a stand-in screenshot command and a stand-in editor.
- Not verified, because no window was opened on a live desktop and every browser in the
  tests is headless: the class the compositor reports for a window opened at `/margin`; that
  the window has no browser frame; that a first start of the own profile shows no welcome
  page; the real camera and microphone with the rules written in advance; a real
  `grim -T` capture; the real `xdg-open`. The check after the next start is `margin status`:
  one `window:` line whose class equals the `class:` line.
- The class formula was read in the source of Chromium 154 and matches the class seen for
  the older address with Brave. The executable names used for Edge, Vivaldi and Opera are
  assumptions.
- Five windows per server. A Chromium browser keeps at most six connections to one host, and
  every page holds one for its event stream. With six pages open no page gets an answer
  (measured, section 12.2), so the launcher refuses the sixth.
- The own profile starts empty. Settings kept by the page (audio, eyes, the edits filter,
  pane widths) and the gaze calibration made in the everyday browser are not carried over:
  calibrate once more.
- Brave's shields in the own profile are at their defaults. Whether its fingerprinting
  protection changes what the face model reads from the camera picture was not measured.
- A `mailto:` link still opens through Margin's browser instance. So does a web link followed
  through the browser's own menu on a link (right click), which the page does not see.
- `margin serve` in the foreground also stops after `server.lingerMinutes` without a page.

## 12. Why a browser engine

**Key points**

- Margin needs a web engine. The document is HTML written by someone else; the face model
  runs in WebAssembly and WebGL; camera and microphone are reached through the engine.
- The engine that is already installed is used, so the window adds 0 bytes. Each alternative
  adds 135 to 369 MiB.
- What changed is whose instance of the engine it is: Margin's own (8 processes, a 4 MB
  profile, no extensions), not the reader's everyday browser.

### 12.1 Alternatives

Sizes are program output of `scripts/shell-measure.mjs` (the Arch package database). None of
the alternatives is installed here and no window may be opened by the tests, so their memory
was not measured.

| Way to draw the window | Added on disk | What it would give | What breaks, or is not known |
|------------------------|---------------|--------------------|------------------------------|
| Installed Chromium-based browser, `--app`, own profile (chosen) | 0 | The engine every browser test runs on. | The class is formed by the browser, not chosen (section 1.2). |
| WebKitGTK 6.0 window linked into the binary | 138.64 MiB | Class `margin`, exit on close, a runtime smaller than Chromium. | Not proven on this machine: camera through PipeWire, `MediaRecorder` with WebM/Opus, the face model on WebGL. The program must answer permission requests itself. The browser tests run on Chromium only. |
| Qt WebEngine | 283.36 MiB | Full control of class and title. | A second copy of Chromium beside the installed one. |
| Electron 44 | 304.42 MiB | The same. | The same. |
| CEF | 368.82 MiB | The same. | The same. |
| Servo 0.7 | 135.38 MiB | A small engine in Rust. | Experimental; `getUserMedia` and `MediaRecorder` support not confirmed. |
| GTK or Qt widgets, no engine | - | A native window. | Cannot draw the document, which is HTML. It would embed one of the engines above. |

WebKitGTK is the one candidate for a later experiment. It has to pass the camera, the
recorder and the face model first.

### 12.2 The own instance, measured

`scripts/shell-measure.mjs` starts the launcher with a stand-in browser to prepare the profile
and record the arguments, then starts the real browser headless with exactly those arguments.

    $ MARGIN_BIN=target/debug/margin node scripts/shell-measure.mjs 5        program output
    browser:                       Brave Browser 154.1.96.59, headless, 8 processors, load 4.5
    arguments:                     --class=margin --no-first-run --no-default-browser-check --disable-extensions --disable-sync --disable-default-apps --disable-background-networking --disable-component-update --password-store=basic --disable-features=Translate,MediaRouter,OptimizationHints,SpareRendererForSitePerProcess
    start to page ready, 1st run:  690 ms (the profile is created)
    start to page ready, later:    median 553 ms, 531 to 595 (n=4)
    processes:                     8: browser, 3 zygote, gpu-process, NetworkService, StorageService, renderer
    other programs it started:     none
    memory, sum of PSS:            181.9 to 216.9 MB, 8 s after ready (n=5)
    memory, private:               93.7 to 106.4 MB
    profile on disk:               4.0 to 4.1 MB after exit
    margin FILE, no server:        median 18 ms, 13 to 36 (n=10)
    margin FILE, server running:   median 6 ms, 4 to 19 (n=10)
    1 page  open, a request:       answered in 6 ms
    2 pages open, a request:       answered in 13 ms
    3 pages open, a request:       answered in 6 ms
    4 pages open, a request:       answered in 6 ms
    5 pages open, a request:       answered in 12 ms
    6 pages open, a request:       no answer in 2.5 s
    package webkitgtk-6.0 2.54.2-1     138.64 MiB installed, 38.50 MiB to download
    package qt6-webengine 6.11.3-2     283.36 MiB installed, 94.72 MiB to download
    package electron44 44.10.2-1       304.42 MiB installed, 94.93 MiB to download
    package cef 154.0.34-2             368.82 MiB installed, 118.20 MiB to download
    package servo 0.7.0-3              135.38 MiB installed, 40.48 MiB to download

where

- start to page ready: from starting the browser to the document being drawn and usable;
- PSS (proportional set size): memory of a process, with each page shared between n
  processes counted as 1/n. The sum over the 8 processes is what the instance costs;
- private: memory no other process shares. The difference to PSS is mostly the browser's
  program file, shared with any other running instance of the same browser;
- margin FILE: time until the command returns, the server started and the browser handed
  its arguments. Debug build; a release build was not made for this measurement.

At real scale: the own instance costs about 180 to 220 MB of memory and half a second per
start, beside whatever the everyday browser uses. The same script, run while other jobs kept
all processors busy (load 14.6), printed between 2.1 and 3.0 s to ready. In some runs the browser
started `xdg-settings check` and `xdg-mime query` for a moment; both only read.

The page limit is the last six lines: with a sixth page open, a request from the first page
got no answer.

Note: headless runs use a software renderer and no camera. Memory with a visible window, the
graphics hardware and **Eyes** on was not measured (section 11).

### 12.3 One browser process instead: window.profile = "shared"

`"window": { "profile": "shared" }` opens Margin as one more window of the everyday browser:
`<browser> --app=<address>`, no other switch: the quiet switches of section 1.2 would alter
the whole browser. When that browser already runs, the window is one more renderer process
of it, not a second instance (not measured here). It gives up what section 1.2 lists. The
window lives in the everyday profile, so that profile's extensions are injected into the page
and its shields and permission answers apply. The browser asks for camera and microphone on
first use, because Margin writes nothing into a profile it does not own. The class is still
`<executable>-127.0.0.1__margin-<profile directory>`.

Settings kept by the page and the gaze calibration belong to the profile. They start empty
in the own profile, and they are separate again after a change of this setting.

## References

- Casiez, Roussel, Vogel. "1€ Filter: A Simple Speed-based Low-pass Filter for Noisy Input in
  Interactive Systems." CHI 2012.
- MediaPipe Face Landmarker. https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker
- Claude Code headless mode. https://code.claude.com/docs/en/headless
- Mistral audio API. https://docs.mistral.ai/api/
