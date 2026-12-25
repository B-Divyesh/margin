# Companion overlay: visual specification

| | |
|---|---|
| Date | 2026-12-24 |
| Source files | design/tokens.json, design/companion.py, design/companion/*.svg, web/draw.js (the pointer inside Margin), web/lib/scene.js (its flight) |

This document describes how the companion overlay looks: the pointer, the caption card,
the drawn strokes, the confirm pill and the listening indicator. The overlay is drawn over
other applications, so every element must stay readable on any picture. It uses the tokens
in design/tokens.json and the faces Margin bundles. Its pointer and caption match the ones
Margin already draws inside a document (web/draw.js), so the two read as one product.

Contents:

- [1. Basics](#1-basics)
- [2. Measures](#2-measures)
- [3. Pointer](#3-pointer)
- [4. Caption card](#4-caption-card)
- [5. Drawn strokes](#5-drawn-strokes)
- [6. Confirm pill](#6-confirm-pill)
- [7. Listening indicator](#7-listening-indicator)
- [8. Motion](#8-motion)
- [9. Placement and layering](#9-placement-and-layering)
- [10. Reference](#10-reference)


## 1. Basics

> **Key points**
>
> - Colours, sizes and type come from design/tokens.json. Nothing is picked by eye.
> - The colour scheme follows the system scheme, not the window underneath.
> - Every mark has a halo in the ground colour, so it reads on any background.

Terms:

- **overlay**: A transparent, click-through layer-shell surface above every window. It takes input only where a card or a pill sits.

- **hotspot**: The pixel the pointer points at: the tip of the arrow.

- **ground colour**: `canvas` of the current scheme: #fdfdfb light, #111113 dark.

- **accent**: `accent`: #733ab9 light, #c3a5f9 dark. Claude's marks use it, and nothing else does.

Faces: Margin Sans (IBM Plex Sans) for words, Margin Mono (JetBrains Mono) for keys and
counts. The overlay does not use the serif.


## 2. Measures

> **Key points**
>
> - The overlay has only the measures below. They are printed by design/companion.py.
> - Heights reuse the control sizes of the app: 28 (`md`) and 36 (`box`).
> - Gaps are on the 4 px scale.

Program output (`python design/companion.py`, logical pixels):

```
measure            px   from
pointer            24
pointer-halo       1.5
ring               [14, 20]
gap                16    space 4
edge               8     space 2
card-w             280
card-pad           [8, 12] space 2, space 3
rule               2     line rule
stroke             3
stroke-halo        2
arrow-head         12
pill               36    size box
listen             28    size md
bar-w              3
bar-gap            2
bar-max            16    size icon
```

At a scale factor of 2 every measure doubles in device pixels. The 1.5 px pointer halo then
becomes 3 device pixels.


## 3. Pointer

> **Key points**
>
> - One arrow in the accent with a 1.5 px outline in the ground colour.
> - Three states: rest, arrive (two rings), point at (an outline round the target).
> - The hotspot is the tip. It sits on the target, never beside it.

![Pointer states. Left half light scheme, right half dark scheme.](companion/pointer.svg)

*Figure: Pointer states. Left half light scheme, right half dark scheme.*

The path is the one in web/draw.js: `M2 2l7 17 2.6-6.4L18 10z` in a 22-unit box, drawn at
24 px, so one unit is 24 / 22 = 1.09 px. The hotspot is the point (2, 2), 2.2 px in from the
box's corner.

- **rest**: The arrow alone. It fades out after 4 s without a new step.

- **arrive**: Two rings round the hotspot, radius 14 and 20, accent at 55 % and 22 % opacity, 2 px wide. They grow from radius 6 and fade out in `--dur-slow` (240 ms), once per arrival.

- **point at**: A 2 px accent outline 4 px outside the target's box, radius `lg` (8). It is the `#mg-spot` of web/draw.js on the desktop.

**Note:** The shadow is `0 2px 3px` of black at 30 % (light) or 60 % (dark). It separates the
arrow from a picture of the same hue.


## 4. Caption card

> **Key points**
>
> - The card is the note Claude writes in a document: raised ground and a 2 px accent rule.
> - It sits 16 px right of and below the hotspot, and flips at screen edges.
> - The key row says what the keys do now: Enter next, Esc stop.

![A caption on step 2 of 4.](companion/caption.svg)

*Figure: A caption on step 2 of 4.*

Layout, top to bottom:

```
+--+--------------------------------------------+
|  | CLAUDE                              2 of 4 |   cap 11/16 600 accent-ink | key 11/16 mono ink2
|  | mean() averages over axis 0 here, so each  |   ui 13/20 ink, at most 4 lines
|  | column becomes one number.                 |
|  | [Enter] next  [Esc] stop                   |   key caps 20 px; meta 12/16 ink2
+--+--------------------------------------------+
 ^ 2 px accent rule; card radius 8; padding 8 / 12; width at most 280
```

Colours: ground `raised`, edge `rule` (1 px), shadow `--shadow-raised`. Text on the card
has these computed contrast ratios (program output, scripts/contrast.mjs ratio()):

```
scheme  ink/raised  ink2/raised  accent-ink/raised
light   16.86       6.81         9.09
dark    13.02       7.85         10.01
```

Text longer than four lines is cut with an ellipsis. The full answer goes to Margin.


## 5. Drawn strokes

> **Key points**
>
> - Four shapes: circle, underline, arrow, box. All 3 px accent with round ends.
> - Each stroke has a 2 px halo in the ground colour under it, at 85 % opacity.
> - Strokes are drawn on, in the order Claude names them, then stay until the step ends.

![The four shapes over a stand-in window.](companion/strokes.svg)

*Figure: The four shapes over a stand-in window.*

Why the halo: the accent alone fails on a grey picture. Program output, WCAG ratio:

```
scheme  accent/#777777  accent/canvas (the halo)
light   1.55            6.79
dark    2.15            9.04
```

- **circle**: An ellipse 12 px outside the target's box on each side, drawn from -100 degrees through 380 degrees with its radius growing by 6 % on the way, so the end overshoots the start like a hand-drawn loop.

- **underline**: A cubic curve 8 px under the text's baseline, with at most 2 px of sag.

- **arrow**: A cubic from the note to 4 px before the target; head 12 px long at plus and minus 30 degrees to the curve's last direction.

- **box**: A rectangle 8 px outside the target's box, radius `md` (6). Used for regions, not words.

**Note:** The overlay never fills an area. A fill would hide the very thing it marks.


## 6. Confirm pill

> **Key points**
>
> - Before the companion clicks or types, it asks in a pill at the bottom centre.
> - The target has a dashed outline while it waits.
> - Enter does it, Esc does not. There is no timeout; nothing happens unasked.

![An action that waits for Enter.](companion/confirm.svg)

*Figure: An action that waits for Enter.*

Layout:

```
( * Click "Save" in Settings?  [Enter Do it] [Esc No] )
  ^ 8 px accent dot             ^ accent chip  ^ hover chip
height 36 (box), radius 18, chips 28 (md), 16 px above the screen's lower edge
```

The sentence names the action and the window, in that order. The dashed outline is the
`point at` outline with `stroke-dasharray: 6 4`. When Enter is pressed the dashes close
into a solid line for 120 ms (`--dur-fast`) and the pill goes.

**Warning:** The pill takes keyboard input only while it is shown, and only Enter and Esc. Any
other key goes to the focused application, so a pill can never swallow typing.


## 7. Listening indicator

> **Key points**
>
> - One pill at the top centre, 28 px high: Listening, Thinking or Speaking.
> - Listening shows five level bars in the accent; Speaking shows them in `ink2`.
> - The pill always names the key that ends the state.

![The three states, as they replace one another.](companion/listening.svg)

*Figure: The three states, as they replace one another.*

Bars: five, 3 px wide, 2 px apart, height `max(3, round(level x 16))`. The figure uses
the levels 0.35, 0.8, 1.0, 0.55, 0.25, which give heights 6, 13, 16, 9 and 4 px. Levels are
the RMS of the last 50 ms of audio, updated at most 20 times a second.

Thinking: three 5 px dots at 100 %, 60 % and 30 % opacity; the brightest one moves one dot
to the right every 240 ms.

**Note:** The indicator shows that the microphone is open. It must be visible whenever audio is
read, and the overlay must not offer a setting that hides it.


## 8. Motion

> **Key points**
>
> - Durations are the tokens: 120 ms, 160 ms, 240 ms, with `cubic-bezier(.2,0,0,1)`.
> - The pointer flies on a slight bow, slower over longer distances, at most 900 ms.
> - With reduced motion asked for, everything appears in place.

The pointer's flight time grows with distance and stops at 900 ms (web/lib/scene.js
flightMs()):

```
t = min(900, max(320, 260 + 0.8 d)) ms
```

where

- t: flight time in milliseconds.
- d: straight distance from start to target, in logical pixels.

The path bows sideways by `min(40, 0.12 d)` px at its middle and eases in and out
(cubic). Program output for four distances:

```
d (px)   t (ms)   bow (px)
100      340      12
300      500      36
600      740      40
1200     900      40
```

Other motion:

| what | duration | token |
|---|---|---|
| card, pill, indicator in | 160 ms | `--dur-pop` |
| card, pill, indicator out | 120 ms | `--dur-fast` |
| arrival rings | 240 ms | `--dur-slow` |
| stroke drawn on, per 200 px | 240 ms | `--dur-slow` |
| everything out at step end | 240 ms | `--dur-slow` |

A card or pill comes in by fading and moving 4 px towards its final place. Nothing
bounces.


## 9. Placement and layering

> **Key points**
>
> - Cards keep 8 px from every screen edge; they flip sides rather than shrink.
> - Order from bottom: strokes, outlines, pointer, card, pills.
> - Nothing covers the target.

Caption card: first choice right of and below the hotspot (16 px each way). If that crosses
the right edge, the card goes left of the hotspot; if it crosses the lower edge, above. If the
card would cover the target's box, it moves beside the box on the side with more room.

Pills: the confirm pill sits at the bottom centre of the screen that holds the target, the
listening pill at the top centre of the screen that holds the pointer. On a screen with a bar
at that edge (Waybar, for example), the pill goes below the bar's exclusive zone.

Layering, bottom to top:

```
application windows
+-- overlay surface (layer-shell, overlay layer, click-through) ------+
|  1. drawn strokes (halo, then accent)                              |
|  2. point-at and dashed confirm outlines                           |
|  3. arrival rings, pointer                                         |
|  4. caption card            (takes pointer input)                  |
|  5. confirm pill, listening indicator (take pointer input)         |
+--------------------------------------------------------------------+
```


## 10. Reference

### 10.1 Tokens used

| token | light | dark |
|---|---|---|
| `canvas` (halo) | #fdfdfb | #111113 |
| `raised` (cards) | #ffffff | #202023 |
| `hover` (key caps) | #eeedea | #27272b |
| `rule` (edges) | #dfdeda | #2d2d31 |
| `ink` | #1e1d1a | #e7e6e3 |
| `ink2` | #5c5b56 | #b6b4b0 |
| `accent` | #733ab9 | #c3a5f9 |
| `accent-ink` | #5b3291 | #d5c2fb |
| `on-accent` | #fcfbff | #191125 |

Type: `cap` 11/16 600, `ui` 13/20, `strong` 13/20 600, `meta` 12/16, `key` mono
11/16 500. Radii: `sm` 4 (key caps), `md` 6 (box stroke), `lg` 8 (card, outline).

### 10.2 Regenerating the figures

```
python -m venv .venv && .venv/bin/pip install fonttools brotli
.venv/bin/python design/companion.py
```

The script reads design/tokens.json and the woff2 faces in web/fonts/, writes the five SVGs
with text as outlines, and prints the table in section 2. Change a token, run it again, and
the figures follow.
