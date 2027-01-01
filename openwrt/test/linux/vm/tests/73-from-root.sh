#!/bin/bash
# A Pi whose SegAP still runs as root (up to version 0.9.4): the upgrade makes it segapduser's, going back to the old package
# works, and so does the upgrade after that, also over a restart. It needs such a package beside the tested one (README.md).
# limit: 700
# disk: bare
. /lab/guest/lib.sh
NEW=$(dpkg-deb -f /lab/segap.deb Version)
OLD=/lab/release/segap_0.9.2-1_amd64.deb
C=$(config '{}' "$(network 1 first-password)")
works() { [ "$(get c1 198.51.100.10 2)" = "inet 203.0.113.2" ]; }
user_of() { stat -c %U "/proc/$(systemctl show -P MainPID "$1")"; }
users() { echo "$(user_of segap) $(user_of segap-hostapd@2g) $(user_of segap-dnsmasq@dhcp) $(user_of segap-dnsmasq@dns)"; }
others() { find /etc/segap /var/lib/segap /run/segap ! -user "$1" | head; } # <user>: what isn't this user's
# as_segapduser <text>: the version that was just installed works, without root.
as_segapduser() {
	yes_ "$1: the access point is up" until_ 60 ap_up 2g
	is "$1: who runs it" "$(users)" "segapduser segapduser segapduser segapduser"
	is "$1: its folders are all segapduser's" "$(stat -c '%a %U' /etc/segap /var/lib/segap /run/segap | uniq) $(others segapduser)" "700 segapduser "
	yes_ "$1: the settings are the same" cmp /etc/segap/config.json $T/config
	yes_ "$1: the device is back" until_ 90 works
}

if [ "$PHASE" = 1 ]; then
	[ -e $OLD ] || fail "there is no $OLD"
	until_ 20 online || fail "the Pi has no connection"
	yes_ "the old package" dpkg -i $OLD
	until_ 20 ctl ping
	yes_ "a network" setup "$C" "$PLATFORM"
	yes_ "a device joins" join c1 first-password
	is "it runs as root" "$(user_of segap) $(stat -c %U /etc/segap)" "root root"
	cp /etc/segap/config.json $T/config
	echo '{"role":"lan","manage":false}' > /etc/segap/usbport.json

	echo "== the upgrade"
	mkdir -p $T/mine && echo mine > $T/mine/file && ln -s $T/mine /var/lib/segap/link
	yes_ "it installs" dpkg -i /lab/segap.deb
	as_segapduser "after the upgrade"
	is "what a link leads to stays root's" "$(stat -c %U $T/mine $T/mine/file | uniq)" root
	is "the USB port's settings are root's now" "$(stat -c '%a %U' /etc/segap-root/usbport.json) $(segapd usbport status --json | jq -c '[.config.role, .config.manage]')" '644 root ["lan",false]'
	yes_ "stop" ctl stop
	is "nothing of it is left" "$(ls /sys/class/net | grep -cE '^(segap|br-sg)') $(ls /etc/NetworkManager/conf.d | grep -c segap)" "0 0"
	yes_ "start" ctl start
	yes_ "the device is back" until_ 90 works

	echo "== back to the old package"
	echo '{"role":"wan"}' > /etc/segap-root/usbport.json
	yes_ "it installs" dpkg -i --force-downgrade $OLD
	yes_ "the access point is up" until_ 60 ap_up 2g
	is "as root again" "$(user_of segap) $(others root)" "root "
	is "with the USB port's newest settings" "$(cat /etc/segap/usbport.json)" '{"role":"wan"}'
	yes_ "the settings are the same" cmp /etc/segap/config.json $T/config
	yes_ "the device is back" until_ 90 works
	echo '{"role":"off"}' > /etc/segap/usbport.json

	echo "== and the upgrade once more"
	yes_ "it installs" dpkg -i /lab/segap.deb
	as_segapduser "the second time"
	is "the USB port's settings came along" "$(cat /etc/segap-root/usbport.json)" '{"role":"off"}'
	yes_ "the same version again" dpkg -i /lab/segap.deb
	as_segapduser "$NEW over itself"
	reboot_
fi
echo "== after a restart"
until_ 60 ap_up 2g
yes_ "a device joins" join c1 first-password
as_segapduser "after a restart"
yes_ "removed" apt-get remove -y segap
is "the folders are root's" "$(stat -c %U /etc/segap) $(find /etc/segap /var/lib/segap ! -user root)" "root "
yes_ "and purged" apt-get purge -y segap
is "no file of the account is left" "$(find / -xdev -nouser 2>/dev/null | head)" ""
end
