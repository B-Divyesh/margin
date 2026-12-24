margin-native
=============

:Date: 24 December 2026
:Source files: native/src/*.rs, native/tests/parity.rs, native/tests/parity/*,
               native/tests/edits/sample.edits.json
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
    cargo build --release                  # 8.5 min cold on 3 jobs; own Cargo.lock
    target/release/margin-native FILE      # .html .htm .md .markdown .txt .pdf
    target/release/margin-native FILE --edits path/to/edits.json --dark

Options:

``--edits FILE``
    Claude's edits (Margin's edits.json format, src/store.rs) to show read-only.
``--dark``, ``--light``
    Fix the colour scheme. Without them the window follows the system.
``--w``, ``--h``, ``--scale``
    Size of the offscreen window of the ``bench``, ``png`` and ``shots`` commands.

Commands for measurement and tests (no window on the desktop):

``blocks FILE``
    Every block as a JSON line ``{id, tag, text}``.
``png FILE OUT [--y N]``
    One viewport painted by the engine alone.
``bench FILE``
    The gates measured on the document thread (section 7).
``shots FILE OUTDIR [--interact]``
    The real Reader view in a gpui window drawn by gpui's headless Vulkan renderer:
    PNGs, frame timing, memory, and with ``--interact`` the key, wheel, mouse and clipboard
    checks of section 9.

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
- A strip is sent and kept run-length coded (``tiles::pack``); the window unpacks the strips
  in view and drops the unpacked copy, and with it gpui's texture, once a strip leaves.
- The document thread paints, in order: visible strips, the next part of the page, strips
  0.6 window below and 0.25 window above. It drops strips outside [-0.4, +1.9] windows.

3.2 Chunked open
~~~~~~~~~~~~~~~~

``source::split`` cuts the HTML at direct children of main/article/body once 24 KB have
passed, keeping tags balanced (it gives up on implied end tags). The first part is parsed
and laid out; each further part is appended with ``reparent_children`` between paints.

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

4. Block ids
------------

``blocks.rs`` ports ``tagBlocks()`` of web/doc.js: the same root, skip, atomic and textual
selectors, ``'b' + FNV-1a-32`` over the UTF-16 code units of ``tag|norm(text)`` (first 240
units), base 36, ``-n`` for repeats. Atomic blocks read ``innerText``, emulated on the Blitz
tree: computed ``display`` and ``visibility``, ``text-transform``, line breaks around block
boxes and SVG ``<text>`` (Chrome lays it out as a block), tabs between table cells, and
``textContent`` for a block with a ``display: none`` ancestor (closed <details>).

Parity, web reader against margin-native (program output, section 9 commands)::

    sample: web 52 blocks, native 52, same id in the same place 52 (100.0 %)
    dark: web 9 blocks, native 9, same id in the same place 9 (100.0 %)
    nocolor: web 9 blocks, native 9, same id in the same place 9 (100.0 %)
    stack: web 4 blocks, native 4, same id in the same place 4 (100.0 %)
    lesson: web 12 blocks, native 12, same id in the same place 12 (100.0 %)
    prd: web 11 blocks, native 11, same id in the same place 11 (100.0 %)
    course: web 619 blocks, native 619, same id in the same place 619 (100.0 %)

Note: the course document is private; its web ids are not in the repository. The fixture
ids are in tests/parity/web/ and checked by ``cargo test``.

5. Claude's edits
-----------------

``edits.rs`` reads edits.json, leaves out removed edits, orders by time and places each
edit as web/doc.js does: on its block, else after ``prev``, before ``next``, at the end of
its section, else at the end. An edit whose block is in a part not yet loaded waits for it.

=========  ============================================================================
note, ask  ``aside.mg.mg-note`` with byline and sanitised body
rewrite    a shallow copy of the block (``div`` for a table) after it; the block hidden
gloss      the phrase wrapped in ``span.mg-gloss``, the meaning in ``span.mg-def``
draw       ``figure.mg.mg-draw`` with the sanitised SVG; its colours resolved as in 3.3
run        ``div.mg.mg-run`` with the output as code
scene      a placeholder: scenes play in the web view only
=========  ============================================================================

``sanitize.rs`` parses a fragment in an inert document and keeps only DOMPurify's
``NOTE_TAGS`` with ``colspan``/``rowspan`` for notes, and an SVG allow-list without
style, image, foreignObject, a, use, script, animate, set, ``style`` and ``href``. Key ``h``
hides all edits and shows the replaced originals; ``h`` again restores them.

6. Keys
-------

=====================  ==============================================================
j / k                  mark the next / previous passage (a bar in the left gutter)
Space, PageDown        one window down; Shift+Space, b, PageUp one window up
Up / Down, Home / End  a line; top and end
g                      outline; j / k / Enter, or a click, to go to a heading
Ctrl+F                 find; Enter next, Shift+Enter previous, Escape closes
mouse drag, Ctrl+C     select text and copy it
h                      hide or show Claude's edits
Ctrl+Q, Ctrl+W         quit
=====================  ==============================================================

7. Measured gates
-----------------

7.1 Method
~~~~~~~~~~

All numbers are for the course document (513 KB HTML, 21 inline SVG figures, 619 blocks,
67,000 CSS px tall) at 1920 x 1080 CSS px, scale 2 (3840 x 2160 px), on an Intel laptop
(8 threads, 7.5 GB RAM, Vulkan through Mesa ANV). The machine ran other builds at the same
time (load average 3.8 to 7); runs are repeated and every run is listed.

PSS
    Sum of ``Pss`` in /proc/self/smaps_rollup (README 12.2 method), printed with
    ``SwapPss`` so that swapping cannot hide memory. GPU driver memory (DRM fdinfo) is not
    in PSS and is listed separately.
First paint
    From process start to the first frame in which every strip under the window is drawn.
Scroll frame
    Time gpui takes to build a frame (``window.draw``) while the page moves 20 CSS px per
    frame at 60 Hz, and the number of frames with a strip missing.

7.2 Results
~~~~~~~~~~~

Window (``GPUI_HEADLESS=1 margin-native shots COURSE OUT``), program output, 5 runs::

    first frame with the whole first screen: 505 / 183 / 191 / 175 / 138 ms after the process started
    PSS with the page loaded and the first screen drawn: 146.2 / 146.2 / 145.9 / 145.3 / 146.1 MB (+ SwapPss 0.0 MB)
    scroll, 240 frames at 1200 CSS px/s: scene build p90 0.18 / 0.21 / 0.20 / 0.17 / 0.20 ms,
        max 8.97 / 9.17 / 22.05 / 7.08 / 8.03 ms; frames with a strip missing: 0 in every run
    PSS after scrolling: 145.8 / 145.7 / 145.6 MB (+ SwapPss 0.0 MB)
    PSS after the --interact checks (outline, find, selection open once): 154.7 / 158.6 MB
    GPU driver memory (DRM fdinfo, not in PSS): 168.5 MB

Document thread (``margin-native bench COURSE``), program output::

    open to first screen painted:     114.7 ms   (gate <= 300 ms)
    open to whole page laid out:      420.1 ms   (13 parts after the first, median 23.0 ms, max 32.4 ms)
    strip paint (3840x512 px):      median 10.5 ms, p90 11.4 ms, n=7
    memory after open (PSS):       71.0 MB (+ SwapPss 0.0 MB)
    idle CPU over 5 s:                 0.00 %    (gate < 1 %)
    reading scroll, 1200 CSS px/s: 0/240 frames with a strip not yet painted (blank rows)
    fast scroll, 4000 CSS px/s: 4/240 frames with a strip not yet painted (blank rows)
    edit (note after a paragraph): inserted=true, DOM 0.24 ms, layout 5.1 ms, repaint of 6 strips 19.8 ms, total   25.2 ms   (gate <= 50 ms)

=====================  ========  ==========================================================
Gate                   Limit     Result
=====================  ========  ==========================================================
PSS                    150 MB    pass while reading: 145-146 MB loaded and scrolled.
                                 Fails after the outline and find were used: 155-159 MB.
Open to first paint    300 ms    pass in 4 of 5 runs (138-191 ms); 505 ms in one run.
Scroll frame p90       16.7 ms   pass: 0.17-0.21 ms to build a frame, no missing strips.
Edit repaint           50 ms     pass: 25.2 ms (DOM 0.2, layout 5.1, 6 strips 19.8).
Idle CPU               1 %       pass: 0.00 % on the document thread; no timers or frames
                                 are requested when nothing changes.
=====================  ========  ==========================================================

7.3 Where the time and memory go
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

- First paint: the document thread has the first screen painted 115-145 ms after start.
  The window waits for gpui: its text system scans the system fonts (20-30 ms warm,
  260-560 ms in runs on the loaded machine) and the Vulkan device takes 36-118 ms.
  Both run in parallel with the layout.
- PSS while reading, about 146 MB: binary 33 MB, page (DOM, styles, layout, SVG trees)
  about 40 MB, rasteriser 11 MB while painting, strips 15 MB, gpui, wgpu and the Vulkan
  driver the rest.
- Probing GL as well as Vulkan loaded Mesa's GL driver and LLVM (26 MB of PSS, measured);
  ``main.rs`` points the EGL vendor list at nothing when a Vulkan driver is installed
  (``MARGIN_NATIVE_GL=1`` keeps GL).
- glibc kept freed 8 MB strips in the heap; a fixed mmap threshold returns them.
- The GPU time of the strips is below the noise of the headless read-back: frames with
  and without the strips differ by -7.6 to +7.3 ms over all runs, around a 26-46 ms
  read-back. A frame draws at most 6 textured quads.

8. What fails and what is missing
---------------------------------

- PSS exceeds 150 MB (155-159 MB) once the outline, find bar and selection have been used.
  Not yet broken down; gpui's text system (glyphs and layouts of the 88 outline rows) is
  the likely holder.
- First paint passes only when gpui's font scan is warm (section 7.3).
- Fast scrolling at 4000 CSS px/s shows blank rows in 4 of 240 frames; reading speed shows
  none.
- Measured in gpui's headless renderer, not on the live desktop: Wayland presentation,
  vsync and the compositor are not in these numbers.
- The page's own scripts do not run (as in the web view's sandbox); ``#labelCells`` is
  done natively. Scenes (``tag: scene``) show a placeholder.
- PDF: pages are whole images (up to 20 MB each at scale 2), no text layer, no find, no
  selection, no block ids.
- No ask bar: margin-native does not talk to Margin's server yet; edits are read from a
  file and are read-only.
- Blitz gaps seen on the course document: no borders on inline boxes (worked around for
  glosses), ``position: sticky`` laid out as relative.

Note: if gpui's image path stays the limit, Xilem/Masonry (also Parley and Vello, with a
renderer that can share the wgpu device) is the fallback toolkit.

9. Tests
--------

::

    cargo test --release                      # 13 unit tests, 2 integration tests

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
    ok   ctrl-f finds "layer" (query, count, index: layer 10 1)
    ok   h hides Claude's edits (accent pixels 5077 -> 0)
    ok   h shows them again (accent pixels 5077)
    ok   drag and ctrl-c copy the text: "This document describes the forward pass, the loss a"

Shots of the course document (light and dark, top and five figures) are written to
native/shots/ (not tracked) and were compared by eye with the browser's shots of the same
places: layout, fonts and figure colours agree; the web view's sticky contents column is
the visible difference.
