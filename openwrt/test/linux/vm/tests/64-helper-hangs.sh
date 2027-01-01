#!/bin/bash
# The root helper hangs, and then the firewall is gone and can't be loaded again: the access points must go off the air at once,
# although nobody can stop hostapd. They come back when both work again. The same while a change waits for the helper, which it does for
# up to 5 minutes: the firewall is put back within seconds, or the access points go.
# limit: 800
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

echo "== in the middle of a change"
settled
systemctl kill -s STOP segap-root.service
apply "$(config '{"bands": ["2g", "5g"]}' "$(network 1 first-password)" "$(network 2 second-password)")" "" 300 > $T/change 2>&1 &
change=$!
sleep 4
tables() { nft list table inet sgfw > /dev/null 2>&1 && nft list table inet segap > /dev/null 2>&1; }
yes_ "both are on the air, with the firewall" sh -c 'iw dev segap-2g info && iw dev segap-5g info && nft list table inet sgfw'
nft flush ruleset
yes_ "emptied, it is there again within 5 seconds" until_ 5 tables
yes_ "and the change still waits" kill -0 $change
mv /usr/sbin/nft /usr/sbin/nft.away
/usr/sbin/nft.away flush ruleset
yes_ "when it can't be loaded, both are off the air within 5 seconds" until_ 5 off_air
yes_ "and the change still waits" kill -0 $change
mv /usr/sbin/nft.away /usr/sbin/nft
systemctl kill -s CONT segap-root.service
wait $change; note "the change ended with $?: $(head -c 300 $T/change)"
yes_ "the access points come back" until_ 180 sh -c 'iw dev segap-2g info | grep -q "ssid LabNet" && iw dev segap-5g info | grep -q "ssid LabNet" && nft list table inet sgfw'
yes_ "and the device, too" until_ 60 ping_ c1 10.99.1.1
end
