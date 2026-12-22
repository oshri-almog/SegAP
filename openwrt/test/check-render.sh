#!/bin/sh
# check-render.sh <render-dir>...   checks segapd's render output in an OpenWrt 22.03 container
# check-render.sh --golden          the same for every case under openwrt/segapd/testdata/golden/
#
# A render dir holds what segapd would write for one config: uci.batch (the segap_* sections, as "uci batch"
# input), segap.nft (its nft table), the dnsmasq drop-in (dnsmasq.conf or segap.conf) and, optionally, the ip
# commands (ip.batch, or segapd's commands.sh) with the router's sysinfo.json. On the GL-MT1300's own /etc/config (test/fixtures/mt1300, fake keys) the
# container runs uci batch, fw4 check, nft -c, dnsmasq --test and ip -batch: see container/render.sh. This
# catches the syntax and semantic errors golden files can't (a wrong UCI option, an nft keyword...).
set -eu
. "$(dirname "$0")/lib.sh"

if [ "${1:-}" = "--golden" ]; then
	golden=$OPENWRT_DIR/segapd/testdata/golden
	set --
	for d in "$golden"/*/; do
		[ -d "$d" ] && set -- "$@" "${d%/}"
	done
	if [ $# -eq 0 ]; then
		echo "check-render: no golden cases under $golden yet"
		exit 0
	fi
fi
[ $# -gt 0 ] || { echo "usage: check-render.sh <render-dir>... | --golden" >&2; exit 2; }

IMAGE=$(openwrt_image)
work=$(scratch)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/cases"
for d in "$@"; do
	[ -d "$d" ] || { echo "check-render: $d is not a folder" >&2; exit 2; }
	name=$(basename "$d")
	n=$name; i=2
	while [ -e "$work/cases/$n" ]; do n="$name-$i"; i=$((i + 1)); done
	cp -R "$d" "$work/cases/$n"
done

echo "check-render: $# case(s) in $IMAGE"
# Privileged: nft -c and fw4 check validate in the kernel, and the Tailscale nodes' setup (ts.sh) needs network
# namespaces, mounts and writable sysctls; ip-full for the ip commands comes from the feed if the container can
# reach it (else those checks are skipped).
docker run --rm --privileged \
	-v "$(hostpath "$TEST_DIR"):/segap-test:ro" \
	-v "$(hostpath "$work/cases"):/cases:ro" \
	"$IMAGE" /bin/sh -c '
		mkdir -p /var/lock
		for f in /cases/*/ip.batch /cases/*/ip.cmds /cases/*/commands.sh; do
			[ -f "$f" ] || continue
			(opkg update && opkg install ip-full) >/dev/null 2>&1 || echo "(ip-full not installed: no network?)"
			break
		done
		sh /segap-test/container/render.sh /cases/*'
