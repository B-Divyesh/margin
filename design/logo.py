#!/usr/bin/env python3
"""logo.py - draw Margin's mark, its one-colour form and the lockup with the word, and the icons.

    .venv/bin/python design/logo.py          (fonttools and brotli; rsvg-convert on the PATH)

The mark is a passage in a margin: two lines of the author's text in paper colour, and between
them a longer line in the accent hung from a short rule that stands in the left margin. That is
how Claude's note looks in the document.

Drawing grid: 64 x 64 units, 4 units per pixel at 16 px. Every stroke is 8 units wide and centred
on a multiple of 4, so each edge falls on a whole pixel at 16, 32 and 64 px.

    mark-small.svg  16-32 px: square line ends, so that nothing is blurred at 16 px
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

SMALL = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect width="64" height="64" rx="12" fill="{INK}"/>
  <path d="M20 16H52M20 48H44" stroke="{PAPER}" stroke-width="8"/>
  <path d="M12 20V44M20 32H56" stroke="{ACCENT}" stroke-width="8"/>
</svg>
'''
LARGE = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect width="64" height="64" rx="14" fill="{INK}"/>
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
    if edge:
        mark = mark.replace('fill="#1e1d1a"/>', 'fill="#1e1d1a" stroke="#ffffff" stroke-opacity=".16" stroke-width="2"/>', 1)
    w, end = word("margin", 32, 60, 41, ink)
    width = round(end + 8)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} 64" width="{width * 2}" height="128">\n'
            + (f'  <rect width="{width}" height="64" fill="{ground}"/>\n' if ground else "")
            + f'  <g transform="translate(8 12) scale(.625)">\n{mark}  </g>\n  {w}\n</svg>\n')


def main():
    out = os.path.join(HERE, "logo")
    os.makedirs(out, exist_ok=True)
    files = {"mark-small.svg": SMALL, "mark.svg": LARGE, "mark-mono.svg": MONO,
             "lockup.svg": lockup("#fdfdfb", INK), "lockup-dark.svg": lockup("#111113", "#e7e6e3", edge=True)}
    for name, svg in files.items():
        open(os.path.join(out, name), "w").write(svg)
    open(os.path.join(ROOT, "share/margin.svg"), "w").write(LARGE)
    open(os.path.join(ROOT, "web/icon.svg"), "w").write(SMALL)
    for n in SIZES:
        d = os.path.join(ROOT, f"share/icons/hicolor/{n}x{n}/apps")
        os.makedirs(d, exist_ok=True)
        src = os.path.join(out, "mark-small.svg" if n <= 32 else "mark.svg")
        subprocess.run(["rsvg-convert", "-w", str(n), "-h", str(n), src, "-o", os.path.join(d, "margin.png")], check=True)
        print(f"{n:4d} px  {os.path.getsize(os.path.join(d, 'margin.png')):6d} bytes  from {os.path.basename(src)}")


if __name__ == "__main__":
    main()
