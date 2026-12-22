#!/bin/sh
# check-lite.sh: every check of segap-lite (P7), with Docker; nothing here touches a router.
#   1. golden parity: the Lua renderer and engine against segapd/testdata/golden (plain Lua 5.3)
#   2. unit tests (plain Lua 5.3)
#   3. the package (package/segap-lite/build.sh), then in the OpenWrt 22.03 x86-64 container: install with opkg,
#      the real daemon on lua-eco (built by build-eco.sh: the router's 2023-12-17 snapshot), the local API,
#      apply/confirm/rollback, stop, the management agent against a fake server, RSS, removal (container.sh)
#   4. the board console on a pseudo-terminal (eco.termios and stty) and the board API (console.sh)
set -eu
. "$(dirname "$0")/../lib.sh"
TEST_DIR=$(cd "$(dirname "$0")/.." && pwd)
OPENWRT_DIR=$(cd "$TEST_DIR/.." && pwd)
LITE_DIR=$OPENWRT_DIR/segap-lite
rc=0

echo "== 1. golden parity"
docker run --rm -v "$(hostpath "$OPENWRT_DIR"):/src:ro" alpine:3.20 sh -c \
	'apk add -q lua5.3 >/dev/null 2>&1; lua5.3 /src/test/lite/golden.lua /src/segap-lite/src /src/segapd/testdata/golden' || rc=1
echo "== 2. unit tests"
docker run --rm -v "$(hostpath "$OPENWRT_DIR"):/src:ro" alpine:3.20 sh -c \
	'apk add -q lua5.3 >/dev/null 2>&1; lua5.3 /src/test/lite/unit.lua /src/segap-lite/src /src/segapd/testdata/golden' || rc=1
echo "== 3. the package and the container"
sh "$OPENWRT_DIR/package/segap-lite/build.sh"
sh "$TEST_DIR/lite/build-eco.sh"
IMAGE=$(openwrt_image)
docker run --rm --privileged \
	-v segap-lite-eco:/eco:ro \
	-v "$(hostpath "$OPENWRT_DIR/package/segap-lite/dist"):/dist:ro" \
	-v "$(hostpath "$OPENWRT_DIR/package/dist"):/luci:ro" \
	-v "$(hostpath "$TEST_DIR"):/segap-test:ro" \
	-v "$(hostpath "$LITE_DIR/src"):/lite-src:ro" \
	-v "$(hostpath "$OPENWRT_DIR/segapd/testdata/samples"):/samples:ro" \
	"$IMAGE" /bin/sh /segap-test/lite/container.sh || rc=1
echo "== 4. the board console on a pseudo-terminal and the board API (alpine:3.17 + socat + lua-eco)"
docker run --rm -v segap-lite-eco:/eco:ro -v "$(hostpath "$TEST_DIR"):/segap-test:ro" -v "$(hostpath "$LITE_DIR/src"):/lite-src:ro" \
	alpine:3.17 sh /segap-test/lite/console.sh || rc=1
exit $rc
