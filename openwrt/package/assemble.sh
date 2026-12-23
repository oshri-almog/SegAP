#!/bin/sh
# assemble.sh: runs inside the build container (build.sh starts it). Stages the files of each package with
# their final modes and builds the .ipk files with ipkg-build.sh.
#
#   /src  the openwrt/ folder (read-only)
#   /out  where the .ipk files go; /out/.bin/segapd-<arch> are the segapd binaries (if any)
#   VERSION, SOURCE_DATE_EPOCH, ARCHES (default "mipsel_24kc mips_24kc")
set -eu

SRC=/src
OUT=/out
PKG=$SRC/package
ARCHES=${ARCHES:-"mipsel_24kc mips_24kc"}
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

# Text files lose any CR (a Windows checkout must not break the shell scripts on the router).
unix_text() {
	find "$1" -type f | while read -r f; do
		case "$f" in
			*/usr/sbin/segapd|*.gz) ;;
			*) sed -i 's/\r$//' "$f" ;;
		esac
	done
}

control() {
	# control <template> <dest> <arch>
	sed -e "s/@VERSION@/$VERSION/" -e "s/@ARCH@/$3/" -e "s/@SIZE@/0/" "$1" > "$2"
}

build_segap() {
	arch=$1
	bin=$OUT/.bin/segapd-$arch
	if [ ! -f "$bin" ]; then
		echo "assemble: no segapd binary for $arch ($bin): segap_${VERSION}_$arch.ipk skipped" >&2
		return 0
	fi
	root=$STAGE/segap-$arch
	mkdir -p "$root/CONTROL" "$root/usr/sbin" "$root/etc/segap"
	cp -R "$PKG/segap/files/." "$root/"
	cp "$bin" "$root/usr/sbin/segapd"
	control "$PKG/segap/control" "$root/CONTROL/control" "$arch"
	cp "$PKG/segap/conffiles" "$PKG/segap/postinst" "$PKG/segap/prerm" "$root/CONTROL/"
	unix_text "$root"

	find "$root" -type d -exec chmod 0755 {} +
	find "$root" -type f -exec chmod 0644 {} +
	chmod 0755 "$root/usr/sbin/segapd" "$root/etc/init.d/segap" "$root/usr/libexec/segap/udhcpc.sh" "$root/usr/libexec/segap/fastcall.sh" "$root/CONTROL/postinst" "$root/CONTROL/prerm"
	chmod 0700 "$root/etc/segap"
	sh "$PKG/ipkg-build.sh" "$root" "$OUT"
}

# segap-launcher (Architecture all): the segap package's scripts, and /usr/sbin/segapd as a shell launcher that runs
# the full segapd from SegAP storage (<storage>/segap/bin/segapd).
build_launcher() {
	root=$STAGE/segap-launcher
	mkdir -p "$root/CONTROL" "$root/usr/sbin" "$root/etc/segap"
	cp -R "$PKG/segap/files/." "$root/"
	cp "$PKG/segap-launcher/segapd" "$root/usr/sbin/segapd"
	control "$PKG/segap-launcher/control" "$root/CONTROL/control" all
	cp "$PKG/segap-launcher/conffiles" "$PKG/segap-launcher/postinst" "$PKG/segap-launcher/prerm" "$root/CONTROL/"
	unix_text "$root"
	sed -i -e 's/\r$//' -e "s/^V=@VERSION@$/V=$VERSION/" "$root/usr/sbin/segapd"

	find "$root" -type d -exec chmod 0755 {} +
	find "$root" -type f -exec chmod 0644 {} +
	chmod 0755 "$root/usr/sbin/segapd" "$root/etc/init.d/segap" "$root/usr/libexec/segap/udhcpc.sh" "$root/usr/libexec/segap/fastcall.sh" "$root/CONTROL/postinst" "$root/CONTROL/prerm"
	chmod 0700 "$root/etc/segap"
	ipk=$(sh "$PKG/ipkg-build.sh" "$root" "$OUT")
	echo "$ipk"
	echo "   segap-launcher: $(cd "$root" && find . -path ./CONTROL -prune -o -type f -print | xargs cat | wc -c) bytes in files," \
		"opkg Installed-Size $(sed -n 's/^Installed-Size: //p' "$root/CONTROL/control"), the .ipk $(wc -c < "$ipk") bytes"
}

build_luci() {
	root=$STAGE/luci-app-segap
	mkdir -p "$root/CONTROL" "$root/www"
	cp -R "$SRC/luci-app-segap/htdocs/." "$root/www/"
	cp -R "$SRC/luci-app-segap/root/." "$root/"
	control "$PKG/luci-app-segap/control" "$root/CONTROL/control" all
	cp "$PKG/luci-app-segap/postinst" "$PKG/luci-app-segap/postrm" "$root/CONTROL/"
	unix_text "$root"

	find "$root" -type d -exec chmod 0755 {} +
	find "$root" -type f -exec chmod 0644 {} +
	chmod 0755 "$root/CONTROL/postinst" "$root/CONTROL/postrm"
	sh "$PKG/ipkg-build.sh" "$root" "$OUT"
}

# segap-gl-ui (Architecture all): SegAP's page in GL.iNet's own web UI (GL 4.x). The view is served gzip'd, as
# GL's own views are (/www/views/gl-sdk4-ui-<name>.common.js.gz).
build_glui() {
	root=$STAGE/segap-gl-ui
	mkdir -p "$root/CONTROL" "$root/www/views"
	cp -R "$SRC/gl-segap-ui/root/." "$root/"
	sed 's/\r$//' "$SRC/gl-segap-ui/src/segap-view.js" | gzip -9 -n > "$root/www/views/gl-sdk4-ui-segap.common.js.gz"
	control "$PKG/segap-gl-ui/control" "$root/CONTROL/control" all
	unix_text "$root"

	find "$root" -type d -exec chmod 0755 {} +
	find "$root" -type f -exec chmod 0644 {} +
	sh "$PKG/ipkg-build.sh" "$root" "$OUT"
}

for arch in $ARCHES; do
	build_segap "$arch"
done
build_launcher
build_luci
build_glui
