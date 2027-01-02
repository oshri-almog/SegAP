#!/bin/sh
# The steps of .github/workflows/linux.yml. Each needs only Docker, and the last three git:
#
#   ci.sh go                      format, vet, all tests of segapd, the arm64 program; the routers' program has nothing of this
#   ci.sh page                    the web page's type check and tests
#   ci.sh package                 segapd/dist/pi: the package, install.sh and SHA256SUMS, looked at once more; two builds of it are equal
#   ci.sh scripts                 the package and install.sh in Debian containers: installed, upgraded, removed (test/linux/package)
#   ci.sh upgrade <part...>       upgrade.sh beyond "quick": the power cut at every step (test/linux/package/upgrade.sh), over an hour
#   ci.sh vm <test...>            tests in the virtual machine (test/linux/vm), with the package made here. It needs /dev/kvm
#   ci.sh tag <tag>               may this commit be released under this tag?
#   ci.sh draft <tag> <folder>    makes the draft of a release on GitHub from the files of "package". It never publishes
#
# GO, NODE and DEBIAN name other images, for example pinned ones. Each step also runs inside its container: "ci.sh go --here".
set -eu
cd "$(dirname "$0")/../../.."
SEGAPD=openwrt/segapd
VERSION=$(head -n 1 openwrt/package/VERSION | tr -d ' \r\n')

die() { echo "ci.sh: $*" >&2; exit 1; }

# in_image <image> <options> <command>: the command in a container that has the repository in /src
in_image() {
	# Git Bash on Windows: Docker wants a Windows path, and MSYS must not rewrite the container's.
	root=$(pwd -W 2>/dev/null || pwd)
	# shellcheck disable=SC2086 # the options are several words
	MSYS_NO_PATHCONV=1 docker run --rm $2 -v "$root:/src" -w /src "$1" sh -c "$3"
}

# named <image> <name>: the scripts that start containers themselves take the images by their common names
named() { [ "$1" = "$2" ] || { docker pull -q "$1" && docker tag "$1" "$2"; }; }

# copy <to>: the sources, so that no node_modules of this system get into the tests, or those of another system in here
copy() {
	mkdir -p "$1"
	tar -cf - --exclude=node_modules --exclude=dist --exclude='*.tsbuildinfo' server openwrt/PI-*.md openwrt/segapd/internal openwrt/package/linux | tar -xf - -C "$1"
}

go_here() {
	cd $SEGAPD
	export GOFLAGS="${GOFLAGS:-} -buildvcs=false"
	u=$(gofmt -l cmd internal)
	# shellcheck disable=SC2086 # several files
	[ -z "$u" ] || { gofmt -d $u; die "not formatted (gofmt -w): $u"; }
	go vet ./...
	go test ./...
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -o /dev/null ./cmd/segapd-pi
	# The same line as in segapd/build.sh, which the routers' packages are built with.
	guard='^net/http$|/internal/(linux|web)(/|$)'
	grep -qF "$guard" build.sh || die "segapd/build.sh has another guard than this script: make them the same"
	for cpu in mipsle arm64; do
		deps=$(GOOS=linux GOARCH=$cpu go list -deps ./cmd/segapd)
		! echo "$deps" | grep -E "$guard" || die "cmd/segapd, the routers' program, must not import these"
	done
	echo "ok   segapd"
}

page_here() {
	t=$(mktemp -d)
	copy "$t"
	cd "$t/server"
	npm ci --no-audit --no-fund
	npm run build -w shared
	npm run typecheck -w pi-web
	npm run test -w pi-web
	echo "ok   the web page"
}

# look_here: the files of a release are what install.sh and the upgrade expect (package/linux/README.md).
look_here() {
	cd $SEGAPD/dist/pi
	deb=segap_${VERSION}_arm64.deb
	[ "$(find . -type f | LC_ALL=C sort | tr '\n' ' ')" = "./SHA256SUMS ./install.sh ./$deb " ] || die "other files than a release has: $(ls)"
	sha256sum -c SHA256SUMS
	[ "$(wc -l < SHA256SUMS)" = 2 ] || die "SHA256SUMS doesn't name two files"
	cmp install.sh /src/openwrt/package/linux/install.sh
	[ "$(dpkg-deb -f "$deb" Package) $(dpkg-deb -f "$deb" Version) $(dpkg-deb -f "$deb" Architecture)" = "segap $VERSION arm64" ] || die "$deb isn't what its name says"
	! dpkg-deb -f "$deb" Description | grep -q "test build" || die "$deb is a test build"
	t=$(mktemp -d)
	dpkg-deb -x "$deb" "$t"
	for f in copyright licences.txt changelog.Debian.gz; do [ -s "$t/usr/share/doc/segap/$f" ] || die "$deb has no $f"; done
	for text in "Go's standard library" "@mantine/core" "Realtek Corporation" "GNU GENERAL PUBLIC LICENSE"; do
		grep -q "$text" "$t/usr/share/doc/segap/licences.txt" || die "licences.txt lacks \"$text\""
	done
	echo "ok   the files of a release"
}

package() {
	named "${GO:-golang:alpine}" golang:alpine
	named "${NODE:-node:22-alpine}" node:22-alpine
	SKIP_TESTS=1 sh $SEGAPD/build-pi.sh # its tests are the step "go"
	in_image golang:alpine "" "sh openwrt/test/linux/package/build.sh"
	in_image "${DEBIAN:-debian:trixie}" "" "sh openwrt/test/linux/ci.sh look --here"
}

scripts() {
	named "${GO:-golang:alpine}" golang:alpine
	sh openwrt/test/linux/package/packages.sh
	in_image "${DEBIAN:-debian:trixie}" "" "bash openwrt/test/linux/package/folders.sh"
	for script in package.sh installer.sh "upgrade.sh quick"; do
		# SYS_PTRACE: the tests look at the programs of segapduser
		in_image "${DEBIAN:-debian:trixie}" "--cap-add NET_ADMIN --cap-add SYS_PTRACE" "bash openwrt/test/linux/package/$script"
	done
	# systemd is the container's first process and has the console: the results are in a file.
	in_image "${DEBIAN:-debian:trixie}" "--cgroupns=private --cap-add SYS_ADMIN --cap-add NET_ADMIN --cap-add SYS_PTRACE --security-opt apparmor=unconfined \
		--security-opt writable-cgroups=true --tmpfs /run" "exec bash openwrt/test/linux/package/systemd.sh" || echo "systemd.sh ended with $?"
	cat $SEGAPD/dist/pi-test/systemd.log
	[ "$(tail -n 1 $SEGAPD/dist/pi-test/systemd.log)" = "ALL GOOD" ] || die "systemd.sh: see above"
}

upgrade() {
	named "${GO:-golang:alpine}" golang:alpine
	sh openwrt/test/linux/package/packages.sh
	in_image "${DEBIAN:-debian:trixie}" "--cap-add NET_ADMIN --cap-add SYS_PTRACE" "bash openwrt/test/linux/package/upgrade.sh $*"
}

vm() {
	named "${GO:-golang:alpine}" golang:alpine
	page=
	case " $*" in *" 8"*) # the tests of the web page
		named "${NODE:-node:22-alpine}" node:22-alpine
		in_image node:22-alpine "" "sh openwrt/segapd/build-pi.sh gui"
		page=1 ;;
	esac
	PAGE=$page sh openwrt/test/linux/package/packages.sh
	in_image "${DEBIAN:-debian:trixie}" "" "sh openwrt/test/linux/package/tailscale.sh"
	docker volume create segap-pi-vm > /dev/null
	in_vm() { in_image "${DEBIAN:-debian:trixie}" "--device /dev/kvm -e VM_LIMIT=$1 -v segap-pi-vm:/vm" "sh openwrt/test/linux/vm/run.sh $2"; }
	in_vm 1500 prepare
	in_vm 3000 "/src/$SEGAPD/dist/pi-test/segap_0.9.3-1_amd64.deb $*" || {
		in_image "${DEBIAN:-debian:trixie}" "" "chmod -R a+rX $SEGAPD/dist/vm" # the logs, for who isn't root
		die "the virtual machine: see above"
	}
}

tag() {
	[ "${1:-}" = "linux-v$VERSION" ] || die "the tag is ${1:-missing}, and openwrt/package/VERSION says $VERSION: the tag must be linux-v$VERSION"
	# The command in the manual fetches install.sh from master.
	git merge-base --is-ancestor HEAD origin/master || die "this commit is not in master"
	echo "ok   $1"
}

draft() {
	[ "${1:-}" = "linux-v$VERSION" ] || die "the tag is ${1:-missing}, not linux-v$VERSION"
	# Nothing is replaced: neither a published release nor a draft that somebody has worked on.
	! gh release view "$1" >/dev/null 2>&1 || die "there is a release or a draft $1 already: delete it first, if it is meant to be made anew"
	notes=$(mktemp)
	sed "s/@VERSION@/$VERSION/g" openwrt/package/linux/RELEASE-NOTES.md > "$notes"
	gh release create "$1" --draft --prerelease --latest=false --verify-tag --title "SegAP for Linux boards $VERSION" --notes-file "$notes" \
		"$2/segap_${VERSION}_arm64.deb" "$2/install.sh" "$2/SHA256SUMS"
}

step=${1:-}
[ $# = 0 ] || shift
case "$step ${1:-}" in
"go --here") go_here ;;
"page --here") page_here ;;
"look --here") look_here ;;
"go ") in_image "${GO:-golang:alpine}" "" "sh openwrt/test/linux/ci.sh go --here" ;;
"page ") in_image "${NODE:-node:22-alpine}" "" "sh openwrt/test/linux/ci.sh page --here" ;;
"package ") package ;;
"scripts ") scripts ;;
"vm "*) vm "$@" ;;
"upgrade "*) upgrade "$@" ;;
"tag "*) tag "$@" ;;
"draft "*) draft "$@" ;;
*) die "unknown step \"$step\": see the head of this script" ;;
esac
