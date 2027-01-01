#!/bin/bash
# The package under a real systemd with the real PostgreSQL, TimescaleDB and PostGIS: README.md has the container's options.
# Started as the container's first process it prepares it and becomes systemd; the output goes to dist/test/systemd.log.
#
#   systemd.sh prepared     in an image that has the packages already (prepare.sh): quick
#   systemd.sh installer    in debian:trixie: install.sh adds the real package sources and installs everything
set -u
. "$(dirname "$0")/lib.sh"
LOG=$DEB/dist/test/systemd.log
PKG=$DEB/dist/segap-mgmt_${A}_amd64.deb
HOW=${1:-prepared}
if [ "$HOW" != run ]; then
	mkdir -p "$DEB/dist/test"
	echo "not finished" >"$LOG"
	if [ "$HOW" = installer ]; then
		apt-get -qq update
		apt-get -qq install -y --no-install-recommends systemd systemd-sysv dbus curl ca-certificates procps iproute2 openssh-server >/dev/null 2>&1
	fi
	echo "$HOW" >/segap-mgmt-test
	env | grep '^ONLY=' >>/segap-mgmt-test
	systemctl mask --quiet ssh.service ssh.socket systemd-networkd.service systemd-resolved.service 2>/dev/null
	cat >/etc/systemd/system/segap-test.service <<END
[Unit]
After=multi-user.target
[Service]
Type=oneshot
ExecStart=/bin/bash -c '/bin/bash $(readlink -f "$0") run > $LOG 2>&1'
ExecStopPost=/bin/systemctl exit --force
TimeoutStartSec=3000
END
	mkdir -p /etc/systemd/system/graphical.target.wants
	ln -sf ../segap-test.service /etc/systemd/system/graphical.target.wants/
	ln -sf /usr/lib/systemd/system/graphical.target /etc/systemd/system/default.target
	exec /sbin/init
fi
HOW=$(head -n 1 /segap-mgmt-test) ONLY=$(sed -n 's/^ONLY=//p' /segap-mgmt-test | tr , ' ')
PW1=made-up-Password-1 PW2=made-up-Password-2 PW3=made-up-Password-3
J=/tmp/jar

for part in "$HERE"/[0-9]*.sh; do
	n=${part##*/} n=${n%%-*}
	# shellcheck disable=SC1090
	[ -n "$ONLY" ] && ! echo " 10 20 $ONLY " | grep -q " $n " || . "$part"
done

section "the end"
for p in "$PW1" "$PW2" "$PW3"; do
	journalctl --no-pager -o cat | grep -qF "$p" && bad "a password is in the journal" || ok "no password in the journal"
done
[ -z "${KEY1:-}" ] || { journalctl --no-pager -o cat | grep -qF "$KEY1" && bad "the key is in the journal" || ok "the key isn't in the journal"; }
echo
if [ $failed = 0 ]; then echo "ALL GOOD"; else echo "$failed FAILED"; fi
