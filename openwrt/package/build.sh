#!/bin/sh
# Builds the SegAP packages into openwrt/package/dist/, with Docker and without the OpenWrt SDK:
#
#   segap_<version>_mipsel_24kc.ipk   segapd + init script + hotplug script (GL-MT1300 and other mt7621 routers)
#   segap_<version>_mips_24kc.ipk     the same for big-endian MIPS (GL-AR300M, ath79)
#   segap-lite_<version>_all.ipk      the lite edition: segapd in Lua on lua-eco, for routers with little flash
#   segap-launcher_<version>_all.ipk  the full edition from SegAP storage: the scripts and a launcher that runs
#                                     <storage>/segap/bin/segapd (routers with little flash, a USB drive or SD card)
#   luci-app-segap_<version>_all.ipk  the LuCI pages, the rpcd plugin and its ACL
#
# Steps: (1) openwrt/segapd/build.sh, if present, cross-compiles segapd; (2) a Debian container stages the files
# with their final modes and packs each .ipk like OpenWrt's ipkg-build (assemble.sh, ipkg-build.sh); (3)
# segap-lite/build.sh packs the lite edition (an Alpine container: Lua 5.3 strips the sources).
#
# Environment:
#   SEGAP_VERSION        package version (default: the VERSION file, e.g. 0.1.0-1)
#   SEGAPD_MIPSEL        segapd binary for mipsel_24kc (default: found in segapd's build output)
#   SEGAPD_MIPS          segapd binary for mips_24kc
#   SKIP_SEGAPD_BUILD=1  don't run segapd/build.sh (use binaries already built)
#   REQUIRE_SEGAPD=1     fail when a segapd binary is missing (default: build only what can be built)
#   SKIP_LITE=1          don't build segap-lite
#   BUILD_IMAGE          container image (default debian:trixie-slim: GNU tar, gzip, sed)
set -eu

PKG_DIR=$(cd "$(dirname "$0")" && pwd)
OPENWRT_DIR=$(cd "$PKG_DIR/.." && pwd)
SEGAPD_DIR=$OPENWRT_DIR/segapd
DIST=$PKG_DIR/dist
VERSION=${SEGAP_VERSION:-$(tr -d ' \r\n' < "$PKG_DIR/VERSION")}
IMAGE=${BUILD_IMAGE:-debian:trixie-slim}

# Docker on Windows (Git Bash): container paths must not be rewritten, host paths must be Windows paths.
export MSYS_NO_PATHCONV=1
hostpath() {
	if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s\n' "$1"; fi
}

# (1) segapd
if [ -z "${SKIP_SEGAPD_BUILD:-}" ] && [ -f "$SEGAPD_DIR/build.sh" ]; then
	echo "== segapd: $SEGAPD_DIR/build.sh"
	(cd "$SEGAPD_DIR" && sh ./build.sh)
fi

is_elf() {
	[ -f "$1" ] && [ "$(head -c 4 "$1" | od -An -c | tr -d ' \n')" = '177ELF' ]
}

# The first ELF file matching one of the names (exact names first) in segapd's usual output folders
# (segapd/build.sh writes dist/segapd-<arch>).
find_bin() {
	for dir in "$SEGAPD_DIR/dist" "$SEGAPD_DIR/out" "$SEGAPD_DIR/build" "$SEGAPD_DIR/bin"; do
		[ -d "$dir" ] || continue
		for pat in "$@"; do
			for f in "$dir"/$pat; do
				is_elf "$f" && { printf '%s\n' "$f"; return 0; }
			done
		done
	done
	return 0
}
MIPSEL=${SEGAPD_MIPSEL:-$(find_bin segapd-mipsel_24kc segapd_mipsel_24kc 'segapd*-mipsle' 'segapd*-mipsel' 'mipsle*/segapd' 'mipsel*/segapd')}
MIPS=${SEGAPD_MIPS:-$(find_bin segapd-mips_24kc segapd_mips_24kc 'segapd*-mips' 'segapd*_mips' 'mips/segapd' 'mips_24kc/segapd')}

rm -rf "$DIST"
mkdir -p "$DIST/.bin"
for pair in "mipsel_24kc:$MIPSEL" "mips_24kc:$MIPS"; do
	arch=${pair%%:*}
	bin=${pair#*:}
	if [ -n "$bin" ] && ! is_elf "$bin"; then
		echo "build.sh: $bin is not an ELF binary" >&2
		exit 1
	fi
	if [ -n "$bin" ] && [ -f "$bin" ]; then
		echo "== segapd for $arch: $bin"
		cp "$bin" "$DIST/.bin/segapd-$arch"
	elif [ -n "${REQUIRE_SEGAPD:-}" ]; then
		echo "build.sh: no segapd binary for $arch (set SEGAPD_${arch%%_*} or build segapd first)" >&2
		exit 1
	else
		echo "== segapd for $arch: none found, segap_${VERSION}_$arch.ipk is skipped" >&2
	fi
done

# (2) the packages
EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$OPENWRT_DIR" log -1 --format=%ct 2>/dev/null || date +%s)}
echo "== packing $VERSION in $IMAGE"
docker run --rm \
	-v "$(hostpath "$OPENWRT_DIR"):/src:ro" \
	-v "$(hostpath "$DIST"):/out" \
	-e VERSION="$VERSION" -e SOURCE_DATE_EPOCH="$EPOCH" \
	"$IMAGE" sh /src/package/assemble.sh
rm -rf "$DIST/.bin"

# (3) segap-lite (Lua, Architecture: all; its own dist folder, copied here)
if [ -z "${SKIP_LITE:-}" ] && [ -f "$PKG_DIR/segap-lite/build.sh" ]; then
	echo "== segap-lite"
	SEGAP_LITE_VERSION=$VERSION SOURCE_DATE_EPOCH=$EPOCH sh "$PKG_DIR/segap-lite/build.sh"
	cp "$PKG_DIR"/segap-lite/dist/segap-lite_"$VERSION"_all.ipk "$DIST/"
fi

# (4) for a release: the installer (this version's), the unpacked segapd binaries the launcher puts on storage,
# and SHA256SUMS (the installer checks every file it downloads against it)
sed -e 's/\r$//' -e "s/@VERSION@/$VERSION/g" "$PKG_DIR/install.sh" > "$DIST/install.sh"
for arch in mipsel_24kc mips_24kc aarch64; do
	u=$(find_bin "segapd-$arch-unpacked")
	[ -n "$u" ] && cp "$u" "$DIST/segapd-$arch-unpacked"
done
(cd "$DIST" && sha256sum -- *.ipk install.sh segapd-*-unpacked 2>/dev/null | sed 's/ \*/  /' > SHA256SUMS)

echo "== $DIST"
ls -l "$DIST"
