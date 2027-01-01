#!/bin/bash
# The power goes in the middle of an apply, at several moments: the Pi always comes back with the confirmed settings, all of
# them, and its network takes devices.
# limit: 900
. /lab/guest/lib.sh
C1=$(config '{}' "$(network 1 first-password)")
C2=$(config '{"ssid": "OtherNet"}' "$(network 1 other-password)" "$(network 2 second-password)")
CUTS=(0.05 0.3 0.7 1.5 3)
if [ $PHASE = 1 ]; then
	until_ 20 online || fail "the Pi has no connection"
	yes_ "one network runs" setup "$C1" "$PLATFORM"
	settled
else
	yes_ "cut after ${CUTS[$((PHASE - 2))]} s: the access point is up" until_ 60 ap_up 2g
	is "the settings are the confirmed ones" "$(ctl config-get | jq -c '[.config.ssid, (.config.groups | length)]')" '["LabNet",1]'
	is "every file is whole" "$(for f in /etc/segap/*.json; do jq -e . "$f" > /dev/null || echo "$f"; done)" ""
	yes_ "a device joins" join c1 first-password
	is "and has the internet" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
	is "nothing of the other settings is there" "$(ls /sys/class/net | grep -c br-sg-g2)" 0
	is "nothing waits" "$(state '.pending.confirmed == false')" false
fi
[ $PHASE -le ${#CUTS[@]} ] || end
apply "$C2" > /dev/null 2>&1 &
sleep "${CUTS[$((PHASE - 1))]}"
power_cut
