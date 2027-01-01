#!/bin/sh
# Builds SegAP's Debian package (../package/linux) with segapd and its web pages in it. Needs only Docker:
#
#   sh build-pi.sh                    dist/pi/segap_<version>_arm64.deb, install.sh and SHA256SUMS: the files of a release
#   sh build-pi.sh --arch amd64       dist/pi-test/segap_<version>_amd64.deb, for tests on a PC; never released
#   sh build-pi.sh --no-gui [...]     without the web pages, also into dist/pi-test: quicker, for tests of the package
#
# The steps, each of which can also be run alone in a container that has this repository (CI, or a build PC with its own
# rules):
#
#   sh build-pi.sh gui                in node:22-alpine: builds server/pi-web and puts it in internal/web/dist, each file
#                                     also gzipped. The Go build tag webui embeds that folder. The licences of what is in
#                                     it: internal/web/page-licences.json
#   sh build-pi.sh deb [options]      in golang:alpine: tests, segapd, the package
#
# The package has the licence texts of everything in it (cmd/pi-licences); a part without a known licence ends the build.
#
# The version is ../package/VERSION (SEGAP_VERSION sets another one, for tests of an upgrade). SKIP_TESTS=1 skips Go's
# tests. The same input gives the same bytes: sorted names, and one fixed date for every file.
set -eu
cd "$(dirname "$0")"
SEGAPD=$(pwd)
PKG=$SEGAPD/../package/linux
WEB=$SEGAPD/internal/web/dist
PAGE_LICENCES=$SEGAPD/internal/web/page-licences.json
export SOURCE_DATE_EPOCH=1767225600 # 1 January 2026

die() { echo "build-pi.sh: $*" >&2; exit 1; }

STEP=all GUI=1 ARCH=arm64
case "${1:-}" in gui | deb) STEP=$1; shift ;; esac
while [ $# -gt 0 ]; do
	case "$1" in
	--no-gui) GUI=0 ;;
	--arch)
		case "${2:-}" in arm64 | amd64) ARCH=$2 ;; *) die "--arch must be arm64 or amd64" ;; esac
		shift
		;;
	*) die "unknown option $1" ;;
	esac
	shift
done

VERSION=${SEGAP_VERSION:-$(head -n 1 "$SEGAPD/../package/VERSION" | tr -d ' \r\n')}
echo "$VERSION" | grep -qxE '[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}-[0-9]{1,3}' || die "'$VERSION' is not a version like 0.9.3-1"

# ------------------------------------------------------------------ both steps, each in its container

if [ "$STEP" = all ]; then
	# Git Bash on Windows: Docker wants a Windows path, and MSYS must not rewrite the container's.
	root=$(cd ../.. && { pwd -W 2>/dev/null || pwd; })
	export MSYS_NO_PATHCONV=1
	if [ $GUI = 1 ]; then
		docker run --rm -v "$root:/src" -w /src/openwrt/segapd node:22-alpine sh build-pi.sh gui
	fi
	set -- --arch "$ARCH"
	[ $GUI = 1 ] || set -- "$@" --no-gui
	exec docker run --rm -e SEGAP_VERSION="$VERSION" -e SKIP_TESTS="${SKIP_TESTS:-}" -e GOFLAGS=-buildvcs=false \
		-v "$root:/src" -v segap-gomod:/go/pkg/mod -v segap-gocache:/root/.cache/go-build -w /src/openwrt/segapd \
		golang:alpine sh build-pi.sh deb "$@"
fi

TMP=$(mktemp -d)
trap 'rm -rf "${TMP:?}"' EXIT

# ------------------------------------------------------------------ the web pages

if [ "$STEP" = gui ]; then
	command -v npm >/dev/null || die "the step gui runs in node:22-alpine"
	# In a copy, so that no node_modules of this system get into the source tree, or those of another system in here. With
	# the tsbuildinfo of a build before, tsc would take its files for written and leave them out.
	mkdir "$TMP/server"
	(cd ../../server && tar -cf - --exclude=node_modules --exclude=dist --exclude='*.tsbuildinfo' .) | tar -xf - -C "$TMP/server"
	cd "$TMP/server"
	npm ci --no-audit --no-fund
	npm run build -w shared # its types; the page itself takes only a few constants of it
	npm run build -w pi-web
	[ -s pi-web/dist/index.html ] || die "pi-web's build made no index.html"
	[ -s pi-web/licences.json ] || die "pi-web's build made no licences.json"
	rm -rf "${WEB:?}" "${PAGE_LICENCES:?}"
	mkdir -p "$WEB"
	cp -R pi-web/dist/. "$WEB"
	cat pi-web/licences.json > "$PAGE_LICENCES"
	find "$WEB" -type f | while read -r f; do gzip -9 -n -c "$f" > "$TMP/gz" && cat "$TMP/gz" > "$f.gz"; done
	echo "the web pages: $(find "$WEB" -type f ! -name '*.gz' | wc -l) files, $(du -sk "$WEB" | cut -f1) KB with the gzipped ones"
	exit 0
fi

# ------------------------------------------------------------------ segapd and the package

command -v go >/dev/null || die "the step deb runs in golang:alpine"
command -v dpkg-deb >/dev/null || apk add --no-cache dpkg tar >/dev/null
TAGS=
if [ $GUI = 1 ]; then
	TAGS=webui
	[ -s "$WEB/index.html.gz" ] ||
		die "there are no web pages in internal/web/dist: run 'sh build-pi.sh gui' first (--no-gui makes a test package without them)"
	go list -tags webui -f '{{join .EmbedFiles "\n"}}' ./internal/web | grep -qx 'dist/index.html.gz' ||
		die "internal/web doesn't embed dist with the build tag webui: a package without the web pages can't be released (--no-gui makes a test package)"
	# Those of another build's pages would name the wrong packages.
	grep -q "\"index\": \"$(sha256sum "$WEB/index.html" | cut -d' ' -f1)\"" "$PAGE_LICENCES" 2>/dev/null ||
		die "internal/web/page-licences.json doesn't belong to these web pages: run 'sh build-pi.sh gui' again"
fi
if [ "${SKIP_TESTS:-}" != 1 ]; then
	go vet ./...
	go test ./...
fi

# put <mode> <from> <to>
put() { mkdir -p "$(dirname "$3")" && cp "$2" "$3" && chmod "$1" "$3"; }

OUT=dist/pi-test
case "$GUI$ARCH" in 1arm64) OUT=dist/pi ;; esac
mkdir -p "$OUT"
[ "$OUT" != dist/pi ] || rm -f dist/pi/segap_*.deb # a release has one version
S=$TMP/$ARCH
mkdir -p "$S/usr/sbin"
CGO_ENABLED=0 GOOS=linux GOARCH=$ARCH go build -buildvcs=false -trimpath -tags "$TAGS" -ldflags "-s -w -X main.version=$VERSION" \
	-o "$S/usr/sbin/segapd" ./cmd/segapd-pi
chmod 755 "$S/usr/sbin/segapd"

# Each part of the package has a tree of its own: files/, root/files/, ...
for tree in "$PKG/files" "$PKG"/*/files; do
	[ -d "$tree" ] || continue
	(cd "$tree" && find . -type f | sed 's#^\./##') > "$TMP/list"
	while read -r f; do
		[ ! -e "$S/$f" ] || die "two parts of the package have a file $f"
		case "$f" in
		usr/lib/segap/*/*) mode=644 ;; # a program's own folder: data
		usr/lib/segap/* | usr/sbin/*) mode=755 ;;
		*) mode=644 ;;
		esac
		put $mode "$tree/$f" "$S/$f"
	done < "$TMP/list"
done

doc=$S/usr/share/doc/segap
put 644 "$PKG/debian/copyright" "$doc/copyright"
set -- -tree "$S" -arch "$ARCH"
[ $GUI = 0 ] || set -- "$@" -tags "$TAGS" -page "$PAGE_LICENCES"
go run ./cmd/pi-licences "$@" > "$TMP/licences.txt"
put 644 "$TMP/licences.txt" "$doc/licences.txt"
printf 'segap (%s) trixie; urgency=medium\n\n  * See https://github.com/oshri-almog/SegAP/releases/tag/linux-v%s\n\n -- %s  %s\n' \
	"$VERSION" "$VERSION" "$(sed -n 's/^Maintainer: //p' "$PKG/debian/control.in")" "$(date -u -R -d "@$SOURCE_DATE_EPOCH")" |
	gzip -9 -n > "$doc/changelog.Debian.gz"
chmod 644 "$doc/changelog.Debian.gz"

# As Debian counts it: each file in whole KB, and one for each folder.
size=$({ find "$S" -type f -exec stat -c %s {} +; find "$S" -mindepth 1 -type d | sed 's/.*/1/'; } | awk '{ n += int(($1 + 1023) / 1024) } END { print n }')
mkdir "$S/DEBIAN"
sed "s/@VERSION@/$VERSION/; s/@ARCH@/$ARCH/; s/@SIZE@/$size/" "$PKG/debian/control.in" > "$S/DEBIAN/control"
if [ $GUI = 0 ]; then
	echo " (A test build without the web pages.)" >> "$S/DEBIAN/control"
fi
(cd "$S" && find usr -type f | LC_ALL=C sort | xargs md5sum) > "$S/DEBIAN/md5sums"
chmod 644 "$S/DEBIAN/control" "$S/DEBIAN/md5sums"
for f in postinst prerm postrm; do put 755 "$PKG/debian/$f" "$S/DEBIAN/$f"; done
find "$S" -type d -exec chmod 755 {} +
find "$S" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +

deb=segap_${VERSION}_$ARCH.deb
# One thread: with more, the bytes depend on their number.
dpkg-deb --root-owner-group -Zxz -z6 --threads-max=1 --build "$S" "$TMP/$deb" >/dev/null
cat "$TMP/$deb" > "$OUT/$deb"
cat "$PKG/install.sh" > "$OUT/install.sh"
(cd "$OUT" && sha256sum segap_*.deb install.sh > SHA256SUMS)
echo "$OUT/$deb: $(stat -c %s "$OUT/$deb") bytes; segapd $(stat -c %s "$S/usr/sbin/segapd") bytes; $size KB when installed"
