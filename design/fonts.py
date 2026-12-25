#!/usr/bin/env python3
"""fonts.py - build Margin's three bundled faces from the upstream font files.

    python3 -m venv .venv && .venv/bin/pip install fonttools brotli
    .venv/bin/python design/fonts.py SRC_DIR [OUT_DIR]

SRC_DIR holds the upstream variable fonts, unchanged:

    SourceSerif4[opsz,wght].ttf         Source Serif 4 4.004     github.com/adobe-fonts/source-serif
    SourceSerif4-Italic[opsz,wght].ttf  (same release)
    IBMPlexSans[wdth,wght].ttf          IBM Plex Sans 3.201      github.com/IBM/plex
    JetBrainsMono[wght].ttf             JetBrains Mono 2.211     github.com/JetBrains/JetBrainsMono

OUT_DIR (default web/fonts) receives four WOFF2 files and prints one line per file.

Each face is
  1. instanced: the axes Margin does not use are pinned (optical size 17, width 100) and the weight
     axis is cut to 400..700, which removes most of the variation data;
  2. subset to the characters of Latin text, Greek, mathematics, arrows, box drawing and
     geometric shapes (UNICODES below), keeping the OpenType features text needs. Margin Mono
     loses "calt", where JetBrains Mono keeps its programming ligatures: code reads as typed
     ("!=", "->", "=>" stay two characters) in the document, in Claude's notes and in the editor;
  3. renamed. Source Serif 4 and IBM Plex reserve their names under the SIL Open Font License 1.1,
     section 3, and a subset is a Modified Version, so the files are called Margin Serif, Margin
     Sans and Margin Mono. JetBrains Mono reserves no name; it is renamed for symmetry.
"""
import io, os, sys
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer
from fontTools import subset

UNICODES = ("U+0000-00FF,U+0100-017F,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0300-0304,"
            "U+0370-03FF,U+2000-206F,U+2070-209F,U+20AC,U+2100-214F,U+2190-21FF,U+2200-22FF,U+2300-23FF,"
            "U+2460-24FF,U+2500-257F,U+25A0-25FF,U+2713-2715,U+FB01-FB02")
FEATURES = ["kern", "liga", "calt", "ccmp", "locl", "mark", "mkmk", "onum", "lnum", "tnum", "pnum",
            "sups", "subs", "frac", "case", "zero", "ss01", "ss02"]

NO_LIGATURES = ("calt", "liga")      # left out of Margin Mono

#  output file              source file                           pinned and limited axes             new family
FACES = [
    ("margin-serif.woff2",        "SourceSerif4[opsz,wght].ttf",        {"opsz": 17, "wght": (400, 700)}, "Margin Serif", "Regular"),
    ("margin-serif-italic.woff2", "SourceSerif4-Italic[opsz,wght].ttf", {"opsz": 17, "wght": (400, 700)}, "Margin Serif", "Italic"),
    ("margin-sans.woff2",         "IBMPlexSans[wdth,wght].ttf",         {"wdth": 100, "wght": (400, 700)}, "Margin Sans", "Regular"),
    ("margin-mono.woff2",         "JetBrainsMono[wght].ttf",            {"wght": (400, 700)},              "Margin Mono", "Regular"),
]


def rename(font, family, style, source):
    """rename() - give @font the family name @family and say in its description what it was made from.

    The named instances of a variable face keep their style names ("Medium", "SemiBold"), but their
    PostScript names carried the upstream family ("IBMPlexSans-Medium"): they are written anew from
    the new family. Afterwards no name record but the notices (copyright, trademark, maker,
    designer, description, addresses, licence) names the upstream family; check_names() checks it.
    """
    name = font["name"]
    full = family if style == "Regular" else f"{family} {style}"
    ps = f"{family.replace(' ', '')}-{style}"
    keep = {0, 5, 7, 8, 9, 11, 12, 13, 14} | used_ids(font)
    name.names = [r for r in name.names if r.nameID in keep]
    for nid, val in ((1, family), (2, style), (3, f"{ps};margin"), (4, full), (6, ps),
                     (10, f"Subset and renamed by Margin from {source}; SIL Open Font License 1.1.")):
        name.setName(val, nid, 3, 1, 0x409)
    if "fvar" in font:
        for inst in font["fvar"].instances:
            if getattr(inst, "postscriptNameID", 0xFFFF) not in (0xFFFF, None):
                sub = name.getDebugName(inst.subfamilyNameID) or style
                for r in [r for r in name.names if r.nameID == inst.postscriptNameID]:
                    name.removeNames(nameID=r.nameID, platformID=r.platformID, platEncID=r.platEncID, langID=r.langID)
                name.setName(f"{family.replace(' ', '')}-{sub.replace(' ', '')}", inst.postscriptNameID, 3, 1, 0x409)
    if "CFF " in font:
        font["CFF "].cff.fontNames = [ps]


NOTICES = {0, 7, 8, 9, 10, 11, 12, 13, 14}      # copyright, trademark, manufacturer, designer, description, URLs, licence


def check_names(font, upstream):
    """check_names() - the name records outside NOTICES that still contain an upstream family name in @upstream."""
    return [(r.nameID, r.toUnicode()) for r in font["name"].names
            if r.nameID not in NOTICES and any(u in r.toUnicode() for u in upstream)]


def used_ids(font):
    """used_ids() - name IDs that the variation tables still refer to (axis and instance names)."""
    ids = set()
    if "fvar" in font:
        for a in font["fvar"].axes: ids.add(a.axisNameID)
        for i in font["fvar"].instances: ids.update({i.subfamilyNameID, getattr(i, "postscriptNameID", 0xFFFF)})
    if "STAT" in font and font["STAT"].table.DesignAxisRecord:
        for a in font["STAT"].table.DesignAxisRecord.Axis: ids.add(a.AxisNameID)
    return ids


def build(src_dir, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    total = 0
    for out, src, axes, family, style in FACES:
        path = os.path.join(src_dir, src)
        font = TTFont(path)
        source = f"{font['name'].getDebugName(1)} {font['name'].getDebugName(5).split(';')[0]}"
        font = instancer.instantiateVariableFont(font, axes)
        buf = io.BytesIO(); font.save(buf); buf.seek(0); font = TTFont(buf)      # the subsetter needs fully loaded tables
        opts = subset.Options()
        opts.layout_features = [f for f in FEATURES if not (family == "Margin Mono" and f in NO_LIGATURES)]
        opts.flavor = "woff2"
        opts.name_IDs = ["*"]
        opts.notdef_outline = True
        sub = subset.Subsetter(opts)
        sub.populate(unicodes=subset.parse_unicodes(UNICODES))
        sub.subset(font)
        rename(font, family, style, source)
        left = check_names(font, ("Source Serif", "SourceSerif", "Plex", "JetBrains"))
        if left:
            sys.exit(f"{out}: upstream names left in the name table: {left}")
        dst = os.path.join(out_dir, out)
        font.flavor = "woff2"
        font.save(dst)
        size = os.path.getsize(dst)
        total += size
        print(f"{out:28s} {os.path.getsize(path):9d} -> {size:7d} bytes  ({source}, {len(font.getGlyphOrder())} glyphs)")
    print(f"{'total':28s} {'':9s}    {total:7d} bytes")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    here = os.path.dirname(os.path.abspath(__file__))
    build(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else os.path.join(here, "..", "web", "fonts"))
