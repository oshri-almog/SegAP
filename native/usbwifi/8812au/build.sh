#!/bin/bash
# Builds 8812au.ko for the head unit's kernel 4.14.133 from src/8812au-b + 0001.patch.
# Reads ~/usbwifi/{src,out,tc,clang}; writes only its work folder and this folder.
# Loads nothing. Use: bash build.sh [output folder, default: this folder]
set -euo pipefail
P=$(cd "$(dirname "$0")" && pwd); O=${1:-$P}; mkdir -p "$O"; O=$(cd "$O" && pwd)
B=$HOME/usbwifi; W=$B/wk-8812/pkgbuild          # fixed path: it is part of the debug info
C=4722250273e4316daf9d8688e9916ea94c36a5ff
export PATH=$B/tc:$B/clang/bin:$PATH LC_ALL=C
rm -rf "$W"
git clone -q --no-hardlinks "$B/src/8812au-b" "$W"
cd "$W"; git -c advice.detachedHead=false checkout -q $C; git apply --whitespace=nowarn "$P/0001.patch"
make ARCH=arm64 CC=clang-9 CLANG_TRIPLE=aarch64-linux-gnu- CROSS_COMPILE=aarch64-linux-gnu- \
  KSRC="$B/out" KVER=4.14.133 \
  KCFLAGS="-Wall -Wextra -Wno-unused-parameter -Wno-sign-compare -Wno-missing-field-initializers -Wno-unused-variable -Wno-unused-function -Wframe-larger-than=1024 -Wno-error" \
  -j4 modules > "$W.log" 2>&1 || { tail -30 "$W.log"; exit 1; }
grep 'warning:' "$W.log" || true
cp 8812au.ko "$O/8812au.ko.debug"
aarch64-linux-gnu-objcopy --strip-debug 8812au.ko "$O/8812au.ko"
cd "$O"; sha256sum 8812au.ko 8812au.ko.debug; ls -l 8812au.ko 8812au.ko.debug
