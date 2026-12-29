#!/bin/sh
# udhcpc's script on a USB link to a HaLowRouter board that is the router (segapd starts udhcpc). It sets nothing up
# itself: segapd gets the event and udhcpc's environment (interface, ip, mask, subnet, router, dns), checks them against
# the link and applies the lease.
exec /usr/sbin/segapd usb-dhcp-event "$1"
