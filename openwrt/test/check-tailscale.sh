#!/bin/sh
# check-tailscale.sh <dir>: the real tailscaled per network (P3), run by the real segapd (x86_64 build), in a
# privileged OpenWrt 22.03 x86_64 container with an ext4 volume as its "SD card" (container/tailscale.sh).
#
# <dir> (or $TS_DIR) holds the official packages from pkgs.tailscale.com, kept out of the repository:
#   tailscale_1.106.6_amd64.tgz   required (SegAP's pinned version)
#   tailscale_1.32.3_amd64.tgz    optional (GL's version: the "router's own" path, its state on flash)
# Their SHA-256 must match the published ones (checked here first). The container needs the internet: the node
# must reach Tailscale's control server and show a login link.
set -eu
. "$(dirname "$0")/lib.sh"

TS_DIR=${1:-${TS_DIR:-}}
[ -n "$TS_DIR" ] && [ -f "$TS_DIR/tailscale_1.106.6_amd64.tgz" ] || {
	echo "usage: check-tailscale.sh <dir with tailscale_1.106.6_amd64.tgz [and tailscale_1.32.3_amd64.tgz]>" >&2
	exit 2
}
# The published SHA-256 (https://pkgs.tailscale.com/stable/<file>.sha256).
check_sum() { # check_sum <file> <sha256>
	got=$(sha256sum "$1" | cut -d' ' -f1)
	if [ "$got" != "$2" ]; then
		echo "check-tailscale: $1 doesn't match its published SHA-256 ($got)" >&2
		exit 1
	fi
	echo "== $(basename "$1"): SHA-256 OK"
}
check_sum "$TS_DIR/tailscale_1.106.6_amd64.tgz" c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7
[ -f "$TS_DIR/tailscale_1.32.3_amd64.tgz" ] &&
	check_sum "$TS_DIR/tailscale_1.32.3_amd64.tgz" d1d7fce17b5e076982b691d639a6f2844cf0fad06d4cee6cb8dfb88632033342

SEGAPD_DIST=$OPENWRT_DIR/segapd/dist
if [ ! -f "$SEGAPD_DIST/segapd-x86_64" ]; then
	echo "== no segapd x86_64 build: building it"
	SKIP_TESTS=1 sh "$OPENWRT_DIR/segapd/build.sh"
fi
IMAGE=$(openwrt_image)
VOL=segap-ts-sd-$$
docker volume create "$VOL" >/dev/null
trap 'docker volume rm -f "$VOL" >/dev/null 2>&1' EXIT
echo "== real tailscaled in $IMAGE (SD card: volume $VOL)"
docker run --rm --privileged \
	-v "$VOL:/mnt/segap" \
	-v "$(hostpath "$TS_DIR"):/p3:ro" \
	-v "$(hostpath "$TEST_DIR"):/segap-test:ro" \
	-v "$(hostpath "$SEGAPD_DIST"):/segapd-dist:ro" \
	"$IMAGE" /bin/sh /segap-test/container/tailscale.sh
