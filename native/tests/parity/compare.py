#!/usr/bin/env python3
"""compare.py - block id parity between the web reader and margin-native.

    compare.py WEBDIR FILE...     (WEBDIR from web-ids.mjs; margin-native from target/release)

For every FILE prints the share of web block ids that margin-native gives, in the same order,
and lists the differences. Exit status 1 when any file is below 100 %.
"""
import difflib, json, os, subprocess, sys

here = os.path.dirname(os.path.abspath(__file__))
exe = os.environ.get("MARGIN_NATIVE", os.path.join(here, "../../target/release/margin-native"))
web_dir, files = sys.argv[1], sys.argv[2:]
worst = 100.0
for f in files:
    name = os.path.splitext(os.path.basename(f))[0]
    web = [json.loads(l) for l in open(os.path.join(web_dir, name + ".jsonl")) if l.strip()]
    out = subprocess.run([exe, "blocks", f], capture_output=True, text=True).stdout
    nat = [json.loads(l) for l in out.splitlines() if l.strip()]
    a, b = [w["id"] for w in web], [n["id"] for n in nat]
    sm = difflib.SequenceMatcher(a=a, b=b, autojunk=False)
    same = sum(m.size for m in sm.get_matching_blocks())
    pct = 100.0 * same / max(len(a), 1)
    worst = min(worst, pct if len(a) == len(b) else min(pct, 100.0 * same / max(len(b), 1)))
    print(f"{name}: web {len(a)} blocks, native {len(b)}, same id in the same place {same} ({pct:.1f} %)")
    if "-v" in os.environ.get("PARITY", ""):
        for op, i1, i2, j1, j2 in sm.get_opcodes():
            if op == "equal":
                continue
            for w in web[i1:i2]:
                print(f"   web    {w['id']:>12} <{w['el']}>")
            for n in nat[j1:j2]:
                print(f"   native {n['id']:>12} <{n['tag']}> {n['text'][:110]!r}")
sys.exit(0 if worst >= 100.0 else 1)
