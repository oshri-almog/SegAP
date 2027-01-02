#!/bin/sh
# Builds what these tests install, into segapd/dist/pi-test (README.md). In Git Bash or on Linux, with git and Docker:
#   0.9.2-1  the package as it was before heat protection, the driver tool and the USB port were in it
#   0.9.3-1, 0.9.4-1  this source, of which a copy also gets the command "segapd usbport" as long as cmd/segapd-pi hasn't it
#   arm64    this source as it is
#
#   packages.sh            all of it. With PAGE=1 those for amd64 have the web page, which "build-pi.sh gui" has made before
#   packages.sh prepare    only the copies, in segapd/dist/pi-src; then "sh build-all.sh" in its openwrt/segapd, in golang:alpine
set -eu
cd "$(dirname "$0")/../../.."
BEFORE=2639028
T=segapd/dist/pi-src
rm -rf "$T"
mkdir -p "$T/openwrt" "$T/old" "$T/asis" segapd/dist/pi-test
echo "module pi-src" > "$T/go.mod" # so that "go vet ./..." and "go test ./..." of segapd pass over the copies
(cd .. && git archive $BEFORE openwrt/segapd openwrt/package) | tar -xf - -C "$T/old"
tar -cf - --exclude=./segapd/dist --exclude=./package/dist ./segapd ./package | tar -xf - -C "$T/openwrt"
cp ../LICENSE* ../COPYING "$T/" 2>/dev/null || : # the package's licence texts name SegAP's own, once it has one
cp "$T/openwrt/segapd/cmd/segapd-pi/main.go" "$T/asis/main.go"
main=$T/openwrt/segapd/cmd/segapd-pi/main.go
if ! grep -q 'case "usbport":' "$main"; then
	echo "note cmd/segapd-pi has no \"usbport\" yet: the copy gets it"
	awk '
		/internal\/linux\/users"/ { sub(/users"/, "usbport\""); print; sub(/usbport"/, "users\"") }
		/^\t\tcase "webui":/ { print "\t\tcase \"usbport\":\n\t\t\tos.Exit(usbport.Main(args[1:], version))" }
		{ print }' "$main" > "$T/main.go"
	mv "$T/main.go" "$main"
fi
cat > "$T/openwrt/segapd/build-all.sh" <<'END2'
set -eu
export SKIP_TESTS=1 GOFLAGS="${GOFLAGS:-} -buildvcs=false"
out=$(cd ../.. && pwd)/out
rm -rf "$out"
mkdir -p "$out"
one() { SEGAP_VERSION=$1 sh build-pi.sh deb ${3---no-gui} --arch "$2" && cp dist/pi-test/segap_*_"$2".deb "$out/"; }
[ "${PAGE:-}" = 1 ] && page= || page=--no-gui
one 0.9.3-1 amd64 "$page"
one 0.9.4-1 amd64 "$page"
(cd ../../old/openwrt/segapd && one 0.9.2-1 amd64)
cp ../../asis/main.go cmd/segapd-pi/main.go
one 0.9.4-1 arm64
END2
[ "${1:-}" != prepare ] || exit 0
root=$(cd "$T" && { pwd -W 2>/dev/null || pwd; })
MSYS_NO_PATHCONV=1 docker run --rm -e PAGE="${PAGE:-}" -v "$root:/src" -v segap-gomod:/go/pkg/mod -v segap-gocache:/root/.cache/go-build \
	-w /src/openwrt/segapd golang:alpine sh build-all.sh
rm -f segapd/dist/pi-test/segap_*.deb
cp "$T"/out/*.deb segapd/dist/pi-test/
