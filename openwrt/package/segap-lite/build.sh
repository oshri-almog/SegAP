#!/bin/sh
# Builds segap-lite_<version>_all.ipk into openwrt/package/segap-lite/dist/, with Docker:
#   - the Lua sources (openwrt/segap-lite/src) lose their comments and indentation (strip.lua; each must still
#     compile) and go into one gzip'd tar, /usr/lib/segap-lite/segapd.tgz, which the launcher /usr/sbin/segapd
#     unpacks to RAM at its first run per boot;
#   - the init script, hotplug scripts, fastcall.sh, udhcpc.sh and keep.d file are the segap package's own
#     (openwrt/package/segap/files, read only), so LuCI and the scripts work unchanged;
#   - packed like OpenWrt's ipkg-build (openwrt/package/ipkg-build.sh, read only).
# Environment: SEGAP_LITE_VERSION (default: openwrt/package/VERSION), SOURCE_DATE_EPOCH, BUILD_IMAGE (alpine:3.20).
set -eu
export MSYS_NO_PATHCONV=1
HERE=$(cd "$(dirname "$0")" && pwd)
OPENWRT_DIR=$(cd "$HERE/../.." && pwd)
VERSION=${SEGAP_LITE_VERSION:-$(tr -d ' \r\n' < "$OPENWRT_DIR/package/VERSION")}
EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$OPENWRT_DIR" log -1 --format=%ct 2>/dev/null || date +%s)}
IMAGE=${BUILD_IMAGE:-alpine:3.20}
hostpath() { if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s\n' "$1"; fi; }

mkdir -p "$HERE/dist"
docker run --rm -e VERSION="$VERSION" -e SOURCE_DATE_EPOCH="$EPOCH" \
	-v "$(hostpath "$OPENWRT_DIR"):/src:ro" -v "$(hostpath "$HERE/dist"):/out" "$IMAGE" sh -euc '
	apk add -q lua5.3 tar gzip >/dev/null 2>&1 || { apk update -q >/dev/null; apk add -q lua5.3 tar gzip >/dev/null; }
	P=/src/package/segap-lite
	ST=$(mktemp -d)
	CODE=$ST/code
	ROOT=$ST/root
	mkdir -p "$CODE/sg" "$ROOT/CONTROL" "$ROOT/usr/sbin" "$ROOT/usr/lib/segap-lite" "$ROOT/etc/segap"
	lua5.3 "$P/strip.lua" /src/segap-lite/src/segapd.lua "$CODE/segapd.lua"
	for f in /src/segap-lite/src/sg/*.lua; do lua5.3 "$P/strip.lua" "$f" "$CODE/sg/$(basename "$f")"; done
	printf "return \"%s\"\n" "$VERSION" > "$CODE/sg/version.lua"
	TAR="tar --format=gnu --numeric-owner --owner=0 --group=0 --sort=name --mtime=@$SOURCE_DATE_EPOCH"
	( cd "$CODE" && $TAR -cf - segapd.lua sg ) | gzip -n9 > "$ROOT/usr/lib/segap-lite/segapd.tgz"
	printf "%s\n" "$VERSION" > "$ROOT/usr/lib/segap-lite/version"
	cp -R /src/package/segap/files/. "$ROOT/"
	cp "$P/segapd" "$ROOT/usr/sbin/segapd"
	sed -e "s/@VERSION@/$VERSION/" -e "s/@SIZE@/0/" "$P/control" > "$ROOT/CONTROL/control"
	cp "$P/conffiles" "$P/postinst" "$P/prerm" "$P/postrm" "$ROOT/CONTROL/"
	find "$ROOT" -type f ! -name "*.tgz" -exec sed -i "s/\r$//" {} +
	find "$ROOT" -type d -exec chmod 0755 {} +
	find "$ROOT" -type f -exec chmod 0644 {} +
	chmod 0755 "$ROOT/usr/sbin/segapd" "$ROOT/etc/init.d/segap" "$ROOT/usr/libexec/segap/udhcpc.sh" \
		"$ROOT/usr/libexec/segap/fastcall.sh" "$ROOT/CONTROL/postinst" "$ROOT/CONTROL/prerm" "$ROOT/CONTROL/postrm"
	chmod 0700 "$ROOT/etc/segap"
	rm -f /out/segap-lite_*_all.ipk
	ipk=$(sh /src/package/ipkg-build.sh "$ROOT" /out)
	echo "== $ipk"
	echo "   the Lua code: $(cat /src/segap-lite/src/segapd.lua /src/segap-lite/src/sg/*.lua | wc -c) bytes in the repo," \
		"$(cat "$CODE/segapd.lua" "$CODE"/sg/*.lua | wc -c) stripped (unpacked to RAM), $(wc -c < "$ROOT/usr/lib/segap-lite/segapd.tgz") bundled"
	echo "   files installed (bytes):"
	( cd "$ROOT" && find . -path ./CONTROL -prune -o -type f -print | sort | while read -r f; do printf "     %7d  %s\n" "$(wc -c < "$f")" "${f#.}"; done )
	echo "   installed: $(cd "$ROOT" && find . -path ./CONTROL -prune -o -type f -print | xargs cat | wc -c) bytes in files;" \
		"opkg Installed-Size $(sed -n "s/^Installed-Size: //p" "$ROOT/CONTROL/control") (with tar headers); the .ipk: $(wc -c < "$ipk") bytes"
'
