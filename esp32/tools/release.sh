#!/bin/bash
# release.sh <board, e.g. firebeetle2-p4-rev1> <folder> [version]: puts apps/segap's image and SHA256SUMS into the folder, named as the
# server's update expects them, and the .elf into <folder>/elf: keep that one for good, a crash dump can't be read without it, but don't
# publish it (it names this PC's folders). version: of an image built for tests, else the one in CMakeLists.txt. Refuses an image that names the folder or the user it was built with, or that holds a key.
# It publishes nothing: that is "gh release create esp32-v<version> ...", after this script said "ready".
set -euo pipefail
cd "$(dirname "$0")/.."
board=$1; out=$2; bin=apps/segap/build/segap.bin
version=${3:-$(sed -n 's/^set(PROJECT_VER "\(.*\)")$/\1/p' apps/segap/CMakeLists.txt)}
[ "$(dd if=$bin bs=1 skip=48 count=32 2>/dev/null | tr -d '\0')" = "$version" ] || { echo "the image is not version $version: build it again"; exit 1; }
text=$(strings -n 6 $bin)
user=${USERNAME:-${USER:-}}
found=$( { grep -iE '[a-z]:[/\\]+(users|esp|espressif)|/home/|/mnt/[a-z]/|tskey-[a-z]+-[a-z0-9]{8}' <<<"$text"      # "BEGIN ... KEY" alone is mbedTLS's own text
           grep -A1 -E 'BEGIN [A-Z ]*PRIVATE KEY' <<<"$text" | grep -E '^[A-Za-z0-9+/=]{40,}$'
           [ -z "$user" ] || grep -i -- "$user" <<<"$text"; } | sort -u || true)
[ -z "$found" ] || { echo "refused, the image holds:"; echo "$found"; exit 1; }
mkdir -p "$out"; name=segap_${version}_$board.bin
cp $bin "$out/$name"; (cd "$out" && sha256sum "$name" > SHA256SUMS)
mkdir -p "$out/elf"; cp ${bin%.bin}.elf "$out/elf/${name%.bin}.elf"
echo "ready: $out/$name"
