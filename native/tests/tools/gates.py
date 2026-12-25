#!/usr/bin/env python3
"""gates.py - the M0 regression gates, read from the output of the bench and shots commands.

    gates.py BASE_DIR [NEW_DIR]

Each directory holds bench-*.txt (``margin-shots bench COURSE``, before M0 ``margin-native
bench``) and shots-*.txt (``margin-shots COURSE OUT``), one file per run, as printed. The
script prints every run and the median of each measure; with NEW_DIR it also checks the
limits of native-plan section 5.4 (acceptance 5) and exits 1 when one is broken:

    warm first frame     new median <= base median + 10 %
    scroll p99           new median <= 6.5 ms
    PSS (page loaded)    new median <= base median + 5 %
    bench edit repaint   new median <= 20 ms
"""
import glob, os, re, statistics, sys

MEASURES = [
    # name, file kind, pattern, unit
    ("warm first frame", "shots", r"first frame with the whole first screen .*?: (\d+(?:\.\d+)?) ms after the process started", "ms"),
    ("PSS, page loaded", "shots", r"PSS with the page loaded and the first screen drawn \(no read-back yet\): (\d+(?:\.\d+)?) MB", "MB"),
    ("scroll p99", "shots", r"scroll, 240 frames .*? p99 (\d+(?:\.\d+)?) ms", "ms"),
    ("PSS after scrolling", "shots", r"PSS after scrolling: (\d+(?:\.\d+)?) MB", "MB"),
    ("open to first screen", "bench", r"open to first screen painted:\s+(\d+(?:\.\d+)?) ms", "ms"),
    ("strip paint median", "bench", r"strip paint \(\S+ px\):\s+median (\d+(?:\.\d+)?) ms", "ms"),
    ("edit repaint", "bench", r"edit \(note after a paragraph\):.*total\s+(\d+(?:\.\d+)?) ms", "ms"),
]


def runs(d, kind, pattern):
    """runs() - the value of @pattern in every @kind-*.txt of @d, in file order."""
    out = []
    for f in sorted(glob.glob(os.path.join(d, kind + "-*.txt"))):
        m = re.search(pattern, open(f, encoding="utf-8", errors="replace").read())
        if m:
            out.append(float(m.group(1)))
    return out


def table(d):
    res = {}
    for name, kind, pat, unit in MEASURES:
        v = runs(d, kind, pat)
        res[name] = statistics.median(v) if v else float("nan")
        shown = " / ".join(f"{x:g}" for x in v) or "no runs"
        print(f"  {name:<22} {shown:<44} median {res[name]:.2f} {unit}")
    return res


print(f"{sys.argv[1]}:")
base = table(sys.argv[1])
if len(sys.argv) < 3:
    sys.exit(0)
print(f"{sys.argv[2]}:")
new = table(sys.argv[2])
limits = [
    ("warm first frame", base["warm first frame"] * 1.10, "base median + 10 %"),
    ("scroll p99", 6.5, "6.5 ms"),
    ("PSS, page loaded", base["PSS, page loaded"] * 1.05, "base median + 5 %"),
    ("edit repaint", 20.0, "20 ms"),
]
bad = 0
print("limits (native-plan 5.4, acceptance 5):")
for name, limit, rule in limits:
    ok = new[name] <= limit
    bad += not ok
    print(f"  {'pass' if ok else 'FAIL'}  {name:<18} {new[name]:8.2f} <= {limit:8.2f}  ({rule})")
sys.exit(1 if bad else 0)
