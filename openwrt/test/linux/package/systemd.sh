#!/bin/bash
# The units under a real systemd, which this script starts as the container's first process (README.md has the options that
# needs). The output goes to segapd/dist/pi-test/systemd.log, as systemd has the console.
set -u
. "$(dirname "$0")/lib.sh"
LOG=$DIST/systemd.log
if [ "${1:-}" != run ]; then
	echo "not finished" > "$LOG"
	tools systemd-sysv dbus python3 openssl network-manager procps
	systemctl mask --quiet systemd-networkd.service NetworkManager-wait-online.service 2>/dev/null
	cat > /etc/systemd/system/segap-test.service <<END
[Unit]
After=multi-user.target
[Service]
Type=oneshot
ExecStart=/bin/bash -c '/bin/bash $(readlink -f "$0") run > $LOG 2>&1'
ExecStopPost=/bin/systemctl exit --force
TimeoutStartSec=1500
END
	mkdir -p /etc/systemd/system/graphical.target.wants /etc/systemd/system/multi-user.target.wants
	ln -sf ../segap-test.service /etc/systemd/system/graphical.target.wants/
	ln -sf /usr/lib/systemd/system/graphical.target /etc/systemd/system/default.target
	pkill -f /tmp/ca/hub.py
	exec /sbin/init
fi

W=/var/lib/segap-root/upgrade
C=0.9.5-1
prop() { systemctl show -P "$1" "$2"; }
now() { cut -d. -f1 /proc/uptime; }
until_() { # <seconds> <command...>
	s=$1; shift
	for _ in $(seq "$s"); do "$@" > /dev/null 2>&1 && return 0; sleep 1; done
	return 1
}
answers() { segapd ctl ping; }
new_pid() { p=$(prop MainPID segap.service); [ "$p" != 0 ] && [ "$p" != "$OLD" ]; }
result() { python3 -c "import json; r = json.load(open('$W/result.json')); print(($1))" 2>&1 | tail -n 1; }
journal() { journalctl -o cat --no-pager -u "$1"; }

systemctl --version | head -1
echo "== installed"
yes_ "it installs" dpkg -i "$(deb $A)"
sed 's/^/     /' /tmp/out
for u in segap.service segap-root.service segap-teardown.service segap-upgrade.service segap-hostapd@5g.service segap-dnsmasq@dns.service; do
	yes_ "verify $u" systemd-analyze verify $u
	sed 's/^/     it says: /' /tmp/out
done
yes_ "the udev rules are right" udevadm verify /usr/lib/udev/rules.d/60-segap.rules
is "services" "$(prop ActiveState segap.service) $(prop ActiveState segap-root.service)" "active active"
yes_ "it answers" until_ 10 answers
is "enabled" "$(systemctl is-enabled segap.service segap-root.service segap-upgrade.service | tr '\n' ' ')" "enabled enabled enabled "
echo '{"test":1}' > /etc/segap/config.json
cp "$(deb $A)" /var/cache/segap-root/
# What systemd tells ExecStop=: segapd's unit-stop goes by it.
mkdir -p /run/systemd/system/segap.service.d
printf '[Service]\nExecStop=/bin/sh -c "echo $$SERVICE_RESULT >> /run/stop-says"\n' > /run/systemd/system/segap.service.d/test.conf
systemctl daemon-reload

echo "== the watchdog, crashes"
is "it waits for signs of life" "$(prop WatchdogUSec segap.service)" 30s
sleep 40
is "segapd gives them" "$(prop ActiveState segap.service) $(prop NRestarts segap.service)" "active 0"
OLD=$(prop MainPID segap.service)
kill -STOP "$OLD"
yes_ "a segapd that hangs is replaced" until_ 50 new_pid
is "by the watchdog" "$(journal segap.service | grep -c 'Watchdog timeout')" 1
yes_ "it answers" until_ 10 answers
OLD=$(prop MainPID segap.service)
kill -9 "$OLD"
yes_ "a killed one is replaced" until_ 10 new_pid
yes_ "it answers" until_ 10 answers
is "SegAP was not switched off for that" "$(prop InactiveExitTimestampMonotonic segap-teardown.service)" 0
touch /run/stop-says
is "if systemd runs the stop after a crash, the stop knows it" "$(grep -c success /run/stop-says)" 0
echo "     systemd ran it with: $(tr '\n' ' ' < /run/stop-says)(end)"
OLD=$(prop MainPID segap.service)
kill -9 "$(prop MainPID segap-root.service)"; sleep 4
is "a helper that dies comes back, and segapd doesn't notice" "$(prop ActiveState segap-root.service) $(prop MainPID segap.service)" "active $OLD"
systemctl restart segap.service
is "and knows a stop on purpose" "$(tail -n 1 /run/stop-says)" success

systemctl reset-failed segap.service # the number of starts, too

echo "== DHCP, DNS, access point"
# files: what segapd would write; its stop deletes it.
files() {
	mkdir -p /run/segap/wifi
	printf 'port=10053\nbind-dynamic\npid-file=/run/segap/dnsmasq-dns.pid\ninterface=lo\nno-hosts\n' > /run/segap/dnsmasq-dns.conf
	printf 'interface=wire0\ndriver=wired\nctrl_interface=/run/segap/hostapd\nieee8021x=0\n' > /run/segap/wifi/hostapd-5g.conf
}
files
systemctl start segap-dnsmasq@dns.service; sleep 1
is "dnsmasq runs" "$(prop ActiveState segap-dnsmasq@dns.service)" active
# DHCP as internal/linux/compile sets it up. dnsmasq gives up root, and /run/segap is closed to everybody else. The port has
# a name of SegAP's: NetworkManager takes any other one away.
ip link add br-sg-g9 type bridge; ip addr add 192.0.2.1/24 dev br-sg-g9; ip link set br-sg-g9 up
ip netns add device; ip link add segap-9 type veth peer name eth9 netns device; ip link set segap-9 master br-sg-g9 up
ip -n device link set eth9 up
cat > /run/segap/dnsmasq-dhcp.conf <<'END'
port=0
bind-dynamic
pid-file=/run/segap/dnsmasq-dhcp.pid
interface=br-sg-g9
dhcp-authoritative
dhcp-leasefile=/run/segap/dhcp.leases
dhcp-range=set:sg-g9,192.0.2.100,192.0.2.150,255.255.255.0,1h
END
systemctl start segap-dnsmasq@dhcp.service; sleep 1
lease() { nsenter --net=/run/netns/device udhcpc -i eth9 -n -q -t 5 -s /bin/true 2>&1 | tee /tmp/udhcpc | sed -n 's/.*lease of \([0-9.]*\).*/\1/p' | tail -n 1; }
got=$(lease)
is "a device gets an address, and the lease is on file" "$(cut -d' ' -f3 /run/segap/dhcp.leases) $(prop ActiveState segap-dnsmasq@dhcp.service)" "${got:-none} active"
[ -n "$got" ] || { cat /tmp/udhcpc; bridge link; journal segap-dnsmasq@dhcp.service | tail -n 5; } | sed 's/^/     /'
systemctl restart segap-dnsmasq@dhcp.service; sleep 1
is "after a restart of dnsmasq the lease is still there" "$(cut -d' ' -f3 /run/segap/dhcp.leases)" "$got"
is "and the device keeps its address" "$(lease)" "$got"
ip netns del device; ip link del br-sg-g9
ip link add wire0 type dummy; ip link set wire0 up
systemctl start segap-hostapd@5g.service 2>/dev/null; sleep 1
is "no access point without the firewall" "$(prop ActiveState segap-hostapd@5g.service)" failed
journalctl -o cat --no-pager "_SYSTEMD_INVOCATION_ID=$(prop InvocationID segap-hostapd@5g.service)" > /tmp/out
says "the journal has the reason" "^refused: .*table inet segap"
up() { files; nft add table inet segap; nft add table inet sgfw; systemctl reset-failed segap-hostapd@5g.service 2>/dev/null; systemctl start segap-hostapd@5g.service; sleep 1; }
up
is "with it hostapd runs" "$(prop ActiveState segap-hostapd@5g.service)" active
yes_ "its control socket is where segapd looks" test -S /run/segap/hostapd/wire0
journalctl -o cat --no-pager "_SYSTEMD_INVOCATION_ID=$(prop InvocationID segap-hostapd@5g.service)" > /tmp/out
says "its own messages are in the journal" "AP-ENABLED"
OLD=$(prop MainPID segap.service)
kill -9 "$OLD"
yes_ "segapd crashes and starts again" until_ 15 new_pid
yes_ "it answers" until_ 10 answers
is "that leaves them and their files" "$(prop ActiveState segap-hostapd@5g.service) $(prop ActiveState segap-dnsmasq@dns.service) $(ls /run/segap/hostapd)" "active active wire0"
systemctl restart segap.service
is "a stop or restart on purpose ends them" "$(prop ActiveState segap-hostapd@5g.service) $(prop ActiveState segap-dnsmasq@dns.service)" "inactive inactive"
up
systemctl start segap-dnsmasq@dns.service
systemctl start nftables.service; up
systemctl restart nftables.service; sleep 1
is "a restart of nftables empties the firewall and ends the access point" "$(nft list tables | grep -c inet.s) $(prop ActiveState segap-hostapd@5g.service)" "0 failed"
up
systemctl stop nftables.service; sleep 1
is "so does its stop" "$(prop ActiveState segap-hostapd@5g.service)" inactive
up
kill -9 "$(prop MainPID segap-hostapd@5g.service)"; sleep 3
is "systemd doesn't start a dead hostapd again" "$(prop ActiveState segap-hostapd@5g.service)" failed
up

echo "== five failures"
systemctl reset-failed segap.service
is "all run before" "$(prop ActiveState segap.service) $(prop ActiveState segap-hostapd@5g.service) $(prop ActiveState segap-dnsmasq@dns.service)" "active active active"
for _ in 1 2 3 4 5 6; do
	OLD=$(prop MainPID segap.service)
	[ "$OLD" != 0 ] || break
	kill -9 "$OLD"
	until_ 9 new_pid
done
sleep 3
is "systemd gives up" "$(prop ActiveState segap.service)" failed
is "and switches SegAP off" "$(prop Result segap-teardown.service) $(prop ActiveState segap-hostapd@5g.service) $(prop ActiveState segap-dnsmasq@dns.service)" "success inactive inactive"
journal segap-teardown.service | tail -n 8 | sed 's/^/     /'
yes_ "a version put in by hand then" dpkg -i "$(deb $A)"
is "it runs at once" "$(prop ActiveState segap.service)" active
yes_ "started again" until_ 10 answers
yes_ "unit-teardown leaves a segapd that runs alone" segapd unit-teardown
yes_ "it still answers" answers

echo "== NetworkManager"
systemctl start NetworkManager.service
until_ 20 nmcli general status
ip link add br-sg-g1 type bridge; ip link set br-sg-g1 up; ip addr add 192.0.2.1/24 dev br-sg-g1
ip link add br-other type bridge; ip link set br-other up; ip addr add 198.51.100.1/24 dev br-other
sleep 3
nm() { nmcli -g GENERAL.STATE device show "$1" | cut -d' ' -f1; }
is "it leaves SegAP's bridge alone (10), and only that" "$(nm br-sg-g1) $(nm br-other)" "10 100"
ip link add sg1 type veth peer name sgpeer; ip link set sgpeer up; ip link set sg1 up; sleep 5
is "and the link to a Tailscale node" "$(nm sg1) $(nmcli -g GENERAL.CONNECTION device show sg1)" "10 "
ip link del sg1
ip link del br-sg-g1; ip link del br-other

echo "== upgrades, with the real times"
rm -r /run/systemd/system/segap.service.d; systemctl daemon-reload
github
release $A "$(deb $A)"
release $B "$(deb $B)"
ended() { [ ! -e $W/plan ] && [ -e $W/result.json ]; }
upgrade() { segapd ctl upgrade_release "{\"version\":\"$1\"}" > /tmp/out 2>&1; sleep 2; until_ 240 ended; }
state() { echo "$(segapd version) $(dpkg-query -W -f '${db:Status-Abbrev}' segap)$(segapd ctl ping) $(result 'r["ok"], r["rolledBack"], r["running"]')"; }
t0=$(now); yes_ "it ends" upgrade $B
is "$A -> $B" "$(state)" "$B ii {\"ok\":true} (True, False, True)"
echo "     $(($(now) - t0)) s"
script='#!/bin/sh
case "$1" in version) echo 0.9.5-1 ;; run) exit 1 ;; esac'
variant "$(deb $B)" $C /tmp/c.deb 'printf "%s\n" "$script" > usr/sbin/segapd'
release $C /tmp/c.deb
t0=$(now); yes_ "a version that doesn't work: it ends" upgrade $C
is "$B is back" "$(state)" "$B ii {\"ok\":true} (False, True, True)"
echo "     $(($(now) - t0)) s: $(result 'r["message"]')"
segapd ctl upgrade_release "{\"version\":\"$C\"}" > /tmp/out 2>&1
until_ 20 test -e $W/phase
kill -9 "$(prop MainPID segap-upgrade.service)"
sleep 1
is "a killed upgrade takes apt and dpkg with it" "$(pgrep -a 'apt-get|dpkg')" ""
yes_ "and systemd starts it again: it ends" until_ 200 ended
is "one of the two works" "$(state)" "$B ii {\"ok\":true} (False, True, True)"
echo "     $(result 'r["message"]')"

echo "== removed"
yes_ "remove" dpkg -r segap
is "no unit runs or has failed" "$(systemctl list-units --all --plain --no-legend 'segap*' | grep -v segap-test)" ""
yes_ "purge" dpkg -P segap
is "nothing is left" "$(find /etc /usr/lib /usr/sbin /run /var/lib /var/cache -path /var/lib/dpkg -prune -o -name '*segap*' ! -name '*segap-test*' -print)" ""
end
