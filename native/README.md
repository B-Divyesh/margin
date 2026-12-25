margin-native
=============

:Date: 25 December 2026
:Source files: native/crates/{proto,client,doc,shell,reader}/src/*.rs,
               native/bin/{margin-native,margin-shots}/src/*.rs,
               native/crates/doc/tests/parity.rs, native/tests/parity/*,
               native/tests/parity/fixtures/*.html, native/tests/edits/*.edits.json,
               native/tests/tools/*.py, native/x, native/tools/*, native/Cargo.toml
:Status: prototype. Reads HTML, Markdown, text and PDF; shows Claude's edits and asks
         Claude through the Margin server (section 5.2).

This document describes margin-native, a reader window for Margin documents that needs no
browser, and the measurements that decide whether it can replace the browser view.

.. contents::

1. Overview
-----------

margin-native opens one file in a window. Blitz (Stylo, Taffy, Parley) lays out and paints
the page on a document thread; vello_cpu rasterises it into strips; gpui shows the strips
with ``paint_image`` and draws everything else itself (passage mark, outline, find bar,
ask bar, versions). A third thread talks to the Margin server: the window is one more page
of it, as a browser tab is, and Claude's answers stream into the document as edits.

Note: gpui 0.3 cannot host a foreign wgpu surface on Linux, so the page reaches the GPU as
CPU-painted images. This is the main cost of the design (section 7.3).

::

    process start ──┬── document thread (doc: worker.rs)       ── gpui main thread (reader)
                    │   read, split at h2 (source.rs)           start gpui, Vulkan device
                    │   SVG colours, fonts, parse (engine.rs)   open window
                    │   lay out the first part                  │
                    │   paint visible strips ──── Tile ───────► unpack strips in view
                    │   insert the next part, ...               paint_image per strip
                    │   paint prefetch strips ─── Tile ───────► keep packed
                    ▼                                           ▼
               blocks: ids, edits (blocks.rs, edits.rs)     keys, wheel, mouse, clipboard
                    ▲                                           │ ask, stop, x, u, v
                    │ Cmd::Edit (begin, update, commit)         ▼
                    └──────────────────────────────────── server thread (client)
                                                            POST /api/doc/:id/ask ...
                                                            GET /api/doc/:id/events (SSE)

2. Build and run
----------------

::

    cd native
    ./x build                              # the workspace, under the build lock (2.2)
    target/release/margin-native FILE      # .html .htm .md .markdown .txt .pdf
    target/release/margin-native FILE --edits path/to/edits.json --dark

A cold build takes 16 min at ``-j2``; a one-line change in a crate of this workspace is
rebuilt and linked in seconds (section 7.5).

Note: the window opens its document through the Margin server, and starts ``margin
serve`` when none runs (section 5.2). ``--no-server`` reads without it.

Options:

``--edits FILE``
    Claude's edits (Margin's edits.json format, src/store.rs) to show read-only. A missing
    or unreadable file is reported in the status line; the document opens without edits.
``--no-edits``, ``--auto-edits``
    Without ``--edits`` the window reads the edits Margin stored for the document,
    ``<data>/docs/<short_id(real path)>/edits.json`` with ``<data>`` = ``$MARGIN_DATA_DIR``,
    else ``$XDG_DATA_HOME/margin``, else ``~/.local/share/margin`` (``store.rs``; read-only).
    ``--no-edits`` turns that off. The other commands read it only with ``--auto-edits``.
``--dark``, ``--light``
    Fix the colour scheme. Without them the window follows the system.
``--no-server``
    Do not open the document through the Margin server: no ask bar answers, edits are
    read from Margin's store only. ``--edits FILE`` implies it.
``--w``, ``--h``, ``--scale``
    Size of the offscreen window of ``png`` and of margin-shots.

Environment:

``MARGIN_NATIVE_GL=1``
    Let wgpu try OpenGL as well as Vulkan (section 7.3). Needed on an X server without
    DRI3, where Vulkan cannot present.
``XDG_STATE_HOME``
    The window keeps its last size in ``$XDG_STATE_HOME/margin-native/window.json``
    (default ``~/.local/state/margin-native``).
``MARGIN_STATE_DIR``, ``MARGIN_BIN``
    Where the Margin server records itself (``server.json``; default
    ``$XDG_STATE_HOME/margin``), and the program started as ``MARGIN_BIN serve`` when no
    server runs (default ``margin`` on the PATH). Section 5.2.

Commands without a window (``margin-native CMD``; margin-doc ``cmd.rs``):

``blocks FILE``
    Every block as a JSON line ``{id, tag, text}``.
``edits FILE --edits E.json``
    Every placed edit as ``{id, placed, shown}``, every gloss as ``{gloss, opens, closes}``
    (a click is simulated), every rewritten block as ``{block, shown}``: what the reader
    sees, from the computed style.
``png FILE OUT [--y N]``
    One viewport painted by the engine alone.

Measurement and test harness (``margin-shots``, a binary of its own since M0; before it
these were ``margin-native bench`` and ``margin-native shots``):

``margin-shots bench FILE``
    The gates measured on the document thread (section 7).
``margin-shots FILE OUTDIR [--interact] [--ask] [--pre-dark|--pre-light] [--pre-w W]``
    The real Reader view in a gpui window drawn by gpui's headless Vulkan renderer:
    PNGs, frame timing, memory, and with ``--interact`` the key, wheel, mouse and clipboard
    checks of section 9. ``--ask`` asks Claude through a Margin server of its own with a
    stand-in Claude (section 9). ``--pre-*`` start the document thread with another scheme
    or width than the window has, as a start with a wrong guess does (section 3.4).
    ``margin-shots shots FILE OUTDIR`` is the same.

Warning: margin-shots must run with ``GPUI_HEADLESS=1`` and without
``WAYLAND_DISPLAY``/``DISPLAY`` when a desktop is running; it never opens a window then.
``native/x shots`` runs it so (2.2).

2.1 Crates
~~~~~~~~~~

Key points:

- native/ is a Cargo workspace of seven packages: four libraries without gpui, two with
  it, and two binaries.
- Unit and parity tests live in the crates without gpui; no test binary links gpui.
- The window is checked by margin-shots, one binary that holds every headless suite.

Layers; a crate uses only crates of lower layers (``Cargo.toml`` of each)::

    layer 3   margin-native      margin-shots                  gpui
    layer 2   margin-reader                                    gpui
    layer 1   margin-shell                                     gpui
              margin-doc         margin-client                 no gpui
    layer 0   margin-proto                                     no gpui

======================  ===========================================================  ====  ==========
Package                 Holds                                                        gpui  Tests
======================  ===========================================================  ====  ==========
``crates/proto``        design tokens (``tokens.rs``), turn state and status text    no    5 unit
                        of the ask bar (``ask.rs``), ``now_ms()``
``crates/client``       the Margin server: server.json, open, events, ask, edits     no    1 unit
``crates/doc``          the document thread and all that needs no window:            no    28 unit,
                        ``engine``, ``worker``, ``blocks``, ``edits``,                     9 parity
                        ``sanitize``, ``source``, ``svgfix``, ``fold``, ``fonts``,
                        ``net``, ``pdf``, ``store``, ``sys``, ``tiles``,
                        ``outline``, ``diff``, ``cmd`` (blocks, edits, png),
                        ``mem`` (/proc)
``crates/shell``        process set-up (``init()``: start time, GL probe, malloc),   yes   none
                        theme from the tokens, the gpui application and window
``crates/reader``       the Reader view: strips, mark, outline, find, selection,     yes   none
                        versions, ask bar
``bin/margin-native``   the command line: window, ``blocks``, ``edits``, ``png``     yes   none
``bin/margin-shots``    the headless window suites and the bench                     yes   none
======================  ===========================================================  ====  ==========

Two seams keep the crates without gpui free of it:

``margin-client`` sends its own events
    The server thread sends ``Net`` on a channel of its own (``start(path, spawn,
    UnboundedSender<Net>)``). The window reads it beside the document thread's ``Ev``
    (reader ``Event``, ``Inbox``); before M0 the client sent ``worker::Ev::Net``.
A strip is bytes
    margin-doc's ``Tile`` holds the packed pixels only. margin-reader keeps it in a
    ``Strip`` (``strips.rs``) with its gpui ``RenderImage``, made while the strip is in
    view and dropped when it leaves, as before.

``native/x deps`` fails when a crate other than shell, reader and the binaries (or the
later eyes, term and work) depends on gpui (``cargo tree -e normal -i gpui``).

2.2 Profile, native/x and the build lock
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

The release profile (``native/Cargo.toml``) has no LTO, so a change compiles one crate
and relinks; the dependencies keep their machine code::

    [profile.release]
    opt-level = 3            # strip packing and Blitz paths are hot
    lto = false              # thin LTO made every change re-generate code for 529 crates
    debug = false            # symbols stay; stripping is the packager's
    incremental = true       # Cargo applies it to workspace members only
    codegen-units = 16       # dependencies and margin-doc

    [profile.release.package.margin-reader]
    codegen-units = 256      # and margin-shell: the crates that change most

Every build goes through ``native/x``::

    native/x build [ARGS]      cargo build --release --workspace ARGS (--bin NAME: one binary)
    native/x test [ARGS]       cargo test --release --workspace ARGS
    native/x shots SUITE|ARGS  build margin-shots and run it headless: no display, scratch
                               Margin directories, port 0; SUITE is interact or ask
    native/x deps              fail when a crate other than the UI crates depends on gpui
    native/x times             the build log

``native/x``:

- takes ``flock`` on ``$MARGIN_BUILD_LOCK`` (default ``$XDG_RUNTIME_DIR/margin-build.lock``);
  ``scripts/cargo-locked`` takes the same lock for the root crate;
- refuses to start with less than 1.0 GB free on the target directory's disk;
- runs without ``RUSTC_WRAPPER`` (sccache caches neither binaries nor incremental units);
- always passes ``--release --workspace``, so ``--bin`` changes neither the package set
  nor the features (gpui is built once, 7.5);
- runs 3 jobs unless told otherwise (``X_JOBS=N`` or ``-jN``);
- appends date, command, crates compiled, seconds, exit status and the target directory's
  size to ``$CARGO_TARGET_DIR/build-times.tsv``;
- with ``MARGIN_RSS_LOG=FILE`` runs every rustc under ``tools/rss-wrap``, which logs its
  peak memory (``os.wait4()``'s ``ru_maxrss``). ``tools/memlog`` samples a cgroup's
  memory every second (7.5).

- logs a failed cargo run too (its status in the log), and holds the lock on a descriptor
  no program it starts inherits (cargo, margin-shots, the ``margin serve`` it starts).

Note: worktrees share one target directory through ``CARGO_TARGET_DIR``; the lock keeps
two builds from replacing each other's binaries. In a git worktree ``native/x`` refuses to
build unless ``CARGO_TARGET_DIR`` is set: there is disk for one target directory.

3. Design
---------

3.1 Strips
~~~~~~~~~~

The page is cut into strips 256 CSS px high and the window wide (3840 x 512 px at scale 2).
A strip is painted once and redrawn by the GPU on every scroll frame.

- Only the inked columns of a strip are kept (``tiles::inked``); the rest is a quad of the
  background colour. The course document's text column is 60 % of a 1920 px window.
- A strip is sent and kept run-length coded (``tiles::pack``). The window unpacks a strip
  about to enter the view (a third of a strip above, one strip below) on gpui's background
  executor, unpacks one that is in view and not ready in ``render()`` so that nothing is
  left blank, and drops the unpacked copy, and with it gpui's texture, once a strip leaves.
  Unpacking writes the image buffer in place (``tiles::unpack_bytes``).
- The document thread paints, in order: visible strips, the next part of the page, strips
  0.6 window below and 0.25 window above. It drops strips outside [-0.4, +1.9] windows.
- Every strip carries a layout generation. The window raises it when it asks for another
  width or colour scheme and draws only strips of its current generation: a strip of the
  old layout is never shown, the background colour is shown until the new one arrives.
- When it has nothing to do the document thread drops its strip buffer and the
  rasteriser, and calls ``malloc_trim(0)``: layout and rasterising run on many threads, and
  what they free stays in glibc's arenas until trimmed (7.3).

3.2 Chunked open
~~~~~~~~~~~~~~~~

``source::split`` cuts the HTML at direct children of main/article/body, keeping tags
balanced. The first part holds about 24 KB; the parts after it double in size, 24, 48, 96
KB and so on up to 512 KB (``engine::FIRST_PART``, ``NEXT_PART``, ``MAX_PART``). The first
part is parsed and laid out; each further part is appended between paints.

Each part costs a style and layout pass over the page so far, so equal parts made the open
quadratic: with doubling parts the passes add up to about twice one whole layout. The cap
bounds how long the document thread is busy with one part, during which strips for a
scroll wait.

A part is parsed in pieces of about 24 KB of whole children (``source::PIECE``):
``set_inner_html`` takes time that grows with the square of the children of the fragment
(a 512 KB part of 17,000 paragraphs took 2.4 s to parse, its 24 KB pieces 4 ms each).

A page the source cut cannot split (implied end tags, as in the Lua manual; a raw tag in
Markdown, as in Margin's README) is parsed whole by html5ever, so the tree is the one a
browser builds, and cut in the DOM instead (``engine::detach_parts``): the children of the
content element after the first ~24 KB are detached and appended again, in runs of the
same doubling sizes.

Warning: Blitz's ``query_selector`` finds a next sibling by searching the parent's
children. Over an element with 68,000 children one query took 6 s. margin-native walks the
tree itself (``blocks::walk``) for the stacked-table labels, the outline, the SVG colours
and the content element.

1920 x 1080 CSS px, load average 2-4 (program output of ``margin-native bench FILE``; the
synthetic pages are written by ``tests/tools/bigpage.py``)::

    page                         cut     parts after the first  first screen painted  whole page laid out
    Margin README.md             DOM     4 (max 49.8 ms)        113.3 ms              238.2 ms
    15,000 paragraphs, 0.8 MB    source  6 (max 291.7 ms)        89.2 ms              742.4 ms
    68,000 paragraphs, 2.0 MB    source  8 (max 606.9 ms)       100.1 ms             2480.9 ms

The 2.0 MB page at 1280 x 900 CSS px, one run each (program output; the part sizes are set
with ``MARGIN_NATIVE_MAX_PART`` in KB)::

    doubling, up to 512 KB:       first screen   106.3 ms, whole page  2658.3 ms (8 parts, median 309.9 ms, max 628.5 ms)
    doubling, no cap:             first screen    76.5 ms, whole page  2310.1 ms (7 parts, median 194.0 ms, max 820.4 ms)
    24 KB parts (previous build): first screen    76.8 ms, whole page 10893.9 ms (82 parts, median 110.7 ms, max 189.9 ms)
    whole page at once (--whole): first screen  1926.6 ms, whole page  1766.5 ms

Before the walks and the pieces, the same page with 24 KB parts took 289,761 ms to lay
out (82 parts, median 899 ms; program output, load average 7), and with doubling parts
30,798 ms.

3.3 Fidelity fixes
~~~~~~~~~~~~~~~~~~

SVG colours
    usvg does not resolve ``var()`` or ``color-mix()`` in presentation attributes; 9 of 35
    figures drew black. ``svgfix.rs`` collects every value, resolves them with Stylo in a
    small probe document with the page's head, and rewrites the attributes before parsing.
    The original stays in ``data-mg-<attr>`` so a change of colour scheme resolves again.
    The probe also carries Margin's style sheet and the page's tone (``data-mg-tone``), so
    ``var(--mg-accent)`` in Claude's drawings resolves to rgb(115, 58, 185) on a light
    ground and rgb(195, 165, 249) on a dark one, the accent of design/tokens.json (test
    ``claude_accent_follows_the_tone``);
    before, it resolved to nothing and drew black. A drawing that arrives while Claude
    writes has its new values resolved before it is placed.
Fonts
    The page's Google Fonts (Source Serif 4, IBM Plex Sans and Mono, JetBrains Mono) are
    bundled (assets/fonts, OFL) and registered under their CSS family names. The network
    provider (``net.rs``) serves ``file:`` and ``data:`` only and answers the Google Fonts
    style sheet with an empty one.
Fallback cache
    fontique has no fallback entry for the pair Latin/"en", so every text run asked
    fontconfig again. ``lang`` is removed from <html> before the first layout
    (research prototype: first layout 4.5 s -> 1.41 s).
Outline
    ``position: sticky`` is laid out as relative in Blitz; the page's own contents column
    scrolls away. Key ``g`` opens an outline drawn by gpui instead (3.5).
Canvas and palette
    The canvas is dark only when the system is dark and the page's ``color-scheme`` allows
    it. Claude's palette follows the painted ground, as ``measureTone()`` in web/doc.js.
Gloss
    Blitz draws no border on an inline box; a gloss is underlined with
    ``text-decoration`` instead of ``border-bottom`` (a native-only rule, 3.5).
Run
    The web reader shows a run's code on one line and unwraps it on ``.mg-cur`` or focus;
    the native reader sets neither, so a native-only rule (3.5) always wraps it and keeps
    the output on a line of its own.

3.4 Start-up guess
~~~~~~~~~~~~~~~~~~

The document thread starts before gpui, so it must guess the window's width and colour
scheme. A wrong guess costs a second layout and repaint, never a frame of the old layout
(generations, 3.1).

Colour scheme
    gpui learns it from the XDG desktop portal after the window opens and says "light"
    until then. ``sys.rs`` asks the same portal setting (``busctl``, 4-5 ms measured, else
    ``gsettings``, 17 ms) on a thread at process start; the document thread waits for the
    answer after reading the file (at most 150 ms), and the window takes the same answer.
Size
    The compositor picks the size. The window writes its size on every change to
    ``window.json``; the next start lays out at that size.

3.5 The window's own elements
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

The outline, the find bar, the ask bar, the versions, the status line and the passage
marker are drawn by gpui. They take every length, type style and colour from
design/tokens.json through ``tokens.rs``; a unit test reads the JSON and fails when a
constant differs from it. Claude's edits inside the page are styled by ``mg_style.css``,
which ``node native/tests/tools/mg-style.mjs`` writes from web/doc.js ``STYLE`` (the same
rules and token values as the web reader, without the ``@font-face`` rules: the fonts are
in the binary), followed by the native-only rules of ``NATIVE`` in that script (3.3: Gloss,
Run); ``--check`` fails when it is out of date. The integration test
``edits_are_drawn_by_the_engine`` checks the native-only rules in what the engine paints.

Outline
    A drawer at the left of the window, as wide as its longest entry asks
    (``fit_outline()`` measures every entry in the interface face), at least
    ``width.side-min`` (280 px) and at most 40 % of the window; past that, entries wrap.
    The number of a heading stands in a column as wide as the widest number of its level,
    so the titles of a level line up and a wrapped title hangs under its first word; an
    entry without a number hangs its second line by ``space.3``. Each level below the top
    one is indented ``space.3``. Rows are ``size.md`` high in ``type.ui``; the selected
    row has the ``press`` ground. The page beside the drawer is under a scrim of its own
    ground at 98 % opacity: a page with a contents column of its own (the course document
    at 1920 px) showed it beside a narrower panel, clipped words that read as part of the
    outline. A click on the scrim closes the drawer and does not reach the page; the wheel
    over it does not scroll the page. On opening, the list puts the heading of the part on
    screen a third of the way down; ``j``/``k`` move the list as little as keeps the next
    entry in view.

::

    +-- outline: fit to entries, 280 px .. 40 % ---+------------------------------------+
    | OUTLINE                                      |                                    |
    | <title> of the page                          |   page under a scrim of its own    |
    | j k move . Enter goes there . Esc closes     |   ground, 98 % opaque: a click     |
    |----------------------------------------------|   here closes the outline          |
    | A heading without a number                   |                                    |
    |   1.   First chapter                         |                                    |
    |     1.1  First section                       |                                    |
    |   10.  A chapter title longer than the       |                                    |
    |        panel wraps under its first word      |                                    |
    +----------------------------------------------+------------------------------------+

4. Block ids
------------

``blocks.rs`` ports ``tagBlocks()`` of web/doc.js: the same root, skip, atomic and textual
selectors, ``'b' + FNV-1a-32`` over the UTF-16 code units of ``tag|norm(text)`` (first 240
units), base 36, ``-n`` for repeats. Atomic blocks read ``innerText``, emulated on the Blitz
tree: computed ``display`` and ``visibility``, ``text-transform``, line breaks around block
boxes and SVG ``<text>`` (Chrome lays it out as a block), tabs between table cells, and
``textContent`` for a block with a ``display: none`` ancestor (closed <details>).

``innerText`` details taken from Chrome with tests/parity/fixtures/edge*.html:

- <textarea> and <noscript> are left out; a <select> reads as its options, one per line.
- ``capitalize`` upper-cases after any character that is not a letter, digit, apostrophe
  (' or ’) or a combining mark ("Don't Stop-Me Now", "3d-Print E-Mail").
- The fallback content of <canvas>, <video>, <audio>, <iframe> and <object> is not text
  (an <object> figure hashes as its caption alone).
- MathML: every element inside <math> is on a line of its own, <math> itself only when
  ``display="block"``; a one-letter <mi> without ``mathvariant`` reads as its Mathematical
  Italic letter (h as U+210E); <annotation> is left out. ``x + 1`` reads ``𝑥\n+\n1``.
- ``text-transform: uppercase`` under ``lang="tr"`` or ``"az"`` (the page's own lang, read
  before ``prepare()`` removes it) maps i to İ and ı to I: "İSTANBUL ILIK".

Tree walks keep their own stack and stop at 4000 levels; the document thread and the
commands run on 256 MB stacks (``worker::DOC_STACK``, address space only), because Blitz
styles and lays out recursively: before, 600 nested elements overflowed the 2 MB stack
and aborted. A page nested 1000 deep is in ``cargo test``; one nested 4000 deep opened in
the window harness (program output: first frame 635 ms, 0 frames with a strip missing).

Parity, web reader against margin-native (program output, section 9 commands)::

    sample: web 52 blocks, native 52, same id in the same place 52 (100.0 %)
    dark: web 9 blocks, native 9, same id in the same place 9 (100.0 %)
    nocolor: web 9 blocks, native 9, same id in the same place 9 (100.0 %)
    stack: web 4 blocks, native 4, same id in the same place 4 (100.0 %)
    lesson: web 12 blocks, native 12, same id in the same place 12 (100.0 %)
    prd: web 11 blocks, native 11, same id in the same place 11 (100.0 %)
    edge: 32/32 ids equal in order (native 32 blocks)
    fragment: 13/13 ids equal in order (native 13 blocks)
    edge2: 37/37 ids equal in order (native 37 blocks)
    edge3: 8/8 ids equal in order (native 8 blocks)
    course: 619/619 ids equal in order (native 619 blocks)
    course part 2: 197/197 ids equal in order (native 197 blocks)
    Lua 5.4 manual: 2166/2166 ids equal in order (native 2166 blocks)
    Margin README.md: 652/652 ids equal in order (native 652 blocks)

edge.html holds the cases a review found (emoji in a list item, ``text-transform``,
form fields, <noscript>, repeated text); fragment.html is a page without <body> whose
text starts with a non-ASCII letter right after ``<``, with implied end tags; edge2.html
and edge3.html hold fallback content, MathML (with KaTeX's markup) and Turkish text.

Note: the two course documents are private; their web ids are not in the repository. The
fixture ids are in tests/parity/web/ and checked by ``cargo test``.

5. Claude's edits
-----------------

``edits.rs`` reads edits.json, leaves out removed edits, orders by time and places each
edit as web/doc.js does: on its block, else after ``prev``, before ``next``, at the end of
its section, else at the end. An edit whose block is in a part not yet loaded waits for it.

Where a passage is rewritten, its edits go where the passage shows (web/doc.js
``#visibleEl()``, ``#rehome()``): a gloss on its words is looked for in the rewrite that
shows, a note on a list item or definition goes inside the rewrite of the item, and moves
back when the reader chooses the author's text. A rewrite of a table that holds no
<table> is a note: the table stays (``tests/edits/tricky.edits.json``,
``table.edits.json``).

=========  ============================================================================
note, ask  ``aside.mg.mg-note`` with byline and sanitised body
rewrite    a shallow copy of the block (``div`` for a table) after it; versions below
gloss      the phrase wrapped in ``span.mg-gloss``, the meaning in ``span.mg-def``
draw       ``figure.mg.mg-draw`` with the sanitised SVG; its colours resolved as in 3.3
run        ``div.mg.mg-run`` with the output as code
scene      a placeholder: scenes play in the web view only
=========  ============================================================================

``sanitize.rs`` parses a fragment in an inert document and keeps only DOMPurify's
``NOTE_TAGS`` with ``colspan``/``rowspan`` for notes, and an SVG allow-list without
style, image, foreignObject, a, use, script, animate, set, ``style`` and ``href``. As
DOMPurify does, an element that is not allowed is removed and its content kept, except
for the elements of ``DEFAULT_FORBID_CONTENTS`` (script, style, math, svg in a note,
video, iframe, noscript, title and the rest of that list), whose content goes with them:
``<p>See <a href="...">the paper</a></p>`` keeps "the paper". Whether a content is markup
at all is the web reader's test, ``/<\w+[\s>]/``. Key ``h`` hides all edits and shows the
replaced originals; ``h`` again restores them.

Rewrite versions
    Several rewrites of one block are versions; ``edits::refresh`` picks the one to show as
    ``refreshFilter()`` in web/doc.js does. A version's rank is ``max(t, pick)``; the highest
    rank wins, the later one on a tie. When the block's latest ``undone`` is above the
    winner's rank, the author's text shows and no version does. Key ``v`` compares the
    versions and makes one show (5.1); the choice is stored as ``pick`` or ``undone``.
Gloss
    A click on a glossed phrase shows its meaning under it (``data-open`` on the
    ``span.mg-gloss``, the rule of mg_style.css); a second click, or a click on the
    meaning, hides it. The click goes through Blitz's hit test on the document thread.

``margin-native edits`` prints what is shown. For tests/edits/versions.edits.json on
test/fixtures/sample.html (program output, abridged)::

    {"id":"a1","placed":true,"shown":false}      two rewrites: the later one wins
    {"id":"a2","placed":true,"shown":true}
    {"id":"b1","placed":true,"shown":true}       picked: rank 3000 beats the later t 2000
    {"id":"c2","placed":true,"shown":false}      undone at 5000 after both: author's text
    {"id":"d2","placed":true,"shown":true}       a rewrite after the undo shows again
    {"id":"e1","placed":true,"shown":false}      picked, then undone later: author's text
    {"gloss":"f1","meaning_shown_before":false,"opens":true,"closes":true}

(the comments on the right are not program output.)

5.1 Asking Claude
~~~~~~~~~~~~~~~~~

Key points:

- ``/`` opens the ask bar for the marked passage; the answer streams into the page.
- The window makes and stores the edits; the server only runs Claude (as for the web).
- ``x``, ``u`` and ``v`` remove, bring back and compare edits, stored at once.

The question is about the focus: the marked passage, else the passage on the reading
line, 38 % down the window (web/doc.js ``pickFocus()``). ``Cmd::Ask`` asks the document
thread for the request body, as web/doc.js ``context()`` builds it::

    {turn, question, spoken: false, deep,
     focus: {block: {id, tag, text}, source: "click" | "reading line", confidence},
     selection,                           the selected text, at most 1500 characters
     nearby: [{id, tag, text}, ...],      the 3 passages before and the 3 after
     position,                            the passage's section
     edits: [...]}                        edits on those passages, oldest first

The answer arrives on the document's event stream as ``{kind: "claude", turn, type}``
and is applied as web/app.js ``onClaude()`` and ``endTurn()`` apply it:

=================  ==============================================================
start              an edit begins at ``attrs.after`` or ``attrs.block`` if that is a
                   passage of the page, else at the focus; it shows at once, marked
                   ``mg-live`` (``EditCmd::Begin``)
delta              more content: the body is parsed again, a tag still open at the end
                   cut off (``EditCmd::Update``). Pieces that arrive together cost one
                   layout: the document thread applies the latest content once its
                   queue is empty
end                the edit is finished and sanitised (``EditCmd::Commit``); the window
                   POSTs its record to ``/api/doc/:id/edits``. A note without words,
                   a gloss whose phrase is not there, are taken out
turn_end           ops without an end are taken out; a reply without tags becomes a
                   note; the ask bar says ``stopped``, ``Nothing to add: ...``, ``No
                   edit was made. Try asking more specifically.`` or the time taken
status, steered    the ask bar's status line (``looking at ...``, ``writing ...``)
goto, point        the view goes to the passage, the mark is put on it
open, propose,     the Workspace's: the ask bar says the answer has a part for the
hint, step         web reader
=================  ==============================================================

``Esc`` (or the Stop button) POSTs ``/api/doc/:id/stop``; the server ends the op being
written, so what Claude wrote before Stop stays as a note, as in the web reader.
A question asked while an answer runs goes into it (the server answers ``steered``).

``x`` removes the edit under the mark (the one clicked, else the newest on the passage;
an edit still being written cannot be removed: ``Esc`` stops it) and PATCHes
``{removed: true}``; ``u`` brings back the last one removed, in its place, with
``{removed: false}``. ``v`` lists the versions of the marked passage, the author's text
first, and shows the one selected beside the one before it: words taken out struck through
on red, words put in underlined on green (a longest common subsequence of the words).
``Enter`` makes the selected version show and stores ``pick`` on it, or ``undone`` on all
rewrites for the author's text, with the time rule of web/doc.js ``choose()``.

The ask bar takes typing, Backspace, Ctrl+U (clear), Ctrl+V (paste as one line) and Up /
Down for earlier questions. ``Shift+Enter`` asks for a deeper answer; empty, it asks
"Go deeper: start at the step the earlier note skipped, then a worked example with small
numbers.", as the web reader does.

5.2 The connection to Margin
~~~~~~~~~~~~~~~~~~~~~~~~~~~~

``client.rs`` finds the server as the ``margin`` launcher does: ``server.json`` in the
state directory (``$MARGIN_STATE_DIR``, else ``$XDG_STATE_HOME/margin``, else
``~/.local/state/margin``) names the port and the session token, and ``GET /api/ping``
must answer with that token. When no server answers, the window starts ``margin serve``
(``$MARGIN_BIN`` if set) in a session of its own, output appended to ``server.log``, and
waits up to 8 s; the server outlives the window and stops by itself when no page has been
connected for its linger time. On its own thread the client then:

::

    POST  /api/open {path}             the document's id and its stored edits; the edits
                                       the window lacks are added, those removed
                                       elsewhere are taken out (EditCmd::Sync)
    GET   /api/doc/:id/events          read on a second thread; one Ev::Net per event
    POST  /api/doc/:id/blocks          the passages, once the page is whole
    POST  /api/doc/:id/ask | stop      the ask bar
    POST  /api/doc/:id/edits           a finished edit
    PATCH /api/doc/:id/edits/:eid      {removed}, {pick}, {undone}

Every request carries ``x-margin-token`` and a ``Content-Length`` and goes to 127.0.0.1
only; requests share one keep-alive connection, opened again when the server has closed it.

A ``file:`` URL in the document is read by ``crates/doc/src/net.rs`` only inside the
document's folder (native-plan 2.8)::

    canonical path inside the folder ── opened O_NONBLOCK, its /proc/self/fd path inside
    ── fstat: a regular file ── at most 32 MiB (Read::take) ── at most 256 MiB per document

A refusal leaves the resource out and is counted (``LocalNet::refused``); a document without
a folder (a README, a plugin pane) reads no file. ``crates/doc/tests/contain.rs`` opens a
page asking for ``/dev/zero``, a FIFO, ``../``, an absolute path, a link out and a 40 MiB
file beside one image inside the folder, which still loads.

When ``margin --native FILE`` started the window, ``MARGIN_READY_FD`` names a pipe:
``crates/shell/src/ready.rs`` writes one byte when the reader paints its first frame, and the
launcher opens the web window instead if the process ends before it (README 13.1). When the event
stream ends, the client looks for the server again every 3 s, opens the document again and
resynchronises the edits; answers being written are reported as lost. Until the server
answers, the page reads as before and the ask bar says why asking is off. Confirmations
Claude asks for (``kind: "agent"``) are answered in the web reader only.

6. Keys
-------

=====================  ==============================================================
j / k                  mark the next / previous passage (a bar in the left gutter); a
                       rewritten passage is marked where its rewrite shows
/                      ask about the marked passage; Enter asks, Shift+Enter asks
                       deeper, Up an earlier question, Esc closes the bar (5.1)
Esc                    stop the answer being written; else drop the mark
x / u                  remove the edit at the mark / bring the last one back
v                      versions of the marked passage; Left / Right select, Enter shows
                       the selected one, Esc closes
Space, PageDown        one window down; Shift+Space, b, PageUp one window up
Up / Down, Home / End  a line; top and end
g                      outline; j / k, Home / End, Enter, or a click, to go to a
                       heading; Esc, g or a click beside it closes it
Ctrl+F                 find; Enter next, Shift+Enter previous, Escape closes. The match is
                       selected (selection colour) and scrolled to; text that is hidden
                       (``display: none``, ``visibility: hidden``) is not searched
mouse drag, Ctrl+C     select text and copy it
click on a gloss       show or hide its meaning
h                      hide or show Claude's edits
Ctrl+Q, Ctrl+W         quit, also while a bar or panel is open
=====================  ==============================================================

7. Measured gates
-----------------

7.1 Method
~~~~~~~~~~

All numbers are for the course document (513 KB HTML, 21 inline SVG figures, 619 blocks,
67,000 CSS px tall) at 1920 x 1080 CSS px, scale 2 (3840 x 2160 px), on an Intel laptop
(8 threads, 7.5 GB RAM, Vulkan through Mesa ANV). Other builds ran on the machine at the
same time (load average 3.3 to 6.4); no other margin-native process ran during a
measurement (``shots`` warns when one does). Every run is listed.

PSS
    Sum of ``Pss`` in /proc/self/smaps_rollup (README 12.2 method), printed with
    ``SwapPss`` so that swapping cannot hide memory, and with ``Rss``, ``USS``
    (``Private_Clean + Private_Dirty``) and ``Anonymous`` beside it. GPU driver memory
    (DRM fdinfo) is not in PSS and is listed separately.

    ``shots`` reads PSS before it reads back any frame: a read-back of a 3840 x 2160
    frame is a 31.6 MB image that belongs to the harness, not to the reader. With that
    image still held PSS reads 13.5 MB higher (7.2).
First paint
    From process start to the first frame in which every strip under the window is drawn.
    ``--pre-dark``, ``--pre-light`` and ``--pre-w`` measure a start whose guess of scheme
    or width was wrong (3.4).
Scroll frame
    Time gpui takes to build a frame (``window.draw``) while the page moves 20 CSS px per
    frame at 60 Hz, the strips unpacked in ``render()`` within that time, and the number of
    frames with a strip missing.

Note: ``bench`` and ``shots`` are margin-shots' since M0 (section 2); 7.2 to 7.4 were
measured with ``margin-native bench`` and ``margin-native shots``, the same code before
the crate split.

Warning: the numbers printed in the previous version of this section (PSS 145-146 MB
loaded, 155-159 MB after the interaction checks) were read with the harness's read-back
image alive; one of them also ran beside another margin-native process. They are
withdrawn. The method above replaces them.

7.2 Results
~~~~~~~~~~~

Window (``GPUI_HEADLESS=1 margin-native shots COURSE OUT``), program output, 5 runs::

    gpui start-up: platform and text system 111 / 27 / 21 / 24 / 24 ms
    first frame with the whole first screen (layout generation 0): 224 / 197 / 139 / 134 / 137 ms after the process started
    PSS with the page loaded and the first screen drawn (no read-back yet): 133.8 / 133.5 / 133.2 / 133.3 / 133.7 MB (+ SwapPss 0.0 MB)
      Rss 139.8 / 139.7 / 139.6 / 139.3 / 139.7 MB, USS 132.0 / 131.8 / 131.9 / 131.5 / 132.0 MB, Anonymous 95.3-95.5 MB
      with the harness's read-back image of that shot still held: 147.3 / 147.1 / 146.8 / 147.0 / 147.3 MB
    scroll, 240 frames at 1200 CSS px/s: scene build (window.draw)
      p90 0.20 / 0.20 / 0.23 / 0.23 / 0.26 ms, p99 4.65 / 4.71 / 5.73 / 3.85 / 5.14 ms,
      max 5.94 / 6.41 / 6.40 / 4.60 / 6.83 ms; frames with a strip missing: 0 in every run
      of which unpacking strips in render(): 36 frames unpacked, median 3.04-3.37 ms, max 3.97-6.61 ms
    PSS after scrolling: 109.0 / 111.1 / 109.0 / 108.8 / 99.0 MB (+ SwapPss 0.0 MB)
    GPU driver memory (DRM fdinfo, not in PSS): 168.5 MB

With ``--interact`` (outline, find, selection, clipboard used once), program output::

    light:                    PSS after the interaction checks: 121.6 MB (+ SwapPss 0.0 MB)
    dark:                     PSS after the interaction checks: 122.1 MB (+ SwapPss 0.0 MB)
    light, 6 scratch edits:   PSS after the interaction checks: 119.2 MB (+ SwapPss 0.0 MB)

Start with a wrong guess, program output (one run each)::

    --pre-dark (window light):    first frame 144 ms, layout generation 1
    --pre-w 1280 (window 1920):   first frame 129 ms
    --dark --pre-light:           first frame 141 ms; 0 frames with a strip missing

The dark shots of a start that guessed light are pixel-identical to the shots of a start
that guessed dark (top and figures 1, 3 and 5 compared).

Cold and warm start. The runs above had the system fonts in the page cache. A cold start
was measured after ``tests/tools/evict-fonts.py`` advised the kernel to drop the 836 font
files fontconfig lists (870 MB) and the binary from the page cache
(``POSIX_FADV_DONTNEED``). test/fixtures/sample.html, 1920 x 1080 CSS px, this build,
program output of ``shots``, in the order run::

    warm:  platform and text system  26 ms, first frame 126 ms after the process started
    cold:  platform and text system 529 ms, first frame 678 ms after the process started
    warm:  platform and text system  25 ms, first frame 130 ms after the process started
    cold:  platform and text system 421 ms, first frame 612 ms after the process started
    cold:  platform and text system 492 ms, first frame 772 ms after the process started

The same page, this build, with ``--interact`` and 6 edits (program output)::

    PSS with the page loaded and the first screen drawn (no read-back yet): 85.1 MB (+ SwapPss 0.0 MB)
    PSS after scrolling: 75.8 MB (+ SwapPss 0.0 MB); strips held by the window: 7 (11.3 MB);
      GPU driver memory (DRM fdinfo, not in PSS): 202.5 MB
    interaction: 0 failed

A page of 15,000 paragraphs, 0.8 MB (``margin-native bench``, 1920 x 1080, program
output)::

    open to first screen painted:      93.0 ms   (gate <= 300 ms)
    open to whole page laid out:      652.1 ms   (6 parts after the first, median 60.0 ms, max 247.0 ms)
    memory after open (PSS):       145.5 MB (+ SwapPss 0.0 MB)
    edit (note after a paragraph): inserted=true, DOM 10.14 ms, layout 40.6 ms, repaint of 6 strips 33.8 ms, total   84.6 ms   (gate <= 50 ms)

Document thread (``margin-native bench COURSE``), program output::

    open to first screen painted:     110.5 ms   (gate <= 300 ms)
    open to whole page laid out:      340.1 ms   (13 parts after the first, median 17.4 ms, max 24.6 ms)
    strip paint (3840x512 px):      median 8.8 ms, p90 9.4 ms, n=7
    memory after open (PSS):       67.4 MB (+ SwapPss 0.0 MB)
    idle CPU over 5 s:                 0.00 %    (gate < 1 %)
    reading scroll, 1200 CSS px/s: 0/240 frames with a strip not yet painted (blank rows), PSS 67.5 MB (+ SwapPss 0.0 MB)
    fast scroll, 4000 CSS px/s: 5/240 frames with a strip not yet painted (blank rows), PSS 68.9 MB (+ SwapPss 0.0 MB)
    edit (note after a paragraph): inserted=true, DOM 0.15 ms, layout 3.3 ms, repaint of 6 strips 13.8 ms, total   17.2 ms   (gate <= 50 ms)
    peak memory (VmHWM):              117.7 MB

=====================  ========  ==========================================================
Gate                   Limit     Result
=====================  ========  ==========================================================
PSS                    150 MB    pass: 133.2-133.8 MB loaded (5 of 5 runs), 99-111 MB
                                 after scrolling, 119-122 MB after the interaction checks.
Open to first paint    300 ms    pass warm, fail cold. Warm: 134-224 ms (5 of 5 runs);
                                 129-144 ms with a wrong guess of scheme or width; 126-130
                                 ms on sample.html. Cold (font files not in the page
                                 cache): 612-772 ms on sample.html (3 of 3 runs fail),
                                 0.4-0.5 s of it gpui's font scan (7.3).
Scroll frame p90       16.7 ms   pass: 0.20-0.26 ms to build a frame; p99 at most 5.7 ms,
                                 max 6.8 ms; no missing strips.
Edit repaint           50 ms     pass on the course document: 17.2 ms (DOM 0.15, layout
                                 3.3, 6 strips 13.8). Fail on 15,000 paragraphs: 84.6 ms
                                 (DOM 10.1, layout 40.6, 6 strips 33.8).
Idle CPU               1 %       pass: 0.00 % on the document thread; no timers or frames
                                 are requested when nothing changes.
PSS + GPU driver       none set  course document: 133.5 MB PSS + 168.5 MB GPU driver
memory                           memory = 302 MB (previous build); sample.html, this
                                 build: 85.1 + 202.5 = 287.6 MB. The GPU driver memory
                                 is Vulkan's (DRM fdinfo) and is not in PSS.
=====================  ========  ==========================================================

Other documents, window, one run each (program output)::

    Lua 5.4 manual (DOM cut):  first frame 160 ms, PSS 139.2 MB, scroll p99 2.47 ms, 0 strips missing
    course part 2:             first frame 202 ms, PSS 107.0 MB, scroll p99 2.83 ms, 0 strips missing
    WavPack 5 format (PDF):    first frame 89 ms, PSS 106.7 MB, scroll p99 12.89 ms, 0 strips missing

7.3 Where the time and memory go
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

- First paint: the document thread has the first screen painted 110-145 ms after start.
  The window waits for gpui: its text system scans the system fonts (836 files, 870 MB)
  when it starts, 25-26 ms with a warm page cache and 421-529 ms cold (7.2). gpui's Linux
  platform builds its text system with that scan (``CosmicTextSystem::new``); gpui has a
  constructor without it, ``new_without_system_fonts``, reachable through a wrapper of
  the ``Platform`` trait (86 methods) given to ``Application::with_platform``. It is not
  done: the ask bar, the outline and the versions draw the page's own text (headings,
  passages) with gpui, and without the system fonts a script that IBM Plex lacks (CJK,
  Arabic, Devanagari, ...) would draw as boxes there.
- PSS loaded, 133 MB: binary 33 MB of file-backed pages, page (DOM, styles, layout, SVG
  trees) about 40 MB, strips held by the window about 18 MB, gpui, wgpu and the Vulkan
  driver the rest.
- Idle trimming: dropping the rasteriser and calling ``malloc_trim(0)`` when idle lowered
  PSS after scrolling from 117.8 to 111.4 MB (one run with ``MARGIN_NATIVE_NO_TRIM=1
  MARGIN_NATIVE_KEEP_RENDERER=1``, one without).
- Background unpacking: with ``MARGIN_NATIVE_PREFETCH=0`` every strip is unpacked in
  ``render()``; scene build p99 rose from 4.80 to 14.15 ms and max from 5.80 to 17.88 ms
  (one run each), for 6.4 MB less PSS after scrolling.
- Probing GL as well as Vulkan loaded Mesa's GL driver and LLVM (26 MB of PSS, measured);
  ``main.rs`` points the EGL vendor list at nothing when a Vulkan driver is installed
  (``MARGIN_NATIVE_GL=1`` keeps GL).
- glibc kept freed 8 MB strips in the heap; a fixed mmap threshold returns them.
- The GPU time of the strips is below the noise of the headless read-back: frames with
  and without the strips differ by -7.6 to +7.3 ms over all runs, around a 25-68 ms
  read-back. A frame draws at most 6 textured quads.

7.4 Baseline before the crate split (M0)
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

Key points:

- Recorded with the binary of commit 05a88a8 before milestone M0 changed anything: one
  crate, ``lto = "thin"``, 78,924,752 bytes.
- These are the numbers the M0 regression limits compare with (native-plan section 5.4).
- The window passes the 18 interaction checks and the 22 asking checks of section 9.

Method: as 7.1, on the course document at 1920 x 1080 CSS px, scale 2. Every run went
through ``systemd-run --user --scope --slice=build.slice`` with no display
(``WAYLAND_DISPLAY``, ``DISPLAY``, ``HYPRLAND_INSTANCE_SIGNATURE`` and
``DBUS_SESSION_BUS_ADDRESS`` unset), ``GPUI_HEADLESS=1``, scratch ``XDG_RUNTIME_DIR`` and
``MARGIN_*_DIR``, and ``MARGIN_PORT=0``. The slice's CPU quota of 600 % shows as "6
threads available". Load average 0.5; a test compositor of another project ran on the
machine. 25 December 2026.

Program output of ``python3 tests/tools/gates.py BASE`` over 3 runs of ``margin-native
bench COURSE`` and 5 runs of ``margin-native shots COURSE OUT``::

    warm first frame       132 / 123 / 129 / 128 / 126                  median 128.00 ms
    PSS, page loaded       139 / 139.6 / 140.1 / 140.3 / 139.2          median 139.60 MB
    scroll p99             4.45 / 5.36 / 6.58 / 7.36 / 4.67             median 5.36 ms
    PSS after scrolling    115.2 / 114.9 / 115.5 / 115.9 / 100.8        median 115.20 MB
    open to first screen   120.8 / 107.9 / 114.9                        median 114.90 ms
    strip paint median     9 / 8.2 / 8.9                                median 8.90 ms
    edit repaint           17.4 / 19.1 / 20.6                           median 19.10 ms

``shots ../test/fixtures/sample.html OUT --interact --edits tests/edits/sample.edits.json``:
``interaction: 0 failed``, 18 checks ``ok``. ``shots ../test/fixtures/sample.html OUT --w
1280 --h 900 --ask`` against a scratch ``margin serve`` with test/mock-claude.js:
``asking: 0 failed``, 22 checks ``ok``.

Note: scroll p99 is above the M0 limit of 6.5 ms in 2 of these 5 runs, and edit repaint
above the limit of 20 ms in 1 of 3. The limits are checked on the medians.

A crate-only rebuild with this profile took 212-218 s (native-plan section 3.1, observed
before M0; not measured again here).

7.5 Build times and gates after the crate split (M0)
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

Key points:

- Without LTO a one-line change in margin-reader is rebuilt and both binaries relinked in
  4.5 s, against 212-218 s for the one crate under thin LTO (47 times faster).
- The first cold build without LTO took 16 min 14 s at ``-j2``. Its largest rustc (Stylo)
  peaked at 1,748 MB. No rustc was killed.
- The gates of 7.4 hold after the split. margin-native is 0.7 % smaller than before.

7.5.1 Cold build
^^^^^^^^^^^^^^^^

The release directory was removed (``rm -rf native/target/release``: 2.99 to 5.60 GB free
on ``/``) and the commit with the new profile and the single crate (77b9a56) was built
alone inside build.slice (MemoryHigh 2.5 GiB, MemoryMax 3.5 GiB), with every rustc under
``tools/rss-wrap`` and the slice sampled every second by ``tools/memlog``::

    systemd-run --user --scope --slice=build.slice --unit=margin-m0-cold-j2 -- \
        env MARGIN_RSS_LOG=rss.tsv native/x build -j2 --timings
    native/tools/memlog <build.slice cgroup> margin-m0-cold-j2 memory.tsv

Results (program output of cargo, rss-wrap and memlog; the logs are
``native/logs/m0-cold-rustc.tsv`` and ``native/logs/m0-cold-memory.tsv``):

========================================  ===================================================
Wall time                                 975.2 s (cargo: ``Finished ... in 16m 14s``)
Crates compiled                           570 (731 units with build-script runs)
rustc processes                           689; sum of their times 1,897.9 s
Peak RSS per rustc                        median 155.4 MB; 93 over 250 MB, 14 over 500 MB,
                                          1 over 1,000 MB
build.slice ``memory.peak``               2,198 MB (638 MB of it held by other processes at
                                          the start); the build's own scope 2,145 MB
Killed by the slice (``oom_kill``)        none; no ``-j1`` rerun was needed
Exit status                               cargo 0; six rustc runs without a crate name
                                          (feature probes of build scripts) exited with 1,
                                          as probes do
``du -sb native/target``                  2,017,482,218 bytes; 3.55 GB free on ``/`` after
========================================  ===================================================

The largest rustc processes (rss-wrap; seconds are the process's wall time)::

    crate                 kind    peak RSS     time
    style (Stylo)         lib     1747.8 MB   177.8 s
    gpui                  lib      935.4 MB    98.8 s
    ash                   lib      870.2 MB    12.8 s
    margin_native         bin      806.7 MB    22.3 s    the single crate, before the split
    blitz_dom             lib      799.9 MB    99.8 s
    gpui_platform_linux   lib      751.1 MB    72.9 s
    read_fonts            lib      747.2 MB    47.5 s
    x11rb_protocol        lib      662.8 MB    35.3 s
    naga                  lib      618.0 MB    45.3 s
    wgpu_core             lib      559.0 MB    41.2 s

The build scope's memory, the largest sample in each 2 minutes (memlog)::

    minute     0     2     4     6     8    10    12    14    16
    MB       833   944   932  1048  2130  1397  1295  1265  1451

The split workspace then built on these dependencies in 20.6 s (all seven workspace crates,
from nothing).

7.5.2 Rebuilds
^^^^^^^^^^^^^^

Each step is one ``native/x build --timings`` of the whole workspace at ``-j3`` after
inserting one line (``std::hint::black_box(0u8);``) into a function of one crate, then
after taking it out again. Wall time is ``native/x``'s; the units and their times are
cargo's timing report. Program output, 25 December 2026::

    change              wall    units rebuilt (s)
    none                0.8 s   none
    margin-reader +1    4.5 s   reader 2.30, margin-native 0.82, margin-shots 1.38
    margin-reader -1    4.1 s   reader 2.22, margin-native 0.70, margin-shots 1.08
    margin-shell +1     4.2 s   shell 0.16, reader 0.46, margin-native 0.74, margin-shots 2.79
    margin-shell -1     4.1 s   shell 0.16, reader 0.44, margin-native 2.68, margin-shots 2.67
    margin-doc +1       7.7 s   doc 5.86, reader 0.50, margin-native 0.66, margin-shots 0.99
    margin-doc -1       7.8 s   doc 5.77, reader 0.48, margin-native 0.69, margin-shots 0.98
    margin-native +1    1.5 s   margin-native 0.65
    margin-native -1    1.4 s   margin-native 0.66

Link time: the margin-native unit after a change to its own ``main.rs`` (compile of a
54-line crate plus the link of the 78 MB binary with rust-lld) is 0.65 s, so the link
takes at most that.

The goal of native-plan 5.4 (a reader change in 90 s or less) is met by a factor of 20;
opt-level 2 for the UI crates was not tried.

7.5.3 Gates
^^^^^^^^^^^

The binaries were measured interleaved (run 1 of each, then run 2 of each, ...) as in 7.4,
with another project's nested compositor running (load average 1.4-1.7 at the start):

base
    The binary of 7.4: one crate, thin LTO, 78,924,752 bytes.
nolto
    One crate, the M0 profile (commit 77b9a56), 78,787,928 bytes.
new
    The split workspace: ``margin-shots``, 79,201,192 bytes (``margin-native``
    78,370,528 bytes).

Medians (``tests/tools/gates.py``, program output)::

                          base     nolto      new
    warm first frame    133.0     142.0     134.0  ms
    PSS, page loaded    133.0     132.7     134.0  MB
    scroll p99            5.41      5.35      5.57 ms
    PSS after scrolling 108.3     107.9     109.5  MB
    open to first screen 110.8    115.0     109.6  ms
    strip paint median    8.7       9.6       8.6  ms
    edit repaint         17.2      19.2      18.5  ms

``python3 tests/tools/gates.py BASE NEW`` against the baseline recorded in 7.4 (program
output)::

    warm first frame       128 / 134 / 139 / 134 / 129                  median 134.00 ms
    PSS, page loaded       133.8 / 133.7 / 134 / 134.2 / 134.4          median 134.00 MB
    scroll p99             5.86 / 5.57 / 6.42 / 4.51 / 4.56             median 5.57 ms
    PSS after scrolling    111.4 / 109.4 / 109.5 / 109.6 / 109.2        median 109.50 MB
    open to first screen   109.6 / 108.3 / 115.4                        median 109.60 ms
    strip paint median     8.6 / 8.3 / 9.2                              median 8.60 ms
    edit repaint           18.5 / 18.2 / 18.6                           median 18.50 ms
    limits (native-plan 5.4, acceptance 5):
      pass  warm first frame     134.00 <=   140.80  (base median + 10 %)
      pass  scroll p99             5.57 <=     6.50  (6.5 ms)
      pass  PSS, page loaded     134.00 <=   146.58  (base median + 5 %)
      pass  edit repaint          18.50 <=    20.00  (20 ms)

Every single run of ``new`` is inside the scroll and edit limits. The PSS of the same-time
``base`` runs (133.0 MB) is 6.6 MB lower than in 7.4: PSS depends on what else shares
the pages, so the A/B columns compare runs made together.

7.5.4 Checks
^^^^^^^^^^^^

- ``native/x test``: margin-proto 5, margin-client 1, margin-doc 28 unit tests and 9
  parity tests pass. ``nm -C`` finds 0 ``gpui::`` symbols in each of the four test
  binaries (and 3,522 in margin-native).
- ``native/x shots interact``: ``interaction: 0 failed``, 18 checks ``ok``, the same
  lines as the baseline binary. ``native/x shots ask``: ``asking: 0 failed``, 22 checks.
- ``native/x deps`` (``cargo tree -e normal -i gpui``): margin-native, margin-reader,
  margin-shell, margin-shots.
- gpui is built once: under ``--workspace`` and under ``--workspace --bin margin-native``
  cargo reports the same artifact, ``build/gpui/c2b3362d29f75d6f``, fresh in both.
- Cargo.lock holds 793 external packages before and after the split; only the six
  workspace packages were added.
- ``blocks``, ``edits`` and ``png`` of margin-native print the same bytes as the baseline
  binary on test/fixtures/sample.html (and ``blocks`` on lesson.md); the PNG is identical.

8. What fails and what is missing
---------------------------------

- First paint fails the gate cold: gpui's font scan costs 0.4-0.5 s with a cold page
  cache (7.2, 7.3).
- Edit repaint scales with the page: 84.6 ms on a page of 15,000 paragraphs, over the
  50 ms gate (layout 40.6 ms of it, Blitz's).
- Fast scrolling at 4000 CSS px/s shows blank rows in 5 of 240 frames; reading speed shows
  none.
- Measured in gpui's headless renderer, not on the live desktop: Wayland presentation,
  vsync and the compositor are not in these numbers. The real X11 window was run on a
  private Xvfb display only: Vulkan cannot present without DRI3 there, so the window opens
  only with ``MARGIN_NATIVE_GL=1`` (llvmpipe; PSS 180.8 MB, measured), and without it
  margin-native now prints why and quits instead of staying without a window.
- Colour emoji draw in one colour and flags as boxes: vello_cpu paints no COLR or bitmap
  glyphs. The text and ids are right (edge.html).
- The page's own scripts do not run (as in the web view's sandbox); ``#labelCells`` is
  done natively. Scenes (``tag: scene``) show a placeholder.
- PDF: pages are whole images (up to 20 MB each at scale 2), no text layer, no find, no
  selection, no block ids.
- Asking: the ask bar is one line of text with no cursor movement, selection or input
  method (IME); voice is not there. Workspace ops (open, propose, hint, step), code links
  and confirmations need the web reader; scenes show a placeholder. Edits stored while
  the window was open in another view arrive only when the event stream reconnects.
- Blitz gaps seen on the course document: no borders on inline boxes (worked around for
  glosses), ``position: sticky`` laid out as relative.
- If the layout engine panics (a bug in margin-native or Blitz), the window shows "could
  not show this document" with the panic message instead of an empty page; the page is
  not recovered.
- The window's own text has one weight. gpui's Linux text system draws a variable font at
  its default instance (it sets no ``wght`` coordinate), and IBM Plex Sans is bundled as a
  variable font, so ``type.strong`` and ``type.cap`` (600) draw at 400; the outline tells
  its levels apart by colour and indent. A static semibold face would fix it; under the
  OFL's reserved name it would have to be renamed (Margin Sans, as design/fonts.py does).
- Claude's boxes do not hang their rule into the left margin: web/doc.js sets
  ``data-mg-hang`` from the page's measured margin (``measureHang()``), margin-native does
  not, so the text of a note starts 18 px right of the author's text.

Note: if gpui's image path stays the limit, Xilem/Masonry (also Parley and Vello, with a
renderer that can share the wgpu device) is the fallback toolkit.

9. Tests
--------

::

    native/x test                             # 34 unit tests, 9 parity tests; no gpui in any
    node native/tests/tools/mg-style.mjs --check   # mg_style.css is web/doc.js STYLE

    # block id parity: web ids from the web reader in a headless browser
    MARGIN_BIN=path/to/margin MARGIN_E2E_DISK=1 flock browser.lock \
        node native/tests/parity/web-ids.mjs OUTDIR test/fixtures/sample.html ...
    python3 native/tests/parity/compare.py OUTDIR test/fixtures/sample.html ...

    # the window used as a person would, offscreen
    native/x shots interact
    # which runs, with no display and scratch Margin directories:
    #   margin-shots ../test/fixtures/sample.html OUT --interact --edits tests/edits/sample.edits.json

``native/x shots interact`` output (program output, margin-shots after the crate split)::

    ok   j j marks the second passage
    ok   k marks the first passage again
    ok   space scrolls a window down (to 972 px)
    ok   b scrolls back up (to 0 px)
    ok   the wheel scrolls 300 px (to 300 px)
    ok   g opens the outline (11 headings)
    ok   the outline is 280 px wide: its longest entry asks 178 px, the limits are 280-768 px
    ok   the page beside the outline is under the scrim: 0 of 1660032 pixels differ from it by more than 12 of 255 (largest difference 5)
    ok   a click beside the outline closes it; the page stays (scroll 0 px, mark Some(0))
    ok   j j Enter in the outline goes to the third heading (scroll 1038 px)
    ok   opened at 60 % of the page, the outline selects heading 6 of 11 and shows it
    ok   End selects the last heading and scrolls the list to it (11 of 11)
    ok   ctrl-f finds "layer" (query, count, index: layer 9 1)
    ok   the match is highlighted on screen (selection-coloured pixels on its line: 3469; line at Some(1222.0) px, scroll 738 px)
    ok   enter then shift-enter comes back to the same match (index 1)
    ok   h hides Claude's edits (accent pixels 4882 -> 0)
    ok   h shows them again (accent pixels 4882)
    ok   drag and ctrl-c copy the text: "This document describes the forward pass, the loss a"
    interaction: 0 failed

The course document (88 headings, a contents column of its own at 1920 px), run at 1280 x
720 and 1920 x 1080 in both schemes, passes the same checks with an outline 390 px wide
(what its longest entry asks) and the largest difference under the scrim 6 of 255 (light) and 4 (dark).

The find count is 9: 7 visible blocks and Claude's rewrite (2) hold "layer"; the
original of the rewritten block holds one more and is ``display: none`` while the rewrite
shows, so find skips it.

``MARGIN_NATIVE_TEST_PANIC=1`` makes the document thread panic at open; margin-shots then
saves ``{tag}-error.png`` (the message box) and fails.

Asking, end to end: ``margin-shots --ask`` (``native/x shots ask``) starts a Margin server of its own (one with the ask,
stop and edits API of section 5.2) with test/mock-claude.js as Claude, and types questions
as a person would. It refuses to run unless every Margin directory and the port are named, so that
the user's server, store and settings are never used::

    S=$(mktemp -d)
    MARGIN_PORT=0 MARGIN_STATE_DIR=$S/state MARGIN_DATA_DIR=$S/data \
    MARGIN_CONFIG_DIR=$S/config MARGIN_CACHE_DIR=$S/cache \
    MARGIN_BIN=path/to/margin MARGIN_CLAUDE_CMD="node test/mock-claude.js" \
    GPUI_HEADLESS=1 target/release/margin-shots ../test/fixtures/sample.html $S/out \
        --w 1280 --h 900 --ask

``native/x shots ask`` output (light; program output, margin-shots after the crate split)::

    ok   the window opens the document in Margin (0 ms; )
    ok   / opens the ask bar
    ok   Enter asks; the note streams in after the marked passage ba2623h (332 ms: committed e833576d36a note ba2623h)
    ok   the window shows one edit more (0 -> 1)
    ok   Margin stores the note (1 edits stored)
    ok   a slow answer streams into the page, piece by piece
    ok   Esc stops it (23 ms; the bar says "stopped")
    ok   two answers are over (2)
    ok   the part written before Stop is kept as a note
    ok   x removes the newest edit at the mark (removed e9f591010a7; 2 -> 1 shown)
    ok   Margin marks it removed
    ok   u brings it back, in its place
    ok   Margin has it again
    ok   a rewrite replaces the passage
    ok   v shows the two versions, the rewrite showing (Some(1))
    ok   Left Enter brings the author's text back (the rewrite is kept, undone)
    ok   Esc closes the versions
    ok   a drawing is added
    ok   the drawing's arrow is in Claude's colour (6498 px of it on screen)
    ok   Margin stores the drawing as written
    ok   a reply without tags becomes a note
    ok   the server stops; the window starts another and opens the document again (1037 ms), 5 -> 5 edits shown
    PSS of the window after asking: 84.4 MB (+ SwapPss 0.0 MB)
    asking: 0 failed

With ``--dark`` on test/fixtures/dark.html, a dark page, all 22 checks pass (PSS 77.7 MB
after asking). On the dark page the drawing's accent is the dark one: 6423 pixels of
rgb(195, 165, 249) and none of rgb(115, 58, 185) in the shot (counted in the PNG with
Pillow).

The last check stops the server (SIGTERM). The window's event stream ends, the client
looks again, finds no server, starts one, opens the document there and resynchronises its
edits. A finished edit whose POST failed because the server was gone is kept and sent to
the new server before the edits are compared, so none is lost.

The server is ready before the window's first screen, so the document is open in Margin
at the first check ("0 ms"). Margin stores a drawing as Claude wrote it, as the web
reader does; the stand-in's drawing carries a <script> and an ``onload`` handler, which
are removed where it is shown (``sanitize.rs``).

Shots of the course document (light and dark, top and five figures) are written to
native/shots/ (not tracked) and were compared by eye with the browser's shots of the same
places: layout, fonts and figure colours agree; the web view's sticky contents column is
the visible difference.
