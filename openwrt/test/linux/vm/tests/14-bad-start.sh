#!/bin/bash
# An access point that is up but moves no data (PI-DESIGN 6.1): SegAP notices by its devices and starts it again, and only then.
# The fault is made at the device: its own firewall drops everything but the handshake, so the frames go over the air.
# limit: 2300
. /lab/guest/lib.sh

until_ 20 online || fail "the Pi has no connection"
C=$(config '{}' "$(network 1 first-password)" "$(network 2 second-password)")
ap() { systemctl show -P MainPID segap-hostapd@2g.service; } # another one, once the access point was started again
again() { [ "$(ap)" != 0 ] && [ "$(ap)" != "$was" ]; }
stopped() { [ "$(ap)" != "$was" ]; }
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
# half_bad <device> <reason|lost>: 2 s after each joining it leaves and joins again, until half_well.
#   a number: as with the real RTL8192CU (PI-DESIGN 17.10). Data gets through and is answered until the device itself says goodbye with that
#     reason, 4: it hears no beacons any more, 3: it wants to leave. Then it is away for 3.5 to 33 s. (The reason comes from frames.py;
#     "iw dev wlan0 disconnect" is refused while wpa_supplicant owns the connection, and wpa_supplicant's own says 3.)
#   lost: its radio hears no beacon any more and isn't heard either, so its kernel gives up the access point, and hostapd doesn't know.
half_bad() {
	local d=$1 g n=0 mac gaps=(3.3 9.8 3.3 16.3 3.3 9.8 3.3 32.5 3.3 3.3 22.8 3.3)
	g=/sys/kernel/debug/ieee80211/$(in_ "$d" iw dev | sed -n 's/^phy#/phy/p' | head -n 1)/hwsim/group # radios hear each other within a group
	[ -w "$g" ] || { fail "$g isn't there"; return; }
	mac=$(mac_of "$d"); monitor "$d"
	wpa "$d" set_network 0 scan_freq "$(ap_mhz)" > /dev/null # so that it is found at once: all channels take 5 s
	while :; do
		until connected "$d"; do sleep 0.1; done
		echo "joined $(date +%s.%N)"
		if [ "$2" = lost ]; then
			sleep 2
			echo 2 > "$g"
			while connected "$d"; do sleep 0.1; done
			echo 1 > "$g"
			sleep 0.3
			continue
		fi
		sleep 1
		in_ "$d" ping -c 1 -W 1 10.99.1.1 > /dev/null && echo data
		sleep 0.9
		in_ "$d" python3 -I /lab/guest/frames.py goodbye mon0 "$mac" "$AP_MAC" "$2"
		sleep 0.1
		echo 2 > "$g" # (so that wpa_supplicant's goodbye isn't heard as well)
		wpa "$d" disconnect > /dev/null; until_ 2 eval '! connected "$d"' || echo stayed
		echo 1 > "$g"
		sleep "${gaps[n++ % ${#gaps[@]}]}"
		wpa "$d" reconnect > /dev/null
	done > $T/half 2>&1 &
	half=$! group=$g
}
half_well() { # <device> <as before>. After a reason the device stays away until "wpa <device> reconnect".
	kill "$half"; wait "$half" 2> /dev/null; echo 1 > "$group"
	[ "$2" = lost ] || wpa "$1" disconnect > /dev/null
	note "$1 had joined $(grep -c joined $T/half) times, $(awk '/joined/ { if (t) printf "%.1f ", $2 - t; t = $2 }' $T/half)s from one to the next"
	is "and it left each time" "$(grep -c stayed $T/half)" 0
	[ "$2" = lost ] || yes_ "with data each time" [ "$(grep -c data $T/half)" -ge "$(($(grep -c joined $T/half) - 1))" ]
}
ap_mhz() { iw dev segap-2g info | sed -n 's/.*channel [0-9]* (\([0-9]*\) MHz.*/\1/p'; }
mac_of() { in_ "$1" ip -j link show dev wlan0 | jq -r '.[0].address'; }
monitor() { in_ "$1" ip link show dev mon0 > /dev/null 2>&1 || { in_ "$1" iw dev wlan0 interface add mon0 type monitor; in_ "$1" ip link set dev mon0 up; }; }
# begins <device>, which has left: it joins every 11 s, and nobody there answers in the password exchange, until this is killed.
begins() {
	local d=$1 mac mhz; mac=$(mac_of "$d")
	in_ "$d" ip link set dev wlan0 up
	while sleep 1; do
		mhz=$(ap_mhz)
		[ -n "$mhz" ] && in_ "$d" iw dev wlan0 scan freq "$mhz" ssid "$SSID" > /dev/null || continue
		in_ "$d" python3 -I /lab/guest/frames.py begin wlan0 "$AP_MAC" "$SSID" "$mhz" || continue
		sleep 1
		echo "begun: $(iw dev segap-2g station get "$mac" | grep -E 'authorized:|associated:|signal:' | tr -s ' \t\n' ' ')"
		sleep 9
	done > $T/begins 2>&1
}
# forged <device>: somebody outside, with c2's radio and without the password, sends the device's goodbye (reason 4) every 4 s, until this is killed.
forged() {
	local mac; mac=$(mac_of "$1")
	monitor c2
	in_ c2 ip link set dev wlan0 down
	while sleep 4; do
		connected "$1" && in_ c2 iw dev mon0 set freq "$(ap_mhz)" && in_ c2 python3 -I /lab/guest/frames.py goodbye mon0 "$mac" "$AP_MAC" 4 && echo sent
	done > $T/forged 2>&1
}
bad_starts() { journalctl -u segap --no-pager -o cat | grep -c 'had started badly'; }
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

echo "== half bad, as with the real adapter: data for 2 s, then the device says that it hears nothing any more, and comes back later"
leave c1
yes_ "a good start" anew; was=$(ap)
AP_MAC=$(cat /sys/class/net/segap-2g/address)
yes_ "c1 joins" join c1 first-password
half_bad c1 4
at=$(date +%s)
yes_ "SegAP starts it again" until_ 180 stopped
wpa c1 disconnect > /dev/null # before the new one is there
note "after $(($(date +%s) - at)) s"
half_well c1 4
note "$(journalctl -u segap --no-pager -o cat | grep 'started badly' | tail -n 1)"
yes_ "the log says why" sh -c 'journalctl -u segap --no-pager -o cat | grep -q "lost it again within seconds"'

echo "== after that start nobody gets in any more: the password exchange doesn't come to its end"
yes_ "the access point is back" until_ 20 ap_up 2g
no_ "c1 isn't in it" connected c1
leave c1
was=$(ap)
begins c1 &
begun=$!
at=$(date +%s)
yes_ "SegAP starts it again" until_ 120 again
note "after $(($(date +%s) - at)) s: $(tr '\n' '|' < $T/begins)"
kill $begun; wait $begun 2> /dev/null
note "$(journalctl -u segap --no-pager -o cat | grep 'started badly' | tail -n 1)"
yes_ "the log says why" sh -c "journalctl -u segap --no-pager -o cat | grep -q \"couldn't connect any more\""
yes_ "the access point is back" until_ 20 ap_up 2g

echo "== the same device with a wrong password: that exchange doesn't come to its end either, and it isn't the access point's fault"
was=$(ap)
no_ "it doesn't get in" join c1 another-password
sleep 90
n=$(grep -c 'pre-shared key may be incorrect' /run/lab/c1-wpa.log)
is "it has tried it several times ($n)" "$([ "$n" -ge 4 ] && echo yes)" yes
is "the access point is left alone" "$(ap)" "$was"
yes_ "the device gets in" join c1 first-password
was=$(ap)
yes_ "and nothing is said about it any more" until_ 60 sh -c '! segapd ctl status | grep -q "started badly"'

echo "== a device that leaves and comes back as often, because it wants to"
leave c1
yes_ "a good start" anew; was=$(ap)
AP_MAC=$(cat /sys/class/net/segap-2g/address)
yes_ "c1 joins" join c1 first-password
half_bad c1 3
sleep 130
is "the access point is left alone" "$(ap)" "$was"
is "and nothing is said" "$(state '.warnings | map(select(contains("badly") or contains("again and again"))) | length')" 0
half_well c1 3
wpa c1 reconnect > /dev/null
yes_ "the device stays now" until_ 40 sh -c 'ip netns exec c1 ping -c 1 -W 1 10.99.1.1'
in_ c1 iw dev mon0 del

echo "== somebody outside sends goodbyes in the device's name"
leave c1
yes_ "a good start" anew
AP_MAC=$(cat /sys/class/net/segap-2g/address)
before=$(bad_starts)
yes_ "c1 joins" join c1 first-password
exec_ c1 ping -i 0.5 10.99.1.1 > /dev/null 2>&1 < /dev/null & # it has something to send: so it notices at once that it was thrown out, and comes back
busy=$!
forged c1 &
forger=$!
sleep 300
kill $forger; wait $forger 2> /dev/null
n=$(($(bad_starts) - before))
note "$(grep -c sent $T/forged) of them; the access point was started again $n times"
is "they are taken for a bad start, but there are three new ones at the most" "$([ $n -ge 1 ] && [ $n -le 3 ] && echo yes)" yes
# (The joining after the last of them can be the one that makes the number full.)
yes_ "once that is over the device stays, and soon nothing is watched any more" until_ 90 eval '! watching'
was=$(ap)
yes_ "nothing is said about it" until_ 10 sh -c '! segapd ctl status | grep -qE "badly|again and again|again within"'
sleep 20
is "and the access point is left alone" "$(ap) $(connected c1 && echo connected)" "$was connected"
kill $busy; wait $busy 2> /dev/null
in_ c2 iw dev mon0 del; in_ c2 ip link set dev wlan0 up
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
before=$(bad_starts)
join c2 second-password > /dev/null
until_ 280 dhcp c2 &
yes_ "after some tries the status says so" until_ 240 sh -c 'segapd ctl status | jq -e ".warnings[] | select(contains(\"get no data\"))"'
note "$(state '.warnings | join(" | ")')"
was=$(ap)
sleep 45
is "then it waits" "$(ap)" "$was"
is "it was started three times for that" "$(($(bad_starts) - before))" 3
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
