# The lab's simulated radios, for boot.sh and lib.sh.
# shellcheck shell=bash
OWN_MAC=02:00:00:00:0a:01  # the Pi's own Wi-Fi: wlan0
AP1_MAC=02:00:00:00:0b:01  # two for SegAP: wlan1 and wlan2
AP2_MAC=02:00:00:00:0b:02
HOME_MAC=02:00:00:00:0d:01 # the home's access point

radio_add() { python3 /lab/guest/hwsim.py add "$1"; } # prints its phy
radio_del() { python3 /lab/guest/hwsim.py del "$1"; }
# An adapter of SegAP's is pulled out, or put in again. <mac>
unplug() { radio_del "$1" && usb_view again; }
plug() { radio_add "$1" && usb_view again; }

# radio_to <ns> <mac>: a radio of its own for a namespace, with wlan0 as its interface.
radio_to() {
	local phy dev
	phy=$(radio_add "$2")
	dev=$(ls "/sys/class/ieee80211/$phy/device/net")
	iw phy "$phy" set netns name "$1"
	ip -n "$1" link set "$dev" name wlan0
}

# usb_view on|off: SegAP's two radios look as if they were on USB, or not. On is the default, also after a restart. ("again":
# as it is, for other radios.)
#
# SegAP takes a radio by itself only when it is on USB, and it reads the bus from sysfs, where a simulated radio is on a bus
# "mac80211_hwsim". So a folder made here lies over /sys/class/ieee80211. In it the links of the other radios are the
# kernel's; those two radios have the same files, but "device/subsystem" points to the USB bus. This is a view on names
# only: what a radio can do (AP/VLAN, channels, limits) SegAP asks the kernel with iw, and gets the kernel's answers.
usb_view() {
	local v=/run/lab/usb-view p phy real mac n=0 f
	! mountpoint -q /sys/class/ieee80211 || umount /sys/class/ieee80211
	mkdir -p /var/tmp/lab
	case "$1" in
	on) rm -f /var/tmp/lab/plain-radios ;;
	off) touch /var/tmp/lab/plain-radios ;;
	esac
	[ ! -e /var/tmp/lab/plain-radios ] || return 0
	find "${v:?}" /run/lab/usb-dev -delete 2>/dev/null || :
	mkdir -p $v
	for p in /sys/class/ieee80211/*; do
		phy=$(basename "$p") real=$(readlink -f "$p") mac=$(cat "$p/macaddress")
		case "$mac" in
		"$AP1_MAC" | "$AP2_MAC")
			n=$((n + 1))
			mkdir -p "$v/$phy" "/run/lab/usb-dev/1-$n:1.0"
			for f in "$real"/*; do [ "$(basename "$f")" = device ] || ln -s "$f" "$v/$phy/"; done
			for f in "$(readlink -f "$real/device")"/*; do [ "$(basename "$f")" = subsystem ] || ln -sfn "$(readlink -f "$f")" "/run/lab/usb-dev/1-$n:1.0/$(basename "$f")"; done
			ln -sfn /sys/bus/usb "/run/lab/usb-dev/1-$n:1.0/subsystem"
			ln -s "/run/lab/usb-dev/1-$n:1.0" "$v/$phy/device"
			;;
		*) ln -s "$real" "$v/$phy" ;;
		esac
	done
	mount --bind $v /sys/class/ieee80211
}
