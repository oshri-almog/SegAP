#!/bin/bash
# A change never costs the Pi its own connection: one that nobody confirms, a gateway that falls silent before and after the
# confirmation, a cable that is pulled out (not SegAP's doing).
# limit: 900
. /lab/guest/lib.sh
N1=$(network 1 first-password) N2=$(network 2 second-password)
ONE=$(config '{}' "$N1") TWO=$(config '{}' "$N1" "$N2")
groups() { ctl config-get | jq '.config.groups | length'; }
silent() { ip -n home link set lan0 down; silent_at=$(date +%s); } # the home router no longer answers, but the Pi's cable is in
answers() { ip -n home link set lan0 up; }

until_ 20 online || fail "the Pi has no connection"
echo "== a first start that costs the Pi its connection"
yes_ "applied and confirmed" setup "$ONE" "$PLATFORM"
silent
yes_ "the gateway is silent: SegAP stops" until_ 60 eval '! ap_up 2g'
note "after $(($(date +%s) - silent_at)) s: $(state '.state + ": " + (.error // "")')"
yes_ "it says why" sh -c "segapd ctl status | jq -r .error | grep -q gateway"
answers; until_ 20 ping -c 1 -W 1 10.77.0.1
is "everything is as before that start: no country is set" "$(ctl platform_get | jq -r .platform.country)" ""
yes_ "once more, with the gateway" setup "$ONE" "$PLATFORM"
yes_ "it runs" until_ 30 ap_up 2g
settled

echo "== nobody confirms"
yes_ "a second network, for 20 seconds" apply "$TWO" "" 20
yes_ "it runs" join c2 second-password
is "the change waits" "$(state .pending.confirmed)" false
yes_ "it goes back by itself" until_ 45 sh -c '! ls /sys/class/net/br-sg-g2'
is "the settings too" "$(groups)" 1
yes_ "the first network still takes devices" join c1 first-password
leave c2

echo "== rolled back by hand"
yes_ "a second network" apply "$TWO"
yes_ "rolled back" ctl rollback
is "it is gone" "$(ls /sys/class/net | grep -c br-sg-g2)" 0

echo "== the gateway falls silent before the confirmation"
yes_ "a change" apply "$TWO" "" 90
silent
yes_ "it goes back long before its time" until_ 45 sh -c '! ls /sys/class/net/br-sg-g2'
note "after $(($(date +%s) - silent_at)) s: $(state '.error // "no error in the status"')"
answers; until_ 30 ping -c 1 -W 1 10.77.0.1
yes_ "SegAP runs on" until_ 30 ap_up 2g
is "with the old settings" "$(groups)" 1
sleep 50
yes_ "also later" ap_up 2g

echo "== and after it"
yes_ "a change, confirmed" change "$TWO"
is "it still counts as reversible" "$(state .pending.confirmed)" true
no_ "and no other change is taken meanwhile" apply "$ONE"
sleep 5
silent
yes_ "it goes back" until_ 45 sh -c '! ls /sys/class/net/br-sg-g2'
note "after $(($(date +%s) - silent_at)) s"
is "to the old settings" "$(groups)" 1
answers; until_ 30 ping -c 1 -W 1 10.77.0.1
yes_ "SegAP runs on" until_ 30 ap_up 2g

echo "== a cable is not SegAP's doing"
yes_ "a change, confirmed" change "$TWO"
host cable eth0 off
sleep 40
is "without the cable it stays" "$(groups)" 2
host cable eth0 on
until_ 30 online
settled
is "and with it again" "$(groups)" 2
yes_ "SegAP runs" ap_up 2g
end
