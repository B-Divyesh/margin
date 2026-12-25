#!/usr/bin/env python3
"""iconcheck.py - how sharp the small icons are: the opaque pixels of each PNG whose colour is a blend.

    python3 design/iconcheck.py          (ImageMagick's magick on the PATH)

A pixel that is fully opaque and is not one of the mark's colours (ink, paper, accent, or the tile's
edge: white at 16 % over ink) is a blend of two of them: an edge that falls between pixels. Pixels
that are partly transparent are the rounded corners of the tile and are not counted.
"""
import os, re, subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INK, PAPER, ACCENT = (0x1e, 0x1d, 0x1a), (0xf6, 0xf6, 0xf3), (0xc3, 0xa5, 0xf9)
PURE = [INK, PAPER, ACCENT, tuple(round(c + (255 - c) * .16) for c in INK)]

for n in (16, 22, 24, 32, 48):
    png = os.path.join(ROOT, f"share/icons/hicolor/{n}x{n}/apps/margin.png")
    out = subprocess.run(["magick", png, "-depth", "8", "txt:-"], capture_output=True, text=True, check=True).stdout
    opaque = blends = 0
    for line in out.splitlines()[1:]:
        m = re.search(r"\((\d+),(\d+),(\d+),(\d+)\)", line)
        if not m or int(m.group(4)) != 255:
            continue
        opaque += 1
        rgb = tuple(int(x) for x in m.groups()[:3])
        if not any(all(abs(a - b) <= 1 for a, b in zip(rgb, p)) for p in PURE):
            blends += 1
    print(f"{n:3d} px  {blends:3d} of {opaque:4d} opaque pixels are blends ({100 * blends / opaque:4.1f} %)")
