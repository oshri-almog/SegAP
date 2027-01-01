#!/bin/bash
# Builds 8192cu.ko from src/8192cu at its commit plus 0001.patch.
# The build folder is fixed on purpose: the paths of the sources get into the module.
set -e
P=$(cd "$(dirname "$0")" && pwd)
U=$(cd "$P/../.." && pwd)
C=e5c01a328d2a17f6e6553e30c9cf546076d61021
B=$P/build
export PATH=$U/tc:$U/clang/bin:$PATH LC_ALL=C
rm -rf "$B"; mkdir "$B"
git -C "$U/src/8192cu" archive $C | tar x -C "$B"
cd "$B"
GIT_CEILING_DIRECTORIES=$P git apply --whitespace=nowarn "$P/0001.patch"
make ARCH=arm64 CC=clang-9 CLANG_TRIPLE=aarch64-linux-gnu- CROSS_COMPILE=aarch64-linux-gnu- \
	KSRC="$U/out" KVER=4.14.133 KCFLAGS="-Wno-error" -j4 modules > "$P/build.log" 2>&1 \
	|| { tail -30 "$P/build.log"; exit 1; }
python3 "$U/chk.py" "$B/8192cu.ko"	#the unstripped one: with the struct layouts
cp 8192cu.ko "$P/8192cu.ko.debug"
llvm-strip --strip-debug -o "$P/8192cu.ko" 8192cu.ko 2>/dev/null \
	|| aarch64-linux-gnu-strip --strip-debug -o "$P/8192cu.ko" 8192cu.ko
cd "$P"; rm -rf "$B"
python3 "$U/chk.py" "$P/8192cu.ko"
sha256sum 8192cu.ko 8192cu.ko.debug
