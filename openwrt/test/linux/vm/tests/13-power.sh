#!/bin/bash
# The limit of the transmit power: from an access point's first moment, changed while it runs, and gone when it stops.
# limit: 500
. /lab/guest/lib.sh
until_ 20 online || fail "the Pi has no connection"
power() { iw dev "$1" info | awk '/txpower/ {print int($2)}'; } # <interface>
limited() { config "{\"txPower\": $1}" "$(network 1 first-password)"; } # <dBm>
hostapd_run() { systemctl show -P InvocationID segap-hostapd@2g.service; }

# Every power it has while hostapd runs, from the first moment.
( until iw dev segap-2g info 2>/dev/null | grep -q 'ssid '; do :; done; for _ in $(seq 60); do power segap-2g; sleep 0.05; done ) > $T/powers 2>/dev/null &
yes_ "a network with at most 8 dBm" setup "$(limited 8)" "$PLATFORM"
wait
is "it never sends with more" "$(sort -u $T/powers | paste -sd ' ')" 8
run=$(hostapd_run)
phy=$(cat /sys/class/net/segap-2g/phy80211/name)
yes_ "14 dBm" change "$(limited 14)"
is "are set" "$(power segap-2g)" 14
yes_ "no limit" change "$(limited 0)"
is "the country's most" "$(power segap-2g)" 20
yes_ "8 dBm again" change "$(limited 8)"
is "are set" "$(power segap-2g)" 8
is "all that without a new start" "$(hostapd_run)" "$run"
yes_ "a device joins" join c1 first-password

settled
yes_ "stop" ctl stop
is "the radio is there, without an access point" "$(ls /sys/class/net | grep -c ^segap)" 0
# (These radios take a limit for one interface. For adapters that take only one for the whole radio: wifi/power_test.go.)
# With an interface of its own the radio shows whether the limit is still on it.
iw phy "$phy" interface add probe0 type __ap
printf 'interface=probe0\nssid=probe\nhw_mode=g\nchannel=1\ncountry_code=DE\n' > $T/probe.conf
hostapd -B -P $T/probe.pid $T/probe.conf > /dev/null
until_ 5 sh -c "iw dev probe0 info | grep -q channel"
p=$(power probe0)
is "another program's access point is not limited any more ($p dBm)" "$([ "${p:-0}" -ge 20 ] && echo yes)" yes
kill "$(cat $T/probe.pid)"
iw dev probe0 del
end
