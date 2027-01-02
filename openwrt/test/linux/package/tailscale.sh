#!/bin/sh
# In debian:trixie, with the internet: fetches the Tailscale that SegAP installs on a board (ts/bin.go: its version and the checksums
# of its packages) and compares its programs with the list by which the package knows them again when it is upgraded
# (package/linux/files/usr/lib/segap/tailscale/SHA256SUMS). The programs for this PC stay in segapd/dist/pi-test/tailscale, for the
# virtual machine. Nobody logs in anywhere.
#
#   docker run --rm -v <repository>:/src debian:trixie sh /src/openwrt/test/linux/package/tailscale.sh
set -eu
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
cd "$(dirname "$0")/../../.."
LIST=package/linux/files/usr/lib/segap/tailscale/SHA256SUMS
OUT=segapd/dist/pi-test/tailscale
BIN=segapd/internal/ts/bin.go
V=$(sed -n 's/^const PinnedVersion = "\(.*\)"$/\1/p' $BIN)
command -v curl >/dev/null || { apt-get -qq update; apt-get -qq install -y --no-install-recommends curl ca-certificates; } >/dev/null 2>&1
T=$(mktemp -d)
rm -rf $OUT
mkdir -p $OUT
for arch in arm64 amd64; do
	p=tailscale_${V}_$arch
	curl -fsSL --retry 3 -o "$T/$p.tgz" "https://pkgs.tailscale.com/stable/$p.tgz"
	echo "$(sed -n "s/^\t\"$arch\": *\"\([0-9a-f]*\)\",\$/\1/p" $BIN)  $T/$p.tgz" | sha256sum -c --quiet
	tar -xzf "$T/$p.tgz" -C "$T" "$p/tailscale" "$p/tailscaled"
	(cd "$T" && sha256sum "$p/tailscale" "$p/tailscaled") >> "$T/sums"
done
cp "$T/tailscale_${V}_amd64/tailscale" "$T/tailscale_${V}_amd64/tailscaled" $OUT/
chmod -R a+rX $OUT
if ! grep -v '^#' $LIST 2>/dev/null | cmp -s - "$T/sums"; then
	echo "FAIL $LIST must have these lines:"
	cat "$T/sums"
	exit 1
fi
echo "ok   Tailscale $V: the programs are those of the list"
