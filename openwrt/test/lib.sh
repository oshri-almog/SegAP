# Shared by the host-side test scripts (sourced). Docker runs the checks; nothing here touches a router.

# Git Bash on Windows: keep container paths as they are, give Docker Windows paths for the host side.
export MSYS_NO_PATHCONV=1
TEST_DIR=$(cd "$(dirname "$0")" && pwd)
OPENWRT_DIR=$(cd "$TEST_DIR/.." && pwd)
NODE_IMAGE=${NODE_IMAGE:-node:22-alpine}

hostpath() {
	if command -v cygpath >/dev/null 2>&1; then cygpath -w "$1"; else printf '%s\n' "$1"; fi
}

# The OpenWrt 22.03 x86_64 rootfs image: OPENWRT_IMAGE, else the GL firmware's release (22.03.4), else the
# closest 22.03 release that can be pulled.
openwrt_image() {
	for img in ${OPENWRT_IMAGE:-} openwrt/rootfs:x86-64-22.03.4 openwrt/rootfs:x86-64-22.03.5 \
		openwrt/rootfs:x86-64-22.03.6 openwrt/rootfs:x86-64-22.03.7 openwrt/rootfs:x86-64-openwrt-22.03; do
		if docker image inspect "$img" >/dev/null 2>&1 || docker pull -q "$img" >/dev/null 2>&1; then
			printf '%s\n' "$img"
			return 0
		fi
	done
	echo "no OpenWrt 22.03 rootfs image could be found or pulled (set OPENWRT_IMAGE)" >&2
	return 1
}

# A fresh scratch folder (removed on exit by the caller's trap).
scratch() {
	d=$(mktemp -d 2>/dev/null || mktemp -d -t segap-test)
	printf '%s\n' "$d"
}
