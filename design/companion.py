#!/usr/bin/env python3
"""companion.py - draw the mock-ups of the companion overlay (design/companion.md) from the tokens.

    .venv/bin/python design/companion.py     (fonttools and brotli)

Every size and colour comes from design/tokens.json; text is drawn as outlines of the bundled
faces (web/fonts/*.woff2), so the pictures look the same in any viewer. Each figure shows the light
scheme on the left and the dark scheme on the right, over a stand-in application window.

Written: design/companion/{pointer,caption,strokes,confirm,listening}.svg. Printed: the table of
measures that design/companion.md section 2 quotes.
"""
import json, math, os
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.boundsPen import BoundsPen

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
T = json.load(open(os.path.join(HERE, "tokens.json")))
SP, SZ, R, LN = T["space"], T["size"], T["radius"], T["line"]
FONTS = {}

# Overlay measures, in logical pixels. Named here once; the spec quotes the printed table.
O = {
    "pointer": 24,                     # the arrow, the same path as web/draw.js
    "pointer-halo": 1.5,               # outline in the ground colour, so it reads on any picture
    "ring": [14, 20],                  # arrival rings around the hotspot
    "gap": SP["4"],                    # hotspot to caption card
    "edge": SP["2"],                   # nearest a card or pill comes to a screen edge
    "card-w": 280,                     # caption card, at most
    "card-pad": [SP["2"], SP["3"]],
    "rule": LN["rule"],                # accent rule on the card's left edge
    "stroke": 3,                       # drawn strokes
    "stroke-halo": 2,                  # ground-coloured halo on each side of a stroke
    "arrow-head": 12,
    "pill": SZ["box"],                 # confirm pill height
    "listen": SZ["md"],                # listening pill height
    "bar-w": 3, "bar-gap": 2, "bar-max": SZ["icon"],
}


def face(name):
    if name not in FONTS:
        f = TTFont(os.path.join(ROOT, "web/fonts", name + ".woff2"))
        FONTS[name] = f
    return FONTS[name]


def text(s, style, x, y, fill, anchor="start"):
    """text() - @s in a type token (design/tokens.json "type") as one path; baseline at @y. Return: (svg, width)."""
    fam, size, lh, *w = T["type"][style]
    weight = w[0] if w else 400
    f = face({"ui": "margin-sans", "mono": "margin-mono", "read": "margin-serif"}[fam])
    gs = f.getGlyphSet(location={"wght": weight})
    cmap, upm = f.getBestCmap(), f["head"].unitsPerEm
    k = size / upm
    width = sum(gs[cmap[ord(c)]].width for c in s) * k
    if anchor == "middle":
        x -= width / 2
    elif anchor == "end":
        x -= width
    pen = SVGPathPen(gs)
    for c in s:
        g = cmap[ord(c)]
        gs[g].draw(TransformPen(pen, (k, 0, 0, -k, x, y)))
        x += gs[g].width * k
    return f'<path d="{pen.getCommands()}" fill="{fill}"/>', width


def baseline(style, top):
    """baseline() - where text of @style sits in a line box that starts at @top (cap height centred)."""
    fam, size, lh, *_ = T["type"][style]
    return top + lh / 2 + size * 0.36


class C:
    """One colour scheme: the tokens plus the stand-in window."""
    def __init__(self, scheme):
        self.c = T["color"][scheme]
        self.dark = scheme == "dark"
        self.win = "#1b1b1e" if self.dark else "#ffffff"
        self.line = "#333338" if self.dark else "#e2e1dd"
        self.desk = "#0b0b0c" if self.dark else "#d9d8d3"

    def __getitem__(self, k):
        return self.c[k]


def shadow(id_, c):
    a = 0.5 if c.dark else 0.14
    return (f'<filter id="{id_}" x="-20%" y="-40%" width="140%" height="200%">'
            f'<feDropShadow dx="0" dy="1" stdDeviation="1" flood-color="#000" flood-opacity="{a}"/>'
            f'<feDropShadow dx="0" dy="8" stdDeviation="10" flood-color="#000" flood-opacity="{a}"/></filter>')


def window(c, w, h, rows):
    """A stand-in application window: title strip and grey lines of text at the given rows."""
    out = [f'<rect width="{w}" height="{h}" fill="{c.desk}"/>',
           f'<rect x="16" y="16" width="{w - 32}" height="{h - 32}" rx="8" fill="{c.win}"/>',
           f'<rect x="16" y="16" width="{w - 32}" height="28" rx="8" fill="{c.line}" fill-opacity=".5"/>']
    for (x, y, lw) in rows:
        out.append(f'<rect x="{x}" y="{y}" width="{lw}" height="8" rx="4" fill="{c.line}"/>')
    return "\n".join(out)


def lift(id_, c):
    a = 0.6 if c.dark else 0.3
    return (f'<filter id="{id_}" x="-50%" y="-50%" width="200%" height="200%">'
            f'<feDropShadow dx="0" dy="2" stdDeviation="1.5" flood-color="#000" flood-opacity="{a}"/></filter>')


def pointer(c, x, y, sid):
    """The pointer with its hotspot at (x, y): web/draw.js's path, 22 units scaled to O['pointer']."""
    k = O["pointer"] / 22
    return (f'<g transform="translate({x - 2 * k:.2f} {y - 2 * k:.2f}) scale({k:.4f})" filter="url(#{sid}p)">'
            f'<path d="M2 2l7 17 2.6-6.4L18 10z" fill="{c["accent"]}" stroke="{c["canvas"]}" '
            f'stroke-width="{O["pointer-halo"] / k:.2f}" stroke-linejoin="round"/></g>')


def keycap(c, label, x, top):
    """A key cap: mono key type, 20 px high, hairline edge. Return: (svg, width)."""
    t, w = text(label, "key", x + 6, baseline("key", top + 2), c["ink2"])
    w = max(w + 12, SZ["key"])
    return (f'<rect x="{x}" y="{top}" width="{w:.1f}" height="{SZ["key"]}" rx="{R["sm"]}" fill="{c["hover"]}" '
            f'stroke="{c["rule"]}"/>' + t.replace(f'translate', 'translate')), w


def figure(name, w, h, draw):
    panes = []
    for i, scheme in enumerate(["light", "dark"]):
        c = C(scheme)
        panes.append(f'<g transform="translate({i * (w + 8)} 0)">\n<defs>{shadow("sh" + scheme, c)}{lift("sh" + scheme + "p", c)}</defs>\n'
                     + draw(c, "sh" + scheme) + "\n</g>")
    W = 2 * w + 8
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {h}" width="{W}" height="{h}">\n'
           + "\n".join(panes) + "\n</svg>\n")
    open(os.path.join(HERE, "companion", name + ".svg"), "w").write(svg)


def label(c, s, x, y):
    return text(s, "meta", x, y, c["ink2"], "middle")[0]


# 1. Pointer: at rest, arriving, and holding a target.
def fig_pointer(c, sid):
    w, h = 420, 200
    out = [window(c, w, h, [(40, 64, 120), (40, 84, 96), (180, 64, 200), (180, 84, 160)])]
    # at rest
    out.append(pointer(c, 72, 120, sid)); out.append(label(c, "rest", 80, 176))
    # arriving: two rings
    for r, a in zip(O["ring"], [0.55, 0.22]):
        out.append(f'<circle cx="196" cy="124" r="{r}" fill="none" stroke="{c["accent"]}" stroke-width="2" stroke-opacity="{a}"/>')
    out.append(pointer(c, 196, 124, sid)); out.append(label(c, "arrive", 204, 176))
    # holding a target: the spot outline round a button
    bx, by, bw, bh = 290, 108, 96, 28
    out.append(f'<rect x="{bx}" y="{by}" width="{bw}" height="{bh}" rx="{R["md"]}" fill="{c.line}"/>')
    out.append(f'<rect x="{bx - 4}" y="{by - 4}" width="{bw + 8}" height="{bh + 8}" rx="{R["lg"]}" fill="none" '
               f'stroke="{c["accent"]}" stroke-width="2"/>')
    out.append(pointer(c, bx + bw - 20, by + bh - 6, sid)); out.append(label(c, "point at", 338, 176))
    return "\n".join(out)


# 2. Caption card beside the pointer.
def fig_caption(c, sid):
    w, h = 420, 236
    out = [window(c, w, h, [(40, 64, 150), (40, 84, 60), (110, 84, 130), (40, 104, 110), (40, 172, 120), (40, 192, 150)])]
    hx, hy = 80, 92
    out.append(f'<rect x="38" y="80" width="64" height="16" rx="4" fill="none" stroke="{c["accent"]}" stroke-width="2"/>')
    cx, cy = hx + O["gap"], hy + O["gap"]
    cw, pad_v, pad_h = O["card-w"], *O["card-pad"]
    lines = ["mean() averages over axis 0 here, so each", "column becomes one number."]
    ch = pad_v + 16 + SP["1"] + 20 * len(lines) + SP["2"] + SZ["key"] + pad_v
    out.append(f'<g filter="url(#{sid})"><rect x="{cx}" y="{cy}" width="{cw}" height="{ch}" rx="{R["lg"]}" fill="{c["raised"]}" stroke="{c["rule"]}"/></g>')
    out.append(f'<path d="M{cx + 1} {cy + R["lg"]}V{cy + ch - R["lg"]}" stroke="{c["accent"]}" stroke-width="{O["rule"]}" stroke-linecap="round"/>')
    x0, y = cx + pad_h, cy + pad_v
    t, tw = text("CLAUDE", "cap", x0, baseline("cap", y), c["accent-ink"]); out.append(t)
    out.append(text("2 of 4", "key", cx + cw - pad_h, baseline("key", y), c["ink2"], "end")[0])
    y += 16 + SP["1"]
    for ln in lines:
        out.append(text(ln, "ui", x0, baseline("ui", y), c["ink"])[0]); y += 20
    y += SP["2"]
    x = x0
    for k, what in [("Enter", "next"), ("Esc", "stop")]:
        cap, kw = keycap(c, k, x, y); out.append(cap); x += kw + SP["1"]
        t, tw = text(what, "meta", x, baseline("meta", y + 2), c["ink2"]); out.append(t); x += tw + SP["3"]
    out.append(pointer(c, hx, hy, sid))
    return "\n".join(out)


# 3. Drawn strokes: circle, underline, arrow, box.
def fig_strokes(c, sid):
    w, h = 420, 236
    out = [window(c, w, h, [(40, 64, 90), (140, 64, 120), (40, 92, 200), (40, 120, 150), (230, 120, 60), (240, 164, 140), (240, 184, 110)])]

    def stroke(d):
        halo = O["stroke"] + 2 * O["stroke-halo"]
        return (f'<path d="{d}" fill="none" stroke="{c["canvas"]}" stroke-opacity=".85" stroke-width="{halo}" stroke-linecap="round" stroke-linejoin="round"/>'
                f'<path d="{d}" fill="none" stroke="{c["accent"]}" stroke-width="{O["stroke"]}" stroke-linecap="round" stroke-linejoin="round"/>')
    # circle round the word at (140..260, 64..72): a hand-drawn loop that overshoots its start
    cx, cy, rx, ry = 200, 68, 72, 18
    pts = []
    for i in range(0, 41):
        a = math.radians(-100 + i * 380 / 40)
        g = 1 + 0.06 * (i / 40)
        pts.append(f"{cx + rx * g * math.cos(a):.1f} {cy + ry * g * math.sin(a):.1f}")
    out.append(stroke("M" + "L".join(pts)))
    out.append(text("circle", "meta", 288, 72, c["ink2"])[0])
    # underline under the line at y 92
    out.append(stroke("M40 108C110 106 170 109 240 106"))
    out.append(text("underline", "meta", 250, 103, c["ink2"])[0])
    # box round (230..290, 120..128)
    out.append(stroke(f"M222 112H298V136H222Z".replace("Z", "Z")))
    # arrow from a note to the box
    hx, hy = 222, 132
    sx, sy = 120, 186
    out.append(stroke(f"M{sx} {sy}C{sx + 20} {sy - 30} {hx - 50} {hy + 20} {hx - 4} {hy + 2}"))
    a = math.atan2(2 + 18, 46)  # direction of the curve's end, from its last control point
    hl = O["arrow-head"]
    p1 = (hx - 4 - hl * math.cos(a - math.radians(30)), hy + 2 + hl * math.sin(a - math.radians(30)) * -1 + 0)
    p2 = (hx - 4 - hl * math.cos(a + math.radians(30)), hy + 2 - hl * math.sin(a + math.radians(30)) * -1)
    out.append(stroke(f"M{p1[0]:.1f} {p1[1]:.1f}L{hx - 4} {hy + 2}L{p2[0]:.1f} {p2[1]:.1f}"))
    out.append(label(c, "arrow", 112, 206)); out.append(text("box", "meta", 310, 128, c["ink2"])[0])
    return "\n".join(out)


# 4. Confirm pill: an action waits for Enter.
def fig_confirm(c, sid):
    w, h = 420, 200
    out = [window(c, w, h, [(40, 64, 150), (40, 84, 110), (40, 104, 180)])]
    bx, by, bw, bh = 280, 72, 100, 28
    out.append(f'<rect x="{bx}" y="{by}" width="{bw}" height="{bh}" rx="{R["md"]}" fill="{c.line}"/>')
    out.append(f'<rect x="{bx - 4}" y="{by - 4}" width="{bw + 8}" height="{bh + 8}" rx="{R["lg"]}" fill="none" stroke="{c["accent"]}" stroke-width="2" stroke-dasharray="6 4"/>')
    out.append(pointer(c, bx + bw - 24, by + bh - 6, sid))
    ph = O["pill"]
    words = "Click “Save” in Settings?"
    t, tw = text(words, "ui", 0, 0, c["ink"])
    inner = SP["2"] + SP["2"] + tw + SP["3"]
    caps = [("Enter", "Do it", True), ("Esc", "No", False)]
    widths = []
    for k, what, prim in caps:
        _, kw = text(k, "key", 0, 0, "#000"); _, ww = text(what, "strong" if prim else "ui", 0, 0, "#000")
        widths.append(SP["2"] + kw + SP["2"] + ww + SP["2"])
    pw = SP["3"] + inner + sum(widths) + SP["1"] * (len(caps) - 1) + SP["1"]
    px, py = (w - pw) / 2, h - 16 - SP["4"] - ph
    out.append(f'<g filter="url(#{sid})"><rect x="{px:.1f}" y="{py}" width="{pw:.1f}" height="{ph}" rx="{ph / 2}" fill="{c["raised"]}" stroke="{c["rule"]}"/></g>')
    x = px + SP["3"]
    out.append(f'<circle cx="{x + 4}" cy="{py + ph / 2}" r="4" fill="{c["accent"]}"/>')
    x += SP["2"] + SP["2"]
    out.append(text(words, "ui", x, baseline("ui", py + (ph - 20) / 2), c["ink"])[0])
    x += tw + SP["3"]
    for (k, what, prim), bw2 in zip(caps, widths):
        top = py + (ph - SZ["md"]) / 2
        fill = c["accent"] if prim else c["hover"]
        fg = c["on-accent"] if prim else c["ink"]
        out.append(f'<rect x="{x:.1f}" y="{top}" width="{bw2:.1f}" height="{SZ["md"]}" rx="{SZ["md"] / 2}" fill="{fill}"/>')
        kt, kw = text(k, "key", x + SP["2"], baseline("key", top + 6), fg)
        out.append(f'<g opacity=".72">{kt}</g>')
        out.append(text(what, "strong" if prim else "ui", x + SP["2"] + kw + SP["2"], baseline("ui", top + 4), fg)[0])
        x += bw2 + SP["1"]
    return "\n".join(out)


# 5. Listening, thinking and speaking indicators.
LEVELS = [0.35, 0.8, 1.0, 0.55, 0.25]


def fig_listening(c, sid):
    w, h = 420, 200
    out = [window(c, w, h, [(40, 132, 150), (40, 152, 110), (220, 132, 150)])]
    ph = O["listen"]
    rows = [("listen", "Listening", "Space", "release to ask"), ("think", "Thinking", "Esc", "stop"),
            ("speak", "Speaking", "Esc", "stop")]
    y = 24
    for kind, what, key, hint in rows:
        _, tw = text(what, "strong", 0, 0, "#000"); _, hw = text(hint, "meta", 0, 0, "#000"); _, kw = text(key, "key", 0, 0, "#000")
        glyph = len(LEVELS) * (O["bar-w"] + O["bar-gap"]) - O["bar-gap"]
        pw = SP["3"] + glyph + SP["2"] + tw + SP["3"] + max(kw + 12, SZ["key"]) + SP["1"] + hw + SP["3"]
        px = (w - pw) / 2
        out.append(f'<g filter="url(#{sid})"><rect x="{px:.1f}" y="{y}" width="{pw:.1f}" height="{ph}" rx="{ph / 2}" fill="{c["raised"]}" stroke="{c["rule"]}"/></g>')
        x, mid = px + SP["3"], y + ph / 2
        if kind == "think":
            for i in range(3):
                out.append(f'<circle cx="{x + 2.5 + i * 7.5:.1f}" cy="{mid}" r="2.5" fill="{c["ink2"]}" fill-opacity="{[1, .6, .3][i]}"/>')
        else:
            col = c["accent"] if kind == "listen" else c["ink2"]
            for i, lv in enumerate(LEVELS):
                bh = max(O["bar-w"], round(lv * O["bar-max"]))
                out.append(f'<rect x="{x + i * (O["bar-w"] + O["bar-gap"])}" y="{mid - bh / 2}" width="{O["bar-w"]}" height="{bh}" rx="1.5" fill="{col}"/>')
        x += glyph + SP["2"]
        out.append(text(what, "strong", x, baseline("strong", y + (ph - 20) / 2), c["ink"])[0]); x += tw + SP["3"]
        cap, kw2 = keycap(c, key, x, y + (ph - SZ["key"]) / 2); out.append(cap); x += kw2 + SP["1"]
        out.append(text(hint, "meta", x, baseline("meta", y + (ph - 16) / 2), c["ink2"])[0])
        y += ph + SP["4"]
    return "\n".join(out)


def main():
    os.makedirs(os.path.join(HERE, "companion"), exist_ok=True)
    figure("pointer", 420, 200, fig_pointer)
    figure("caption", 420, 236, fig_caption)
    figure("strokes", 420, 236, fig_strokes)
    figure("confirm", 420, 200, fig_confirm)
    figure("listening", 420, 200, fig_listening)
    print("measure            px   from")
    src = {"gap": "space 4", "edge": "space 2", "card-pad": "space 2, space 3", "rule": "line rule",
           "pill": "size box", "listen": "size md", "bar-max": "size icon"}
    for k, v in O.items():
        print(f"{k:<18} {str(v):<5} {src.get(k, '')}")


if __name__ == "__main__":
    main()
