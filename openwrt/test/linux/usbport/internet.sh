#!/bin/sh
# FOR TESTS ONLY. Lets the role LAN give internet on a board where SegAP itself doesn't run: it stands in for SegAP's
# firewall (table inet sgfw with the port's zone), which the port's own firewall waits for.
#
#   internet.sh on [minutes]    1 to 60, default 15
#   internet.sh off | status
#
# It can't stay on by accident:
#   - the table names the port only in an element that the kernel itself deletes when the time is over, so nothing passes
#     after that even if everything else fails;
#   - a timer of systemd then removes the table and puts routing back as it was. Without that timer it doesn't start;
#   - nothing is stored: a restart ends it, and so does SegAP when it starts, because it loads its own table of that name.
set -eu
RUN=/run/segap-usbport-test
TIMER=segap-usbport-internet-off
FORWARD=/proc/sys/net/ipv4/ip_forward

table() { # <the port's subnet>; SECONDS_FOR_TEST
	cat <<END
table inet sgfw
delete table inet sgfw
table inet sgfw {
	comment "usbport test"
	set live {
		type ifname
		flags timeout
		elements = { "usbotg0" timeout ${SECONDS_FOR_TEST:?}s }
	}
	chain ok {
		meta mark set meta mark | 0x01000000 accept
	}
	chain fw_otg {
		oifname "usbotg0" drop
		goto ok
	}
	chain forward {
		type filter hook forward priority filter - 4; policy accept;
		iifname @live jump fw_otg
		oifname @live ct state established,related goto ok
	}
	chain post {
		type nat hook postrouting priority srcnat - 5; policy accept;
		ip saddr $1 oifname != "usbotg0" masquerade
	}
}
END
}

ours() { nft list table inet sgfw 2>/dev/null | grep -q 'usbport test'; }

off() {
	systemctl stop "$TIMER.timer" 2>/dev/null || true
	if ours; then nft delete table inet sgfw; fi
	if [ -s "$RUN/forward" ]; then
		cat "$RUN/forward" > "$FORWARD"
		rm -f "$RUN/forward"
	fi
	rmdir "$RUN" 2>/dev/null || true
}

case "${1:-}" in
table) table "$2" ;;
on)
	min=${2:-15}
	case "$min" in '' | *[!0-9]*) min=0 ;; esac
	[ "$min" -ge 1 ] && [ "$min" -le 60 ] || { echo "1 to 60 minutes" >&2; exit 2; }
	if systemctl is-active --quiet segap.service || { nft list table inet sgfw >/dev/null 2>&1 && ! ours; }; then
		echo "SegAP runs here: it gives the internet itself. Nothing changed." >&2
		exit 1
	fi
	net=$(ip -4 -o addr show dev usbotg0 | awk '{ split($4, a, "/"); split(a[1], p, "."); if (a[2] == 24) print p[1] "." p[2] "." p[3] ".0/24" }')
	[ -n "$net" ] || { echo "The USB port isn't in the role LAN: segapd usbport set lan" >&2; exit 1; }
	off
	self=$(readlink -f "$0")
	systemd-run --quiet --collect --unit="$TIMER" --on-active="${min}m" --timer-property=AccuracySec=1s /bin/sh "$self" off
	mkdir -p "$RUN"
	SECONDS_FOR_TEST=$((min * 60))
	table "$net" | nft -f -
	[ "$(cat "$FORWARD")" = 1 ] || { cat "$FORWARD" > "$RUN/forward"; echo 1 > "$FORWARD"; }
	echo "The connected device gets internet through this board for $min minutes. It asks for the new settings within a minute."
	;;
off)
	off
	echo "Off."
	;;
status)
	if ours; then nft list set inet sgfw live | grep elements || echo "The time is over."; else echo "Off."; fi
	;;
*)
	sed -n '2,7p' "$0" >&2
	exit 2
	;;
esac
