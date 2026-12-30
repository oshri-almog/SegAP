#!/bin/sh
# Puts SegAP's USB port on a board where SegAP itself isn't installed, to test it, in the place of the older rescue link
# (usb-rescue) if that is there. Run as root on the board, from a folder with:
#   install.sh  internet.sh  segapd  files/          (made by pack.sh)
#
#   install.sh check     what is missing; changes nothing
#   install.sh try       switch to the new port for 15 minutes; then the old link comes back by itself, and also after a
#                        restart of the board. The switch goes on when the connection you typed this in ends.
#   install.sh keep      keep the new port, also after a restart
#   install.sh remove    take it away; the old link comes back
#   install.sh status
#
# Have a second way in (the network cable, Tailscale) before "try" or "remove": both cut the USB connection for a moment.
set -eu
HERE=$(dirname "$(readlink -f "$0")")
LIB=/usr/local/lib/segap-usbport-test
PROG=/usr/sbin/segapd
UNDO=segap-usbport-undo
RULES=/etc/udev/rules.d/90-usb-rescue.rules
MINUTES=15

die() { echo "$*" >&2; exit 1; }
rescue() { [ -e /etc/systemd/system/usb-rescue.service ]; }
ours() { [ ! -e "$PROG" ] || "$PROG" version 2>/dev/null | grep -q 'USB port only'; }

check() {
	miss=""
	[ -x /usr/sbin/nft ] || miss="$miss nftables"
	[ -x /usr/sbin/dnsmasq ] || miss="$miss dnsmasq-base"
	command -v ip >/dev/null || miss="$miss iproute2"
	command -v ping >/dev/null || miss="$miss iputils-ping"
	[ -x /sbin/udhcpc ] || [ -x /usr/sbin/udhcpc ] || busybox --list 2>/dev/null | grep -qx udhcpc || miss="$miss udhcpc"
	[ -z "$miss" ] || die "Missing programs: apt install$miss"
	[ -n "$(ls /sys/class/udc 2>/dev/null)" ] || die "This board has no USB device port that is switched on."
	ours || die "$PROG is a whole SegAP: its package brings the USB port along. Nothing to test here."
	chmod 755 "$HERE/segapd"
	"$HERE/segapd" version >/dev/null 2>&1 || die "The program doesn't run on this board (wrong processor type?)."
	! systemctl is-enabled --quiet segap-usbport.service 2>/dev/null || echo "Installed and kept already."
	echo "Ready."
}

list() { (cd "$LIB/files" && find . -type f | sed 's/^\.//'); }

copy() {
	mkdir -p "$LIB"
	if [ "$HERE" != "$LIB" ]; then
		rm -rf "$LIB/files"
		cp -r "$HERE/install.sh" "$HERE/internet.sh" "$HERE/segapd" "$HERE/files" "$LIB/"
	fi
	install -m 755 "$LIB/segapd" "$PROG"
	list | while read -r f; do
		case "$f" in /usr/lib/segap/*) m=755 ;; *) m=644 ;; esac
		install -D -m "$m" "$LIB/files$f" "$f"
	done
}

# later <unit> <verb>: goes on without this terminal, whose connection may be the USB cable.
later() { systemd-run --quiet --collect --unit="$1" /bin/sh "$LIB/install.sh" "$2"; }

case "${1:-}" in
check) check ;;
try)
	check
	systemctl stop "$UNDO.timer" "$UNDO.service" 2>/dev/null || true
	copy
	# The way back first. Nothing is enabled yet: a restart also brings the old link.
	systemd-run --quiet --collect --unit="$UNDO" --on-active="${MINUTES}m" --timer-property=AccuracySec=1s /bin/sh "$LIB/install.sh" remove
	later segap-usbport-switch switch
	echo "Switching. Within $MINUTES minutes: sh $LIB/install.sh keep. Else the old link comes back."
	echo "Rescue address after the switch: 10.55.0.1 (SSH), and the console."
	;;
switch)
	udevadm control --reload
	systemctl daemon-reload
	if rescue; then
		systemctl stop usb-rescue.service
		# Its rule would start a login prompt on the new console. (--runtime: until the restart.)
		systemctl mask --runtime serial-getty@ttyGS0.service
		systemctl stop serial-getty@ttyGS0.service || true
	fi
	if ! systemctl restart segap-usbport.service; then
		echo "The new port doesn't start: back to the old link" >&2
		exec /bin/sh "$LIB/install.sh" remove now
	fi
	;;
keep)
	[ -d "$LIB" ] || die "Not installed: install.sh try"
	systemctl is-active --quiet segap-usbport.service || die "The new port doesn't run: nothing to keep."
	if rescue; then
		systemctl disable usb-rescue.service
		[ ! -e "$RULES" ] || mv "$RULES" "$RULES.off"
	fi
	systemctl enable segap-usbport.service
	systemctl stop "$UNDO.timer" 2>/dev/null || true
	echo "Kept."
	;;
remove)
	[ -d "$LIB" ] || die "Not installed."
	if [ "${2:-}" != now ]; then
		systemd-run --quiet --collect --unit=segap-usbport-remove /bin/sh "$LIB/install.sh" remove now
		echo "Removing. The old link, if there was one, is back in a few seconds."
		exit 0
	fi
	/bin/sh "$LIB/internet.sh" off || true
	systemctl disable segap-usbport.service 2>/dev/null || true
	systemctl stop segap-usbport.service segap-usbport-watch.service segap-usbport-console.service segap-usbport-login.service \
		segap-usbport-dhcp.service segap-usbport-client.service 2>/dev/null || true
	# Also after a start that failed halfway.
	if ours && [ -x "$PROG" ]; then
		"$PROG" usbport down || true
		rm -f "$PROG"
	fi
	list | while read -r f; do rm -f "$f"; done
	rm -f /etc/segap/usbport.json /etc/segap/usbport.prev.json /etc/segap/usbport-id.json
	rm -rf /run/segap/usbport
	rmdir /usr/lib/segap /etc/segap /run/segap /usr/lib/systemd/system/getty@ttyGS0.service.d \
		/usr/lib/systemd/system/serial-getty@ttyGS0.service.d 2>/dev/null || true
	[ ! -e "$RULES.off" ] || mv "$RULES.off" "$RULES"
	udevadm control --reload
	systemctl daemon-reload
	systemctl unmask --runtime serial-getty@ttyGS0.service 2>/dev/null || true
	if rescue; then
		systemctl enable usb-rescue.service
		systemctl restart usb-rescue.service
	fi
	# Last: the timer's service may be what runs this.
	systemctl stop "$UNDO.timer" 2>/dev/null || true
	rm -rf "$LIB"
	echo "Removed."
	;;
status)
	"$PROG" usbport status
	systemctl list-timers --no-pager "$UNDO*" segap-usbport-internet-off* 2>/dev/null | sed -n '1,3p'
	;;
*)
	sed -n '2,17p' "$0" >&2
	exit 2
	;;
esac
