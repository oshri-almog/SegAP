#!/bin/bash
# Rebuilds the mac80211 module set for the car's kernel (4.14.133, arm64).
# Needs: ~/usbwifi/{src/kernel,out,tc,clang} and 0001.patch beside this script.
# Everything is written to $WORK and to the folder of this script; the kernel
# tree and its output folder are only read.
#   ./build.sh         build, compare with chk.py, copy the results here
#   ./build.sh warn    build only, with the warnings the kernel switches off
set -e
export LC_ALL=C TZ=UTC
PKG=$(cd "$(dirname "$0")" && pwd)
TOP=${USBWIFI:-$HOME/usbwifi}
KSRC=$TOP/src/kernel
OUT=$TOP/out
WORK=${WORK:-$TOP/mac-build}
COMMIT=9d88b309b1eaf38f7bdf910f094af530d3178fe7
export PATH=$TOP/tc:$TOP/clang/bin:$PATH
export KBUILD_BUILD_USER=build KBUILD_BUILD_HOST=build KBUILD_BUILD_TIMESTAMP='2026-12-27'

rm -rf "$WORK"; mkdir -p "$WORK"
git -C "$KSRC" archive $COMMIT net/mac80211 crypto/ccm.c \
	drivers/net/wireless/ath drivers/net/wireless/ralink/rt2x00 | tar -x -C "$WORK"
find "$WORK/drivers/net/wireless/ath" -mindepth 1 -maxdepth 1 -type d ! -name ath9k -exec rm -r {} +
patch -d "$WORK" -p1 -s -E --no-backup-if-mismatch < "$PKG/0001.patch"

KC=-Wno-error
[ "$1" = warn ] && KC="-Wno-error -Wuninitialized -Wconditional-uninitialized -Wsometimes-uninitialized -Wformat -Wimplicit-function-declaration -Wint-conversion -Wincompatible-pointer-types -Wenum-conversion -Wenum-compare -Wframe-larger-than=1024 -Wtautological-compare -Wself-assign -Wlogical-not-parentheses -Wsizeof-pointer-memaccess -Warray-bounds -Wshift-count-overflow -Wconstant-conversion -Wbool-conversion -Wpointer-bool-conversion -Wunused-result"
make -C "$KSRC" O="$OUT" M="$WORK" ARCH=arm64 CC=clang-9 HOSTCC=gcc \
	CLANG_TRIPLE=aarch64-linux-gnu- CROSS_COMPILE=aarch64-linux-gnu- \
	KCFLAGS="$KC" -j4 modules > "$WORK/make.log" 2>&1 || { tail -30 "$WORK/make.log"; exit 1; }
grep -iE 'warning|error|undefined' "$WORK/make.log" | grep -v 'RWX' || true
[ "$1" = warn ] && exit 0

L="crypto/ccm net/mac80211/mac80211 drivers/net/wireless/ath/ath
drivers/net/wireless/ath/ath9k/ath9k_hw drivers/net/wireless/ath/ath9k/ath9k_common
drivers/net/wireless/ath/ath9k/ath9k_htc drivers/net/wireless/ralink/rt2x00/rt2x00lib
drivers/net/wireless/ralink/rt2x00/rt2x00usb drivers/net/wireless/ralink/rt2x00/rt2800lib
drivers/net/wireless/ralink/rt2x00/rt2800usb"
KO=
for m in $L; do
	KO="$KO $WORK/$m.ko"
	n=$(basename $m).ko
	cp "$WORK/$m.ko" "$PKG/$n.debug"
	aarch64-linux-gnu-objcopy --strip-debug "$WORK/$m.ko" "$PKG/$n"
done
python3 "$TOP/chk.py" $KO | tee "$PKG/chk.txt"
( cd "$PKG" && sha256sum *.ko > SHA256SUMS && cat SHA256SUMS )
