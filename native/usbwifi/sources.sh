#!/bin/bash
# Packs the complete sources of the drivers: one archive for each repository of pack.sh, at its commit, and one with this
# folder (changes, build scripts, configuration). They belong next to every release that contains the drivers: the GPL
# asks for the sources from whoever passes on the binaries, also when a repository has disappeared.
#
#   native/usbwifi/sources.sh <work folder with src/> <where to write>
#
# Run it after pack.sh, from the same work folder. PACKAGES="8812au" takes only these.
set -euo pipefail
export LC_ALL=C
die() { echo "sources.sh: $*" >&2; exit 1; }
[ $# = 2 ] && [ -d "$1/src" ] || die "usage: sources.sh <work folder with src/> <where to write>"
HERE=$(cd "$(dirname "$0")" && pwd)
W=$(cd "$1" && pwd); mkdir -p "$2"; O=$(cd "$2" && pwd)
SOURCES=$(sed -n "/^SOURCES='/,/^'/p" "$HERE/pack.sh" | sed '1d;$d')
[ -n "$SOURCES" ] || die "no table SOURCES in pack.sh"
export XZ_DEFAULTS="-T${JOBS:-0}"

n=0
while read -r p url commit x; do
  case " ${PACKAGES:-$p} " in *" $p "*) ;; *) continue ;; esac
  [ -f "$HERE/$p/0001.patch" ] || die "$p is not packed yet: run pack.sh first"
  d=""
  for g in "$W"/src/*/.git; do
    g=${g%/.git}
    [ "$(git -C "$g" remote get-url origin 2>/dev/null)" = "$url" ] && [ "$(git -C "$g" rev-parse HEAD)" = "$commit" ] && d=$g
  done
  [ -n "$d" ] || die "$p: no clone of $url at $commit in $W/src"
  f=segap-usbwifi-$p-$commit.tar.xz
  git -C "$d" archive --prefix="${d##*/}/" "$commit" | xz > "$O/$f.part"
  mv "$O/$f.part" "$O/$f"; n=$((n + 1))
done <<< "$SOURCES"
[ $n -gt 0 ] || die "nothing to do"
f=segap-usbwifi-changes.tar.xz
tar -C "$HERE/.." --owner=0 --group=0 --numeric-owner -cJf "$O/$f.part" usbwifi
mv "$O/$f.part" "$O/$f"
cd "$O" && sha256sum segap-usbwifi-*.tar.xz > segap-usbwifi-SHA256SUMS && ls -l segap-usbwifi-*
