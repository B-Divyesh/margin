#!/usr/bin/env python3
"""logo.py - draw Margin's mark, its one-colour form and the lockup with the word, and the icons.

    .venv/bin/python design/logo.py          (fonttools and brotli; rsvg-convert on the PATH)

The mark is a passage in a margin: two lines of the author's text in paper colour, and between
them a longer line in the accent hung from a short rule that stands in the left margin. That is
how Claude's note looks in the document.

Drawing grid: 64 x 64 units, 4 units per pixel at 16 px. Every stroke is 8 units wide and centred
on a multiple of 4, so each edge falls on a whole pixel at 16, 32 and 64 px. 22 and 24 px do not
divide 64: they have grids of their own, one unit a pixel, with 3-pixel strokes (GRID22, GRID24).

The tile has an edge of white at 16 % inside it, one pixel wide up to 32 px: on a dark panel or a
dark start screen the tile (ink) would otherwise have no edge; on a light ground it is a faint rim.

    mark-small.svg  16 px and the favicon: square line ends, so that nothing is blurred at 16 px
    mark-22.svg, mark-24.svg, mark-32.svg  the same drawing on a 22 and a 24 unit grid, and at 32 px
    mark.svg        48 px and up, and the scalable icon: round line ends
    mark-mono.svg   one colour (currentColor), no tile: the bar of the app, a tray
    lockup.svg      mark and the word "margin" (IBM Plex Sans SemiBold, as outlines), light ground
    lockup-dark.svg the same for a dark ground

Written: design/logo/*.svg, share/margin.svg, web/icon.svg (favicon) and
share/icons/hicolor/<n>x<n>/apps/margin.png for n in SIZES.
"""
import os, subprocess
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
INK, PAPER, ACCENT = "#1e1d1a", "#f6f6f3", "#c3a5f9"          # tokens: ink, chrome (light); accent (dark)
SIZES = [16, 22, 24, 32, 48, 64, 128, 256, 512]

EDGE = 'stroke="#ffffff" stroke-opacity=".16"'
def small(edge):
    """small() - the mark on the 64-unit grid with square ends; its edge @edge units wide (4 is 1 px at 16 px, 2 is 1 px at 32 px)."""
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect width="64" height="64" rx="12" fill="{INK}"/>
  <rect x="{edge / 2:g}" y="{edge / 2:g}" width="{64 - edge:g}" height="{64 - edge:g}" rx="{12 - edge / 2:g}" fill="none" {EDGE} stroke-width="{edge:g}"/>
  <path d="M20 16H52M20 48H44" stroke="{PAPER}" stroke-width="8"/>
  <path d="M12 20V44M20 32H56" stroke="{ACCENT}" stroke-width="8"/>
</svg>
'''


SMALL, SMALL32 = small(4), small(2)
# 24 px: lines 3 px high at y 4-7, 10-13 and 17-20; the accent's rule at x 3-6, y 7-16. The middle line and the
# rule are half a pixel above the centre: three 3-pixel lines with even gaps cannot be centred on 24 whole pixels.
GRID24 = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">
  <rect width="24" height="24" rx="4.5" fill="{INK}"/>
  <rect x=".5" y=".5" width="23" height="23" rx="4" fill="none" {EDGE} stroke-width="1"/>
  <path d="M8 5.5H20M8 18.5H17" stroke="{PAPER}" stroke-width="3"/>
  <path d="M4.5 7V16M8 11.5H21" stroke="{ACCENT}" stroke-width="3"/>
</svg>
'''
# 22 px: lines at y 4-7, 9-12 and 15-18; the rule at x 3-6, y 6-15.
GRID22 = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22" width="22" height="22">
  <rect width="22" height="22" rx="4" fill="{INK}"/>
  <rect x=".5" y=".5" width="21" height="21" rx="3.5" fill="none" {EDGE} stroke-width="1"/>
  <path d="M8 5.5H18M8 16.5H15" stroke="{PAPER}" stroke-width="3"/>
  <path d="M4.5 6V15M8 10.5H19" stroke="{ACCENT}" stroke-width="3"/>
</svg>
'''
LARGE = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect width="64" height="64" rx="14" fill="{INK}"/>
  <rect x=".5" y=".5" width="63" height="63" rx="13.5" fill="none" {EDGE} stroke-width="1"/>
  <path d="M24 16H48M24 48H40" stroke="{PAPER}" stroke-width="8" stroke-linecap="round"/>
  <path d="M12 24V40M24 32H52" stroke="{ACCENT}" stroke-width="8" stroke-linecap="round"/>
</svg>
'''
MONO = '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <path d="M24 16H48M24 48H40" stroke="currentColor" stroke-opacity=".45" stroke-width="8" stroke-linecap="round"/>
  <path d="M12 24V40M24 32H52" stroke="currentColor" stroke-width="8" stroke-linecap="round"/>
</svg>
'''


def word(text, size, x, y, fill):
    """word() - @text in IBM Plex Sans SemiBold (the bundled Margin Sans) as one SVG path, baseline at @y."""
    font = TTFont(os.path.join(ROOT, "web/fonts/margin-sans.woff2"))
    gs = font.getGlyphSet(location={"wght": 600})
    cmap, upm = font.getBestCmap(), font["head"].unitsPerEm
    scale, track = size / upm, -0.01 * size
    pen = SVGPathPen(gs)
    for ch in text:
        g = cmap[ord(ch)]
        gs[g].draw(TransformPen(pen, (scale, 0, 0, -scale, x, y)))
        x += gs[g].width * scale + track
    return f'<path d="{pen.getCommands()}" fill="{fill}"/>', x


def lockup(ground, ink, edge=False):
    """lockup() - the mark at 40 units, 12 units before the word; the word's baseline on the mark's lower line.
    @edge: outline the tile, which on a dark ground would otherwise have no edge."""
    mark = LARGE.split("\n", 1)[1].rsplit("</svg>", 1)[0]
    if not edge:
        mark = "\n".join(l for l in mark.split("\n") if EDGE not in l)
    w, end = word("margin", 32, 60, 41, ink)
    width = round(end + 8)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} 64" width="{width * 2}" height="128">\n'
            + (f'  <rect width="{width}" height="64" fill="{ground}"/>\n' if ground else "")
            + f'  <g transform="translate(8 12) scale(.625)">\n{mark}  </g>\n  {w}\n</svg>\n')


def main():
    out = os.path.join(HERE, "logo")
    os.makedirs(out, exist_ok=True)
    files = {"mark-small.svg": SMALL, "mark-22.svg": GRID22, "mark-24.svg": GRID24, "mark-32.svg": SMALL32, "mark.svg": LARGE, "mark-mono.svg": MONO,
             "lockup.svg": lockup("#fdfdfb", INK), "lockup-dark.svg": lockup("#111113", "#e7e6e3", edge=True)}
    for name, svg in files.items():
        open(os.path.join(out, name), "w").write(svg)
    open(os.path.join(ROOT, "share/margin.svg"), "w").write(LARGE)
    open(os.path.join(ROOT, "web/icon.svg"), "w").write(SMALL)
    for n in SIZES:
        d = os.path.join(ROOT, f"share/icons/hicolor/{n}x{n}/apps")
        os.makedirs(d, exist_ok=True)
        src = os.path.join(out, {16: "mark-small.svg", 22: "mark-22.svg", 24: "mark-24.svg", 32: "mark-32.svg"}.get(n, "mark.svg"))
        subprocess.run(["rsvg-convert", "-w", str(n), "-h", str(n), src, "-o", os.path.join(d, "margin.png")], check=True)
        print(f"{n:4d} px  {os.path.getsize(os.path.join(d, 'margin.png')):6d} bytes  from {os.path.basename(src)}")


if __name__ == "__main__":
    main()
