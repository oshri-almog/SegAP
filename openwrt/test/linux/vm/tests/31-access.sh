#!/bin/bash
# What a network may reach: the internet, the home, other networks, the Pi itself; blocked devices, fixed addresses, the access
# policy, false addresses; and a running download that ends with its permission.
# limit: 600
. /lab/guest/lib.sh

until_ 20 online || fail "the Pi has no connection"
own_wifi > /dev/null || fail "the Pi's own Wi-Fi doesn't connect"
N1=$(network 1 first-password '{"canReach": ["g2"]}')
N2=$(network 2 second-password '{"uplinkLan": false}')
N3=$(network 3 third-password '{"internet": false}')
ME=$(own_ip eth0)
yes_ "three networks" setup "$(config '{}' "$N1" "$N2" "$N3")" "$PLATFORM"
yes_ "c1 joins the first" join c1 first-password
yes_ "c2 the second" join c2 second-password
yes_ "c3 the third" join c3 third-password
serve c1; serve c2; serve c3
PI=$(get c1 10.77.0.10 | cut -d' ' -f2) # masked as the Pi

echo "== the internet and the home"
is "the first network has the internet" "$(get c1 internet.test)" "inet 203.0.113.2"
is "and reaches the home, as the Pi" "$PI" "$(curl -s -m 4 http://10.77.0.10/ | cut -d' ' -f2)"
is "the closed one has the internet too" "$(get c2 internet.test)" "inet 203.0.113.2"
no_ "but not the home's NAS" get c2 10.77.0.10
no_ "nor its router" ping_ c2 10.77.0.1
no_ "nor the Pi's own address there" get c2 "$ME"
no_ "the third has no internet" get c3 198.51.100.10
no_ "nor the home" get c3 10.77.0.10
yes_ "it does have its gateway" ping_ c3 10.99.3.1

echo "== other networks"
is "the first may reach the second" "$(get c1 "$(addr c2)")" "c2 $(addr c1)"
no_ "but not the other way" get c2 "$(addr c1)"
no_ "nor the third" get c1 "$(addr c3)"
no_ "nor the third anybody" get c3 "$(addr c2)"
no_ "the home doesn't reach them through the Pi" sh -c "ip -n nas route replace 10.99.0.0/16 via $ME; ip netns exec nas curl -s -m 4 http://$(addr c1)/"

echo "== the Pi itself"
services || fail "the Pi's own servers don't run"
yes_ "the home reaches SegAP's page" in_ nas curl -sk -m 5 -o /dev/null "https://$ME:8443/"
for p in 22 80; do yes_ "and the Pi's port $p" in_ nas nc_ "$ME" $p; done
for a in 10.99.1.1 10.99.2.1 "$ME" "$(own_ip wlan0)"; do for p in 8443 22 10053 80; do
	no_ "a guest doesn't reach $p on $a" in_ c1 nc_ "$a" $p
done; done
no_ "nor over IPv6" in_ c1 nc_ "$(ip -j -6 addr show br-sg-g1 | jq -r '.[0].addr_info[0].local // "::1"')%wlan0" 8443
no_ "nor on the bare access point" sh -c "ip -n c1 addr add 192.0.2.7/24 dev wlan0; ip addr add 192.0.2.1/24 dev segap-2g; ip netns exec c1 ping -c 2 -W 1 192.0.2.1"
ip addr del 192.0.2.1/24 dev segap-2g; ip -n c1 addr del 192.0.2.7/24 dev wlan0
systemctl kill -s STOP segap; nft delete table inet sgfw
for a in 10.99.1.1 "$ME"; do for p in 22 80; do yes_ "without SegAP's firewall it would reach $p on $a" in_ c1 nc_ "$a" $p; done; done
no_ "but not the page: that one doesn't listen for it" in_ c1 nc_ "$ME" 8443
systemctl kill -s CONT segap
until_ 10 nft list table inet sgfw
no_ "with it again it doesn't" in_ c1 nc_ "$ME" 22

echo "== names"
is "SegAP knows the device's name" "$(state '.clients[] | select(.mac == "02:00:00:00:0c:01") | .hostname')" c1-phone
for n in c1-phone c1-phone.lan pi-lab 100.1.99.10.in-addr.arpa; do
	is "a guest doesn't find $n" "$(in_ c2 dig +short +time=2 +tries=1 @10.99.2.1 $n 2>&1 | grep -v '^;')" ""
done
is "but it finds the internet's" "$(in_ c2 dig +short +time=2 +tries=1 @10.99.2.1 internet.test)" 198.51.100.10

echo "== an address that isn't its own"
ip -n c1 addr add 10.99.1.77/24 dev wlan0
no_ "a device can't use one it didn't get" in_ c1 curl -s -m 4 --interface 10.99.1.77 http://198.51.100.10/
ip -n c1 addr del 10.99.1.77/24 dev wlan0
ip -n c1 addr add 10.99.2.77/24 dev wlan0
no_ "nor one of another network" in_ c1 curl -s -m 4 --interface 10.99.2.77 http://198.51.100.10/
ip -n c1 addr del 10.99.2.77/24 dev wlan0
is "its own still works" "$(get c1 198.51.100.10)" "inet 203.0.113.2"

echo "== a permission that ends, with a download running"
exec_ c1 curl -s -o /dev/null http://10.77.0.10/big > /dev/null 2>&1 < /dev/null &
big=$!
exec_ c2 curl -s -o /dev/null http://198.51.100.10/big > /dev/null 2>&1 < /dev/null &
net=$!
sleep 2
received() { ip -n "$1" -s -j link show wlan0 | jq '.[0].stats64.rx.bytes'; }
flows() { ss -N nas -tn state established "sport = :80" | grep -c :80; }
is "it runs" "$(flows)" 1
M1=$(network 1 first-password '{"canReach": ["g2"], "uplinkLan": false}')
yes_ "the home is closed for the first network" change "$(config '{}' "$M1" "$N2" "$N3")"
sleep 2
a=$(in_ nas nstat -az TcpOutSegs | awk '/Tcp/ {print $2}'); sleep 3; b=$(in_ nas nstat -az TcpOutSegs | awk '/Tcp/ {print $2}')
is "the download from the home has stopped" "$((b - a < 50))" 1
# (Its network loses all its connections, also those to the internet: PI-DESIGN 7.2.)
a=$(received c2); sleep 1; b=$(received c2)
is "one in a network whose rules didn't change goes on" "$((b - a > 100000))" 1
no_ "and no new one begins" get c1 10.77.0.10
is "the internet is still there" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
kill $big $net 2> /dev/null

echo "== blocked devices and fixed addresses"
more='{"blockedMacs": ["02:00:00:00:0c:04"], "staticLeases": [{"mac": "02:00:00:00:0c:02", "groupId": "g2", "ip": "10.99.2.55", "label": "two"}]}'
ap() { systemctl show -p MainPID --value segap-hostapd@2g; } # another one, when the access point was started again
yes_ "the device that will be blocked is connected" join c4 first-password
was=$(ap)
yes_ "one of each" change "$(config "$more" "$M1" "$N2" "$N3")"
is "blocking the first device doesn't start the access point again" "$(ap)" "$was"
yes_ "it is disconnected" until_ 5 sh -c '! iw dev segap-2g-v1 station dump | grep -q 02:00:00:00:0c:04'
no_ "the blocked device doesn't get in" join c4 first-password
leave c4
yes_ "the other joins again" join c2 second-password
is "and has its fixed address" "$(addr c2)" 10.99.2.55
is "and the internet" "$(get c2 198.51.100.10)" "inet 203.0.113.2"

yes_ "nobody is blocked any more" change "$(config '{"staticLeases": [{"mac": "02:00:00:00:0c:02", "groupId": "g2", "ip": "10.99.2.55", "label": "two"}]}' "$M1" "$N2" "$N3")"
is "unblocking the last one doesn't start it again either" "$(ap)" "$was"
yes_ "it joins again" join c4 first-password
leave c4

echo "== the access policy"
acl='{"acl": {"rev": "1.a", "rules": [
	{"id": "nas", "action": "allow", "src": [{"group": "g2"}], "dst": [{"cidr": "10.77.0.10/32"}], "proto": "tcp", "ports": ["80"]},
	{"id": "no-net", "action": "deny", "src": [{"group": "g1", "mac": "02:00:00:00:0c:01"}], "dst": [{"internet": true}], "proto": "any"},
	{"id": "page", "action": "allow", "src": [{"group": "g2"}], "dst": [{"self": true}], "proto": "tcp", "ports": ["8443"]}]}}'
yes_ "with rules" change "$(config "$acl" "$M1" "$N2" "$N3")"
until_ 30 ping_ c1 10.99.1.1; until_ 30 ping_ c2 10.99.2.1
is "opened: one port of the NAS for a closed network" "$(get c2 10.77.0.10 | cut -d' ' -f1)" nas
no_ "nothing else of it" ping_ c2 10.77.0.10
no_ "closed: the internet for one device" get c1 198.51.100.10
yes_ "which joins again" join c4 first-password
is "another device of its network has it" "$(get c4 198.51.100.10)" "inet 203.0.113.2"
no_ "no rule opens the page to a guest" in_ c2 nc_ 10.99.2.1 8443
nft flush ruleset
sleep 3
no_ "after a flush the rules hold again" get c1 198.51.100.10
is "with the devices they are about" "$(get c4 198.51.100.10) $(get c2 10.77.0.10 | cut -d' ' -f1)" "inet 203.0.113.2 nas"

echo "== a password that is changed"
yes_ "the third network gets another one" change "$(config "$acl" "$M1" "$N2" "$(network 3 changed-password '{"internet": false}')")"
yes_ "its device is out" until_ 15 sh -c '! ip netns exec c3 ping -c 1 -W 1 10.99.3.1'
yes_ "and joins with the new one" join c3 changed-password
echo "== another password, without leaving"
wpa c4 set_network 0 psk '"second-password"' > /dev/null; wpa c4 reassociate > /dev/null
yes_ "it is in the other network" until_ 20 sh -c "segapd ctl status | jq -e '.clients[] | select(.mac == \"02:00:00:00:0c:04\") | .group == \"g2\"'"
yes_ "it gets an address" dhcp c4
is "of that one" "$(addr c4 | tr ' ' '\n' | grep -c '^10.99.2')" 1
no_ "its old address is of no use" in_ c4 curl -s -m 4 --interface "$(addr c4 | tr ' ' '\n' | grep '^10.99.1')" http://198.51.100.10/
end
