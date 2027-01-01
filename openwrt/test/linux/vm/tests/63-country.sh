#!/bin/bash
# Another country: one in which the Pi's own Wi-Fi could not stay on its channel is refused, one that has it is taken, and goes
# back with an undone change. No device joins before that: all radios here share one kernel, and SegAP's own beacons would tell
# it by the device's radio that "the router" is in Germany. It then allows only what both countries do ("98") until its restart.
# limit: 300
. /lab/guest/lib.sh
TWO=$(config '{}' "$(network 1 first-password)" "$(network 2 second-password)")
until_ 20 online || fail "the Pi has no connection"
yes_ "two networks in Germany" setup "$TWO" "$PLATFORM"
settled
kill "$(cat /run/lab/home-ap.pid)"; sleep 1
sed -i 's/^channel=.*/channel=13/' /run/lab/home-ap.conf
in_ home hostapd -B -f /run/lab/home-ap.log -P /run/lab/home-ap.pid /run/lab/home-ap.conf > /dev/null
yes_ "the Pi's own Wi-Fi is on channel 13" own_wifi
is "really" "$(iw dev wlan0 info | awk '/channel/ {print $2}')" 13
US='{"country": "US", "radios": {}}'
no_ "the United States are refused" apply "$TWO" "$US"
note "$(jq -r '.error // (.problems | map(.message) | join(" "))' $T/apply.json | head -c 300)"
is "the country is still the old one" "$(iw reg get | awk '/^country/ {print $2; exit}')" DE:
is "the Wi-Fi is still connected" "$(iw dev wlan0 link | awk '/SSID/ {print $2}')" HomeNet
yes_ "SegAP still runs" ap_up 2g
FR='{"country": "FR", "radios": {}}'
yes_ "France is taken" setup "$TWO" "$FR"
is "it is set" "$(iw reg get | awk '/^country/ {print $2; exit}')" FR:
is "the guard watches longer" "$([ "$(state .pending.secondsLeft)" -gt 100 ] && echo yes)" yes
yes_ "and it can be taken back" ctl rollback
is "with the country" "$(iw reg get | awk '/^country/ {print $2; exit}')" DE:
yes_ "the Pi's own Wi-Fi went through all of that" curl -s -m 4 --interface wlan0 http://198.51.100.10/
yes_ "a device joins" join c1 first-password
is "and has the internet" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
end
