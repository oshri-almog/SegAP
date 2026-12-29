#!/bin/bash
# The first network of a fresh installation: SegAP takes a radio by itself, a device gets an address and reaches the
# internet, and stop puts everything back.
# limit: 400
. /lab/guest/lib.sh

until_ 20 online || fail "the Pi has no connection"
own_wifi > /dev/null || fail "the Pi's own Wi-Fi doesn't connect"
until_ 10 ctl ping || fail "segapd doesn't answer"
is "the service runs" "$(systemctl is-active segap.service)" active
is "nothing runs before it is set up" "$(ls /sys/class/net | grep -cE '^(segap|br-sg)')" 0
yes_ "it finds both USB radios with AP/VLAN" sh -c "segapd ctl platform_get | jq -e '[.radios[] | select(.bus == \"usb\" and .apVlan and .inUse == \"\")] | length == 2'"
yes_ "and that the third is the Pi's own" sh -c "segapd ctl platform_get | jq -e '.radios[0] | .netdev == \"wlan0\" and .inUse == \"HomeNet\"'"
sleep 3 # NetworkManager's scan of the free radios
snapshot $T/before

C=$(config '{}' "$(network 1 first-password)")
yes_ "the change is applied" apply "$C" "$PLATFORM"
yes_ "and confirmed" confirm
yes_ "the access point is up" sh -c "iw dev segap-2g info | grep -q 'ssid $SSID'"
yes_ "a device joins and gets an address" join c1 first-password
is "it is one of the network's" "$(addr c1 | cut -d. -f1-3)" 10.99.1
is "it reaches the internet" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
is "by name as well" "$(get c1 internet.test)" "inet 203.0.113.2"
no_ "another password gets nobody in" join c2 other-password
leave c2
is "the status shows the device" "$(ctl status | jq -c '[.. | objects | .mac? // empty] | map(select(. == "02:00:00:00:0c:01")) | length > 0')" true
is "the Pi's own Wi-Fi is still connected" "$(iw dev wlan0 link | awk '/SSID/ {print $2}')" HomeNet

yes_ "stop" ctl stop
no_ "the device's Wi-Fi is gone" sh -c 'sleep 12; ip netns exec c1 ping -c 2 -W 1 10.99.1.1'
leave c1
sleep 5
snapshot $T/after
same "everything is as before the first start" $T/before $T/after
end
