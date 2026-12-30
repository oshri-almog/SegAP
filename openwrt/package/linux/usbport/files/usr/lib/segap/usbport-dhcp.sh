#!/bin/sh
# udhcpc's script for the USB port in the role WAN: udhcpc says the event as the argument and the lease in the environment.
exec /usr/sbin/segapd usbport dhcp-event "$1"
