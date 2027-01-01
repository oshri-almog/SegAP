#!/bin/sh
# Builds the Debian package of the management server. Needs only Docker:
#
#   sh build.sh                 dist/segap-mgmt_<version>_arm64.deb and _amd64.deb, install.sh and SHA256SUMS
#   sh build.sh --arch amd64    only that one
#
# In a container that has this repository (CI, or a build PC with its own rules), in node:22-alpine:
#
#   sh build.sh inside [--arch ...]
#
# The program is compiled once; node's packages are fetched for each processor, for glibc (the Docker image has musl).
# The version is ./VERSION (SEGAP_MGMT_VERSION sets another one, for tests of an upgrade). The same input gives the same
# bytes: sorted names, and one fixed date for every file.
set -eu
cd "$(dirname "$0")"
DEB=$(pwd)
export SOURCE_DATE_EPOCH=1767225600 # 1 January 2026

die() { echo "build.sh: $*" >&2; exit 1; }

INSIDE='' ARCHS='arm64 amd64'
[ "${1:-}" != inside ] || { INSIDE=1; shift; }
while [ $# -gt 0 ]; do
	case "$1" in
	--arch)
		case "${2:-}" in arm64 | amd64) ARCHS=$2 ;; *) die "--arch must be arm64 or amd64" ;; esac
		shift
		;;
	*) die "unknown option $1" ;;
	esac
	shift
done
VERSION=${SEGAP_MGMT_VERSION:-$(head -n 1 VERSION | tr -d ' \r\n')}
echo "$VERSION" | grep -qxE '[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}-[0-9]{1,3}' || die "'$VERSION' is not a version like 0.1.0-1"

if [ -z "$INSIDE" ]; then
	# Git Bash on Windows: Docker wants a Windows path, and MSYS must not rewrite the container's.
	server=$(cd .. && { pwd -W 2>/dev/null || pwd; })
	export MSYS_NO_PATHCONV=1
	set -- inside
	case "$ARCHS" in *' '*) ;; *) set -- inside --arch "$ARCHS" ;; esac
	exec docker run --rm -e SEGAP_MGMT_VERSION="$VERSION" -v "$server:/server" node:22-alpine sh /server/deb/build.sh "$@"
fi

command -v npm >/dev/null || die "this step runs in node:22-alpine"
command -v dpkg-deb >/dev/null || apk add --no-cache dpkg tar xz >/dev/null
TMP=$(mktemp -d)
trap 'rm -rf "${TMP:?}"' EXIT

# ------------------------------------------------------------------ the program

# In a copy, so that no node_modules of this system get into the source tree, or those of another system in here. With the
# tsbuildinfo of a build before, tsc would take its files for written and leave them out.
SRC=$TMP/server
mkdir "$SRC"
(cd .. && tar -cf - --exclude=node_modules --exclude=dist --exclude='*.tsbuildinfo' --exclude=.env --exclude=./deb .) | tar -xf - -C "$SRC"
(
	cd "$SRC"
	npm ci --no-audit --no-fund
	npm run build -w shared
	npm run build -w api
	npm run build -w web
)
for f in api/dist/main.js api/dist/tools/tshelper.js api/dist/tools/mgmtctl.js shared/dist/index.js web/dist/index.html; do
	[ -s "$SRC/$f" ] || die "the build made no $f"
done

# put <mode> <from> <to>
put() { mkdir -p "$(dirname "$3")" && cp "$2" "$3" && chmod "$1" "$3"; }

mkdir -p dist
rm -f "$DEB"/dist/segap-mgmt_*.deb # a release has one version
for ARCH in $ARCHS; do
	S=$TMP/$ARCH
	A=$S/usr/lib/segap-mgmt/app
	mkdir -p "$A/api" "$A/shared" "$A/web"
	cp "$SRC/package.json" "$SRC/package-lock.json" "$A"
	for w in shared api web pi-web tools/agent-sim; do put 644 "$SRC/$w/package.json" "$A/$w/package.json"; done
	case $ARCH in arm64) cpu=arm64 ;; amd64) cpu=x64 ;; esac
	# No package runs a program of its own here: what needs the processor comes ready-made.
	# The lock file doesn't say which ones are for which C library, so npm fetches both.
	(cd "$A" && npm ci --omit=dev --ignore-scripts --os=linux --cpu=$cpu --libc=glibc -w api -w shared --no-audit --no-fund && rm -rf node_modules/@node-rs/argon2-linux-*-musl)
	native=$(cd "$A" && find node_modules -name '*.node' | sort)
	[ "$native" = "node_modules/@node-rs/argon2-linux-$cpu-gnu/argon2.linux-$cpu-gnu.node" ] ||
		die "other native parts than argon2's for $cpu and glibc: $native"
	rm -rf "$A/web/package.json" "$A/pi-web" "$A/tools" "$A/package-lock.json" "$A/node_modules/.package-lock.json" "$A/node_modules/.bin"
	cp -R "$SRC/api/dist" "$SRC/api/migrations" "$A/api"
	cp -R "$SRC/shared/dist" "$A/shared"
	cp -R "$SRC/web/dist" "$A/web"
	# A link to a part that isn't in the package would lead nowhere.
	broken=$(find "$A" -type l ! -exec test -e {} \; -print)
	[ -z "$broken" ] || echo "$broken" | while read -r l; do rm "$l"; done
	find "$A" -type f -exec chmod 644 {} +

	(cd files && find . -type f | sed 's#^\./##') >"$TMP/list"
	while read -r f; do
		case "$f" in
		usr/sbin/* | usr/lib/segap-mgmt/ctl | usr/lib/segap-mgmt/db-setup | usr/lib/segap-mgmt/old-server | usr/lib/segap-mgmt/own-page | usr/lib/segap-mgmt/account.sh) mode=755 ;;
		*) mode=644 ;;
		esac
		put $mode "files/$f" "$S/$f"
	done <"$TMP/list"
	doc=$S/usr/share/doc/segap-mgmt
	put 644 debian/copyright "$doc/copyright"
	printf 'segap-mgmt (%s) trixie; urgency=medium\n\n  * See https://github.com/oshri-almog/SegAP/releases/tag/mgmt-v%s\n\n -- %s  %s\n' \
		"$VERSION" "$VERSION" "$(sed -n 's/^Maintainer: //p' debian/control.in)" "$(date -u -R -d "@$SOURCE_DATE_EPOCH")" |
		gzip -9 -n >"$doc/changelog.Debian.gz"
	chmod 644 "$doc/changelog.Debian.gz"

	# As Debian counts it: each file in whole KB, and one for each folder.
	size=$({ find "$S" -type f -exec stat -c %s {} +; find "$S" -mindepth 1 ! -type f | sed 's/.*/1/'; } | awk '{ n += int(($1 + 1023) / 1024) } END { print n }')
	mkdir "$S/DEBIAN"
	sed "s/@VERSION@/$VERSION/; s/@ARCH@/$ARCH/; s/@SIZE@/$size/" debian/control.in >"$S/DEBIAN/control"
	(cd "$S" && find usr -type f | LC_ALL=C sort | tr '\n' '\0' | xargs -0 md5sum) >"$S/DEBIAN/md5sums"
	chmod 644 "$S/DEBIAN/control" "$S/DEBIAN/md5sums"
	for f in preinst postinst prerm postrm; do put 755 debian/$f "$S/DEBIAN/$f"; done
	find "$S" -type d -exec chmod 755 {} +
	find "$S" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +

	deb=segap-mgmt_${VERSION}_$ARCH.deb
	# One thread: with more, the bytes depend on their number.
	dpkg-deb --root-owner-group -Zxz -z6 --threads-max=1 --build "$S" "$TMP/$deb" >/dev/null
	cat "$TMP/$deb" >"dist/$deb"
	echo "dist/$deb: $(stat -c %s "dist/$deb") bytes, $size KB when installed"
done
cat install.sh >dist/install.sh
(cd dist && sha256sum segap-mgmt_*.deb install.sh >SHA256SUMS)
