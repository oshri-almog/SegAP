#!/bin/sh
# The USB links' addresses, routes and rules (the USB loop applies them as they change).

ip addr replace 192.168.172.100/24 dev usb0
ip addr replace 192.168.60.1/24 dev usb1
ip route replace 192.168.172.0/24 dev usb0 src 192.168.172.100 table 61000
ip route replace default via 192.168.172.1 dev usb0 table 61000
ip route replace 192.168.150.0/24 via 192.168.172.1 dev usb0 proto 83
ip route replace 192.168.150.0/24 via 192.168.172.1 dev usb0 table 61000
ip rule add pref 950 from 192.168.172.100 lookup 61000
ip rule add pref 950 oif usb0 lookup 61000
