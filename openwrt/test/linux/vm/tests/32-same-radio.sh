#!/bin/bash
# Devices of one network on the same access point, where mac80211 passes frames from one to the other below the bridge: c1 and c2
# are kept apart, c3 and c4 may see each other. All four send without a pause, unicast to the other one's MAC, while SegAP
# starts, hostapd and segapd are killed, and the switch is turned. What arrives is counted on the receiver's radio. c3 and c4 prove
# that such frames get through at all in just that moment.
# limit: 800
. /lab/guest/lib.sh
two() { config '{}' "$(network 1 first-password "{\"devicesSeeEachOther\": $1}")" "$(network 2 second-password "{\"devicesSeeEachOther\": $2}")"; }
until_ 20 online || fail "the Pi has no connection"
yes_ "two networks on one access point" setup "$(two false true)" "$PLATFORM"
for d in c1 c2; do yes_ "$d joins the one that keeps its devices apart" join $d first-password; done
for d in c3 c4; do yes_ "$d joins the other one" join $d second-password; done

for p in c1:c2 c2:c1 c3:c4 c4:c3; do
	from=${p%:*} to=${p#*:}
	direct $from $to
	watch $to "$(addr $from)" $T/$to
	in_ $from setsid ping -q -i 0.02 "$(addr $to)" > /dev/null 2>&1 < /dev/null &
done
# By IPv6 too, with the other one's MAC known. (In the first tests on a Pi a counting mistake looked like answers here.)
ll() { ip -n "$1" -j -6 addr show dev wlan0 scope link | jq -r '[.[].addr_info[]?.local][0] // empty'; }
six() { # <from> <to>
	local ip; ip=$(ll "$2")
	[ -n "$ip" ] || { echo "$2 has no IPv6 address"; return 1; }
	ip -n "$1" -6 neigh replace "$ip" lladdr "$(mac "$2")" dev wlan0 nud permanent
	in_ "$1" ping -6 -c 4 -i 0.2 -W 1 "$ip%wlan0"
}
for d in c1 c2 c3 c4; do yes_ "$d has an IPv6 address of its own" until_ 10 eval "[ -n \"\$(ll $d)\" ]"; done
no_ "devices that are kept apart get no answer by IPv6" six c1 c2
no_ "nor the other way" six c2 c1
yes_ "those that may see each other do" six c3 c4
n() { cat "$@" | grep -c .; }
back() { for d in c1 c2; do until_ "$1" in_ $d ping -c 1 -W 1 10.99.1.1 || return 1; done; for d in c3 c4; do until_ "$1" in_ $d ping -c 1 -W 1 10.99.2.1 || return 1; done; }
# round <text> <command...>: from now until all four are back and 3 seconds more nothing arrives at c1 and c2, and much at c3 and c4.
round() {
	local t=$1 a b x y; shift
	a=$(n $T/c1 $T/c2) b=$(n $T/c3 $T/c4)
	"$@" > $T/round 2>&1 || fail "$t: $(tail -n 2 $T/round)"
	back 90 || fail "$t: not all devices came back"
	sleep 3
	x=$(($(n $T/c1 $T/c2) - a)) y=$(($(n $T/c3 $T/c4) - b))
	is "$t: nothing arrives where they are kept apart" $x 0
	[ $x = 0 ] || cat $T/c1 $T/c2 | tail -n 4 | sed 's/^/     /'
	if [ $y -ge 100 ]; then pass "$t: where they may see each other it does ($y frames)"; else fail "$t: only $y frames between those that may see each other"; fi
}
again() { ctl stop && ctl start; }
kill_hostapd() {
	local p; p=$(systemctl show -P MainPID segap-hostapd@2g)
	kill -9 "$p" && until_ 60 sh -c "q=\$(systemctl show -P MainPID segap-hostapd@2g); [ \$q != 0 ] && [ \$q != $p ]"
}
kill_segapd() { kill -9 "$(main_pid)"; sleep 3; until_ 30 ctl ping; }
kill_both() { kill -9 "$(main_pid)" "$(systemctl show -P MainPID segap-hostapd@2g)"; sleep 1; until_ 60 ap_up 2g; }

round "while it runs" sleep 1
settled
for i in 1 2 3; do round "start $i" again; done
round "hostapd is killed" kill_hostapd
round "segapd is killed" kill_segapd
round "both are killed" kill_both
round "the switch is set again as it was" change "$(two false true)"

echo "== the switch is turned"
yes_ "now the first network's devices may see each other, the second one's not" change "$(two true false)"
back 60; sleep 3
a=$(n $T/c1 $T/c2) b=$(n $T/c3 $T/c4); sleep 3
is "nothing arrives any more in the second" $(($(n $T/c3 $T/c4) - b)) 0
x=$(($(n $T/c1 $T/c2) - a)); if [ $x -ge 100 ]; then pass "and in the first it does ($x frames)"; else fail "in the first only $x frames"; fi
yes_ "they reach each other" ping_ c1 "$(addr c2)"
settled
yes_ "and back" change "$(two false true)"
at=$(date +%s.%N)
back 60; sleep 3
note "the last frame arrived $(cat $T/c1 $T/c2 | sort -n | tail -n 1 | awk -v at="$at" '{printf "%.2f", at - $1}') s before the change was answered"
round "after it" sleep 1
pkill -f 'ping -q -i 0.02'
end
