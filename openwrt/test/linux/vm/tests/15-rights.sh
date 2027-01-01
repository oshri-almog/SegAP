#!/bin/bash
# What segapd can do as segapduser with its three rights, and what it can't, each tried with the program segapd uses for it: the
# proof for the table in PI-USERS-DESIGN.md 14. At the end: what the root helper does for it, and what it never does.
. /lab/guest/lib.sh
# as_ <command...>: with the user, groups and rights of segap.service.
as_() {
	systemd-run --quiet --wait --pipe --collect -p User=segapduser -p SupplementaryGroups="segap-tty" \
		-p AmbientCapabilities="CAP_NET_ADMIN CAP_NET_RAW CAP_NET_BIND_SERVICE" \
		-p CapabilityBoundingSet="CAP_NET_ADMIN CAP_NET_RAW CAP_NET_BIND_SERVICE" -p NoNewPrivileges=yes -p LimitNICE=+0 -- "$@"
}
can() { yes_ "can: $1" as_ sh -c "$2"; }
cannot() { no_ "can't: $1" as_ sh -c "$2"; }

until_ 20 online || fail "the Pi has no connection"
until_ 10 ctl ping
systemctl stop segap
is "it is that user, with no more than these rights" "$(as_ sh -c 'id -un; sed -n "s/^CapEff:[[:space:]]*//p; s/^CapBnd:[[:space:]]*//p" /proc/self/status' | tr '\n' ' ')" \
	"segapduser 0000000000003400 0000000000003400 "

echo "== interfaces, addresses, routes"
can "make a bridge" "ip link add name br-sgx type bridge && ip addr replace 10.98.0.1/24 dev br-sgx && ip link set dev br-sgx up"
can "set an ip rule and a table" "ip rule add pref 945 iif br-sgx lookup 61101 && ip route replace default via 10.77.0.1 dev eth0 table 61101 && ip route flush table 61101 && ip rule del pref 945"
can "write the kernel's network settings" "for f in ipv4/ip_forward ipv4/conf/br-sgx/send_redirects ipv4/conf/eth0/rp_filter ipv6/conf/br-sgx/disable_ipv6; do v=\$(cat /proc/sys/net/\$f); echo \$v > /proc/sys/net/\$f || exit 1; done"
cannot "write other kernel settings" "echo 1 > /proc/sys/kernel/sysrq"
ip link add vx0 type veth peer name vx1
can "put a port into a bridge" "ip link set dev vx0 master br-sgx"
cannot "set a bridge port in /sys" "echo 1 > /sys/class/net/vx0/brport/isolated"
can "set a bridge port with ip" "ip link set dev vx0 type bridge_slave hairpin on isolated on"
is "and it is set" "$(cat /sys/class/net/vx0/brport/hairpin_mode /sys/class/net/vx0/brport/isolated | tr '\n' ' ')" "1 1 "
can "set a neighbour" "ip neigh replace 10.98.0.5 lladdr 02:00:00:00:00:05 dev br-sgx nud permanent"
can "load traffic control" "tc qdisc add dev vx0 clsact"
can "delete interfaces" "ip link del vx0 && ip link del br-sgx"
cannot "make a network namespace by name" "ip netns add sgts-x"
cannot "go into another network namespace" "ip netns exec c1 true"
can "make one in a user namespace of its own, and put a link's end in" "unshare --user --map-root-user --net sleep 5 & sleep 1; ip link add sgx type veth peer name sgxp netns \$! &&
	nsenter --target \$! --user --net --preserve-credentials ip link set dev sgxp up && ip link del sgx"
cannot "be root of the Pi in there" "unshare --user --map-root-user --net sh -c 'ip link del eth0 || cat /etc/shadow || nsenter --target 1 --net ip link'"

echo "== firewall"
can "load a table" "nft 'add table inet sgx; add chain inet sgx f { type filter hook forward priority 0; }; add rule inet sgx f drop'"
can "load a table on an interface's way out" "nft 'add table netdev sgx; add chain netdev sgx e { type filter hook egress device eth0 priority 0; policy accept; }; add rule netdev sgx e meta protocol 1 drop'"
can "read all rules" "nft -j -t list ruleset | grep -q sgx"
can "hear of changes" "timeout 3 nft monitor > /tmp/sgx-monitor & sleep 1; nft delete table netdev sgx; wait; grep -q sgx /tmp/sgx-monitor"
can "delete a table" "nft delete table inet sgx"
can "end connections" "conntrack -D -s 10.98.0.0/24 2>&1 | grep -q '0 flow entries'"
can "use iptables of the nft kind" "printf '*filter\n:SEGAP-X - [0:0]\nCOMMIT\n' | iptables-nft-restore -w 5 --noflush && iptables-nft -S | grep -q SEGAP-X && iptables-nft -X SEGAP-X"
iptables-legacy -S > /dev/null
rm -f /run/xtables.lock
cannot "use the other iptables" "iptables-legacy -w 5 -S"
install -m 640 -g segapduser /dev/null /run/xtables.lock
can "use it when it may read iptables' lock file" "iptables-legacy -w 5 -S && printf '*filter\n:SEGAP-X - [0:0]\nCOMMIT\n' | iptables-legacy-restore -w 5 --noflush && iptables-legacy -w 5 -X SEGAP-X"
cannot "see whether the other iptables is in use" "cat /proc/net/ip_tables_names"

echo "== radios"
phy=$(cat /sys/class/net/wlan1/phy80211/name)
can "set the country" "iw reg set DE && sleep 1 && iw reg get | grep -q 'country DE'"
can "make an access point's interface" "iw phy $phy interface add segap-x type __ap addr 06:5e:00:00:00:09"
can "set its address" "ip link set dev segap-x address 06:5e:00:00:00:0a"
can "set the transmit power" "iw phy $phy set txpower limit 1000 && iw phy $phy set txpower auto"
can "switch power saving" "iw dev wlan0 set power_save off"
can "read what the radio has seen" "iw dev wlan0 scan dump"
can "delete the interface" "iw dev segap-x del"
cannot "switch a radio off or on" "echo 0 > \$(grep -l $phy /sys/class/rfkill/*/name | sed 's/name\$/soft/')"
cannot "take a driver off an adapter" "ls /sys/bus/*/drivers/*/unbind | head -n 1 | xargs sh -c 'echo x > \"\$0\"'"

echo "== sockets and programs"
can "ping over one interface" "ping -n -q -c 1 -W 1 -I eth0 10.77.0.1"
can "listen on the frames of an interface" "python3 -c 'import socket; socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3)).bind((\"eth0\", 0))'"
can "open a port below 1024 on one interface" "python3 -c 'import socket; s = socket.socket(); s.setsockopt(1, 25, b\"eth0\"); s.bind((\"\", 443)); s.listen()'"
can "start a program slowly and go back to normal" "python3 -c 'import os; os.setpriority(0, 0, 10); os.setpriority(0, 0, 0)'"
services
can "see all sockets" "ss -H -tlnp | grep -q ':22 '"
cannot "see whose they are" "ss -H -tlnp | grep ':22 ' | grep -q sshd"
chmod 600 /etc/ssh/sshd_config
cannot "read a closed file of root's" "cat /etc/ssh/sshd_config"

echo "== systemd, NetworkManager, udev"
can "ask for a unit's state" "systemctl show -p ActiveState -p InvocationID -p MainPID segap-root.service | grep -q ActiveState=active"
cannot "read other programs' messages" "journalctl -q -o cat --no-pager -n 20 _SYSTEMD_INVOCATION_ID=$(systemctl show -P InvocationID segap-root.service) | grep . || journalctl -q --no-pager -n 1 _PID=1 | grep ."
cannot "start a unit" "systemctl start segap-dnsmasq@dns.service"
can "ask NetworkManager" "timeout 10 nmcli -t -f DEVICE,STATE device | grep -q '^eth0:connected' && nmcli -g GENERAL.STATE device show eth0 | grep -q ^100"
can "read its saved connections, without passwords" "nmcli -t -f connection.uuid,connection.id,connection.type connection show 00000000-0000-4000-8000-000000000001 | grep -q Wired"
# nmcli says nothing when NetworkManager refuses this, so what counts is the state.
nmcli device set wlan1 managed yes; sleep 1
cannot "tell it to leave an interface alone" "nmcli device set wlan1 managed no; sleep 1; nmcli -t -f DEVICE,STATE device | grep -q '^wlan1:unmanaged'"
yes_ "(root can)" sh -c "nmcli device set wlan1 managed no; sleep 1; nmcli -t -f DEVICE,STATE device | grep -q '^wlan1:unmanaged'; r=\$?; nmcli device set wlan1 managed yes; exit \$r"
cannot "have it read its files again" "nmcli general reload conf"
cannot "write its files" "echo > /etc/NetworkManager/conf.d/90-x.conf"
can "ask udev" "udevadm info -q property -p /sys/class/net/eth0 | grep -q INTERFACE=eth0"
cannot "have udev read its rules again" "udevadm control --reload"
is "no such module is loaded" "$(grep -c '^ifb ' /proc/modules)" 0
cannot "load a module" "modprobe ifb"
yes_ "(root can)" modprobe ifb
cannot "become root" "sudo -n true || su -c true || unshare -m true"

echo "== the root helper"
# ask <user> <request>: its answer, as that user. Everything of segap-root.service is real.
ask() {
	local s='import socket, sys; s = socket.socket(1); s.connect("/run/segap-root/helper.sock"); s.sendall((sys.argv[1] + "\n").encode()); print(s.makefile().readline())'
	if [ "$1" = segapduser ]; then as_ python3 -c "$s" "$2"; else setpriv --reuid="$1" --regid="$1" --clear-groups python3 -c "$s" "$2"; fi
}
answer() { ask segapduser "$2" | jq -e "$1"; } # <jq filter> <request>
refused() { yes_ "never: $1" answer '.error.code | IN("forbidden", "bad_request", "unknown_action", "missing", "failed")' "$2"; }
# A run of SegAP's DNS, for its messages.
as_ sh -c 'mkdir -p /run/segap && printf "port=10053\nbind-dynamic\ninterface=lo\nno-hosts\n" > /run/segap/dnsmasq-dns.conf'
yes_ "it starts one" answer '.error == null' '{"action":"unit","params":{"unit":"dns","do":"restart"}}'
sleep 1; DNS=$(systemctl show -P InvocationID segap-dnsmasq@dns.service)
yes_ "it stops a unit of SegAP's" answer '.error == null' '{"action":"unit","params":{"unit":"dns","do":"stop"}}'
yes_ "it says what dnsmasq wrote" answer '.result | contains("started, version")' "{\"action\":\"messages\",\"params\":{\"run\":\"$DNS\",\"lines\":20}}"
yes_ "and nothing of another program" answer '.result | contains("systemctl") | not' "{\"action\":\"messages\",\"params\":{\"run\":\"$(systemctl show -P InvocationID segap-root.service)\",\"lines\":20}}"
echo 'Port 2222' >> /etc/ssh/sshd_config
yes_ "it says sshd's port from a closed file, and no more" answer '.result["/etc/ssh/sshd_config"] == "Port 2222\n"' '{"action":"closed"}'
refused "another unit" '{"action":"unit","params":{"unit":"ssh","do":"stop"}}'
refused "a unit by its full name" '{"action":"unit","params":{"unit":"ssh.service","do":"stop"}}'
refused "another interface" '{"action":"unmanage","params":{"ifname":"eth0"}}'
refused "a radio that isn't there" '{"action":"radio","params":{"mac":"02:00:00:00:00:77","hold":true}}'
refused "more lines in NetworkManager's file" '{"action":"radio","params":{"mac":"02:00:00:00:00:77\n[main]","hold":true}}'
refused "a driver of another device" "{\"action\":\"adapter\",\"params\":{\"interface\":\"1-1:1.0\",\"driver\":\"e1000\",\"do\":\"unbind\"}}"
refused "another terminal" '{"action":"tty","params":{"tty":"ttyS0"}}'
refused "an older version" '{"action":"upgrade","params":{"version":"0.0.1-1"}}'
refused "a command" '{"action":"run","params":{"argv":["id"]}}'
no_ "nobody else is answered" ask nobody '{"action":"password_state"}'
yes_ "its changes are in its journal" sh -c "journalctl -o cat --no-pager -u segap-root | grep -q '^systemctl stop segap-dnsmasq@dns.service$'"

echo "== root in segapduser's folders"
no_ "segapduser can't write in root's folders" as_ sh -c 'touch /etc/segap-root/x || touch /run/segap-root/x || touch /run/segap-root/usbport/x || ls /var/lib/segap-root'
as_ sh -c 'rm -f /etc/segap/config.json /etc/segap/webui.json; mkfifo /etc/segap/config.json /etc/segap/webui.json; mkfifo /etc/segap/pending.json'
yes_ "a pipe in the place of the settings doesn't stop root's commands" timeout 20 segapd usbport status
as_ sh -c 'rm -f /etc/segap/*.json'
is "what is typed with sudo runs as segapduser" "$(segapd webui setup-code > /dev/null; find /etc/segap /var/lib/segap /run/segap ! -user segapduser)" ""
yes_ "and segapd starts again" systemctl start segap
yes_ "it answers" until_ 20 ctl ping
echo '{"port":9443}' > /etc/segap/webui.json; chmod 600 /etc/segap/webui.json
echo secret > /etc/segap-root/mine; chmod 600 /etc/segap-root/mine; ln /etc/segap-root/mine /etc/segap/second-name; ln -s /etc/segap-root/mine /etc/segap/link
systemctl restart segap
is "settings written with sudo count from the next start" "$(until_ 20 ctl ping; stat -c '%a %U' /etc/segap/webui.json; segapd webui port)" "$(printf '600 segapduser\n9443')"
is "another file of root's stays root's" "$(stat -c %U /etc/segap-root/mine)" root
is "as segapduser, with three rights" "$(stat -c %U /proc/"$(main_pid)") $(sed -n 's/^CapEff:[[:space:]]*//p' /proc/"$(main_pid)"/status)" "segapduser 0000000000003400"
end
