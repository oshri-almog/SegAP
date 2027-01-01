#!/bin/sh
# What a device of the lab does with its DHCP answer (udhcpc's script).
case "$1" in
bound | renew)
	ip addr replace "$ip/$mask" dev "$interface"
	[ -z "$router" ] || ip route replace default via "$router" dev "$interface"
	: > /etc/resolv.conf # the namespace's own (ip netns exec)
	for d in $dns; do echo "nameserver $d" >> /etc/resolv.conf; done
	echo "address $ip/$mask router $router dns $dns lease $lease"
	;;
esac
