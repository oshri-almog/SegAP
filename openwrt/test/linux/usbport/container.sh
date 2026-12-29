#!/bin/sh
# Tries the USB port with the real nft, ip, dnsmasq, udhcpc and ping: internal/linux/usbport's TestReal, the golden
# firewall tables, and this folder's scripts. Everything except the USB device itself and systemd. It changes the network
# it runs in: only for a throw-away debian:trixie container with NET_ADMIN and SYS_ADMIN, its own network and a writable
# /proc/sys (README.md). The two programs are built before.
set -eu
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
cd "$(dirname "$0")/../../.."
if ! command -v nft >/dev/null; then
	apt-get -qq update
	apt-get -qq install -y --no-install-recommends nftables dnsmasq-base udhcpc iproute2 iputils-ping netcat-openbsd systemd >/dev/null 2>&1
fi
fail=0
for f in segapd/internal/linux/usbport/testdata/guard-*.nft; do
	nft -c -f "$f" || { echo "FAIL $f"; fail=1; }
	nft -f "$f"
	# As the host's own look at other firewalls sees it: no chain at a hook drops what it doesn't know.
	nft -j list ruleset | grep -q '"policy": "drop"' && { echo "FAIL $f has a drop policy"; fail=1; }
	nft delete table inet sgusb
done
for u in package/linux/usbport/files/usr/lib/systemd/system/*; do
	install -m 644 "$u" /etc/systemd/system/
done
mkdir -p /test
cp test/linux/usbport/*.sh /test/
chmod 755 /test/*.sh
install -m 755 segapd/dist/segapd-usbport-amd64 /usr/sbin/segapd
install -D -m 755 package/linux/usbport/files/usr/lib/segap/usbport-dhcp.sh /usr/lib/segap/usbport-dhcp.sh
systemd-analyze verify /etc/systemd/system/segap-usbport*.service 2>&1 | grep segap-usbport && fail=1
rm -f /etc/systemd/system/segap-usbport*
for s in /test/*.sh /usr/lib/segap/usbport-dhcp.sh; do sh -n "$s" || fail=1; done
/usr/sbin/segapd usbport status || fail=1
# The console on a terminal: it answers once, shows nothing of what comes in, and "login" is the login prompt.
out=$( (sleep 1; printf '\nstatus\n'; sleep 1; printf 'login\r'; sleep 2) |
	timeout 10 script -qc "/usr/sbin/segapd usbport console" /dev/null | tr -d '\r')
[ "$(echo "$out" | grep -c '^{"lans":.*"kind":"linux"')" = 1 ] || { echo "FAIL no status: $out"; fail=1; }
echo "$out" | grep -qx 'status' && { echo "FAIL the console echoes: $out"; fail=1; }
echo "$out" | grep -q 'login: *$' || { echo "FAIL no login prompt: $out"; fail=1; }
rm -rf /run/segap
# Docker keeps the file mounted; the port writes it anew.
cp /etc/resolv.conf /tmp/r && umount /etc/resolv.conf 2>/dev/null; echo "# empty" > /etc/resolv.conf
SEGAP_USBPORT_REAL=1 segapd/dist/usbport.test -test.run TestReal -test.v || fail=1
[ $fail = 0 ] && echo "ALL GOOD"
exit $fail
