#!/bin/sh
# The USB links' addresses, routes and rules (the USB loop applies them as they change).

ip addr replace 10.48.1.1/24 dev usb0
ip route replace 192.168.150.0/24 via 10.48.1.2 dev usb0 proto 83
