#!/bin/bash
# Builds 8192eu.ko for the head unit kernel 4.14.133 (arm64, clang 9.0.3).
# Needs: ~/usbwifi/src/8192eu-a (clone, only read), ~/usbwifi/out (built kernel, only read),
# ~/usbwifi/tc and ~/usbwifi/clang/bin. Result: 8192eu.ko and 8192eu.ko.debug next to this file.
# The build folder has a fixed name because __FILE__ and the debug data contain it.
set -euo pipefail
export LC_ALL=C
W=$HOME/usbwifi
HERE=$(cd "$(dirname "$0")" && pwd)
COMMIT=c1f8f7c7095985c007c2da627d8339a1b99aa46d
B=$W/work/pkg-8192eu-build
export PATH=$W/tc:$W/clang/bin:$PATH

rm -rf "$B"; mkdir -p "$B"
git -C "$W/src/8192eu-a" archive "$COMMIT" | tar -x -C "$B"
cd "$B"
patch -p1 --binary -s < "$HERE/0001.patch"
# No KCFLAGS: the warnings that are errors for this kernel stay errors.
make ARCH=arm64 CC=clang-9 CLANG_TRIPLE=aarch64-linux-gnu- CROSS_COMPILE=aarch64-linux-gnu- \
     KSRC="$W/out" KVER=4.14.133 -j4 modules > "$B.log" 2>&1 || { tail -40 "$B.log"; exit 1; }
cp 8192eu.ko "$HERE/8192eu.ko.debug"
llvm-strip --strip-debug -o "$HERE/8192eu.ko" 8192eu.ko
chmod 644 "$HERE/8192eu.ko" "$HERE/8192eu.ko.debug"
# chk.py needs a name ending in .ko: the unstripped one of the build folder (it has the structures)
python3 "$W/chk.py" "$B/8192eu.ko" | tee "$B.chk"
grep -q "^RESULT OK" "$B.chk"
sha256sum "$HERE/8192eu.ko" "$HERE/8192eu.ko.debug"
