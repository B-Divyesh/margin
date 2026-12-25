#!/bin/sh
# measure.sh - regenerate the size and start-up numbers quoted in README.md.
# Usage: scripts/measure.sh   (after `cargo build --release`)
set -eu
cd "$(dirname "$0")/.."
BIN=target/release/margin
echo "binary size:        $(stat -c %s "$BIN") bytes"
echo "web UI embedded:    $(find web -type f -not -path 'web/vendor/mediapipe/*' | xargs cat | wc -c) bytes of source; text gzip-compressed inside the binary, fonts as they are"
echo "dynamic libraries:  $(ldd "$BIN" | grep -c '=>') ($(ldd "$BIN" | awk '/=>/ {print $1}' | tr '\n' ' '))"
python3 - "$BIN" <<'PY'
import subprocess, sys, time, os, tempfile, statistics, re
b = sys.argv[1]
ts = []
for _ in range(20):
    t = time.perf_counter(); subprocess.run([b, '--version'], stdout=subprocess.DEVNULL); ts.append((time.perf_counter() - t) * 1000)
print(f"process start:      {statistics.median(ts):.2f} ms (median of 20 runs of --version)")
d = tempfile.mkdtemp()
env = dict(os.environ, MARGIN_DATA_DIR=d + '/d', MARGIN_STATE_DIR=d + '/s', MARGIN_CACHE_DIR=d + '/c', MARGIN_CONFIG_DIR=d + '/f', MARGIN_PORT='0')
ls = []
for _ in range(5):
    t = time.perf_counter(); p = subprocess.Popen([b, 'serve'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, text=True)
    line = p.stdout.readline(); ls.append((time.perf_counter() - t) * 1000)
    time.sleep(0.3)
    rss = int(re.search(r'VmRSS:\s+(\d+)', open(f'/proc/{p.pid}/status').read()).group(1)); thr = int(re.search(r'Threads:\s+(\d+)', open(f'/proc/{p.pid}/status').read()).group(1))
    p.terminate(); p.wait()
print(f"server listening:   {statistics.median(ls):.2f} ms after exec (median of 5)")
print(f"server idle memory: {rss} kB resident, {thr} threads")
PY
