#!/bin/bash
# The lab itself, without SegAP: what the other tests rely on.
# disk: bare
. /lab/guest/lib.sh

is "systemd is the machine's first process" "$(cat /proc/1/comm)" systemd
no_ "SegAP is not installed" test -e /usr/sbin/segapd
yes_ "NetworkManager connects the cable" until_ 20 online
is "the internet answers, and sees the home router's address" "$(curl -s -m 4 http://198.51.100.10/)" "inet 203.0.113.2"
is "a name is found" "$(getent ahostsv4 internet.test | awk 'NR==1 {print $1}')" 198.51.100.10
is "the NAS sees the Pi" "$(curl -s -m 4 http://10.77.0.10/)" "nas $(ip -j -4 addr show eth0 | jq -r '.[0].addr_info[0].local')"

is "three radios" "$(iw dev | grep -c Interface)" 3
for d in wlan0 wlan1 wlan2; do yes_ "$d can keep networks apart (AP/VLAN)" sh -c "iw phy \$(basename \$(readlink /sys/class/net/$d/phy80211)) info | grep -q '\* AP/VLAN'"; done
is "a radio of SegAP's looks like one on USB" "$(basename "$(readlink "/sys/class/ieee80211/$(cat /sys/class/net/wlan1/phy80211/name)/device/subsystem")")" usb
is "the Pi's own doesn't" "$(basename "$(readlink "/sys/class/ieee80211/$(cat /sys/class/net/wlan0/phy80211/name)/device/subsystem")")" mac80211_hwsim
usb_view off

yes_ "the Pi's own Wi-Fi connects" own_wifi
is "with an address of the home" "$(ip -j -4 addr show wlan0 | jq -r '.[0].addr_info[0].local' | cut -d. -f1-3)" 10.77.0
yes_ "a device joins the home Wi-Fi" join c1 home-password HomeNet
is "and reaches the internet through it" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
no_ "a wrong password doesn't" join c2 not-the-password HomeNet
leave c1

yes_ "the cable comes out" host cable eth0 off
yes_ "NetworkManager sees it" until_ 10 sh -c '! ip route | grep -q "dev eth0"'
yes_ "the Pi's own Wi-Fi carries on" curl -sf -m 4 http://198.51.100.10/
yes_ "the cable goes in again" host cable eth0 on
yes_ "and is used again" until_ 20 online

usb_view on
yes_ "a radio is unplugged" unplug $AP2_MAC
no_ "it is gone" ip link show wlan2
yes_ "and plugged in again" plug $AP2_MAC
yes_ "it is back" until_ 5 ip link show wlan2
end
