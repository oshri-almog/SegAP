#!/bin/sh
# The USB links' addresses, routes and rules (the USB loop applies them as they change).

ip addr replace 192.168.172.100/24 dev eth1
ip route replace 192.168.172.0/24 dev eth1 src 192.168.172.100 table 61000
ip route replace default via 192.168.172.1 dev eth1 table 61000
ip route replace 192.168.150.0/24 via 192.168.172.1 dev eth1 proto 83
ip route replace 192.168.150.0/24 via 192.168.172.1 dev eth1 table 61000
ip rule add pref 950 from 192.168.172.100 lookup 61000
ip rule add pref 950 oif eth1 lookup 61000
