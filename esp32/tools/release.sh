#!/bin/bash
# release.sh <app or project folder> <board, e.g. firebeetle2-p4-rev1> <folder> [version]: puts the image of apps/<app> (segap), or of a project of
# your own elsewhere (an existing folder, or an argument with / in it: USING.md), and SHA256SUMS into the folder, named as the board and the server
# expect them (<asset>_<version>_<board>.bin; asset and tag are release_asset and release_tag in the project's main/main.c), and the .elf into <folder>/elf: keep that one for good, a crash dump can't be read without it, but don't publish it
# (it names this PC's folders). version: of an image built for tests, else PROJECT_VER in the project's CMakeLists.txt. Refuses an image that names
# the folder or the user it was built with, or that holds a key. Images of several boards or chip families can go into one folder: SHA256SUMS
# keeps the others' lines.
# It publishes nothing: that is "gh release create <tag><version> ...", after this script said "ready".
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -ge 3 ] || { echo "usage: release.sh <app or project folder> <board>-rev<n> <folder> [version]"; exit 1; }
app=$1; board=$2; out=$3
here=$(pwd); cd - >/dev/null          # a project's folder and the output folder count from where this was called
if [ -d "$app" ] || [[ "$app" == */* ]] || [[ "$app" == *\\* ]]; then dir=$(cd "$app" 2>/dev/null && pwd) || { echo "there is no folder $app"; exit 1; }
else dir=$here/apps/$app; fi
mkdir -p "$out"; out=$(cd "$out" && pwd)
cd "$here"
[ -f "$dir/CMakeLists.txt" ] || { echo "there is no project in $dir"; exit 1; }
project=$(sed -n 's/^project(\([a-z0-9_-]*\)).*/\1/p' "$dir/CMakeLists.txt")
asset=$(sed -n 's/.*release_asset = "\([A-Za-z0-9._-]*\)".*/\1/p' "$dir/main/main.c")
tag=$(sed -n 's/.*release_tag = "\([A-Za-z0-9._-]*\)".*/\1/p' "$dir/main/main.c")
[ -n "$project" ] && [ -n "$asset" ] && [ -n "$tag" ] || { echo "$dir has no release source (release_asset, release_tag in main/main.c)"; exit 1; }
bin=$dir/build/$project.bin
version=${4:-$(sed -n 's/^set(PROJECT_VER "\([^"]*\)").*/\1/p' "$dir/CMakeLists.txt")}
[ -f "$bin" ] || { echo "$bin is missing: build it first"; exit 1; }
[ "$(dd if="$bin" bs=1 skip=48 count=32 2>/dev/null | tr -d '\0')" = "$version" ] || { echo "the image is not version $version: build it again"; exit 1; }
text=$(strings -n 6 "$bin")
user=${USERNAME:-${USER:-}}
found=$( { grep -iE '[a-z]:[/\\]+(users|esp|espressif)|/home/|/mnt/[a-z]/|tskey-[a-z]+-[a-z0-9]{8}' <<<"$text"      # "BEGIN ... KEY" alone is mbedTLS's own text
           grep -A1 -E 'BEGIN [A-Z ]*PRIVATE KEY' <<<"$text" | grep -E '^[A-Za-z0-9+/=]{40,}$'
           [ -z "$user" ] || grep -i -- "$user" <<<"$text"; } | sort -u || true)
[ -z "$found" ] || { echo "refused, the image holds:"; echo "$found"; exit 1; }
name=${asset}_${version}_$board.bin
cp "$bin" "$out/$name"
(cd "$out" && { { [ -f SHA256SUMS ] && grep -v "  $name\$" SHA256SUMS; } || true; sha256sum "$name"; } > SHA256SUMS.new && mv SHA256SUMS.new SHA256SUMS)
mkdir -p "$out/elf"; cp "${bin%.bin}.elf" "$out/elf/${name%.bin}.elf"
echo "ready: $out/$name, for the release $tag$version"
