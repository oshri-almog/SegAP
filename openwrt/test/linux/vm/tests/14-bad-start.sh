#!/bin/bash
# An access point that is up but moves no data (PI-DESIGN 6.1): SegAP notices by its devices and starts it again, and only then.
# The fault is made at the device: its own firewall drops everything but the handshake, so the frames go over the air.
# limit: 1080
. /lab/guest/lib.sh

until_ 20 online || fail "the Pi has no connection"
C=$(config '{}' "$(network 1 first-password)" "$(network 2 second-password)")
ap() { systemctl show -P MainPID segap-hostapd@2g.service; } # another one, once the access point was started again
again() { [ "$(ap)" != 0 ] && [ "$(ap)" != "$was" ]; }
watching() { ss -0 -p | grep -q segapd; }
# deaf <device> <in|out|both>: nothing gets through that way. well <device>: everything does.
deaf() {
	local d=$1 way rules=
	in_ "$d" nft delete table netdev bad 2> /dev/null
	for way in ${2/both/in out}; do
		rules+="chain $way { type filter hook ${way/in/ingress} device wlan0 priority 0; ether type != 0x888e drop; }"$'\n'
	done
	rules=${rules//hook out /hook egress }
	in_ "$d" nft -f - <<< "table netdev bad { $rules }"
}
well() { in_ "$1" nft delete table netdev bad; }
# anew: SegAP stops and starts. (After a second crash of hostapd in a row the next start would wait.)
anew() { ctl stop > /dev/null && ctl start > /dev/null && until_ 20 ap_up 2g; }
# faulty on|off: segapd takes the adapters for ones whose driver is known to start badly: only then the silence of one device counts.
faulty() {
	local n d=/run/lab/usb-bad
	if [ "$1" = off ]; then umount /sys/bus/usb/devices; return; fi
	for n in 1 2; do mkdir -p "$d/1-$n:1.0"; ln -sfn /sys/bus/usb/drivers/rtl8192cu "$d/1-$n:1.0/driver"; done
	modprobe usbcore # this machine has no USB, so nothing has loaded it
	mount --bind $d /sys/bus/usb/devices
}
# half_bad <device> <bye|lost>: 2 s after each joining it hears nothing more, leaves and joins again, until half_well.
#   bye: nothing gets through for 1.5 s, then it says goodbye. lost: its radio hears no beacon any more and isn't heard either, so its
#   kernel gives up the access point (reason 4), and hostapd doesn't know.
half_bad() {
	local d=$1 g
	g=/sys/kernel/debug/ieee80211/$(in_ "$d" iw dev | sed -n 's/^phy#/phy/p' | head -n 1)/hwsim/group # radios hear each other within a group
	[ -w "$g" ] || { fail "$g isn't there"; return; }
	while :; do
		until connected "$d"; do sleep 0.1; done
		echo joined
		sleep 2
		if [ "$2" = bye ]; then
			deaf "$d" both; sleep 1.5
			# (Not "iw dev wlan0 disconnect": the kernel refuses that while wpa_supplicant owns the connection.)
			wpa "$d" disconnect > /dev/null; until_ 2 eval '! connected "$d"' || echo stayed; well "$d"
		else
			echo 2 > "$g"
			while connected "$d"; do sleep 0.1; done
			echo 1 > "$g"
		fi
		sleep 0.3
		[ "$2" != bye ] || wpa "$d" reconnect > /dev/null
	done > $T/half 2>&1 &
	half=$! group=$g
}
half_well() { kill "$half"; wait "$half" 2> /dev/null; echo 1 > "$group"; in_ "$1" nft delete table netdev bad 2> /dev/null; [ "$2" != bye ] || wpa "$1" reconnect > /dev/null; note "$1 had joined $(grep -c joined $T/half) times"; is "and it left each time" "$(grep -c stayed $T/half)" 0; }
# asking <device>: it asks for an address until it has one.
asking() { until_ 120 dhcp "$1" & }

echo "== a good start"
yes_ "two networks" setup "$C" "$PLATFORM"
was=$(ap)
yes_ "the devices are watched at first" until_ 15 watching
yes_ "a device joins" join c1 first-password
yes_ "soon nothing is watched any more" until_ 45 eval '! watching'
is "and the access point was left alone" "$(ap)" "$was"

echo "== what the devices are sent doesn't arrive"
leave c1
deaf c1 in
kill -9 "$was"
yes_ "the access point is back" until_ 20 again
was=$(ap)
until_ 20 ap_up 2g
at=$(date +%s)
join c1 first-password > /dev/null
connected c1 && pass "c1 is connected, without an address" || fail "c1 isn't connected"
asking c1
yes_ "SegAP starts it again" until_ 60 again
note "$(($(date +%s) - at)) s after the device had begun to connect"
well c1 # which cures it
yes_ "the device gets an address" until_ 40 sh -c 'ip netns exec c1 ping -c 1 -W 1 10.99.1.1'
wait
is "and the internet" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
yes_ "nothing is said about it any more" until_ 45 sh -c '! segapd ctl status | grep -q "no data"'
note "$(journalctl -u segap --no-pager -o cat | grep 'started badly' | tail -n 1)"

echo "== nothing gets through, either way"
leave c1
yes_ "an adapter with a driver that is known for it" faulty on
yes_ "a good start" anew; was=$(ap)
yes_ "c1 joins" join c1 first-password
deaf c1 both
kill -9 "$was"
yes_ "the access point is back" until_ 20 again
was=$(ap)
yes_ "c1 is connected again" until_ 30 sh -c 'iw dev segap-2g-v1 station dump | grep -q 02:00:00:00:0c:01'
at=$(date +%s)
yes_ "SegAP starts it again" until_ 90 again
note "after $(($(date +%s) - at)) s"
well c1
yes_ "the device goes on" until_ 40 sh -c 'ip netns exec c1 ping -c 1 -W 1 10.99.1.1'

echo "== half bad: a device gets data, loses the access point 2 s later and joins again, over and over"
leave c1
yes_ "a good start" anew; was=$(ap)
yes_ "c1 joins" join c1 first-password
half_bad c1 bye
at=$(date +%s)
yes_ "SegAP starts it again" until_ 150 again
note "after $(($(date +%s) - at)) s"
half_well c1 bye
yes_ "the device goes on" until_ 40 sh -c 'ip netns exec c1 ping -c 1 -W 1 10.99.1.1'
note "$(journalctl -u segap --no-pager -o cat | grep 'started badly' | tail -n 1)"
yes_ "the log says why" sh -c 'journalctl -u segap --no-pager -o cat | grep -q "lost it again within seconds"'
faulty off

echo "== the same with another adapter, and hostapd doesn't notice that the device is gone"
leave c1
yes_ "a good start" anew; was=$(ap)
yes_ "c1 joins" join c1 first-password
half_bad c1 lost
at=$(date +%s)
yes_ "the status says so" until_ 150 sh -c 'segapd ctl status | jq -e ".warnings[] | select(contains(\"again and again\"))"'
note "after $(($(date +%s) - at)) s: $(state '.warnings | join(" | ")')"
is "the access point is left alone" "$(ap)" "$was"
half_well c1 lost
yes_ "once the device stays, nothing is said about it any more" until_ 60 sh -c '! segapd ctl status | grep -q "again and again"'
is "and it is still the same access point" "$(ap)" "$was"

echo "== two sensors that join and then sleep, with another adapter"
leave c1
yes_ "a good start" anew; was=$(ap)
yes_ "one joins" join c1 first-password
deaf c1 both
yes_ "and another" join c2 second-password
deaf c2 both
yes_ "they are watched" watching
sleep 115
is "the access point is left alone" "$(ap)" "$was"
leave c2
well c1

echo "== one device with a fault of its own beside a good one"
leave c1
deaf c2 in
yes_ "a good start" anew; was=$(ap)
yes_ "c1 joins" join c1 first-password
join c2 second-password > /dev/null
in_ c2 udhcpc -i wlan0 -n -q -t 25 -T 2 -s /lab/guest/udhcpc.sh > /dev/null 2>&1
is "the access point is left alone" "$(ap)" "$was"
leave c1; leave c2

echo "== starting it again doesn't help"
yes_ "a start" anew; was=$(ap)
join c2 second-password > /dev/null
until_ 280 dhcp c2 &
yes_ "after some tries the status says so" until_ 240 sh -c 'segapd ctl status | jq -e ".warnings[] | select(contains(\"get no data\"))"'
note "$(state '.warnings | join(" | ")')"
was=$(ap)
sleep 45
is "then it waits" "$(ap)" "$was"
is "it was started three times for that, and three times before" "$(journalctl -u segap --no-pager -o cat | grep -c 'had started badly')" 6
well c2
yes_ "it works by itself: the device gets an address" until_ 60 sh -c 'ip netns exec c2 ping -c 1 -W 1 10.99.2.1'
yes_ "and the warning goes" until_ 60 sh -c '! segapd ctl status | grep -q "no data"'
is "without another start" "$(ap)" "$was"
leave c2

echo "== a network gets another subnet while its access point is still watched"
yes_ "a start" anew; was=$(ap)
yes_ "it is watched" until_ 15 watching
yes_ "network 1 gets other addresses" change "$(config '{}' "$(network 1 first-password '{"gateway": "10.98.1.1", "dhcpStart": "10.98.1.100", "dhcpEnd": "10.98.1.199", "dns1": "10.98.1.1"}')" "$(network 2 second-password)")"
is "its access point goes on" "$(ap)" "$was"
yes_ "a device joins" join c1 first-password
is "and gets one of them" "$(addr c1 | cut -d. -f1-3)" 10.98.1
yes_ "its answers count: soon nothing is watched any more" until_ 45 eval '! watching'
is "the access point was left alone" "$(ap)" "$was"
end
