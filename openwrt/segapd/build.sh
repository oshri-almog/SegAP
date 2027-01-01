#!/bin/sh
# Builds segapd in Docker (golang:alpine; no Go needed on the host):
#   dist/segapd-mipsel_24kc   GL-MT1300 (ramips/mt7621), UPX
#   dist/segapd-mips_24kc     GL-AR300M (ath79), UPX
#   dist/segapd-<arch>-unpacked  the same without UPX, for SegAP storage (segap-launcher): no unpacking at each run,
#                             its code paged in from the drive instead of held unpacked in RAM
#   dist/segapd-x86_64        for the OpenWrt container check, not packed
#   dist/segapd-x86_64-upx    the same, packed like the router builds (start-up timing in the container check)
# Runs the tests first (SKIP_TESTS=1 skips them). VERSION=... sets the version (default: ../package/VERSION, else git).
set -e
cd "$(dirname "$0")"

if [ -z "$SEGAPD_IN_DOCKER" ]; then
	if [ -z "$VERSION" ] && [ -s ../package/VERSION ]; then
		VERSION=$(head -n1 ../package/VERSION | tr -d ' \r\n') # the ipk's version
	fi
	if [ -z "$VERSION" ]; then
		VERSION=$(git describe --tags --always --dirty 2>/dev/null || echo dev)
	fi
	# Git Bash on Windows: give Docker a Windows path and keep MSYS from rewriting the container paths.
	HOST_DIR=$(pwd -W 2>/dev/null || pwd)
	MSYS_NO_PATHCONV=1 exec docker run --rm \
		-e SEGAPD_IN_DOCKER=1 -e VERSION="$VERSION" -e SKIP_TESTS="$SKIP_TESTS" \
		-v "$HOST_DIR:/src" -v segap-gomod:/go/pkg/mod -v segap-gocache:/root/.cache/go-build \
		-w /src golang:alpine sh build.sh
fi

VERSION=${VERSION:-dev}
go version

# The router's program must not contain the Raspberry Pi's parts: net/http and the web GUI alone would not fit on the
# flash of the small routers.
deps=$(go list -deps ./cmd/segapd)
if bad=$(echo "$deps" | grep -E '^net/http$|/internal/(linux|web)(/|$)'); then
	echo "cmd/segapd must not import (go list -deps ./cmd/segapd):" >&2
	echo "$bad" >&2
	exit 1
fi

if [ "$SKIP_TESTS" != 1 ]; then
	go vet ./...
	go test ./...
fi
apk add --no-cache upx >/dev/null

mkdir -p dist
rm -f dist/segapd-*

build() { # output GOARCH GOMIPS
	CGO_ENABLED=0 GOOS=linux GOARCH=$2 GOMIPS=$3 \
		go build -trimpath -ldflags "-s -w -X main.version=$VERSION" -o "dist/$1" ./cmd/segapd
}

build segapd-mipsel_24kc mipsle softfloat
build segapd-mips_24kc mips softfloat
build segapd-aarch64 arm64 ""
build segapd-x86_64 amd64 ""

echo "segapd $VERSION"
for f in segapd-mipsel_24kc segapd-mips_24kc; do
	raw=$(stat -c %s "dist/$f")
	cp "dist/$f" "dist/$f-unpacked"
	upx -q --best --lzma "dist/$f" >/dev/null
	printf '%-22s %9d bytes stripped, %9d bytes with UPX\n' "$f" "$raw" "$(stat -c %s "dist/$f")"
done
# aarch64: every aarch64_* router (the launcher runs it from storage; no UPX, no full edition on flash yet)
cp dist/segapd-aarch64 dist/segapd-aarch64-unpacked
printf '%-22s %9d bytes stripped\n' segapd-aarch64 "$(stat -c %s dist/segapd-aarch64)"
printf '%-22s %9d bytes stripped\n' segapd-x86_64 "$(stat -c %s dist/segapd-x86_64)"
cp dist/segapd-x86_64 dist/segapd-x86_64-upx
upx -q --best --lzma dist/segapd-x86_64-upx >/dev/null
