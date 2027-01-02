#!/bin/bash
# release.sh <board, e.g. firebeetle2-p4-rev1> <folder> [version]: puts apps/segap's image into the folder, named as the
# server's update expects it, and the .elf into <folder>/elf: keep that one for good, a crash dump can't be read without it, but don't
# publish it (it names this PC's folders). version: of an image built for tests, else the one in CMakeLists.txt.
# release.sh radio <folder> <file of radio/build.ps1>: the same with a file for the radio; its .elf lies beside it.
# One release has one SHA256SUMS over all its files: run this once for each board and each radio, with the same folder.
# Refuses an image that names the folder or the user it was built with, or that holds a key.
# It publishes nothing: that is "gh release create esp32-v<version> ...", after this script said "ready".
set -euo pipefail
what=$1; out=$2
if [ "$what" = radio ]; then
    here=$(cd "$(dirname "$0")/.." && pwd); bin=$3
    number() { od -An -tu4 -j"$1" -N4 "$bin" | tr -d ' '; }
    [ "$(head -c 8 "$bin")" = SGRADIO1 ] || { echo "$bin is no file for the radio"; exit 1; }
    want=$(sed -n 's/^#define LANE_RADIO_BUILD *\([0-9]*\).*/\1/p' "$here/radio/lane_wire.h")
    build=$(number 68)
    [ "$build" = "$want" ] || { echo "the file is build $build, the source is build $want: build it again"; exit 1; }
    case $(number 12) in 13) chip=esp32c6;; 23) chip=esp32c5;; *) echo "no release has files for this chip"; exit 1;; esac
    name=segap-radio_${build}_$chip.bin
else
    cd "$(dirname "$0")/.."
    bin=apps/segap/build/segap.bin
    version=${3:-$(sed -n 's/^set(PROJECT_VER "\(.*\)")$/\1/p' apps/segap/CMakeLists.txt)}
    [ "$(dd if=$bin bs=1 skip=48 count=32 2>/dev/null | tr -d '\0')" = "$version" ] || { echo "the image is not version $version: build it again"; exit 1; }
    name=segap_${version}_$what.bin
fi
text=$(strings -n 6 "$bin")
user=${USERNAME:-${USER:-}}
found=$( { grep -iE '[a-z]:[/\\]+(users|esp|espressif)|/home/|/mnt/[a-z]/|tskey-[a-z]+-[a-z0-9]{8}' <<<"$text"      # "BEGIN ... KEY" alone is mbedTLS's own text
           grep -A1 -E 'BEGIN [A-Z ]*PRIVATE KEY' <<<"$text" | grep -E '^[A-Za-z0-9+/=]{40,}$'
           [ -z "$user" ] || grep -i -- "$user" <<<"$text"; } | sort -u || true)
[ -z "$found" ] || { echo "refused, the image holds:"; echo "$found"; exit 1; }
mkdir -p "$out/elf"
[ "$bin" -ef "$out/$name" ] || cp "$bin" "$out/$name"
elf=${bin%.bin}.elf
if [ -f "$elf" ]; then cp "$elf" "$out/elf/${name%.bin}.elf"; else echo "note: $elf is missing, a crash of this image can't be read"; fi
cd "$out"; touch SHA256SUMS
{ grep -v "[ *]$name\$" SHA256SUMS || true; sha256sum "$name"; } | sort -k2 >SHA256SUMS.new
mv SHA256SUMS.new SHA256SUMS
echo "ready: $out/$name"
