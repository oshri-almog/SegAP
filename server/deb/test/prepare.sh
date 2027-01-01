#!/bin/bash
# An image with the real packages for "systemd.sh prepared": in debian:trixie, with this repository's server folder at /server.
# It leaves /server/deb/dist/test/base.tar: docker import dist/test/base.tar segap-mgmt-deb-test
set -eu
[ -e /.dockerenv ] || { echo "only in a throw-away container" >&2; exit 1; }
DEB=$(cd "$(dirname "$0")/.." && pwd)
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update
apt-get -qq install -y --no-install-recommends systemd systemd-sysv dbus curl ca-certificates procps iproute2 openssh-client openssh-server shellcheck >/dev/null 2>&1
# The installer's own functions, without its last line: the same sources and pins as on a board.
sed '$d' "$DEB/install.sh" >/tmp/functions.sh
# shellcheck disable=SC1091
. /tmp/functions.sh
ARCH=$(dpkg --print-architecture) ADD_NODE=1 ADD_TS=1 TMP=$(mktemp -d)
add_sources
apt-get -qq update
mkdir -p /etc/postgresql-common/createcluster.d
echo "create_main_cluster = false" >"$NO_MAIN"
apt-get -qq install -y --no-install-recommends postgresql-17 postgresql-17-postgis-3 timescaledb-2-postgresql-17 nodejs >/dev/null 2>&1
rm "$NO_MAIN"
apt-get clean
apt-cache policy nodejs postgresql-17 timescaledb-2-postgresql-17 postgresql-17-postgis-3
mkdir -p "$DEB/dist/test"
tar -C / --one-file-system --exclude=./proc --exclude=./sys --exclude=./dev --exclude=./server --exclude=./src --exclude=./.dockerenv -cf "$DEB/dist/test/base.tar" .
ls -l "$DEB/dist/test/base.tar"
