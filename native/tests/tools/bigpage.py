#!/usr/bin/env python3
"""bigpage.py - write the synthetic pages of README section 7.2 into OUTDIR.

    python3 native/tests/tools/bigpage.py OUTDIR

p2mb.html   68,000 paragraphs of 3 words, 2.0 MB, one <main>
p15k.html   15,000 paragraphs of 8 words, 0.8 MB
deep1000.html  a paragraph inside 1000 nested <div>
"""
import os
import random
import sys

WORDS = "the a sum of weights over inputs gives one output per layer and the loss falls as the update moves".split()


def page(n, words, seed, title):
    random.seed(seed)
    ps = ["<p>%d. %s.</p>" % (i, " ".join(random.choice(WORDS) for _ in range(words))) for i in range(n)]
    return '<!doctype html><html lang="en"><head><meta charset=utf-8><title>%s</title></head><body><main>' % title + "\n".join(ps) + "</main></body></html>"


def main():
    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)
    pages = {
        "p2mb.html": page(68000, 3, 1, "paragraphs"),
        "p15k.html": page(15000, 8, 2, "15k paragraphs"),
        "deep1000.html": "<html><body>" + "<div>" * 1000 + "<p>deep text</p>" + "</div>" * 1000 + "<p>after</p></body></html>",
    }
    for name, html in pages.items():
        with open(os.path.join(out, name), "w") as f:
            f.write(html)
        print(name, len(html.encode()), "bytes")


main()
