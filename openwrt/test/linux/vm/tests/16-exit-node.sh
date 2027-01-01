#!/bin/bash
# A network that is set to an exit node, while SegAP can't run its Tailscale (it isn't root): it has no internet, not even for what
# was open before, and the status says why. What is at home, and another network, are as before.
# limit: 400
. /lab/guest/lib.sh

until_ 20 online || fail "the Pi has no connection"
own_wifi > /dev/null || fail "the Pi's own Wi-Fi doesn't connect"
N1=$(network 1 first-password)
N2=$(network 2 second-password '{"dns1": "1.1.1.1"}')
EXIT=$(network 2 second-password '{"dns1": "1.1.1.1", "exitNodeIp": "100.101.102.103", "exitNodeName": "office"}')
yes_ "two networks" setup "$(config '{}' "$N1" "$N2")" "$PLATFORM"
yes_ "c1 joins the first" join c1 first-password
yes_ "c2 the second" join c2 second-password
is "without an exit node it has the internet" "$(get c2 198.51.100.10)" "inet 203.0.113.2"
exec_ c2 curl -s -o /dev/null http://198.51.100.10/big > /dev/null 2>&1 < /dev/null &
big=$!
sleep 2
received() { ip -n "$1" -s -j link show wlan0 | jq '.[0].stats64.rx.bytes'; }
a=$(received c2); sleep 1; b=$(received c2)
is "a download runs" "$((b - a > 100000))" 1

yes_ "the second is set to an exit node" change "$(config '{}' "$N1" "$EXIT")"
until_ 30 ping_ c2 10.99.2.1
sleep 3
a=$(received c2); sleep 2; b=$(received c2)
is "the download has ended" "$((b - a < 50000))" 1
kill $big 2> /dev/null
no_ "it has no internet" get c2 198.51.100.10
no_ "nor pings" ping_ c2 198.51.100.10
is "nor names from SegAP" "$(in_ c2 dig +short +time=2 +tries=1 @10.99.2.1 internet.test 2>&1 | grep -v '^;')" ""
is "the status says why" "$(state '.warnings | map(select(startswith("Net g2 has no internet: it is set to an exit node"))) | length')" 1
is "the home is still there" "$(get c2 10.77.0.10 | cut -d' ' -f1)" nas
is "the other network has the internet" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
sleep 20
no_ "a while later it still has none" get c2 198.51.100.10

yes_ "the exit node is taken out" change "$(config '{}' "$N1" "$N2")"
until_ 30 ping_ c2 10.99.2.1
is "it has the internet again" "$(get c2 198.51.100.10)" "inet 203.0.113.2"
is "and nothing is said" "$(state '.warnings | map(select(contains("exit node"))) | length')" 0
end
