#!/bin/sh
# check-packages.sh [--browser]: checks the built packages (openwrt/package/dist; built first if missing).
#
#   1. node (in a node container): every LuCI JS file compiles the way luci.js loads it, its 'require' lines
#      resolve, the menu and ACL JSON parse (js-check.js)
#   1b. node: the QR encoder (segap/qr.js) decodes back with jsQR (qr-check.js)
#   2. OpenWrt 22.03 x86_64 container: opkg installs segap (mipsel, as files) and luci-app-segap with their
#      dependencies from the 22.03 feeds; files and modes, maintainer scripts, init script (procd JSON, stop),
#      hotplug script, the rpcd plugin through ubus with a stub segapd, the ACL, removal (container/packages.sh)
#      and, with segapd's x86-64 build (segapd/dist), the real daemon: the plugin, the hotplug and udhcpc scripts
#      through its local API on 127.0.0.1 (token, refusals, the fallback to running segapd, timings)
#   3. with --browser: LuCI itself in that container, driven by headless Chromium (check-luci.sh)
# Nothing here touches a router.
set -eu
. "$(dirname "$0")/lib.sh"

BROWSER=0
[ "${1:-}" = "--browser" ] && BROWSER=1
DIST=$OPENWRT_DIR/package/dist
if ! ls "$DIST"/luci-app-segap_*_all.ipk >/dev/null 2>&1; then
	echo "== no packages in $DIST: building them"
	sh "$OPENWRT_DIR/package/build.sh"
fi

rc=0
echo "== 1. LuCI JS and JSON ($NODE_IMAGE)"
docker run --rm -v "$(hostpath "$OPENWRT_DIR"):/src:ro" "$NODE_IMAGE" \
	node /src/test/js-check.js /src/luci-app-segap || rc=1
echo "== 1b. the QR encoder against jsQR (npm, needs the network)"
docker run --rm -v "$(hostpath "$OPENWRT_DIR"):/src:ro" "$NODE_IMAGE" sh -c \
	'mkdir -p /tmp/q && cd /tmp/q && npm init -y >/dev/null && npm install --no-audit --no-fund jsqr@1 >/dev/null 2>&1 && NODE_PATH=/tmp/q/node_modules node /src/test/qr-check.js /src/luci-app-segap' || rc=1

IMAGE=$(openwrt_image)
echo "== 2. packages in $IMAGE"
ls -l "$DIST"/*.ipk
SEGAPD_DIST=$OPENWRT_DIR/segapd/dist
docker run --rm \
	-v "$(hostpath "$TEST_DIR"):/segap-test:ro" \
	-v "$(hostpath "$DIST"):/dist:ro" \
	-v "$(hostpath "$SEGAPD_DIST"):/segapd-dist:ro" \
	"$IMAGE" /bin/sh /segap-test/container/packages.sh || rc=1

if [ $BROWSER = 1 ]; then
	echo "== 3. LuCI in a browser"
	sh "$TEST_DIR/check-luci.sh" || rc=1
fi
exit $rc
