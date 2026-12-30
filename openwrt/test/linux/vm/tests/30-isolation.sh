#!/bin/bash
# Devices are kept apart, inside a network and across two, on one radio and on two: the sender puts the other device's MAC into
# its own neighbour table and sends unicast, and tcpdump on the receiver's radio must see nothing. Also while segapd is dead,
# through a restart of hostapd and after "nft flush ruleset". With each protection off the same frames arrive.
# limit: 600
. /lab/guest/lib.sh

until_ 20 online || fail "the Pi has no connection"
C=$(config '{"bands": ["2g", "5g"]}' "$(network 1 first-password)" "$(network 2 second-password)")
yes_ "two networks on both bands" setup "$C" "$BOTH"
yes_ "c1 joins the first network on 2.4 GHz" join c1 first-password "" 2g
yes_ "c2 too" join c2 first-password "" 2g
yes_ "c3 joins the second one" join c3 second-password "" 2g
yes_ "c4 joins the first one on 5 GHz" join c4 first-password "" 5g

none_ "one network, one radio: nothing arrives" c1 c2
none_ "nor the other way" c2 c1
none_ "one network, two radios: nothing arrives" c1 c4
none_ "nor the other way" c4 c1
none_ "two networks, one radio: nothing arrives" c1 c3
none_ "nor the other way" c3 c1
none_ "two networks, two radios: nothing arrives" c4 c3
for d in c1 c2 c3 c4; do ip -n $d route flush proto boot scope link 2> /dev/null; done
no_ "nor over the gateway" ping_ c1 "$(addr c3)"
is "all this time they have the internet" "$(get c1 198.51.100.10) $(get c3 198.51.100.10)" "inet 203.0.113.2 inet 203.0.113.2"

echo "== a device that doesn't stop sending, and trouble meanwhile"
direct c1 c2
direct c1 c3
watch c2 "$(addr c1)" $T/w2
watch c3 "$(addr c1)" $T/w3
for d in c2 c3; do in_ c1 setsid ping -i 0.05 "$(addr $d)" > /dev/null 2>&1 < /dev/null & done
sleep 1
old=$(main_pid)
kill -9 "$old"
sleep 3
no_ "segapd is dead" segapd ctl ping
is "nothing arrived without it" "$(cat $T/w2 $T/w3 | grep -c .)" 0
yes_ "it comes back" until_ 20 segapd ctl ping
sleep 5
is "nor when it came back" "$(cat $T/w2 $T/w3 | grep -c .)" 0
hostapd=$(systemctl show -P MainPID segap-hostapd@2g.service)
kill -9 "$hostapd"
yes_ "a killed hostapd is started again" until_ 20 sh -c "p=\$(systemctl show -P MainPID segap-hostapd@2g.service); [ \$p != 0 ] && [ \$p != $hostapd ]"
yes_ "c1 is connected again" until_ 40 sh -c "ip netns exec c1 ping -c 1 -W 1 10.99.1.1"
yes_ "c2 too" until_ 40 sh -c "ip netns exec c2 ping -c 1 -W 1 10.99.1.1"
yes_ "c3 too" until_ 40 sh -c "ip netns exec c3 ping -c 1 -W 1 10.99.2.1"
sleep 2
is "nothing arrived around the restart" "$(cat $T/w2 $T/w3 | grep -c .)" 0
at=$(date +%s.%N)
nft flush ruleset
sleep 5
n=$(cat $T/w2 $T/w3 | grep -c .)
note "after nft flush ruleset $n frames arrived, the last one after $(cat $T/w2 $T/w3 | sort -n | tail -n 1 | awk -v at="$at" '{printf "%.2f", $1 - at}') s"
yes_ "the rules are back within 2 seconds" sh -c "[ $n = 0 ] || cat $T/w2 $T/w3 | awk -v at=$at '\$1 - at > 2 {late = 1} END {exit late}'"
is "nothing reached the other network" "$(grep -c . $T/w3)" 0
pkill -f 'ping -i 0.05'
watched $T/w2 > /dev/null
watched $T/w3 > /dev/null
none_ "one network, after all that" c1 c2
none_ "two networks" c1 c3

echo "== with the protection off (and segapd stopped in its tracks, or it would repair it)"
systemctl kill -s STOP segap.service
nft delete table netdev sgap
some_ "without the egress rule the same frames arrive" c1 c2
none_ "but not in the other network" c1 c3
ip link set segap-2g-v2 master br-sg-g1
bridge link set dev segap-2g-v2 isolated off
some_ "with its port in the wrong bridge they arrive there too" c1 c3
systemctl kill -s CONT segap.service
yes_ "segapd puts the port back" until_ 20 sh -c '[ "$(basename "$(readlink /sys/class/net/segap-2g-v2/master)")" = br-sg-g2 ]'
yes_ "and the rule" until_ 20 nft list chain netdev sgap segap-2g-v1
none_ "one network: nothing arrives again" c1 c2
none_ "two networks: neither" c1 c3

echo "== devices that may see each other"
C=$(config '{"bands": ["2g", "5g"]}' "$(network 1 first-password '{"devicesSeeEachOther": true}')" "$(network 2 second-password)")
yes_ "allowed in the first network" change "$C"
for d in c1 c2 c3 c4; do until_ 30 ping_ $d 10.99.1.1 || until_ 5 ping_ $d 10.99.2.1; done
some_ "one radio: it arrives" c1 c2
some_ "two radios: it arrives" c1 c4
some_ "and the other way" c4 c1
yes_ "they reach each other" ping_ c2 "$(addr c1)"
none_ "the other network stays apart" c1 c3
none_ "in both directions" c3 c1
end
