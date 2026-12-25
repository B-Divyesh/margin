margin-native
=============

:Date: 25 December 2026
:Source files: native/src/*.rs, native/tests/parity.rs, native/tests/parity/*,
               native/tests/parity/fixtures/*.html, native/tests/edits/*.edits.json
:Status: prototype. Reads HTML, Markdown, text and PDF; shows Claude's edits read-only.

This document describes margin-native, a reader window for Margin documents that needs no
browser, and the measurements that decide whether it can replace the browser view.

.. contents::

1. Overview
-----------

margin-native opens one file in a window. Blitz (Stylo, Taffy, Parley) lays out and paints
the page on a document thread; vello_cpu rasterises it into strips; gpui shows the strips
with ``paint_image`` and draws everything else itself (passage mark, outline, find bar).

Note: gpui 0.3 cannot host a foreign wgpu surface on Linux, so the page reaches the GPU as
CPU-painted images. This is the main cost of the design (section 7.3).

::

    process start ──┬── document thread (worker.rs)            ── gpui main thread (ui.rs)
                    │   read, split at h2 (source.rs)           start gpui, Vulkan device
                    │   SVG colours, fonts, parse (engine.rs)   open window
                    │   lay out the first part                  │
                    │   paint visible strips ──── Tile ───────► unpack strips in view
                    │   insert the next part, ...               paint_image per strip
                    │   paint prefetch strips ─── Tile ───────► keep packed
                    ▼                                           ▼
               blocks: ids, edits (blocks.rs, edits.rs)     keys, wheel, mouse, clipboard

2. Build and run
----------------

::

    cd native
    cargo build --release                  # 8.5 min cold on 3 jobs, 3.5-4 min for the crate alone
    target/release/margin-native FILE      # .html .htm .md .markdown .txt .pdf
    target/release/margin-native FILE --edits path/to/edits.json --dark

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
``--w``, ``--h``, ``--scale``
    Size of the offscreen window of the ``bench``, ``png`` and ``shots`` commands.

Environment:

``MARGIN_NATIVE_GL=1``
    Let wgpu try OpenGL as well as Vulkan (section 7.3). Needed on an X server without
    DRI3, where Vulkan cannot present.
``XDG_STATE_HOME``
    The window keeps its last size in ``$XDG_STATE_HOME/margin-native/window.json``
    (default ``~/.local/state/margin-native``).

Commands for measurement and tests (no window on the desktop):

``blocks FILE``
    Every block as a JSON line ``{id, tag, text}``.
``edits FILE --edits E.json``
    Every placed edit as ``{id, placed, shown}``, every gloss as ``{gloss, opens, closes}``
    (a click is simulated), every rewritten block as ``{block, shown}``: what the reader
    sees, from the computed style.
``png FILE OUT [--y N]``
    One viewport painted by the engine alone.
``bench FILE``
    The gates measured on the document thread (section 7).
``shots FILE OUTDIR [--interact] [--pre-dark|--pre-light] [--pre-w W]``
    The real Reader view in a gpui window drawn by gpui's headless Vulkan renderer:
    PNGs, frame timing, memory, and with ``--interact`` the key, wheel, mouse and clipboard
    checks of section 9. ``--pre-*`` start the document thread with another scheme or width
    than the window has, as a start with a wrong guess does (section 3.4).

Warning: ``shots`` and ``bench`` must run with ``GPUI_HEADLESS=1`` and without
``WAYLAND_DISPLAY``/``DISPLAY`` when a desktop is running; they never open a window.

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

``source::split`` cuts the HTML at direct children of main/article/body once 24 KB have
passed, keeping tags balanced. The first part is parsed and laid out; each further part is
appended with ``reparent_children`` between paints.

A page the source cut cannot split (implied end tags, as in the Lua manual; a raw tag in
Markdown, as in Margin's README) is parsed whole by html5ever, so the tree is the one a
browser builds, and cut in the DOM instead (``engine::detach_parts``): the children of the
content element after the first ~24 KB are detached and appended again one run per step.

::

    page                   cut       parts after the first  first screen painted  whole page laid out
    course document        source    13                     110.5 ms              340.1 ms
    Lua 5.4 manual         DOM       20                     143.3 ms              394.3 ms
    Margin README.md       DOM       12                     109.8 ms              244.3 ms

(program output of ``margin-native bench FILE``; first screen counted from the start of the
document thread.)

3.3 Fidelity fixes
~~~~~~~~~~~~~~~~~~

SVG colours
    usvg does not resolve ``var()`` or ``color-mix()`` in presentation attributes; 9 of 35
    figures drew black. ``svgfix.rs`` collects every value, resolves them with Stylo in a
    small probe document with the page's head, and rewrites the attributes before parsing.
    The original stays in ``data-mg-<attr>`` so a change of colour scheme resolves again.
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
    scrolls away. Key ``g`` opens an outline drawn by gpui instead.
Canvas and palette
    The canvas is dark only when the system is dark and the page's ``color-scheme`` allows
    it. Claude's palette follows the painted ground, as ``measureTone()`` in web/doc.js.
Gloss
    Blitz draws no border on an inline box; a gloss is underlined with
    ``text-decoration`` instead of ``border-bottom``.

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

4. Block ids
------------

``blocks.rs`` ports ``tagBlocks()`` of web/doc.js: the same root, skip, atomic and textual
selectors, ``'b' + FNV-1a-32`` over the UTF-16 code units of ``tag|norm(text)`` (first 240
units), base 36, ``-n`` for repeats. Atomic blocks read ``innerText``, emulated on the Blitz
tree: computed ``display`` and ``visibility``, ``text-transform``, line breaks around block
boxes and SVG ``<text>`` (Chrome lays it out as a block), tabs between table cells, and
``textContent`` for a block with a ``display: none`` ancestor (closed <details>).

``innerText`` details taken from Chrome with tests/parity/fixtures/edge.html: <textarea>
and <noscript> are left out; a <select> reads as its options, one per line;
``capitalize`` upper-cases after any character that is not a letter, digit, apostrophe
(' or ’) or a combining mark ("Don't Stop-Me Now", "3d-Print E-Mail").

Parity, web reader against margin-native (program output, section 9 commands)::

    sample: web 52 blocks, native 52, same id in the same place 52 (100.0 %)
    dark: web 9 blocks, native 9, same id in the same place 9 (100.0 %)
    nocolor: web 9 blocks, native 9, same id in the same place 9 (100.0 %)
    stack: web 4 blocks, native 4, same id in the same place 4 (100.0 %)
    lesson: web 12 blocks, native 12, same id in the same place 12 (100.0 %)
    prd: web 11 blocks, native 11, same id in the same place 11 (100.0 %)
    edge: 32/32 ids equal in order (native 32 blocks)
    fragment: 13/13 ids equal in order (native 13 blocks)
    course: 619/619 ids equal in order (native 619 blocks)
    course part 2: 197/197 ids equal in order (native 197 blocks)
    Lua 5.4 manual: 2166/2166 ids equal in order (native 2166 blocks)
    Margin README.md: 652/652 ids equal in order (native 652 blocks)

edge.html holds the cases a review found (emoji in a list item, ``text-transform``,
form fields, <noscript>, repeated text); fragment.html is a page without <body> whose
text starts with a non-ASCII letter right after ``<``, with implied end tags.

Note: the two course documents are private; their web ids are not in the repository. The
fixture ids are in tests/parity/web/ and checked by ``cargo test``.

5. Claude's edits
-----------------

``edits.rs`` reads edits.json, leaves out removed edits, orders by time and places each
edit as web/doc.js does: on its block, else after ``prev``, before ``next``, at the end of
its section, else at the end. An edit whose block is in a part not yet loaded waits for it.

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
style, image, foreignObject, a, use, script, animate, set, ``style`` and ``href``. Key ``h``
hides all edits and shows the replaced originals; ``h`` again restores them.

Rewrite versions
    Several rewrites of one block are versions; ``edits::refresh`` picks the one to show as
    ``refreshFilter()`` in web/doc.js does. A version's rank is ``max(t, pick)``; the highest
    rank wins, the later one on a tie. When the block's latest ``undone`` is above the
    winner's rank, the author's text shows and no version does. The reader picks and undoes
    in the web view; margin-native reads ``pick`` and ``undone`` from edits.json.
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

6. Keys
-------

=====================  ==============================================================
j / k                  mark the next / previous passage (a bar in the left gutter)
Space, PageDown        one window down; Shift+Space, b, PageUp one window up
Up / Down, Home / End  a line; top and end
g                      outline; j / k / Enter, or a click, to go to a heading
Ctrl+F                 find; Enter next, Shift+Enter previous, Escape closes. The match is
                       selected (selection colour) and scrolled to; text that is hidden
                       (``display: none``, ``visibility: hidden``) is not searched
mouse drag, Ctrl+C     select text and copy it
click on a gloss       show or hide its meaning
h                      hide or show Claude's edits
Ctrl+Q, Ctrl+W         quit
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
Open to first paint    300 ms    pass: 134-224 ms (5 of 5 runs); 129-144 ms with a wrong
                                 guess of scheme or width. A cold font cache costs about
                                 0.5 s more (7.3).
Scroll frame p90       16.7 ms   pass: 0.20-0.26 ms to build a frame; p99 at most 5.7 ms,
                                 max 6.8 ms; no missing strips.
Edit repaint           50 ms     pass: 17.2 ms (DOM 0.15, layout 3.3, 6 strips 13.8).
Idle CPU               1 %       pass: 0.00 % on the document thread; no timers or frames
                                 are requested when nothing changes.
=====================  ========  ==========================================================

Other documents, window, one run each (program output)::

    Lua 5.4 manual (DOM cut):  first frame 160 ms, PSS 139.2 MB, scroll p99 2.47 ms, 0 strips missing
    course part 2:             first frame 202 ms, PSS 107.0 MB, scroll p99 2.83 ms, 0 strips missing
    WavPack 5 format (PDF):    first frame 89 ms, PSS 106.7 MB, scroll p99 12.89 ms, 0 strips missing

7.3 Where the time and memory go
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

- First paint: the document thread has the first screen painted 110-145 ms after start.
  The window waits for gpui: its text system scans the 972 system fonts (758 MB) when it
  starts, 21-27 ms with a warm page cache, 111 ms in one run above and about 496 ms cold
  (measured after a build had evicted the cache). gpui_platform builds its own text
  system; skipping the scan needs a Platform wrapper (83 methods) and is not done.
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

8. What fails and what is missing
---------------------------------

- First paint depends on gpui's font scan: about 0.5 s more with a cold page cache.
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
- No ask bar: margin-native does not talk to Margin's server yet; edits are read from a
  file or from Margin's store, read-only, and are read once at open.
- Blitz gaps seen on the course document: no borders on inline boxes (worked around for
  glosses), ``position: sticky`` laid out as relative.
- If the layout engine panics (a bug in margin-native or Blitz), the window shows "could
  not show this document" with the panic message instead of an empty page; the page is
  not recovered.

Note: if gpui's image path stays the limit, Xilem/Masonry (also Parley and Vello, with a
renderer that can share the wgpu device) is the fallback toolkit.

9. Tests
--------

::

    cargo test --release                      # 17 unit tests, 5 integration tests

    # block id parity: web ids from the web reader in a headless browser
    MARGIN_BIN=path/to/margin MARGIN_E2E_DISK=1 flock browser.lock \
        node native/tests/parity/web-ids.mjs OUTDIR test/fixtures/sample.html ...
    python3 native/tests/parity/compare.py OUTDIR test/fixtures/sample.html ...

    # the window used as a person would, offscreen
    GPUI_HEADLESS=1 target/release/margin-native shots ../test/fixtures/sample.html shots/sample \
        --interact --edits tests/edits/sample.edits.json

``--interact`` output (program output)::

    ok   j j marks the second passage
    ok   k marks the first passage again
    ok   space scrolls a window down (to 972 px)
    ok   b scrolls back up (to 0 px)
    ok   the wheel scrolls 300 px (to 300 px)
    ok   g opens the outline (11 headings)
    ok   j j Enter in the outline goes to the third heading (scroll 961 px)
    ok   ctrl-f finds "layer" (query, count, index: layer 9 1)
    ok   the match is highlighted on screen (selection-coloured pixels on its line: 3529; line at Some(1142.5) px, scroll 661 px)
    ok   enter then shift-enter comes back to the same match (index 1)
    ok   h hides Claude's edits (accent pixels 5077 -> 0)
    ok   h shows them again (accent pixels 5077)
    ok   drag and ctrl-c copy the text: "This document describes the forward pass, the loss a"
    interaction: 0 failed

The find count is 9: 7 visible blocks and Claude's rewrite (2) hold "layer"; the
original of the rewritten block holds one more and is ``display: none`` while the rewrite
shows, so find skips it.

``MARGIN_NATIVE_TEST_PANIC=1`` makes the document thread panic at open; ``shots`` then
saves ``{tag}-error.png`` (the message box) and fails.

Shots of the course document (light and dark, top and five figures) are written to
native/shots/ (not tracked) and were compared by eye with the browser's shots of the same
places: layout, fonts and figure colours agree; the web view's sticky contents column is
the visible difference.
