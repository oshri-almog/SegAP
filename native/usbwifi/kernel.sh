#!/bin/bash
# Builds the kernel tree that the drivers are compiled against: out/ in the work folder, from src/kernel and car.config
# (see "Building" in README.md). Nothing of that kernel is installed anywhere: the drivers need its headers,
# its configuration and its symbol checksums.
#
#   native/usbwifi/kernel.sh [make targets, default: Image modules]
#
# The work folder is ~/usbwifi, or $USBWIFI. JOBS: how many compilers at once (default: one per processor).
set -euo pipefail
export LC_ALL=C
HERE=$(cd "$(dirname "$0")" && pwd)
W=${USBWIFI:-$HOME/usbwifi}
K=$W/src/kernel
COMMIT=9d88b309b1eaf38f7bdf910f094af530d3178fe7
[ "$(git -C "$K" rev-parse HEAD)" = $COMMIT ] || { echo "kernel.sh: $K is not at commit $COMMIT" >&2; exit 1; }

# The old scripts of this kernel call "python", and the drivers' build scripts look for a "clang" here.
mkdir -p "$W/tc" "$W/out"
[ -e "$W/tc/python" ] || ln -s "$(command -v python3)" "$W/tc/python"
[ -e "$W/tc/clang" ] || ln -s "$W/clang/bin/clang-9" "$W/tc/clang"
export PATH=$W/tc:$W/clang/bin:$PATH

touch "$K/.scmversion"   # (else the release would be "4.14.133+", and the target's kernel refuses such modules)
# HOSTCFLAGS: for the kernel's own build tools, which today's gcc would not compile. -Wno-error: this source has warnings.
build() {
  make -C "$K" O="$W/out" ARCH=arm64 CC=clang-9 HOSTCC=gcc \
    CLANG_TRIPLE=aarch64-linux-gnu- CROSS_COMPILE=aarch64-linux-gnu- \
    HOSTCFLAGS="-fcommon -Wno-implicit-function-declaration -Wno-int-conversion -Wno-implicit-int" \
    KCFLAGS=-Wno-error -j"${JOBS:-$(nproc)}" "$@"
}
cp "$HERE/car.config" "$W/out/.config"
build olddefconfig   # (drops the options that this source doesn't have, touch screens for example)
[ $# -gt 0 ] || set -- Image modules
build "$@"
