#!/bin/sh
# In golang:alpine, after "build-pi.sh gui" (or with made-up pages): two builds have the same bytes, also with different
# file times and rights, and no package without the web pages gets into dist/pi. It works on copies.
set -eu
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
SRC=$(cd "$(dirname "$0")/../../.." && pwd)
apk add --no-cache dpkg tar >/dev/null
export SKIP_TESTS=1 GOFLAGS=-buildvcs=false
fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }
copy() {
	mkdir -p "$1"
	(cd "$SRC" && tar -cf - --exclude=./segapd/dist --exclude=./package/dist ./segapd ./package) | tar -xf - -C "$1"
}
copy /tmp/one/openwrt
copy /tmp/another-place/openwrt
find /tmp/another-place -exec touch -d 2001-01-01 {} +
find /tmp/another-place -type f -exec chmod 600 {} +
cd /tmp/one/openwrt/segapd
W=internal/web

if ! grep -q '^//go:embed all:dist' $W/*.go; then
	echo "note internal/web embeds nothing yet: the test adds a line that does"
	for d in /tmp/one /tmp/another-place; do
		mkdir -p $d/openwrt/segapd/$W/dist
		printf '//go:build webui\n\npackage web\n\nimport "embed"\n\n//go:embed all:dist\nvar Pages embed.FS\n' > $d/openwrt/segapd/$W/zz_test_pages.go
	done
fi
mkdir -p $W/dist /tmp/another-place/openwrt/segapd/$W/dist
mv $W/dist /tmp/pages
mv $W/page-licences.json /tmp/licences.json 2>/dev/null || : # of the real pages
if sh build-pi.sh deb > /tmp/out 2>&1; then bad "a release without pages"; else ok "no release without pages: $(tail -n 1 /tmp/out)"; fi
mv /tmp/pages $W/dist
for d in /tmp/one /tmp/another-place; do
	[ -s $d/openwrt/segapd/$W/dist/index.html.gz ] && continue
	echo "note made-up web pages"
	echo '<!doctype html>' > $d/openwrt/segapd/$W/dist/index.html
	gzip -nk $d/openwrt/segapd/$W/dist/index.html
	rm -f /tmp/licences.json $d/openwrt/segapd/$W/page-licences.json
done
if sh build-pi.sh deb > /tmp/out 2>&1; then bad "a release without the licences of its pages"; else ok "no release without the licences of its pages: $(tail -n 1 /tmp/out)"; fi
if [ ! -s /tmp/licences.json ]; then
	printf '{\n "index": "%s",\n "packages": [{"name": "made-up", "version": "1.0.0", "licence": "MIT", "text": "Copyright Nobody"}]\n}\n' \
		"$(sha256sum $W/dist/index.html | cut -d' ' -f1)" > /tmp/licences.json
fi
for d in /tmp/one /tmp/another-place; do cat /tmp/licences.json > $d/openwrt/segapd/$W/page-licences.json; done
sed 's/MIT/SSPL-1.0/' /tmp/licences.json > $W/page-licences.json
if sh build-pi.sh deb > /tmp/out 2>&1; then bad "a release with a package of an unknown licence"; else ok "no release with a package of an unknown licence: $(tail -n 1 /tmp/out)"; fi
cat /tmp/licences.json > $W/page-licences.json
mv $W/zz_test_pages.go /tmp/ 2>/dev/null && {
	if sh build-pi.sh deb > /tmp/out 2>&1; then bad "a release whose program doesn't embed the pages"; else ok "no release if the program doesn't embed them: $(tail -n 1 /tmp/out)"; fi
	mv /tmp/zz_test_pages.go $W/
}
[ -z "$(ls dist/pi 2>/dev/null)" ] && ok "dist/pi is empty after that" || bad "dist/pi: $(ls dist/pi)"

sh build-pi.sh deb
(cd /tmp/another-place/openwrt/segapd && sh build-pi.sh deb > /dev/null)
a=$(cat dist/pi/SHA256SUMS) b=$(cat /tmp/another-place/openwrt/segapd/dist/pi/SHA256SUMS)
echo "$a"
[ "$a" = "$b" ] && ok "two builds, in two places, with other file times and rights: the same bytes" || bad "they differ: $b"
sh build-pi.sh deb --arch amd64 > /dev/null
[ "$(ls dist/pi)" = "SHA256SUMS
install.sh
segap_$(cat ../package/VERSION)_arm64.deb" ] && ok "amd64 stays out of the release" || bad "dist/pi: $(ls dist/pi)"
if [ -n "${KEEP:-}" ]; then mkdir -p "$SRC/segapd/dist/pi-trial" && cp dist/pi/* "$SRC/segapd/dist/pi-trial/"; fi
[ $fail = 0 ] && echo "ALL GOOD"
exit $fail
