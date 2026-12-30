#!/bin/bash
# Two networks on two radios, 2.4 and 5 GHz, which the settings name by their MAC: also for radios that are not on USB.
. /lab/guest/lib.sh

usb_view off
until_ 20 online || fail "the Pi has no connection"
until_ 10 ctl ping || fail "segapd doesn't answer"
C=$(config '{"bands": ["2g", "5g"]}' "$(network 1 first-password)" "$(network 2 second-password)")

# Without a name SegAP leaves such radios alone.
yes_ "settings that name no radio" apply "$C" "$PLATFORM"
is "take none" "$(ls /sys/class/net | grep -c ^segap)" 0
yes_ "go back" ctl rollback

P=$(jq -nc --arg a $AP1_MAC --arg b $AP2_MAC '{country: "DE", radios: {"2g": $a, "5g": $b}}')
yes_ "settings with both radios" setup "$C" "$P"
is "an access point on 2.4 GHz" "$(iw dev segap-2g info | awk '/channel/ {print ($2 < 15)}')" 1
is "and one on 5 GHz" "$(iw dev segap-5g info | awk '/channel/ {print ($2 > 15)}')" 1
for b in 2g 5g; do for n in 1 2; do
	is "port segap-$b-v$n is in its network's bridge" "$(basename "$(readlink /sys/class/net/segap-$b-v$n/master)")" br-sg-g$n
done; done
is "hostapd made no bridge of its own" "$(ls /sys/class/net | grep -c brvlan)" 0
yes_ "a device joins with the first password" join c1 first-password
yes_ "another with the second" join c2 second-password
is "they are in different networks" "$(addr c1 | cut -d. -f1-3) $(addr c2 | cut -d. -f1-3)" "10.99.1 10.99.2"
# (12 seconds: SegAP lets a new address through within 2, and a question that was lost before that is asked again after 5.)
is "the first reaches the internet" "$(get c1 internet.test 12)" "inet 203.0.113.2"
is "the second too" "$(get c2 internet.test 12)" "inet 203.0.113.2"
yes_ "stop" ctl stop
is "nothing of SegAP is left" "$(ls /sys/class/net | grep -cE '^(segap|br-sg)')" 0
end
