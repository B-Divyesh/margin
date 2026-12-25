#!/usr/bin/env python3
# Usage: python3 native/tests/tools/evict-fonts.py [MORE_FILES...]
# evict-fonts.py - drop the system font files and margin-native's binary from the page cache
# (posix_fadvise DONTNEED: clean pages not mapped by a process are dropped; nothing else
# changes). Prints how many files and bytes were advised.
import os, subprocess, sys
files = subprocess.run(["fc-list", "--format", "%{file}\n"], capture_output=True, text=True).stdout.split("\n")
files = sorted(set(f for f in files if f))
files += sys.argv[1:]
n = b = 0
for f in files:
    try:
        fd = os.open(f, os.O_RDONLY)
    except OSError:
        continue
    try:
        size = os.fstat(fd).st_size
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
        n += 1; b += size
    finally:
        os.close(fd)
print(f"advised {n} files, {b/1e6:.0f} MB")
