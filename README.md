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
      │ bar: Margin  title  kind  Edits [Show all|Hide last N unit|Hide all]    │
      │                                      Audio  Eyes  Settings  Workspace  │
      │ ┌───────────── document (iframe, scripts off) ──────────┐ ┌─ side ────┐ │
      │ │ original text                                         │ │ code      │ │
      │ │ ▌note written by Claude, second colour                │ │ terminal  │ │
      │ │ original text   ◀ pointer + caption                   │ │ machine   │ │
      │ └────────────────────────────────────────────────────────┘ └───────────┘ │
      │ ask line: [passage in focus]  type, or hold Space and talk  Deeper  Ask │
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

The choice follows the rule of the `screen` chip (section 7.6): while a window is chosen, the
ask line carries the chip `+ window: <title>`, with the Workspace closed as well. The `×` of the
chip switches the picture off, a click on the chip switches it on again, and the tab shows the
same state. Another document starts with **None**; the choice is not remembered.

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
| `claude.settingSources` | `""` | Passed to Claude Code as `--setting-sources`. `""` loads no settings file, hook or `CLAUDE.md`; `"user"` or `"user,project"` loads those; `null` leaves the flag out (section 8). |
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
| `coach.enabled` | `true` | Short Claude calls nobody asked for, while the reader types code (section 7.9). `false` stops all of them. |
| `coach.model` | `"haiku"` | Model alias for coach turns. |
| `coach.maxPerHour`, `coach.minGapSeconds` | `20`, `15` | Ceilings: coach turns per hour over all documents; seconds between two turns of one document. |
| `coach.timeoutSeconds` | `20` | A coach turn that takes longer is given up. |
| `coach.policy` | none | Numbers of the page's coach policy, by the names of the first table of section 7.10.2, in ms: `{ "pauseMs": 20000 }`. A name the table does not have is ignored. The tests shorten the waits here. |
| `remote.shareHosts` | `false` | Whether ssh host aliases may be named in what Claude is told. |
| `screen.command` | `"grim -"` | Screenshot command for the `screen` switch in the ask line (section 7.6); must write a PNG to standard output. |
| `plugins.<name>.commands` | none | Commands the plugin `<name>.js` may run through `app.run()`: `{ "<command>": ["program", "argument", ...] }` (section 7.7). |

### 1.1 Opening a document

`margin` without a file opens the start screen: a path box and the list of recent documents.
The same box is behind the key `o` while a document is open (section 2.4).

Path box
: Completes like a shell. While a path is typed, the directory it names is listed below the
  box, narrowed to the entries that match. `Tab` completes the common prefix, or the selected
  entry. `Up`, `Down`, `Ctrl+P` and `Ctrl+N` move the selection. `Enter` opens a file and
  descends into a directory. The home directory is written `~`.

Recent list
: One row per document: title, path, age and number of edits ("2 h ago · 3 edits"). A path
  too long for the row is cut in the middle; the file name stays visible. `Down` from the box
  enters the list. With the box empty, `1` to `9` open the first nine.

The server accepts these forms of a path and stores the canonical one, so one file is one
document however it was named.

| Typed | Opens |
|-------|-------|
| `~/notes/a.md`, `$HOME/notes/a.md`, `notes/a.md` | the file under the home directory |
| `file:///home/me/notes/a%20b.md` | the path of the address, percent escapes decoded |
| `'~/notes/a b.md'`, `"..."` | the path inside the quotes (a path pasted from a shell) |
| `notes//x/../a.md`, a symbolic link | the same file as its canonical path |

A file that cannot be read as a document is refused with a reason, shown under the path box
with the path kept and selected: a directory, a missing file, a binary format recognised by
its first bytes (PDF, zip archives and office documents, PNG, JPEG and GIF images, programs,
compressed files), or any other file that is not UTF-8 text. For a PDF the message names a
converter: `pdftohtml -s -i -noframes FILE`.

Plain text and source files (`.txt`, `.py`, `.rs`, ...) are shown in the monospace face with
their line breaks and indentation kept.

Note: the listing shows directories and the files Margin opens. Names that start with a dot
are listed only when the typed name starts with a dot.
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

Six more tags of Claude's reply act on the workspace instead of the document: `open`, `propose`,
`hint`, `goto`, `step`, `none` (section 7.8).

Keys: `/` focuses the ask box, `Enter` asks, `Esc` stops, `h` hides or shows all edits, `Space`
held talks (section 4), `Space` tapped pages down. Each edit has a `×` that removes it.
Each edit has a `×` that removes it.

The document is never modified on disk. Edits are stored in
`~/.local/share/margin/docs/<id>/edits.json` and re-applied when the document is opened again.

### 2.1 The bar

The bar is one row at every window width from 600 px up. Nothing in it wraps and nothing is
cut off; what gives way is decided by what fits.

    Margin  title  [kind]   EDITS [Show all][Hide last 30 min][Hide all] 3 edits     Audio Eyes Settings Workspace
    Margin  title  [kind]   [Edits: shown 3]                                         Audio Eyes Settings Workspace
    Margin  titl…  [Edits: 2 of 3]                                                   Audio Eyes Settings Workspace

| Window width | Edits control | Kind chip |
|--------------|---------------|-----------|
| 1100 px or more, and it fits | three positions in the bar (section 3) | shown |
| narrower | one button that opens the same three positions below it | shown while it fits |
| under 760 px | the button, with a shorter face | not shown |

The title is cut with "…" before any control is; its tooltip is the path. **Calibrate** is in
the bar only while eye tracking is on. With no document open the bar holds **Margin** and
**Settings** only. The tooltip of every control ends with its key in parentheses.

A pressed toggle is ink on a neutral ground. The accent colour is kept for what Claude wrote,
the focus marker, the keyboard focus ring and **Ask**. The shell takes the light or the dark
scheme from the brightness of the document's own background, so a white page is not framed in
black. The window title is "<document> · Margin".

Program output of `node scripts/shots.mjs` at the four tile sizes of a 1920x1080 screen
(1900x1020, 944x1020, 944x504, 624x1020), 73 pictures: the bar is 34 px high in every picture,
no page scrolls sideways, no control is cut off. Program output of `node scripts/contrast.mjs`,
28 pairs of colours in two schemes: lowest contrast of text 5.43:1 (floor 4.5), of a control's
outline 3.43:1 (floor 3).

### 2.2 The ask line

The ask line is a row under the document, as wide as the document, separated by a rule. It
does not cover the text. It holds the passage in focus (quoted, not shown under 420 px of
width), the chips for what goes with the question (section 7.6), the ask box, **Deeper** and
**Ask**; while Claude answers, **Ask** is **Stop**. Status and errors appear in the same row.
The row never wraps. Where it is short, the quoted passage is shortened first, then the chips;
the ask box keeps room for 12 characters.

`Enter` asks and returns the keys to the document. `Up` in the empty box recalls earlier
questions. `Esc` in the box leaves the box and nothing else; the next `Esc` stops the pointer,
the answer and the voice.

### 2.3 Keys

One table in the program drives the key handler, the tooltips and the list that `?` shows. The
table below is program output of `node scripts/keys.mjs`, which reads that list. No key uses
Super: a tiling window manager owns it.

| Key | Effect |
|-----|--------|
| `/` | Ask about the marked passage |
| `Enter` | In the ask box: ask |
| `Shift+Enter` | In the ask box: ask for a deeper answer |
| `Up` | In the ask box: earlier questions |
| `Esc` | Leave a box; then stop the pointer, the answer, a walk, the voice |
| `hold Space` | Talk; release to ask (needs a speech key) |
| `Space`, `PageDown` | Page down |
| `Shift+Space`, `PageUp`, `b` | Page up |
| `j` | Mark the next passage |
| `k` | Mark the passage before |
| `g` | Go to a heading |
| `o` | Open a document |
| `:`, `Ctrl+K` | Run a command by name |
| `h` | Hide all edits, or show them as before |
| `l` | Hide the edits of the last … (type the number; m h d w M set the unit) |
| `n` | Go to the next edit |
| `N` | Go to the edit before |
| `x` | Remove the edit at the marked passage |
| `u` | Undo the last removal |
| `a` | Read answers aloud: on or off |
| `e` | Eye tracking: on or off |
| `c` | Calibrate the eye tracking (while it is on) |
| `w` | Workspace: open or close |
| `[` | Workspace: the tab before |
| `]` | Workspace: the next tab |
| `Alt+Right` | Keys to the Workspace |
| `Alt+Left` | Keys back to the document |
| `Alt+H` | Coach: a hint for the line of code you are on |
| `Right`, `Enter` | In a walk: the next step |
| `Left` | In a walk: the step before |
| `Alt+Shift+Left` | Divider: 5 % less for the document |
| `Alt+Shift+Right` | Divider: 5 % more for the document |
| `,` | Settings |
| `?` | This list of keys |

Reading keys act while the document or the bar has the keys, not while a text box, the editor
or the terminal has them. `Alt+Right`, `Alt+Left` and the divider keys act everywhere. `Esc`
typed in the editor, the file box or the terminal stops nothing.

`n` and `N` stay at the last and the first edit and say so (`No edit further down.`). `x` on a
passage without an edit removes nothing and says so.

Text boxes take the line-editing keys of a shell.

| Key | Effect |
|-----|--------|
| `Ctrl+A`, `Ctrl+E` | to the start, to the end of the line |
| `Ctrl+B`, `Ctrl+F`, `Alt+B`, `Alt+F` | one character, one word back or forward |
| `Ctrl+W`, `Alt+Backspace`, `Alt+D` | delete the word before, the word after |
| `Ctrl+U`, `Ctrl+K` | delete to the start, to the end of the line |
| `Ctrl+Y` | insert what was deleted last |
| `Ctrl+H`, `Ctrl+D` | delete the character before, after |

Note: `Ctrl+W` in a text box deletes a word. It does not close the window.

### 2.4 Palette

A palette is one panel near the top of the window: a line to type in and at most 12 rows.
Typing narrows the rows by fuzzy match; the matched letters are marked. `Enter` takes the
selected row, `Esc` closes. Rows that come from the server (a path) take a moment: `Enter` and
`Tab` pressed before they are there wait for them, and never act on the rows of an earlier
text.

| Key | Rows |
|-----|------|
| `o` | Recent documents; a typed path completes as on the start screen (section 1.1). |
| `g` | The headings of the document. `Enter` goes to the heading. |
| `:`, `Ctrl+K` | Every command of the key table, with its key. |

### 2.5 Layout at tile sizes

The Workspace (section 7) is placed by the size of the window, measured when it changes.

| Window | Placement |
|--------|-----------|
| 1100 px wide or more | beside the document; `Alt+Shift+Left` and `Alt+Shift+Right` move the divider by 5 % |
| narrower, 700 px high or more | under the document, about 45 % of the height; the same keys move the divider |
| narrower and lower | one at a time; a strip under the bar names the hidden one, `Alt+Left` and `Alt+Right` switch |

The divider position is stored per placement. No placement scrolls sideways.

### 2.6 Reading position

Margin stores, per document, the passage on the reading line and how far down the window it
was. The position is restored when the document is opened again and when the page is
reloaded. When the window changes size (a tile is moved, the Workspace opens) the passage that
was on the reading line, or the marked passage if it was on screen, stays at the same relative
height. Tested from 1900x1020 to 944x504 and back: the marked passage stays within 40 px of
its relative position.

Scripted smooth scrolling is replaced by a jump when the system asks for reduced motion.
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

Program output of `node scripts/contrast-edits.mjs` (text needs 4.5, a rule or a marker 3):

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

The control in the bar has three positions. In a narrow window the three are behind one
button (section 2.1).

| Position | Key | Shows |
|----------|-----|-------|
| Show all | | The document with every edit. |
| Hide last N unit | `l` | Edits older than N units. N is typed; the unit is min, hours, days, weeks or months. After `l`, the keys `m` `h` `d` `w` `M` set the unit. |
| Hide all | `h` | The original document only. `h` again returns to the position before. |

The count beside the control states what is hidden: "3 edits", "1 of 3 hidden", "all 3 hidden".
The button of a narrow window carries the same in its face: "Edits: shown 3", "Edits: 2 of 3",
"Edits: hidden".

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
for transcription and asks the transcribed question about the block in focus. `Esc` cancels. A
recording is dropped when the window loses the keyboard, as when the window manager switches
workspace while `Space` is down.

Without a speech key the ask line does not mention talking, and `Space` is the page key only.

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
  the result, for example `spec · shop`; a click on it lists the reasons and lets the reader
  correct both (7.1).
- With a project, the side pane shows the code a passage probably refers to and follows the
  passage in focus (click or gaze). Without one, it holds a scratch file in the language of the
  document's own code.
- The pane also has a terminal in the project directory and the machine's load. A question asked
  while the pane is open tells Claude what the editor and the terminal show; the ask line names
  each part and lets the reader leave it out (7.6).
- Text typed into the editor is not lost: it is kept as a draft until saved or discarded, and the
  editor does not leave a file that holds unsaved text (7.5.1).
- Claude can open the pane, propose code, give a hint and walk the reader through the document
  (7.8). While the reader writes code a coach may put one line under the code; it never moves
  the caret, takes the keyboard, saves or runs anything (7.10).

    open document
         │  analyse(): keyword weights, file name, git ancestry, file paths named in the text
         ▼
    kind + project ───────────▶ chip "spec · shop"
         │
         ├─ project, kind spec ──▶ pane opens on the first file the text names;
         │                         one background Claude call links passages to code (7.3)
         ├─ project, kind learning,
         │  or a folder of the
         │  files the text names ─▶ pane opens on the first file the text names (7.10.1)
         ├─ project, other kind ─▶ chip only; the Workspace button opens the pane
         └─ no project ──────────▶ scratch directory: scratch file, terminal, run command

The pane opens by itself only where the window shows both parts (2.5), and not for a document
whose pane the reader closed. The keyboard stays in the document.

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

folder
: A directory that is no repository can be the project as well: the lesson files beside a
  course document. Candidates are the document's directory and the two above it. Source:
  `folder_points()`, `refused()`, `inherited_root()` in `src/coach.rs`.

| Rule | Value |
|------|-------|
| Qualifies | Two code files the text names exist at `folder/path`, or one such file that the text names 3 times or more. Text files (`.md`, `.toml`, ...) do not qualify a folder. |
| Points | 2 per named file found (at most 10); a named code file that lies beside the document counts for every folder above it; 1 for a marker file (`pyproject.toml`, `requirements.txt`, `setup.py`, `package.json`, `Cargo.toml`, `go.mod`, `Makefile`, `.venv`); 2 when the text names the directory. |
| Against others | The candidate with the most points wins; a tie goes to a repository, then to the directory nearest the document. |
| Never a root | `/`, the home directory and everything above it; `/tmp`, `/var/tmp`, `/dev/shm`, `$TMPDIR` and the directories directly inside them; system directories (`/usr`, `/etc`, ...); a directory another user owns. |
| A document that names no project | It takes the root remembered for its directory (`<data>/roots.json`), if that root still exists and holds the directory. Else it takes the folder that another document of the same directory qualifies for: at most 20 siblings (`.html`, `.htm`, `.md`, `.markdown`, `.txt`) of at most 400 kB are read; one that names no source file is not parsed. A search without a result is not repeated for ten minutes while the directory holds the same files (cost: section 9.5). |

Cases (asserted by `cargo test workspace_root_cases`; the text names `01_mlp.py` and
`02_attn.py` unless stated):

| Case | Root |
|------|------|
| 1. Both files in the parent of the document's directory | the parent |
| 2. The files exist nowhere | scratch directory |
| 3. One file, `main.py`, named once, beside the document | scratch directory |
| 4. The document lies in a repository that holds both files | the repository |
| 5. Both files in the parent, a third named file beside the document | the parent; the third file is listed as `docs/worked.py` |
| 6. Both files two levels up | that directory |
| 7. Both files three levels up | scratch directory |
| 8. Both files in the home directory | never the home directory |
| 9. One file, `train.py`, named three times, in the parent | the parent; named twice: scratch directory |
| 10. Two named files beside the document, two in the parent | the parent, which holds all four |
| 11. A second document of the directory names no file | the folder of the first document |

mode
: `project` when a project was found, else `learning`. In learning mode the workspace is a
  scratch directory, `<data>/work/<document>/`, with one file: `scratch.py`, `scratch.js`,
  `scratch.rs` or `scratch.sh`, chosen by counting language words in the document's text. The
  **Try this code** button adds the code block in focus to that file; the terminal offers the
  command that runs it.

Note: the keyword guess is replaced by Claude's reading when a map is made (7.3). The chip
then says "Claude read it as spec".

A click on the chip opens a popover: the kind and the project as two lists, the reasons, and
**Link to code**. A choice made there is stored with the document
(`<data>/docs/<document>/work.json`) and replaces the guess, Claude's reading included, until
**Use Margin's guess** removes it. The project list holds the candidates and
`none (scratch directory)`. The chip does not open or close the pane; the **Workspace** button
does.

The pane opens by itself for a specification with a project, with two exceptions. A pane the
reader closed for a document stays closed for that document (and one the reader opened comes
back). In a window under 1100 px wide and under 700 px high the pane does not open by itself.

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
and states the range and the reason: `lines 3–4 · defines cart_total`. A link Claude made
reads `Claude: ...`; only a guess (the first file the document names) reads `probably: ...`.
Other links are one click away. The editor does not follow while the keyboard is in it, and it
never leaves a file that holds unsaved text: the passage's code is then offered as a chip in the
header.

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

The flow is drawn as a card of numbered rows of text. The step whose lines the editor shows, or
with the pane closed the step the passage in focus refers to, is marked. A click on a step shows
its code.

| Window | Card |
|--------|------|
| An empty margin of 230 px or more beside the text | At the top of that margin, always in the same place. It does not move with the reading line. |
| The same, card put away (`×` or the key `f`) | A tab in the same corner: `Flow, 3 steps`, or `Flow 2/3` when a step is current. The choice is kept for the document. A click or `f` brings the card back. |
| No such margin, pane closed | Only the tab, at the top right corner of the document. Opened from there the card lies over the text until put away again. |
| No such margin, pane open | No card: the same steps are the first row under the Code tab's header. |

### 7.5 Editor, terminal, machine

| Tab | What it is |
|-----|------------|
| Code | A text area over a syntax-coloured layer (`web/lib/hl.js`, 48 lines). `Ctrl+S` saves; `Tab` and `Shift+Tab` indent as the file does; `Enter` keeps the indentation. **Open in editor** runs the `editor` command, e.g. `alacritty -e nvim +{line} {file}`. |
| Terminal | `$SHELL` on a pseudo-terminal in the project (or scratch) directory. The terminal library is loaded on first use. Commands appear as chips: those the project declares (`Cargo.toml`, `package.json` scripts, `Makefile` targets, `go.mod`, pytest), those from the map, and the one that runs the scratch file. A chip shows the command itself, cut at 28 characters; the tooltip has all of it. |
| Machine | Processor and memory load, and each GPU that reports load (`nvidia-smi`, AMD sysfs). With no such GPU, the host aliases of `~/.ssh/config` are offered as `ssh <host>` chips. Below: what the document was taken for (the popover of 7.1), and each plugin with its state. |

Note: a chip, and a command Claude suggests in a note, is typed onto the prompt. It is never
run for the reader: the reader presses Enter.

The Code tab is laid out in fixed rows, so that the code does not move when the header's
content changes:

    ┌ path box │ lines 3–4 · reason │ ● unsaved │ Discard │ Save ┐  row 1, 30 px
    ├ flow steps › alternatives › files with drafts │ status │ … ┤  row 2, 28 px
    ├ bar: the file changed on disk (only while it applies)      ┤
    │ code                                                       │  the rest
    ├ strip: notices, one line when empty, at most a third       ┤
    └────────────────────────────────────────────────────────────┘

Nothing in the pane is wider than the pane. This is tested at pane widths of 409 and 280 px
(windows of 944 and 624 px).

#### 7.5.1 Unsaved text

draft
: The unsaved text of one file of one document, kept in the page's storage under
  `margin.draft.<document>.<path>`. It is written 500 ms after the last key, and at once when
  the editor changes file, the document changes or the window closes.

- A draft outlives a change of file, a change of document and the window. When its file is
  shown again the text is back, marked unsaved, and the strip says since when.
- The document's most recent draft is the file the Code tab shows first.
- Other files that hold drafts are chips in row 2 (`● cart.py`); the tab carries a dot.
- A draft is dropped by **Save** and by **Discard changes**. Discard asks once: the first press
  arms the button, the second drops the text.
- Editing uses the browser's own command, so undo and redo work across `Tab`, indentation and
  **Try this code**. The browser keeps one undo history for the whole window; an undo pressed in
  another field (the ask line, the path box) is not allowed to change the code, and the reverse.

Note: no question is asked when the window closes. The draft is the protection.

#### 7.5.2 A file changed by another program

While the Code tab is shown, the file's modification time is read every 2 s (one small request;
none while another tab or no pane is shown).

| State of the editor | What happens |
|---------------------|--------------|
| Nothing unsaved | The new text is loaded in place. The scroll position stays, the mark follows its line, the strip says `cart.py changed on disk and was reloaded.` |
| Unsaved text, or a save refused for this reason | A bar that stays: **Keep mine (overwrite)**, **Take theirs (reload)**, **Show both** (their text, read-only, under the reader's). |
| The file was removed | The text stays in the editor; the bar offers **Keep mine (write it again)**. |

#### 7.5.3 The strip under the code

The strip holds the editor's own notices. Other modules add lines to it:

    // JavaScript, web/workspace.js: W is app.extensions.find(x => x.workspace).workspace
    const id = W.strip.add({ kind: 'coach', text: 'This loop never ends.', line: 12,
                             actions: [{ label: 'Explain', run: id => { /* ... */ } }] });
    W.strip.remove(id);
    W.strip.clear('coach');          // every line of one kind; clear() removes all

    /**
     * add() - put a line into the strip under the code.
     * @kind: a word that styles the line and names it for clear(); 'notice' and 'warn' are the editor's.
     * @text: the line.
     * @line: a line of the file; shown as a link that puts the cursor there.
     * @actions: buttons, [{label, title, run(id)}].
     *
     * Return: the id of the line, for remove().
     */

The strip is `aria-live="polite"`, one line high when empty, and scrolls within a third of the
pane.

#### 7.5.4 Keys

| Where | Key | Goes to |
|-------|-----|---------|
| Terminal | every key but the three below, readline's included (`Ctrl+A`, `Ctrl+W`, `Ctrl+R`) | the shell |
| Terminal, editor | `Alt+Left`, `Alt+Right`, `F6`, `Ctrl+Shift+letter` | the window, untouched (`Ctrl+Shift+C` also copies the terminal's selection) |
| Tab row | `Left`, `Right` | the next tab; the row is one `Tab` stop |
| Anywhere but a text field | `f` | puts the flow card away or brings it back |

`app.showPane(id, { focus: true })` shows a tab and puts the keyboard into it: the text in Code,
the shell in Terminal, the first control elsewhere.

Warning: `Ctrl+W` in a real application window is the browser's key for closing the window.
The tests send keys through the browser's debugging interface, which does not apply such
shortcuts; that `Ctrl+W` reaches the shell in the installed application is not covered by a
test (section 11).

#### 7.5.5 A command that failed

When a command's output holds a sign of failure (`Traceback`, `error:`, `command not found`,
`No such file or directory`, `CUDA out of memory`, `FAILED`, ...), a bar appears under the
terminal: `The last command failed.` and **Ask Claude**. One click asks what went wrong; the
last lines of the terminal go with the question. Nothing is sent before that click. Only output
that follows Enter is read, so text being typed is not taken for a failure.

The answer appears under the terminal, in at most two fifths of the pane, with the command it
suggests as a chip. The document is not written to. **Add to document** keeps the answer as a
note after the passage in focus. A command that came from a note in the document is answered
in the document, beside that note.
Screen sharing is off by default. When switched on in the Machine tab, one screenshot is taken
per question with `screen.command` (default `grim -s 1 -`) and sent with it. Section 1.5
describes how to send one window instead of the whole screen.

### 7.6 What Claude is told

Every question, with the pane open or closed, carries one line about the workspace, so that
Claude can open the pane, a tab or a file by name (program output: a run of
`test/e2e/coachapi.test.js`, the root shortened):

    <workspace-state root="~/course" kind="folder" pane="closed" files="01_mlp.py 02_attn.py settings.toml @scratch/scratch.py"/>

| Attribute | Value |
|-----------|-------|
| `root` | The workspace root: the directory that paths in `open`, `propose` and `hint` are relative to. |
| `kind` | `repository`, `folder` (7.1) or `scratch`. |
| `pane` | `open` or `closed`. The page says it with every question, in the ask body as `pane: {open, tab, file}`. A body without it (another client) counts as open when it has a `work` part. |
| `tab`, `file` | The tab shown (`code`, `term`, `sys`; left out on a tab that a plugin added) and the file the editor holds. Both are sent with the pane closed as well: they say what the pane shows when it opens. |
| `files` | Up to 40 names: the files the document names, then source files, then the rest, the scratch file last. Names with a space or a quote are left out. |
| `more` | How many names were left out. |

No file is read for this line and no index is built. The names come from the index when one
exists, else from the root directory itself; the listing is kept until the index or the
directory changes (cost: section 9.5).

With the pane open, each question also carries a `<workspace>` section (program output of
`scripts/workspace-sample.mjs`):

    <workspace>
    project: shop at ~/src/shop (document kind: spec)
    the editor shows shop/cart.py, lines 1-4 of 4:
        1  import math
        2  
        3  def cart_total(items):
        4      return sum(i.price * i.qty for i in items)
    the terminal shows (last lines):
    sh-5.3$ python -c "import shop.cart as c; print(c.cart_total([]))"
    0
    sh-5.3$
    machine: cpu 23.5% of 8 cores; memory 5760 of 7679 MB; gpu: none that reports load
    </workspace>

The editor's part is the text on screen, not the file on disk. With unsaved text the lines come
from the editor (at most 80 lines of 200 characters), and once the keyboard has been in the
text the caret line is named (program output of the same script, after one line was typed):

    the editor shows shop/cart.py (unsaved changes), lines 1-5 of 5:
        1  import math
        2  
        3  def cart_total(items):
        4      return sum(i.price * i.qty for i in items)
        5  TAX = 0.2
    the caret is on line 5

The ask line shows what will go with the next question, one chip per part, after the chip of
the passage:

    "The total is computed by…"  [+ cart.py 1-4 ×] [+ terminal 3 lines ×] [ screen ] [+ blender ×]

| Chip | Sent | The `×` |
|------|------|---------|
| `+ cart.py 1-4` | the lines the editor shows | leaves it out of the next question only |
| `+ terminal 3 lines` | the last lines of the terminal, at most 40 | the same |
| `screen` | one picture of the screen, taken with `screen.command` when the question is asked | a switch: off by default, stays on until switched off, and is off again in the next document. Shown only when the capture program is installed. |
| `+ <name>` | what a plugin adds (7.7) | leaves it out of the next question only |

Host aliases are not included unless `remote.shareHosts` is true. Text that looks like a
credential is replaced by `[hidden]` before it is sent: a word with a well-known key prefix
(`sk-`, `ghp_`, `AKIA`, ...), the word after `Bearer`, the password in `scheme://user:password@host`,
and, in terminal output and settings files, the value after a name such as `API_KEY=` or
`password:`. This applies to unsaved text in the editor as well.

Warning: this hiding is a pattern match, not a guarantee. Look at the chips before asking; an
`×` or a closed pane sends none of that part.

### 7.7 Plugins

A plugin is a JavaScript module in `~/.config/margin/plugins/`. The page loads each one after
its own modules and calls `init(app)`. The example is `share/plugins/blender.js` (the tests
load it); its core:

    // share/plugins/blender.js                                JavaScript
    export function init(app) {
        let state = null;
        const pane = app.addPane({
            id: 'blender', title: 'Blender',                   // a tab in the side pane
            empty: 'Nothing from Blender yet.',                // shown while the pane holds nothing
            when: doc => doc.work?.kind !== 'ops',             // no tab beside a runbook
            mount: host => {},
            onShow: () => read(),
        });
        async function read() {
            const r = await app.run('state');                  // a command listed in config.json
            state = r.ok ? JSON.parse(r.stdout) : null;
            if (state) { pane.el.textContent = `object: ${state.object}`; pane.badge(true); }
        }
        return {
            onDoc: () => { read(); },
            onAsk: () => state ? { extra: [{ name: 'blender', text: `active object: ${state.object}` }] } : null,
        };
    }

    /**
     * app.addPane() - add a tab to the side pane.
     * @id, @title: the tab's name in code and on screen.
     * @mount: called once with the pane's element, when the tab is first shown.
     * @onShow, @onHide: called when the tab comes forward and when it goes back.
     * @when: the tab is offered only for documents for which when(doc) is true.
     * @empty: text shown, centred and muted, while the pane holds nothing.
     * @pad: false for a pane that lays out its whole area itself. Default: padding, and it scrolls.
     * @focus: puts the keyboard on the pane's main control. Default: its first control.
     *
     * Return: {el, show(how), badge(n), setTitle(text), setEmpty(text)}. badge(3) writes a count
     * on the tab, badge(true) a ring, badge(null) removes it; showing the tab removes it too.
     */

| Hook | Called when | May return |
|------|-------------|------------|
| `onDoc(doc)` | a document opens | |
| `onFocus(block, source)` | the passage in focus changes (`click`, `gaze`, ...) | |
| `onAsk(off, send)` | a question is sent (`send`), or the ask line is drawn | `{ extra: [{ name, text }] }`: text Claude is told with the question (3,000 characters per entry, 6 entries). Each entry is a chip in the ask line. `{ chips: [{ key, label, title, on, set }] }`: a chip of its own; with `set(on)` the chip is a switch the plugin keeps (`share/plugins/window.js`). |
| `onRun(cmd)` | the reader presses a command Claude suggested | `true` if handled |
| `onCodeLink(link)` | Claude points at code | |
| `onEvent(ev)` | the server sends an event for this document | |
| `onKey(e)` | a key is pressed outside a text field | |

A plugin that fails to start, or a hook that throws, does not stop the reader or the other
plugins. It is named once: in the console (`plugin flaky.js: onDoc failed: ...`), in a toast,
and in the Machine tab, which lists every plugin as `loaded`, `did not start: ...` or
`<hook> failed: ...`.

The command bridge lets a plugin read the state of another program without giving the page a
shell. `app.run(name)` runs a command the reader listed for that plugin:

    // ~/.config/margin/config.json                            JSON
    "plugins": { "blender": { "commands": { "state": ["cat", "/tmp/margin-blender.json"] } } }

| Rule | Value |
|------|-------|
| What runs | exactly the listed words; nothing the page sends is added. No shell: a string is split at spaces. |
| Who may run it | the plugin whose file name is the key (`blender.js` → `blender`) |
| A name that is not listed | refused with status 403 |
| Time | stopped after 2 s (`timedOut: true`) |
| Output | standard output, cut at 64 kB = 65,536 bytes (`truncated: true`) |
| Result | `{ok, code, stdout, truncated, timedOut}` |

Warning: a plugin runs with the page's rights. It can read the open document and send
requests to the local server. Install only plugins you wrote or read.

No Blender plugin is included. The example above is the one the tests load; it shows the
parts such a plugin needs: a pane, text added to every question, and the screenshot option.

### 7.8 Workspace tags

Claude can act on the workspace as well as on the document. Six tags of the reply protocol
do that. The parser is `src/ops.rs`; the instructions are `SYSTEM_PROMPT` in `src/prompt.rs`.

| Tag | Attributes | Content | Meaning |
|-----|------------|---------|---------|
| `open` | `tab` (`code`, `term`, `sys`), `file`, `line`, `end`; all optional | none | Open the pane, a tab, or a file at those lines. |
| `propose` | `file`, `at` (`N`, `end`, `new`), `replace` (`N-M`), `label` | code, as typed | Code offered in the editor as an unsaved proposal; the reader keeps or discards it. |
| `hint` | `file`, `line`, `level` (`1` where to look, `2` why), `block` | one sentence | One line under the code. |
| `goto` | `block`, `phrase` | none | Scroll the document to a passage. |
| `step` | `block`, `phrase`, `file`, `start`, `end`, `title` | caption | One step of a walk that waits for the reader. |
| `none` | `why` | none | Nothing to add. |

void tag
: `open`, `goto` and `none` have no content. Such a tag ends at its `>`, written `<open .../>`
  or `<open ...>`; a closing tag that follows is swallowed. Text after it is therefore never
  taken for its content.

The content of `propose` is not HTML: `<`, `</note>` and `<hint>` inside it stay as typed. It
ends at the first `</propose>`.

Rule 10 of the instructions: "When the reader asks to open the editor, the terminal or a file,
or to work on something together, do it with `<open/>`. Never answer that you cannot, or that
you only write into the document."

path check
: `file` of `open` and `propose` is a path relative to the workspace root, or `@scratch/NAME`.
  The server drops an op whose path is absolute, holds `..`, or resolves (symbolic links
  followed) to a place outside the root or the scratch directory. The page gets
  `{type: "dropped"}` in place of the op's `start`; the op's other events are not sent; the
  rest of the reply goes on. The drop is written to the server log.

The events of a direct turn are unchanged: `start`, `delta`, `end` per op, then `turn_end`.
Asked "open the editor so we can work on this together", with the pane closed (events of a run
of `test/e2e/coachapi.test.js`, the stand-in replying):

    {"attrs":{"end":"6","file":"01_mlp.py","line":"3","tab":"code"},"id":"op1","kind":"claude","tag":"open","turn":"tz4s4if0","type":"start"}
    {"attrs":{"end":"6","file":"01_mlp.py","line":"3","tab":"code"},"content":"","id":"op1","kind":"claude","tag":"open","turn":"tz4s4if0","type":"end"}

A proposal (same run):

    {"attrs":{"at":"end","file":"01_mlp.py","label":"starter for total()"},"id":"op1","kind":"claude","tag":"propose","turn":"ty06giv1","type":"start"}
    {"attrs":{"at":"end","file":"01_mlp.py","label":"starter for total()"},"content":"def total(a, b):\n    if a < b and b > 0:\n        return \"</note> and <hint> stay as typed\"\n    return a + b\n","id":"op1","kind":"claude","tag":"propose","turn":"ty06giv1","type":"end"}

A reply that held `<open file="../../etc/passwd" line="1"/>` (same run):

    {"id":"op1","kind":"claude","tag":"open","turn":"tn6u47lm","type":"dropped","why":"outside the workspace"}

This section and 7.9 describe the server and the wire format. What the page does with the six
tags and with coach events is section 7.10.

### 7.9 Coach

coach turn
: One short Claude call that nobody asked for, made while the reader types code. Its reply
  is at most one hint under a line of code, a scroll of the document, or a short note; most
  of the time it is nothing.

The page decides when a coach turn is worth asking for (a pause, a save, a failed command,
the Hint key). The server guarantees the ceilings, builds the message, starts Claude, filters
the reply and keeps the log. Source: `src/coach.rs`.

    page: pause | save | fail | asked
         │  POST /api/doc/:id/coach
         ▼
    coach switched off? ───────────────── 403
    file holds settings? ──────────────── 204, nothing is sent
    a turn runs, gap, number per hour? ── 429 with the seconds to wait
         │
         ▼  passage(): which passage is this code about      local, about 1 ms (9.5)
         ▼  build_coach_turn(): at most 3,000 characters, credentials hidden
    claude -p   no tools, coach.model, effort low, coach.timeoutSeconds
         │
         ▼  filter_reply(): none, hint, goto, note; a hint is cut at 140 characters
    events {kind: "coach"} on the document's stream, one line in coach.log

#### 7.9.1 Request

`POST /api/doc/:id/coach`

| Field | Meaning |
|-------|---------|
| `event` | `pause`, `save`, `fail` (a command failed) or `asked` (the reader pressed Hint). Required. |
| `turn` | Optional id for the turn (letters, digits, `_`; at most 40). The server makes one otherwise. |
| `attention` | `{surface, reading, idleMs}`. `idleMs` (ms since the last key) goes into the message; `reading` (the block last read) picks the headings of the outline when no passage is found; `surface` is accepted and not used. |
| `file` | `{path, caret: {line, col}, unsaved, language, lines}`. `path` is required and passes the path check of 7.8. |
| `code` | `{from, lines: [text]}`: the editor's text around the caret, `from` the number of the first line. Required. |
| `change` | `{sinceMs, hunks: [{line, del: [text], add: [text]}]}`: what changed since the last coach turn. |
| `terminal` | `{command, tail}`: used only with `fail`. Without `tail` the server takes the last 40 lines of the terminal. |
| `hints` | `[{ageMs, line, level, outcome, text}]`. Without it the server lists the hints it sent itself. |
| `passage` | `{block, how}`: the passage the page already found. Without it the server looks it up (7.9.6). |

| Answer | When |
|--------|------|
| 200 `{turn, started: true}` | The turn runs. `replaced` names a turn that was stopped for it. |
| 204, header `X-Margin-Reason` | The file's name says it holds settings or credentials (`.env`, `*.toml`, `*.json`, `*secret*`, ...). Such a file is never sent without being asked. |
| 400 | No usable `event`, `file.path` or `code.lines`. |
| 403 `{reason: "off"}` | `coach.enabled` is false. |
| 403 `{reason: "outside"}` | The file is outside the workspace. |
| 409 `{reason: "turn"}` | `turn` is the id of the coach turn that is running. |
| 429 `{reason, wait}` and `Retry-After` | A ceiling: `busy` (a coach turn of this document runs), `question` (Claude is answering a question), `gap`, `hour`. `wait` is in seconds. |

    {"error":"The last coach turn started too recently (coach.minGapSeconds).","reason":"gap","wait":15}
    {"error":"The coach turns of this hour are used up (coach.maxPerHour).","reason":"hour","wait":3600}
    {"error":"The coach is switched off (coach.enabled in config.json).","reason":"off"}

(Program output: the three answers of a run of `test/e2e/coachapi.test.js`.)

| Ceiling | Config key | Default | Counts |
|---------|------------|---------|--------|
| Switch | `coach.enabled` | `true` | everything, `asked` included |
| One process per document | | | a second request answers 429 `busy` |
| Gap between two turns of a document | `coach.minGapSeconds` | 15 | from the start of the last turn |
| Turns per hour, all documents | `coach.maxPerHour` | 20 | turns that were not asked for |

`asked` is outside the gap and the number per hour, and is not counted. It replaces a coach
turn in flight instead of waiting for it.

#### 7.9.2 What Claude is sent

The system prompt is `COACH_PROMPT` in `src/prompt.rs`. The message of a pause on correct code
(program output of the same run):

    <coach event="pause" idle="8 s" turns="1 of 60 this hour" last-hint="none"/>
    <file path="01_mlp.py" lines="13" caret="12:9" unsaved="yes" language="python"/>
    <code from="1" to="13">
        1  import numpy as np
        2
        3  def forward(x, weights):
        4      acts = [x]
        5      for w in weights:
        6          acts.append(np.tanh(acts[-1] @ w))
        7      return acts
        8
        9  def backward(acts, d):
       10      grads = []
       11      for i in reversed(range(len(acts) - 1)):
    >  12          grads.append(acts[i].T @ d)
       13      return grads
    </code>
    <change since="the last coach turn, 41 s ago" lines="1">
    @@ line 12
    +        grads.append(acts[i].T @ d)
    </change>
    <passage block="b4" section="2. The backward pass" found-by="names backward()">
    The gradient of a weight matrix is the input transposed times the error; backward() walks the layers in reverse.
    </passage>

This message is 873 characters. `>` marks the caret line.

| Part | Limit |
|------|-------|
| whole message | 3,000 characters |
| `<code>` | 12 lines before the caret, 8 after; 120 characters a line |
| `<change>` | 20 lines, 900 characters |
| `<passage>` | 500 characters; with no passage, an `<outline>` of up to 12 headings |
| `<terminal>` | only for `fail`: 10 lines, 160 characters a line, 800 characters |
| `<hints>` | the last 4, 120 characters each |

When the message is still over 3,000 characters, parts are left out in this order: hints,
terminal, passage, change, then the code lines farthest from the caret. The log names what was
left out. Credentials are replaced by `[hidden]` in the code and in the terminal output, by the
rule of 7.6. The root and the home directory are cut from paths.

| Flag of the call | Value | Why |
|------------------|-------|-----|
| `--tools` | `""` | A coach turn reads nothing by itself. |
| `--model` | `coach.model`, default `haiku` | |
| `--effort` | `low` | |
| `--setting-sources` | `claude.settingSources`, default `""` | No settings file, hook or `CLAUDE.md` is loaded (section 8). |
| `--no-session-persistence` | | Nothing of the turn is kept by Claude Code. |
| environment `DISABLE_PROMPT_CACHING` | `1` | A one-shot message is never read from a cache; writing one costs more than it saves. |
| working directory | `<data>/docs/<id>/` | Not the project: nothing of it is picked up. |
| time limit | `coach.timeoutSeconds`, default 20 | Then the process is ended and the turn reports `Claude took too long`. |

#### 7.9.3 What of the reply is shown

The reply is parsed whole, then filtered. Nothing else reaches the page.

| Reply | Kept |
|-------|------|
| `<none/>` | Nothing is shown. `turn_end` has `none: true`. |
| `<hint>` | The first one. Tags are taken out, the text is cut at 140 characters (`cut: true`, the text then ends in `…`). `file` and `line` default to the editor's file and the caret line; a line the file does not have falls back to the caret; `level` is `1` unless `2`; a `block` the document does not have is removed. A hint for a file outside the workspace keeps its words and loses its place. |
| `<goto>` | The first one, when its `block` is a block of the document. |
| `<note>` | The first one, when `after` is a block of the document and it has at most 60 words. |
| any other tag | Dropped: `not a coach tag`. A coach turn cannot open, propose, run or rewrite. |
| text outside tags | Never shown. Its length is logged. |

#### 7.9.4 Events

All have `kind: "coach"`, `turn`, and `event` (the request's). The page's handler of
`kind: "claude"` never sees them.

| `type` | Fields | When |
|--------|--------|------|
| `turn_start` | | The request was accepted. |
| `op` | `id` (`<turn>-<n>`), `tag`, `attrs`, `content`, `cut` | Once per op kept, whole: a coach reply is not streamed. |
| `turn_end` | `ok`, `ms`, `chars` (size of the message), `ops` (tags kept), `dropped` (`[{tag, why}]`), `none`, `error` | Always, once. |

A pause on correct code (program output of the same run):

    {"event":"pause","kind":"coach","turn":"cbead9148ac","type":"turn_start"}
    {"chars":873,"dropped":[],"event":"pause","kind":"coach","ms":99,"none":true,"ok":true,"ops":[],"turn":"cbead9148ac","type":"turn_end"}

A hint; the stand-in wrote 181 characters:

    {"attrs":{"block":"b4","file":"01_mlp.py","level":"1","line":"12"},"content":"Compare the shapes on both sides of the product on this line with the formula in the comment above it: the rows of the first must match the…","cut":true,"event":"pause","id":"c3466ff877f-1","kind":"coach","tag":"hint","turn":"c3466ff877f","type":"op"}
    {"chars":895,"dropped":[],"event":"pause","kind":"coach","ms":98,"none":false,"ok":true,"ops":["hint"],"turn":"c3466ff877f","type":"turn_end"}

A reply with tags a coach turn may not use:

    {"chars":1239,"dropped":[{"tag":"open","why":"not a coach tag"},{"tag":"propose","why":"not a coach tag"},{"tag":"run","why":"not a coach tag"},{"tag":"step","why":"not a coach tag"},{"tag":"hint","why":"one a turn"}],"event":"save","kind":"coach","ms":95,"none":false,"ok":true,"ops":["hint"],"turn":"ccc29605d55","type":"turn_end"}

Note: `ms` here is the stand-in's time. The real service was not called (section 11).

#### 7.9.5 Stopping, outcomes, log

| Request | Effect |
|---------|--------|
| `POST /api/doc/:id/coach/stop` | Ends the coach turn in flight: `{stopped: true}`, or `{stopped: false}` when none runs. The page sends it when the reader types on. |
| `POST /api/doc/:id/ask` | A direct question ends the coach turn in flight first. It does not wait for it. |
| `POST /api/doc/:id/coach/outcome` `{hint, outcome}` | What became of a hint: `accepted`, `ignored` or `dismissed`. `hint` is the `id` of the `op` event. Answer `{ok, known}`. Logged, and told to the next coach turns in `<hints>`. |
| `GET /api/doc/:id/coach/log?n=50` | `{turns: [...], state: {...}}`: the last `n` turns (at most 500), oldest first, and the ceilings with `usedThisHour` and `running`. |

A stopped turn ends with `ok: false` and the reason; a reply that arrives after the stop is
not shown. The process gets SIGTERM, and SIGKILL when it has not ended after 2 s:

    {"chars":1174,"dropped":[],"error":"stopped: question","event":"pause","kind":"coach","ms":262,"none":false,"ok":false,"ops":[],"turn":"c9f3ec242eb","type":"turn_end"}

Reasons: `stopped: question`, `stopped: stop`, `stopped: replaced` (by a Hint request).

The log is `<data>/docs/<id>/coach.log`, mode 0600: one JSON line per turn, and one per
outcome. Before the file passes 1 MB it is renamed to `coach.log.1`, replacing the one before.
It holds the reply and no other code: not the code window, not the terminal output. One turn
as `GET /coach/log` returns it, the outcome merged in (program output of the same run):

    {"chars":1212,"dropped":[],"event":"pause","file":"01_mlp.py","kept":["hint"],"leftOut":[],"line":12,"model":"haiku","ms":104,"none":false,"ok":true,"outcome":"accepted","outcomeAt":1797767968987,"passage":{"block":"b4","step":2},"reply":"<hint file=\"01_mlp.py\" line=\"12\" level=\"2\" block=\"b4\">Compare the shapes on both sides of the product on this line with the formula in the comment above it: the rows of the first must match the rows of the second, and here they do not.</hint>","t":1797767968986,"turn":"c44165ce5dc"}

#### 7.9.6 Which passage the code belongs to

`POST /api/doc/:id/work/passage` with `{file, caret, from, lines}` (`caret` a line number,
`lines` the editor's text from line `from`) answers `{passage}` or `{passage: null}`. It is
local: the block list the page sent and the files on disk, no Claude call. The same lookup
fills `<passage>` of a coach message. The first step that finds a passage wins.

| Step | Found by | `how` |
|------|----------|-------|
| 1 | The caret line, or one of the two lines on each side, is in the code of exactly one code block of the document. Lines under 8 characters do not count; with several blocks the lines vote, the caret line twice. | `this line is in the passage's code` |
| 2 | The caret lies in a definition whose name a passage writes like code: `name(`, or a snake_case or camelCase word of 4 characters or more. | `names backward()` |
| 3 | A link of the map (7.3) covers the line. | `linked to these lines: ...` |
| 4 | A passage names the file. | `names 01_mlp.py` |

    {"block":"b4","how":"names backward()","others":[],"section":"2. The backward pass","step":2}

(Program output of the same run. `others` lists up to 3 more passages the same step found.)

Note: the block list keeps a code block as one line of text with its white space squeezed.
Step 1 therefore asks whether a squeezed line occurs in a block, bounded by spaces, not
whether two lines are equal.

### 7.10 The coach in the page

**Key points**

- Help comes in three tiers. Tier 0 is local and costs no Claude call: the pane opens for a
  lesson, the strip under the code names the passage the code belongs to, the document follows
  the code. Tier 1 is the coach turn of 7.9, asked for at a pause, a save or a failed command,
  and mostly answered with nothing. Tier 2 is everything the reader asks for.
- Nothing is drawn over the code or over the passage being read. The coach never moves the
  caret, never takes the keyboard, never saves a file, never presses Enter in the terminal,
  never shows a toast and never runs a timed pointer animation.
- One setting: `calm` (default), `eager` or `off`, in the strip and in Settings. The strip
  always says which.

    reader types code ──▶ tier 0, local ──▶ passage link in the strip; the document follows
          │
          │ pause, save, failed command          (web/lib/coach.js decides; 7.10.2)
          ▼
    tier 1, coach turn ──▶ POST coach (7.9) ──▶ none | hint | goto | note ──▶ placed by 7.10.3
          │
          │ the reader asks: ask line, voice, Hint, More, Show me, Walk me through
          ▼
    tier 2, the reader's session ──▶ open | propose | hint | goto | step | none   (7.10.4)

Source files: `web/lib/coach.js` (policy, attention, places; no DOM), `web/coach.js` (strip,
hint, proposal, requests), `web/walk.js` (walk, way back), `web/app.js` (`workOp()`),
`web/workspace.js` (opening the pane).

#### 7.10.1 Tier 0: without a Claude call

| What | Rule |
|------|------|
| The pane opens by itself | The document has a project and is a specification or a lesson, or its project is a folder of the files it names (7.1). The Code tab shows the first file the text names. The keyboard stays in the document. |
| ... and when it does not | The window shows one part at a time (2.5). The reader closed the pane for this document: the choice is kept per document. |
| Passage link | Line 1 of the strip names the passage the caret's code belongs to: `§ 2. The backward pass · names backward()`. Looked up by `POST work/passage` (7.9.6) after the caret has rested for `passageMs`. A click shows the passage and offers the way back. |
| The document follows the code | While the reader works in the Workspace, that passage gets a thin dashed outline and is scrolled into view. A passage already in view is not scrolled. At most one scroll in `followGapMs`; none for `followHoldMs` after the reader scrolled the document by hand; none while the reader is in the document, during a walk, or with the coach `off`. |

#### 7.10.2 Tier 1: when a coach turn is asked for

The policy is `CoachPolicy` in `web/lib/coach.js`: a state machine fed with the reader's
input, without timers of its own. `test/unit/coach.test.js` runs it against a scripted clock.

| Event | Conditions, all of them | Result |
|-------|-------------------------|--------|
| typing | a key less than `typingMs` ago | Nothing is asked. A coach turn in flight is stopped (`POST coach/stop`); its reply is never shown. |
| pause | the last key was in the editor; no key for `pauseMs`; `pauseMinLines` lines changed since the last coach turn; `minGapMs` since the last request; fewer than `maxPerHour` in the last 60 minutes | turn `pause` |
| save | `saveMinLines` lines changed; no key for `typingMs`, within `saveWindowMs` of the save; the same gap and budget | turn `save` |
| a command failed | the terminal quiet for `failSettleMs`; `minGapFailMs` since the last request; fewer than `maxFailPerHour` in the last 60 minutes | turn `fail`. A hint that arrives while the reader types waits for a pause, `holdFailMs` at most. |
| a question is asked | | The coach turn in flight is ended by the server; its reply is not shown. |
| away | no input for `awayMs`, or the window hidden | Nothing is asked. |
| **Hint**, `Alt+H` | any time, also when quiet or `off` | turn `asked`: outside all budgets, costs no back-off. |

The numbers (program output of `node scripts/coach.mjs`; the server's ceilings at their
defaults; `eager` is empty where it equals `calm`):

| Name | calm | eager | Meaning |
|------|------|-------|---------|
| `typingMs` | 2 s |  | A key within this time: the reader is typing. Nothing is asked, nothing new is drawn. |
| `pauseMs` | 15 s | 8 s | No key for this long after typing: a pause. |
| `pauseMinLines` | 3 |  | Lines changed since the last coach turn that make a pause worth a turn. |
| `saveMinLines` | 3 |  | The same for a save. |
| `saveWindowMs` | 5 s |  | A save counts for this long. |
| `failSettleMs` | 1.5 s |  | The terminal is quiet this long after a failed command. |
| `minGapMs` | 90 s | 30 s | From any coach request to the next one at a pause or a save. |
| `minGapFailMs` | 20 s | 15 s | From any coach request to one after a failed command. |
| `maxPerHour` | 12 | 20 | Requests at a pause or a save, in any 60 minutes. |
| `maxFailPerHour` | 8 | 20 | Requests after a failed command, in any 60 minutes. |
| `shownGapMs` | 60 s | 30 s | From one hint nobody asked for to the next. |
| `maxShownPerHour` | 6 | 20 | Hints shown at a pause or a save, in any 60 minutes. |
| `holdFailMs` | 60 s |  | A hint after a failure that arrives while the reader types waits this long at most. |
| `replyTimeoutMs` | 20 s |  | A request without a reply is given up. |
| `backoffDismiss` | x2 |  | A hint closed with x: the pause and the gaps grow by this factor. |
| `backoffIgnore` | x1.5 |  | A hint left alone until it goes: the same, smaller. |
| `pauseMaxMs` | 2 min |  | The pause never grows beyond this. |
| `gapMaxMs` | 10 min |  | The gap never grows beyond this. |
| `quietAfter` | 3 |  | Hints closed with x ... |
| `quietWindowMs` | 10 min |  | ... within this time ... |
| `quietMs` | 15 min |  | ... make the coach quiet for this long. |
| `awayMs` | 3 min |  | No input for this long: the reader is away. Nothing is asked. |
| `passageMs` | 2 s |  | The caret rests this long before the passage of its code is looked up. |
| `followGapMs` | 10 s |  | The document is scrolled to follow the code at most once in this time. |
| `followHoldMs` | 20 s |  | After the reader scrolled the document by hand it is not scrolled for this long. |
| `hintMs` | 2 min |  | A hint nobody touched goes after this long (ignored). |
| `acceptMs` | 60 s |  | The hinted line edited within this time: accepted. |
| `linkMs` | 2 min |  | A passage offered as a link stays this long. |
| `backMs` | 30 s |  | The way back after a scroll is offered this long. |
| `notesPerHour` | 2 |  | Notes a coach turn may write into the document, in any 60 minutes. |

`coach.policy` in config.json replaces single numbers by name (1.6). No gap is planned
shorter than `coach.minGapSeconds` and no budget larger than `coach.maxPerHour`: the server
would refuse the request (7.9.1).

| Outcome of a hint | Detected by | Effect |
|-------------------|-------------|--------|
| accepted | a click on the hint, its line or its passage link, **More**, **Show me**, **Walk me through**, or the hinted line edited within `acceptMs` | The pause and the gaps return to the table's values. |
| ignored | the hint went after `hintMs`, or another replaced it | `backoffIgnore` |
| dismissed | `x`, or `Esc` with the keyboard in the strip | `backoffDismiss`; `quietAfter` of them within `quietWindowMs` make the coach quiet for `quietMs`. The strip then reads `quiet until HH:MM`. |

Every outcome is sent to the server (`POST coach/outcome`), which lists it for the next turn
(7.9.5).

Where the numbers come from:

| Rule | Source |
|------|--------|
| Nothing while the reader types; a suggestion is dropped when typing resumes | Chen et al. 2025: the variant that suggested after 5 s idle and kept suggesting was preferred by 47 % of participants, the two calmer ones by 90 % and 80 %. |
| `pauseMs` 15 s, `awayMs` 180 s | Shrestha et al. 2022: pauses of programmers fall in classes, 2 to 15 s (thinking about the line) and 15 to 180 s (planning). A turn is asked at the end of the first class; the end of the second is "away". |
| A turn only after several changed lines, a save or a failed command | Pu et al. 2025: of 398 unasked interventions, those after a multi-line change were taken up in 73.1 % of cases, after a program run in 66.7 %. Kuo et al. 2026: 52 % at a boundary against 31 % in the middle of a task. |
| At least 20 s between requests | Chen et al. 2025: the preferred variants kept 20 s between suggestions. |
| Longer waits after an ignored or dismissed hint; quiet after three | Horvitz 1999: keep the cost of a poor guess low, remember recent interactions. Pu et al. 2025 added 30 s of idle time per ignored intervention. |
| Budgets of 12 and 8 an hour, apart | The design's simulation of four kinds of reader, 300 hours each (not part of this repository): 7.2 to 10.1 requests and 2.6 to 4.3 hints an hour. With one shared budget the pause turns used up the hour in 31 % of hours, so failures have their own. |
| One setting, and Quiet | Chen et al. 2025 and Kuo et al. 2026: let the reader decide when and how often. |

Note: the percentages are those of the cited studies. They were not measured with Margin.

#### 7.10.3 Where an answer is drawn

| Output | Place | Why it cannot cover the caret or the reading line | It goes when |
|--------|-------|----------------------------------------------------|--------------|
| hint | Line 2 of the strip under the code, one line, the whole text in the tooltip and after a click. A dot in the gutter at its line. | The strip is a grid row of its own under the code; the gutter is its own column. When the row appears the code scrolls so that the caret line stays in view. | `x`, `Esc` in the strip, after `hintMs`, or its line is edited. |
| hint for a file or tab not shown | The same strip line; the line number is a link `FILE:N`; a ring on the Code tab. | No tab or file is switched. | the same |
| proposal (asked) | A row between the code and the strip: label, place, **Keep**, **Discard**, the code as a diff. A dashed line (insert) or a tinted band (replace) marks the place in the code. | The text is not touched until **Keep**. | **Keep**: one edit, `Ctrl+Z` takes it back; not saved. **Discard**: the text is byte for byte as it was. |
| goto | The document scrolls by the smallest amount and the passage flashes; no pointer, no caption, no speech. From a coach turn only while the reader works in the Workspace; else the passage link in the strip reads `→ § ...` for `linkMs`. | The reader is not reading the document then. | **Back to where you were** for `backMs`. |
| note of a coach turn | After its passage, written without a scroll. At the passage the reader's mark is on, or one beside it, it waits until the mark has moved on (10 minutes at most). | Outside the lines being read. | The controls of every edit (section 3). |
| walk (asked) | A row above the ask line: `Step 2 of 3`, the caption, the file and line as a button, **Back**, **Next**, **End**. The passage gets an outline; with a file, the lines are marked in the editor. | Outside the text. The editor is not changed while the keyboard is in it. | **End**, `Esc`. |
| coach at work | A dot in line 1 of the strip. | | the reply |

The decisions, as `placeOf()` makes them (program output of `node scripts/coach.mjs`):

| Output | Situation | `place` | `mark` |
|--------|-----------|---------|--------|
| `hint` | the file is on screen | `strip` | `gutter` |
| `hint` | another file is on screen | `strip` | `tab` |
| `hint` | the Terminal or the Machine tab is in front | `strip` | `tab` |
| `goto` | coach turn; the reader works in the Workspace | `reveal` |  |
| `goto` | coach turn; the reader is in the document | `link` |  |
| `goto` | coach turn; the reader scrolled the document by hand less than 20 s ago | `link` |  |
| `goto` | coach turn; where the reader is cannot be told | `link` |  |
| `goto` | the reader asked | `reveal` |  |
| `note` | coach turn; the reader reads another passage, or is in the Workspace | `doc` |  |
| `note` | coach turn; the reader reads that passage or one beside it | `held` |  |

Where the reader is working is decided by `Attention` in `web/lib/coach.js`. The first rule
that applies wins:

| Order | Signal | Meaning |
|-------|--------|---------|
| 1 | a key less than 2 s ago in a part | typing there |
| 2 | the part that has the keyboard, with a key less than 30 s ago | that part |
| 3 | the pointer moved or clicked in a part less than 8 s ago | that part |
| 4 | a part scrolled by hand less than 3 s ago | that part |
| 5 | gaze, only side by side, fresher than 1.5 s, error at most 60 px, beyond the divider by more than twice the error for 600 ms | that side |
| 6 | none of these | the part of the last input; after 180 s: away |

Gaze is one signal of six. Without eye tracking rules 1 to 4 and 6 decide.

#### 7.10.4 Tier 2: the six tags in the page

| Tag | The page | Stays with the reader |
|-----|----------|-----------------------|
| `open` | Opens the pane, the tab, the file, and marks the lines (`opened for you`). | The keyboard. Unsaved text of the file shown before is kept as a draft, one click away in the row of files (7.5.1). While the keyboard is in the editor the file is not changed: it is offered in the header instead. Asked for, the open pane counts as the reader's choice for this document. |
| `propose` | Shows the file (a file that does not exist: an empty unsaved buffer) and the proposal row. With `replace` the reader's lines stay and the row shows the difference. The mark follows its lines while the reader types above them. Out of view, its place is scrolled into view once, unless the reader is typing there. | **Keep** and **Discard**. Never saved, never run. One proposal per file. Cut by Stop: marked `incomplete`. When the lines it replaces have changed, **Keep** is off and the row says so. |
| `hint` | Line 2 of the strip and the gutter dot; with `block`, the passage link names that passage. | `x`. **More** asks why (a hint of level 2), **Show me** asks for the code as a proposal, **Walk me through** asks for steps: three questions to the reader's own session. |
| `goto` | Scrolls and flashes; **Back to where you were** for `backMs`. | The way back. |
| `step` | Consecutive steps are one walk. It waits at every step: **Next** `Right` or `Enter`, **Back** `Left`, **End** `Esc`. Typing in the editor does not end it. | The pace. |
| `none` | Draws nothing. The ask line reads `Nothing to add`, with the reason when one is given. | |

An op the server dropped (7.8) is reported in the ask line: `Left out: a file outside the
workspace.`

Limits: a walk is not stored with the document's edits and is gone after a reload. The six
tags are acted on in answers to questions from the ask line and the voice; an answer to **Ask
Claude** in the terminal pane shows only its text.

#### 7.10.5 What a coach turn sends, and how to turn it off

The page sends the request of 7.9.1; the server makes the message of 7.9.2 from it, at most
3,000 characters.

| Sent | How much |
|------|----------|
| the text on screen around the caret, unsaved lines included | 12 lines before the caret, 8 after |
| what changed since the last coach turn | 12 places at most, 20 lines each; the server keeps 20 lines |
| after a failed command, the end of the terminal | 40 lines; the server keeps 10 |
| the hints of before and what became of them | 4 |
| the passage the code belongs to | its id; the server adds 500 characters of its text |
| file name, caret line and column, language, time since the last key | one line |

Not sent: the rest of the file, other files, the rest of the document, a screenshot, gaze,
the machine's load. A file whose name says it holds settings or credentials, and a file
outside the workspace, never start a coach turn.

| Control | Effect |
|---------|--------|
| strip, **Coach**: `calm`, `eager`, `off` | The setting, kept in the browser. The same choice is in Settings. |
| strip, **Coach**: `quiet for 5 min`, `quiet for 30 min` | No coach turn until then. |
| `coach.enabled: false` in config.json | The server refuses every coach turn (403). The strip reads `off (config.json)`. |
| Machine tab, **Coach** | The last 20 coach turns of the document: time, event, file and line, what was said or `nothing`, what the reader did with it (`GET coach/log`). |

With the coach `off` or quiet the passage link stays, the document is not scrolled, and
**Hint** still works: it is a question the reader asks. With the coach off in config.json,
**Hint** asks the reader's own session instead.

#### 7.10.6 Cost

Measured by the design research on 2026-12-20: 22 real calls of Claude Haiku 5.5 through
Claude Code 2.1.353, no tools, no settings files, caching off. The programs that made these
numbers are not part of this repository, and the numbers were not measured again with this
build (section 11).

| | pause or save turn | failure turn |
|---|--------------------|--------------|
| message, tokens | 841 | 1,146 |
| whole input: Claude Code 651 + coach instructions 579 + message | 2,071 | 2,376 |
| output tokens, thinking included | 100 to 367 for `<none/>` | 290 to 567 for a hint |
| process start to reply | 1.7 to 3.8 s for `<none/>` | 2.9 to 4.4 s for a hint |

| USD per hour, list price of 2026-12-20 | Haiku 5.5 (measured) | Sonnet 5.5 | Opus 5.5 | Fable 5.2 |
|----------------------------------------|----------------------|------------|----------|-----------|
| simulated readers, 7.2 to 10.1 turns an hour | 0.003 to 0.004 | 0.06 to 0.07 | 0.12 to 0.14 | 0.23 to 0.29 |
| the ceiling: 20 turns, every reply a hint | 0.009 | 0.18 | 0.36 | 0.71 |

Note: only the Haiku 5.5 column rests on measured token counts. The other three are the same
counts at those models' prices; a larger model may think longer, which was not measured.
`coach.model` chooses the model (1.6).

#### 7.10.7 Keys and controls

| Key or control | Effect |
|----------------|--------|
| `Alt+H`, **Hint** | A hint for the line of code the caret is on. |
| click on the hint | Shows it in full; counts as accepted. |
| **More**, **Show me**, **Walk me through** | Ask the reader's session: why; the code as a proposal; steps through the document. |
| `x` on the hint | Dismisses it. |
| passage link | Shows the passage in the document. |
| **Keep**, **Discard** | Put a proposal into the text, or drop it. `Ctrl+Z` takes a **Keep** back. |
| `Right` or `Enter`, `Left`, `Esc` | In a walk, while the keyboard is in the document: next step, step before, end. |
| **Coach** in the strip | `calm`, `eager`, `off`, quiet for 5 or 30 minutes. |

## 8. Design and security

- The server is one Rust process: a thread-per-connection HTTP/1.1 server on the standard
  library, `ureq` for HTTPS, `pulldown-cmark` for Markdown, `serde_json`. The interface is plain
  JavaScript modules with no framework and no build step, compressed into the binary.
- It listens on 127.0.0.1 only. Every request needs the token (HttpOnly, SameSite=Strict
  cookie, compared in constant time). The Host header is checked; writes check Origin.
- A document is displayed with `script-src 'none'`: its own scripts never run. Everything
  Claude writes passes through DOMPurify before it reaches the page.
- Claude Code is started with `--tools "Read,Grep,Glob"`, `--permission-mode dontAsk` and no
  MCP servers: it can read files, not change them or run commands. A coach turn (7.9) gets no
  tools at all.
- Claude Code is started with `--setting-sources ""`: the reader's settings files, hooks and
  `CLAUDE.md` files are not loaded into Margin's calls. If Claude Code does not sign in that way
  (a sign-in kept in a settings file, or a version without the flag), Margin starts it once
  more without the flag, says so in its log, and keeps that until the server stops.
  `claude.settingSources` sets the value.
- What Claude writes about files is checked on the server: an `open` or `propose` whose path
  leaves the workspace is dropped (7.8); a coach reply is reduced to four tags (7.9.3).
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
- `/margin` only names the window; the page is at `/`. `/margin` and `/margin/` redirect to
  `/` with the rest of the query, so `/margin?doc=<path>` shows that document, with the token
  in the address or with the cookie alone.
- A web link of a document is handed to the default browser by `POST /api/external`. The
  route takes `http:` and `https:` addresses of at most 4,096 bytes without spaces or control
  characters, and starts the opener with the address as one argument. No shell reads it.
- `GET /api/sys/windows` gives the page the class, title and workspace of other programs'
  windows. One window is photographed only after the reader chose it (section 1.5), once per
  question. Margin asks the compositor two questions (`j/clients`, `j/monitors`) and sends it
  no command.
- `GET /api/sys/window?title=<document.title>` gives a page the place of its own window, from
  the same two questions. It answers for a window of Margin with that title and for no other
  program's window; of several, and without `title`, for the one focused last. It needs the
  token, as every route.
  It answers 404 when no compositor answers or no window of Margin has that title.

      GET /api/sys/window?title=Sample%3A%20a%20small%20network%20%C2%B7%20Margin
      {"x":10,"y":50,"w":1900,"h":1020,"screen":{"w":1920,"h":1080,"mmW":344,"mmH":194}}

  Answer of the stand-in compositor of the tests (`test/e2e/shell.test.js`). Where:

  | Field | Meaning |
  |-------|---------|
  | `x`, `y` | top left corner of the window, in logical pixels from the top left corner of its monitor |
  | `w`, `h` | size of the window, logical pixels |
  | `screen.w`, `screen.h` | size of that monitor in logical pixels: its mode divided by its scale (3840 / 2 = 1920); exchanged when the monitor is turned by a quarter |
  | `screen.mmW`, `screen.mmH` | size of that monitor in millimetres as the monitor states it; `null` when it states none |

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

### 9.5 Questions and coach turns (program output)

All of 9.5 is from debug builds (`cargo build`), on the machine of section 9 while it ran
other work; a release build was not measured.

A direct question must not get slower. `scripts/asktime.mjs` asks two servers in turn, 200
questions each, with the stand-in for Claude. The time runs from `POST /ask` to the first
event, which covers all the server does before Claude is involved. `margin-base` is the build
of the commit before this change (51f6e7a), `margin` the build after it.

    git worktree add target/tmp/base 51f6e7a && (cd target/tmp/base && cargo build)
    cp target/tmp/base/target/debug/margin target/tmp/margin-base
    node scripts/asktime.mjs 200 target/tmp/margin-base target/debug/margin

    200 questions to each server, asked in turn; times in ms from POST /ask
    pane closed, target/tmp/margin-base
        to the first event: median 1.71 ms, fastest 0.77, slowest 4.76
        to the first op:    median 6.85 ms, fastest 4.95, slowest 11.85
    pane closed, target/debug/margin
        to the first event: median 1.63 ms, fastest 0.82, slowest 4.51
        to the first op:    median 6.79 ms, fastest 4.99, slowest 10.65
    pane open, a file shown, target/tmp/margin-base
        to the first event: median 1.56 ms, fastest 1.18, slowest 4.83
        to the first op:    median 6.34 ms, fastest 5.57, slowest 12.10
    pane open, a file shown, target/debug/margin
        to the first event: median 1.59 ms, fastest 1.16, slowest 5.78
        to the first op:    median 6.38 ms, fastest 4.91, slowest 11.06

Before and after differ by less than the spread between runs. What the change adds to a
question, measured in the process (`cargo test what_a_question_pays -- --nocapture`, a
repository with 340 source files):

    workspace line: 907 us the first time (analysis and listing), then 7.4 us a question (516 characters, 40 files listed of 43); path guard: 19.9 us for an <open> op; coach::stop(): 0.06 us; build: debug

The first time includes the analysis of the document, which the server does when the
document opens, not when a question is asked. Three runs gave 7.4, 15.3 and 46.9 us a question
for the line and 18.1 to 28.7 us for the guard.

The passage lookup (7.9.6), over HTTP (`scripts/passagetime.mjs`):

    document: 400 blocks (100 code), block list 52413 bytes; file: 600 lines; 200 requests per case
    1 the code is in the document      -> c5_0   median 1.98 ms, slowest 5.82 ms   (this line is in the passage's code)
    2 a passage names the definition   -> p10_0  median 2.18 ms, slowest 4.43 ms   (names layer_30())
    3 a link of Claude's map           -> p3_5   median 1.57 ms, slowest 4.72 ms   (linked to these lines: the result is clipped here)
    4 a passage names the file         -> p0_0   median 2.37 ms, slowest 4.51 ms   (names model.py)
    - nothing found                    -> null   median 2.05 ms, slowest 5.24 ms
    for scale: GET /api/ping                     median 0.53 ms, slowest 1.38 ms
    Claude processes started: 0

An earlier run on the quieter machine gave medians of 0.90 to 1.31 ms for the five cases and
0.28 ms for the ping.

A document that names no project searches the documents beside it (7.1). The search at its
largest, 20 documents of 389 kB (`cargo test what_a_sibling_search_costs -- --nocapture`):

    sibling search, 20 documents of 389 kB that name no source file: 181.1 ms; build: debug
    sibling search, the same directory again: 0.188 ms
    sibling search, 20 documents of 389 kB that name source files, none of which exists: 1805 ms; build: debug
    for scale, one such document parsed as when it is opened: HTML to text 66 ms, text to file names 108 ms (3 names)

Four runs gave 91 to 181 ms for the first line and 1236 to 1805 ms for the third, with the
load on the machine. The search runs when such a document opens, and at most once in ten
minutes per directory while the directory holds the same files. The third case costs about
what opening ten such documents costs: every open parses its own document in the same way.

Size of the instructions (`scripts/promptsize.mjs`). Characters are counted. Tokens are
estimated, except where marked: characters divided by the ratio measured once with the real
model for a prompt of the same kind (the script's header gives the two measurements).

    prompt          version    characters   tokens
    SYSTEM_PROMPT   51f6e7a         4,093    1,531  measured
    SYSTEM_PROMPT   now             5,622   ~2,103  estimated at 2.673 characters a token
    COACH_PROMPT    51f6e7a             -   (not in that version)
    COACH_PROMPT    now             2,071   ~  688  estimated at 3.009 characters a token

    <workspace-state/> line, sent with every question:
      a folder of two lesson files        111 characters  ~42 tokens (estimated)
      40 names of 16 characters each      806 characters  ~301 tokens (estimated)

## 10. Tests

    cargo test                            # 58 tests: HTTP parser, reply parser, store, speech text,
                                          #   terminal, document triage, index, links, credential hiding,
                                          #   prompts, coach message, reply filter, ceilings, passage, roots
    node --test test/unit/                # 42 tests: time filter, placement, scenes, gaze simulation, focus vote, highlighter
    node --test --test-concurrency=1 test/e2e/     # 77 browser, launcher and protocol tests
    cargo test                            # 38 tests: HTTP parser, reply parser, store, speech text, terminal,
                                          #   document triage, index, links, credential hiding, typed paths
    node --test test/unit/                # 51 tests: time filter, placement, scenes, gaze simulation, focus vote,
                                          #   highlighter, fuzzy match, colour contrast
    node --test --test-concurrency=1 test/e2e/     # 85 browser and launcher tests
    cargo test                            # 36 tests: HTTP parser, reply parser, store, speech text,
                                          #   terminal, document triage, index, links, credential hiding
    node --test test/unit/                # 48 tests: time filter, placement, scenes, gaze simulation, focus vote, highlighter, marks
    node --test --test-concurrency=1 test/e2e/     # 74 browser and launcher tests
    cargo test                            # 39 tests: HTTP parser, reply parser, store, speech text,
                                          #   terminal, document triage, index, links, credential hiding,
                                          #   editor excerpt, plugin commands, the reader's corrections
    node --test test/unit/                # 42 tests: time filter, placement, scenes, gaze simulation, focus vote, highlighter
    node --test --test-concurrency=1 test/e2e/     # 67 browser and launcher tests
    cargo test                            # 42 tests: HTTP parser, reply parser, store, speech text,
                                          #   terminal, document triage, index, links, credential hiding,
                                          #   window class, browser arguments, profile, links that leave
    node --test test/unit/                # 42 tests: time filter, placement, scenes, gaze simulation, focus vote, highlighter
    node --test --test-concurrency=1 test/e2e/     # 69 browser and launcher tests
    MARGIN_E2E_LIVE=1 node --test test/e2e/live.test.js    # 4 tests against the real services

| File | Tests | Subject |
|------|-------|---------|
| `test/e2e/core.test.js` | 13 | open, ask, the six kinds of edit, hiding by time, security headers |
| `test/e2e/edits.test.js` | 18 | marks and labels, gloss as a button, original of a rewrite, notes on a rewritten list item, remove and undo, an edit still being written, ticks, next edit, a folded part of the page, palette and contrast on three pages, pages with a gradient or colours in oklch, reduced motion |
| `test/e2e/voice.test.js` | 8 | audio on and off, hold Space to talk |
| `test/e2e/draw.test.js` | 5 | pointer, caption placement, animated scenes |
| `test/e2e/gaze.test.js` | 9 | calibration, gaze focus, scrolling, triple blink, camera path |
| `test/e2e/work.test.js` | 27 | triage, code links, moved code, drafts, undo, files changed on disk, what Claude is told, pane widths 409 and 280 px, keys, terminal, failed command, ask-line chips, machine, plugins and their commands, flow card, correcting kind and project, pane memory, lesson |
| `test/e2e/launch.test.js` | 5 | the `margin` command: start, reuse, errors, stop; the install script in a home of its own |
| `test/e2e/coach.test.js` | 20 | the page side of 7.10 with real clicks and keys: a lesson opens with its code; `open`, `propose` with Keep and Discard byte for byte, a proposal cut by Stop, a new file; Hint and its three buttons; `goto` while typing; walk keys; no request while typing, one after a pause, a reply after renewed typing dropped; budgets, back-off and away on the coach's clock; a failed command; Quiet, off, off in config.json; `<none/>`; the document follows the code; a coach note; the log in the Machine tab; the strip at 944 x 504. One more test calls the real service and is skipped unless `MARGIN_E2E_LIVE=1`; it has not been run. |
| `test/unit/coach.test.js` | 20 | the policy against a scripted clock (the 34 checks of the design research and a count of them), attention, places, line difference, proposals |
| `test/e2e/coachapi.test.js` | 21 | no browser: workspace tags, the path check, coach turns, ceilings, stopping, settings files, the log, the passage lookup, `--setting-sources`. Two more tests in the file call the real service and are skipped unless `MARGIN_E2E_LIVE=1`; they have not been run. |
| `test/e2e/ux.test.js` | 29 | the bar at tile sizes, ask line, keys and the `?` sheet, line editing, palettes, start screen, typed paths and refusals, Workspace placement, reading position, colour scheme |
| `test/e2e/work.test.js` | 16 | triage, code links, moved code, editor, terminal, failed command, machine, plugins, flow card, lesson |
| `test/e2e/launch.test.js` | 13 | the `margin` command: own profile and arguments, already open, several files, the page limit, shared profile, a server of an earlier version, status, stop; the install script in a home of its own |
| `test/e2e/shell.test.js` | 5 | camera and microphone allowed in advance for one address, lifetime of the server, web links, one window of another program |

The browser tests drive the built binary with real mouse and key events. Claude is replaced by
`test/mock-claude.js`, the speech service by a local server, the microphone by a WAV file, the
camera by a video of a still face or by the synthetic face, the browser of the launcher test
by a script that records its arguments. Unit tests never write to the reader's own
directories. `coachapi.test.js` speaks the wire format itself (`test/e2e/api.js`) and reads what
the stand-in was started with and was sent; the examples of 7.8 and 7.9 are its output
(`MARGIN_COACH_EXAMPLES=<file>` writes them).

| Script | Prints |
|--------|--------|
| `node scripts/shots.mjs DIR [WxH ...]` | A picture of every state at each window size; per picture the bar height, the placement of the Workspace, and in capitals anything cut off or scrolling sideways. `SHOTS_DARK=1` for the dark scheme. |
| `node scripts/contrast.mjs` | The contrast ratio of every pair of colours the shell uses, in both schemes. |
| `node scripts/keys.mjs` | The key table of section 2.3. |
| `node scripts/coach.mjs` | The coach's numbers and places: the two program-output tables of section 7.10. |

Note: every page of the test browser reports no preference for reduced motion, set per page
in `test/e2e/harness.js`: the page glides and the pointer flies as on a reader's desktop. Two
tests ask for reduced motion themselves: "reduced motion: the page keys jump" (`ux.test.js`)
and "with reduce motion set" (`edits.test.js`). The switch `--force-prefers-reduced-motion=0`
is not used: in this browser it makes every page report `reduce`.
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
- Workspace tags and coach turns (7.8 to 7.10) were tested with the stand-in for Claude only.
  Not measured with this build: what the real model replies to the instructions, and the time
  and cost of a coach turn. The figures of 7.10.6 are the design research's; the token counts
  of 9.5 are estimates. `test/e2e/coach.test.js` holds one test against the real Claude Code;
  it is skipped unless `MARGIN_E2E_LIVE=1` and has not been run.
- The coach's waits and budgets (7.10.2) rest on studies of other tools and on a simulated
  reader. How often a real reader finds a hint useful was not measured.
- A walk is not stored with the document's edits. The six workspace tags are acted on in
  answers to the ask line and the voice, not in an answer to **Ask Claude** of the terminal
  pane (7.10.4).
- The page's coach policy keeps its counts in memory: a reload of the window starts its
  budgets and back-off again. The server's ceilings (7.9.1) hold across reloads.
- A folder is taken as the project by the file names in the text (7.1). A document that names
  two files of a folder it has nothing to do with gets that folder as its workspace.
- Not verified in the installed application window: that `Ctrl+W`, `Ctrl+N` and `Ctrl+T` typed
  in the terminal reach the shell and not the browser (section 7.5.4).
- Drafts live in the page's storage (about 5 MB for all of them). When it is full the strip
  says so, and the text stays in memory until the window closes.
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
- Horvitz. "Principles of Mixed-Initiative User Interfaces." CHI 1999.
- Chen et al. "Need Help? Designing Proactive AI Assistants for Programming." CHI 2025.
  arXiv:2410.04596.
- Pu et al. "Assistance or Disruption?" CHI 2025. arXiv:2502.18658.
- Kuo et al. IUI 2026. arXiv:2601.10253 (229 unasked interventions of a coding assistant).
- Shrestha et al. "Pausing While Programming." ICSE-SEET 2022.
- MediaPipe Face Landmarker. https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker
- Claude Code headless mode. https://code.claude.com/docs/en/headless
- Mistral audio API. https://docs.mistral.ai/api/
