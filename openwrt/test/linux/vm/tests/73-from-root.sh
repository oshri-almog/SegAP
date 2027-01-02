#!/bin/bash
# A Pi whose SegAP still runs as root (up to version 0.9.4): the upgrade makes it segapduser's, going back to the old package
# works, and so does the upgrade after that, also over a restart. It needs such a package beside the tested one (README.md).
# limit: 1100
# disk: bare
. /lab/guest/lib.sh
NEW=$(dpkg-deb -f /lab/segap.deb Version)
OLD=/lab/release/segap_0.9.2-1_amd64.deb
C=$(config '{}' "$(network 1 first-password)" "$(network 2 second-password "{\"dns1\": \"1.1.1.1\", \"exitNodeIp\": \"$EXIT_IP\"}")")
works() { [ "$(get c1 198.51.100.10 2)" = "inet 203.0.113.2" ]; }
user_of() { stat -c %U "/proc/$(systemctl show -P MainPID "$1")"; }
users() { echo "$(user_of segap) $(user_of segap-hostapd@2g) $(user_of segap-dnsmasq@dhcp) $(user_of segap-dnsmasq@dns)"; }
# as_segapduser <text>: the version that was just installed works, without root.
as_segapduser() {
	yes_ "$1: the access point is up" until_ 60 ap_up 2g
	is "$1: who runs it" "$(users)" "segapduser segapduser segapduser segapduser"
	is "$1: its folders are all segapduser's" "$(stat -c '%a %U' /etc/segap /var/lib/segap /run/segap | uniq) $(find /etc/segap /var/lib/segap /run/segap ! -user segapduser | head)" "700 segapduser "
	yes_ "$1: the settings are the same" cmp /etc/segap/config.json $T/config
	yes_ "$1: the device is back" until_ 90 works
	same_node "$1"
	is "$1: its Tailscale is segapduser's" "$(stat -c %U "/proc/$(node_pid g2)")" segapduser
}
# same_node <text>: the second network goes through its exit node, as the same machine of the tailnet as at first, and nobody signed in.
same_node() {
	yes_ "$1: the exit node is in use" until_ 90 ts_is g2 .exit.active true
	is "$1: its Tailscale is the same machine" "$(ts_ g2 '"\(.nodeId) \(.ip)"')" "$(cat $T/node)"
}

if [ "$PHASE" = 1 ]; then
	[ -e $OLD ] || fail "there is no $OLD"
	until_ 20 online || fail "the Pi has no connection"
	yes_ "the old package" dpkg -i $OLD
	until_ 20 ctl ping
	# As SegAP had downloaded it when it was root.
	stand_in /var/lib/segap/tailscale; echo 1.106.6 > /var/lib/segap/tailscale/version
	exit_on
	yes_ "two networks, one with an exit node" setup "$C" "$PLATFORM"
	yes_ "a device joins" join c1 first-password
	is "it runs as root" "$(user_of segap) $(stat -c %U /etc/segap)" "root root"
	cp /etc/segap/config.json $T/config
	until_ 60 ts_is g2 .state NeedsLogin
	yes_ "its Tailscale signs in" sign_in g2
	until_ 30 ts_is g2 .state Running
	ts_ g2 '"\(.nodeId) \(.ip)"' > $T/node
	same_node "as root"
	is "as root: its Tailscale is root's" "$(stat -c %U "/proc/$(node_pid g2)")" root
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
	with_ssh g2
	yes_ "(a login by which the tailnet would get root)" login_has g2 RunSSH
	echo '{"role":"wan"}' > /etc/segap-root/usbport.json
	yes_ "it installs" dpkg -i --force-downgrade $OLD
	yes_ "the access point is up" until_ 60 ap_up 2g
	is "as root again" "$(user_of segap) $(find /etc/segap /var/lib/segap /run/segap -user segapduser | head)" "root "
	is "with the USB port's newest settings" "$(cat /etc/segap/usbport.json)" '{"role":"wan"}'
	yes_ "the settings are the same" cmp /etc/segap/config.json $T/config
	yes_ "the device is back" until_ 90 works
	same_node "back"
	no_ "its Tailscale, which is root's now, has no more than the login" login_has g2 RunSSH
	echo '{"role":"off"}' > /etc/segap/usbport.json

	echo "== and the upgrade once more"
	yes_ "it installs" dpkg -i /lab/segap.deb
	as_segapduser "the second time"
	is "the USB port's settings came along" "$(cat /etc/segap-root/usbport.json)" '{"role":"off"}'
	# In a user namespace of its own it has another number in there. Root sees the real one.
	setpriv --reuid=segapduser --regid=segapduser --clear-groups setsid unshare --user --map-root-user --pid --fork sleep 3210 > /dev/null 2>&1 < /dev/null &
	yes_ "(a program of segapduser's in a user namespace)" until_ 5 pgrep -f '^sleep 3210'
	yes_ "the same version again" dpkg -i /lab/segap.deb
	no_ "such a program doesn't outlive the upgrade" pgrep -f '^sleep 3210'
	as_segapduser "$NEW over itself"
	reboot_
fi
echo "== after a restart"
until_ 60 ap_up 2g
exit_on
yes_ "a device joins" join c1 first-password
as_segapduser "after a restart"
yes_ "removed" apt-get remove -y segap
is "the folders are root's" "$(stat -c %U /etc/segap) $(find /etc/segap /var/lib/segap ! -user root)" "root "
yes_ "and purged" apt-get purge -y segap
is "no file of the account is left" "$(find / -xdev -nouser 2>/dev/null | head)" ""
end
