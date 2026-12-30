#!/bin/bash
# SegAP on the Pi's own radio, which it may have while a cable is in: when the cable goes, the Pi gets its Wi-Fi back. A Pi
# without a USB adapter: else NetworkManager uses that one for the home Wi-Fi once SegAP has the own radio.
# limit: 500
. /lab/guest/lib.sh
until_ 20 online || fail "the Pi has no connection"
unplug $AP1_MAC; unplug $AP2_MAC
yes_ "the Pi's own Wi-Fi connects" own_wifi
P=$(jq -nc --arg a $OWN_MAC '{country: "DE", radios: {"2g": $a}}')
C=$(config '{}' "$(network 1 first-password)")
host cable eth0 off
until_ 20 sh -c '! ip route | grep -q "dev eth0"'
no_ "it is refused while it is the only connection" apply "$C" "$P"
note "$(jq -r '.error // (.problems | map(.message) | join(" "))' $T/apply.json | head -c 300)"
is "and still connected" "$(iw dev wlan0 link | awk '/SSID/ {print $2}')" HomeNet
host cable eth0 on
until_ 30 online
yes_ "with a cable SegAP may have it" setup "$C" "$P"
is "it is on wlan0's radio" "$(iw dev segap-2g info | awk '/wiphy/ {print $2}')" "$(iw dev wlan0 info | awk '/wiphy/ {print $2}')"
yes_ "a device joins" join c1 first-password
settled
yes_ "after the guard's time it still runs" ap_up 2g
host cable eth0 off
at=$(date +%s)
yes_ "without the cable the Pi gets its Wi-Fi back" until_ 150 sh -c 'iw dev wlan0 link | grep -q HomeNet && ip route | grep -q "^default.*wlan0"'
note "after $(($(date +%s) - at)) s: $(state '.state + ": " + (.error // "")')"
yes_ "and SegAP says why" sh -c "segapd ctl status | jq -r .error | grep -q 'own Wi-Fi'"
no_ "its access point is gone" ap_up 2g
end
