#!/bin/sh
# SegAP: udhcpc's script on a USB link to a HaLowRouter board that is the router (segapd starts
# "udhcpc -i <board interface> -s /usr/libexec/segap/udhcpc.sh ..."). It sets nothing up itself: it hands the
# event (deconfig, bound, renew, leasefail, nak) and udhcpc's environment (interface, ip, mask, subnet, router,
# dns) to segapd, which checks them against the link and applies the lease: through the local API
# (fastcall.sh), else by running segapd.
[ -x /usr/sbin/segapd ] || exit 0
v() { printf '%s' "$1" | tr -cd 'A-Za-z0-9._: -'; }
p=$(printf '{"event":"%s","interface":"%s","ip":"%s","mask":"%s","subnet":"%s","router":"%s","dns":"%s"}' \
	"$(v "$1")" "$(v "$interface")" "$(v "$ip")" "$(v "$mask")" "$(v "$subnet")" "$(v "$router")" "$(v "$dns")")
/usr/libexec/segap/fastcall.sh usb_dhcp_event "$p" >/dev/null 2>&1
[ $? -eq 1 ] || exit 0
exec /usr/sbin/segapd usb-dhcp-event "$1"
