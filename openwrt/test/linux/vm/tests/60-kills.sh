#!/bin/bash
# kill -9 of segapd in a loop, of dnsmasq, of hostapd again and again; a bridge that somebody deletes; and the rest that SegAP
# leaves behind when it gives up.
# limit: 700
. /lab/guest/lib.sh
works() { [ "$(get c1 198.51.100.10 2)" = "inet 203.0.113.2" ]; }
until_ 20 online || fail "the Pi has no connection"
until_ 10 ctl ping
own_wifi > /dev/null || fail "the Pi's own Wi-Fi doesn't connect"
sleep 3
snapshot $T/before
yes_ "a network runs" setup "$(config '{}' "$(network 1 first-password)")" "$PLATFORM"
yes_ "a device joins" join c1 first-password

echo "== dnsmasq"
for u in dhcp dns; do
	old=$(systemctl show -P MainPID segap-dnsmasq@$u)
	kill -9 "$old"
	yes_ "segap-dnsmasq@$u is started again" until_ 30 sh -c "p=\$(systemctl show -P MainPID segap-dnsmasq@$u); [ \$p != 0 ] && [ \$p != $old ]"
done
yes_ "a device gets an address" dhcp c1
is "and names" "$(sleep 1; in_ c1 dig +short +time=2 +tries=1 @10.99.1.1 internet.test)" 198.51.100.10

echo "== a bridge is deleted"
ip link del br-sg-g1
yes_ "it is made again" until_ 40 works
yes_ "with its access point's port" test "$(basename "$(readlink /sys/class/net/segap-2g-v1/master)")" = br-sg-g1

echo "== hostapd, three times"
for i in 1 2 3; do
	p=$(systemctl show -P MainPID segap-hostapd@2g); at=$(date +%s)
	[ "$p" = 0 ] || kill -9 "$p"
	until_ 150 sh -c "n=\$(systemctl show -P MainPID segap-hostapd@2g); [ \$n != 0 ] && [ \$n != $p ]" || fail "after kill $i it isn't started again"
	until_ 60 works || fail "after kill $i the device doesn't come back"
	note "kill $i: the device was back after $(($(date +%s) - at)) s"
done
pass "it was started again each time"

echo "== segapd in a loop"
for i in 1 2 3; do
	kill -9 "$(main_pid)"
	works || fail "the network doesn't run without segapd"
	until_ 20 ctl ping || fail "after kill $i segapd doesn't come back"
done
pass "three times it came back, and the network ran on"
is "it opened no new trial of its settings" "$(state '.pending')" null
for i in $(seq 8); do
	p=$(main_pid); [ "$p" = 0 ] || kill -9 "$p"
	[ "$(systemctl is-failed segap)" != failed ] || break
	sleep 6
done
yes_ "after five failures systemd gives up" until_ 20 sh -c '[ "$(systemctl is-failed segap)" = failed ]'
yes_ "then no access point is left" until_ 60 eval '! ap_up 2g'
until_ 60 sh -c '[ "$(systemctl show -P ActiveState segap-teardown)" != activating ]'
leave c1
sleep 5
snapshot $T/failed-state
sed -i '/segap.service failed/d; s/^segap-teardown.*//' $T/failed-state
grep -v 'segap.service' $T/before > $T/b; grep -v 'segap.service' $T/failed-state > $T/f
same "and nothing else of SegAP's" $T/b $T/f
systemctl reset-failed segap; systemctl start segap
yes_ "started by hand, it brings the network back" until_ 60 ap_up 2g
yes_ "with the device" join c1 first-password

echo "== segapd hangs"
p=$(main_pid)
kill -STOP "$p"
yes_ "systemd ends a segapd that hangs, and starts another" until_ 60 sh -c "n=\$(systemctl show -P MainPID segap); [ \$n != 0 ] && [ \$n != $p ]"
yes_ "the network ran on" works
end
