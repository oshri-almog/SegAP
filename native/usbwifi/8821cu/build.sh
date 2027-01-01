#!/bin/bash
# Recreates 8821cu.ko (USB 0bda:c811, RTL8811CU/RTL8821CU) for the head unit
# kernel 4.14.133 arm64 from the upstream sources plus 0001.patch.
# Usage: bash build.sh            result next to this script (*.ko, *.ko.debug)
#        bash build.sh <folder>   result there
# The kernel tree in $U/out and the sources in $U/src are only read.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
U=${U:-$HOME/usbwifi}
OUT=${1:-$HERE}
SRC=$U/src/8821cu-b
COMMIT=bda65aac150d2cde0df9603206eec23a6f3b77c4
NAME=8821cu
# fixed path: it is part of the file (assert file names, debug info)
W=$U/build/$NAME
JOBS=${JOBS:-4}

export PATH=$U/tc:$U/clang/bin:$PATH LC_ALL=C TZ=UTC
rm -rf "$W"; mkdir -p "$W" "$OUT"
git -C "$SRC" archive "$COMMIT" | tar -x -C "$W"
patch -d "$W" -p1 -s --no-backup-if-mismatch < "$HERE/0001.patch"

make -C "$W" ARCH=arm64 CC=clang-9 CLANG_TRIPLE=aarch64-linux-gnu- \
	CROSS_COMPILE=aarch64-linux-gnu- KSRC="$U/out" KVER=4.14.133 \
	KCFLAGS="-Wno-error -Wall -Wuninitialized -Wno-unused-variable -Wno-unused-function" \
	-j"$JOBS" modules > "$W.log" 2>&1 || { tail -40 "$W.log"; exit 1; }

# warnings that matter (the option names clang 9 does not know are noise)
grep "warning:" "$W.log" | grep -v "unknown warning option" || echo "no compiler warnings"

cp "$W/$NAME.ko" "$OUT/$NAME.ko.debug"
llvm-objcopy --strip-debug "$W/$NAME.ko" "$OUT/$NAME.ko"
chmod 644 "$OUT/$NAME.ko" "$OUT/$NAME.ko.debug"
# the module as linked, with debug info: only so the struct layouts are compared too
python3 "$U/chk.py" "$W/$NAME.ko"
( cd "$OUT" && ls -l $NAME.ko $NAME.ko.debug && sha256sum $NAME.ko $NAME.ko.debug )
