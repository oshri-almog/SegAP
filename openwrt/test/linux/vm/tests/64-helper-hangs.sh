#!/bin/bash
# The root helper hangs, and then the firewall is gone and can't be loaded again: the access points must go off the air at once,
# although nobody can stop hostapd. They come back when both work again.
# limit: 400
. /lab/guest/lib.sh

until_ 20 online || fail "the Pi has no connection"
own_wifi > /dev/null || fail "the Pi's own Wi-Fi doesn't connect"
yes_ "a network on both bands" setup "$(config '{"bands": ["2g", "5g"]}' "$(network 1 first-password)")" "$BOTH"
yes_ "a device joins" join c1 first-password
yes_ "both access points are up" sh -c 'iw dev segap-2g info && iw dev segap-5g info'
settled
on_air() { ip -o link show up 2> /dev/null | grep -qE ': segap-(2g|5g)[:@]'; }
off_air() { ! on_air; }
yes_ "(which shows here)" on_air

systemctl kill -s STOP segap-root.service
mv /usr/sbin/nft /usr/sbin/nft.away
t=$(date +%s%N)
/usr/sbin/nft.away flush ruleset
yes_ "without the firewall both are off the air" until_ 30 off_air
took=$((($(date +%s%N) - t) / 1000000))
note "after $took ms"
is "within 5 seconds" "$((took < 5000))" 1
for _ in $(seq 20); do sleep 2; on_air && { fail "one is on the air again"; break; }; done
no_ "the device has lost it" ping_ c1 10.99.1.1

mv /usr/sbin/nft.away /usr/sbin/nft
systemctl kill -s CONT segap-root.service
yes_ "with both again, they come back" until_ 120 sh -c 'iw dev segap-2g info | grep -q "ssid LabNet" && iw dev segap-5g info | grep -q "ssid LabNet" && nft list table inet sgfw'
yes_ "and the device, too" until_ 60 ping_ c1 10.99.1.1
end
