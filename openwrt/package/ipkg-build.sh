#!/bin/sh
# ipkg-build.sh <pkg_dir> <dest_dir>
#
# Builds one .ipk the way OpenWrt 22.03's scripts/ipkg-build does: a gzip'd tar (GNU format, numeric root
# owner, sorted names, fixed mtime) holding ./debian-binary ("2.0"), ./data.tar.gz and ./control.tar.gz.
# opkg reads this outer format as well as the ar one. <pkg_dir>/CONTROL holds control, conffiles and the
# maintainer scripts; everything else in <pkg_dir> is the data. "Installed-Size: @SIZE@" in the control file
# becomes the size of the unpacked data tar, as ipkg-build writes it.
#
# Needs GNU tar and gzip (run it in the build container). SOURCE_DATE_EPOCH sets the timestamps.
set -eu

pkg_dir=$1
dest_dir=$2
mtime="@${SOURCE_DATE_EPOCH:-$(date +%s)}"
TAR="tar --format=gnu --numeric-owner --owner=0 --group=0 --sort=name --mtime=$mtime"

[ -f "$pkg_dir/CONTROL/control" ] || { echo "ipkg-build: $pkg_dir/CONTROL/control is missing" >&2; exit 1; }

field() { sed -n "s/^$1: *//p" "$pkg_dir/CONTROL/control" | head -n 1; }
pkg=$(field Package)
version=$(field Version)
arch=$(field Architecture)
[ -n "$pkg" ] && [ -n "$version" ] && [ -n "$arch" ] || { echo "ipkg-build: Package, Version or Architecture missing" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

( cd "$pkg_dir" && $TAR --exclude=./CONTROL -cf - . ) | gzip -n9 > "$tmp/data.tar.gz"
size=$(gzip -dc "$tmp/data.tar.gz" | wc -c | tr -d ' ')
sed -i "s/^Installed-Size: .*/Installed-Size: $size/" "$pkg_dir/CONTROL/control"
( cd "$pkg_dir/CONTROL" && $TAR -cf - . ) | gzip -n9 > "$tmp/control.tar.gz"
echo "2.0" > "$tmp/debian-binary"

mkdir -p "$dest_dir"
out="$dest_dir/${pkg}_${version}_${arch}.ipk"
rm -f "$out"
( cd "$tmp" && $TAR -cf - ./debian-binary ./data.tar.gz ./control.tar.gz ) | gzip -n9 > "$out"
echo "$out"
