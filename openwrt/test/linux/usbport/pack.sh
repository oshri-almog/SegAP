#!/bin/sh
# Puts what a board needs for the test into one file: dist/usbport-test-<arch>.tar.gz. The program is built before
# (README.md). usage: pack.sh arm64|arm
set -eu
arch=${1:?arm64 or arm}
cd "$(dirname "$0")/../../.."
dist=segapd/dist
[ -s "$dist/segapd-usbport-$arch" ] || { echo "$dist/segapd-usbport-$arch is missing" >&2; exit 1; }
tmp=$dist/usbport-test
rm -rf "$tmp"
mkdir -p "$tmp"
cp "$dist/segapd-usbport-$arch" "$tmp/segapd"
cp test/linux/usbport/install.sh test/linux/usbport/internet.sh "$tmp/"
cp -r package/linux/usbport/files "$tmp/files"
tar -C "$dist" --owner=0 --group=0 --mode='u=rwX,go=rX' -czf "$dist/usbport-test-$arch.tar.gz" usbport-test
rm -rf "$tmp"
echo "openwrt/$dist/usbport-test-$arch.tar.gz"
