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
for u in segap.service segap-root.service segap-teardown.service segap-upgrade.service segap-hostapd@5g.service segap-dnsmasq@dns.service \
	segap-heat.service segap-rtw88-sdio.service segap-rtw88-usb.service segap-usbport.service segap-usbport-watch.service segap-usbport-client.service \
	segap-usbport-dhcp.service segap-usbport-console.service segap-usbport-login.service; do
	yes_ "verify $u" systemd-analyze verify $u
	sed 's/^/     it says: /' /tmp/out
done
yes_ "the udev rules are right" udevadm verify /usr/lib/udev/rules.d/60-segap.rules /usr/lib/udev/rules.d/60-segap-usbport.rules
is "services" "$(prop ActiveState segap.service) $(prop ActiveState segap-root.service)" "active active"
yes_ "it answers" until_ 10 answers
is "enabled" "$(systemctl is-enabled segap.service segap-root.service segap-upgrade.service segap-heat.service segap-usbport.service | tr '\n' ' ')" "enabled enabled enabled enabled enabled "
for u in serial-getty@ttyGS0.service getty@ttyGS0.service; do
	is "$u isn't started on the terminal of SegAP's USB port" "$(systemctl cat $u 2>/dev/null | grep '^ConditionPathExists=.*segap')" 'ConditionPathExists=!/sys/kernel/config/usb_gadget/segap'
done
is "no USB port here, so nothing of it runs" "$(prop ActiveState segap-usbport.service) $(prop ActiveState segap-usbport-watch.service)" "inactive inactive"
heat() { sed 's/.*"state":"\([^"]*\)","reason":"\([^"]*\)".*/\1 \2/' /run/segap-heat/state.json; }
is "the heat protection has ended without an error: not needed on a PC" "$(prop ActiveState segap-heat.service) $(prop NRestarts segap-heat.service) $(heat)" "inactive 0 not-needed firmware"
echo '{"test":1}' > /etc/segap/config.json
cp "$(deb $A)" /var/cache/segap-root/
# What systemd tells ExecStop=: segapd's unit-stop goes by it.
mkdir -p /run/systemd/system/segap.service.d
touch /run/stop-says; chmod 666 /run/stop-says # segapduser writes there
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
	chown -R segapduser: /run/segap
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
# messages <unit>: the last messages of its run, as segapd gets them: it can't read the journal.
messages() {
	setpriv --reuid=segapduser --regid=segapduser --init-groups python3 -c 'import json, socket, sys
s = socket.socket(1); s.connect("/run/segap-root/helper.sock")
s.sendall((json.dumps({"action": "messages", "params": {"run": sys.argv[1], "lines": 20}}) + "\n").encode())
print(json.loads(s.makefile().readline()).get("result"))' "$(prop InvocationID "$1")"
}
yes_ "segapd is told" messages segap-hostapd@5g.service
says "the same reason" "^refused: .*table inet segap"
yes_ "it asks for the helper's own messages" messages segap-root.service
is "and gets none" "$(grep -vc -e '^-- No entries' -e '^$' /tmp/out)" 0
no_ "segapduser can't read the journal" sh -c 'setpriv --reuid=segapduser --regid=segapduser --init-groups journalctl --no-pager -n 5 -u segap-root.service | grep -v "No entries" | grep .'
is "the helper is started again however often it ends" "$(prop StartLimitIntervalUSec segap-root.service)" 0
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
# One of root's, which is ended only as part of the unit's group.
sleep 7777 &
echo $! > /sys/fs/cgroup/system.slice/segap.service/cgroup.procs
systemctl restart segap.service
yes_ "what a restart leaves in the unit's group" pgrep -f 'sleep 7777'
yes_ "the same version again" dpkg -i "$(deb $A)"
is "an upgrade doesn't" "$(pgrep -af 'sleep 7777')" ""
yes_ "and it runs again" until_ 10 answers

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

echo "== heat protection"
printf '[Service]\nExecStart=/bin/sleep infinity\n' > /etc/systemd/system/heat-guard.service
systemctl daemon-reload
systemctl start heat-guard.service
systemctl restart segap-heat.service; sleep 1
is "a service heat-guard that runs keeps the job" "$(prop ActiveState heat-guard.service) $(prop ActiveState segap-heat.service) $(heat)" "active inactive not-needed service"
journal segap-heat.service | tail -n 3 | sed 's/^/     /'
systemctl stop heat-guard.service
# A made-up board that gets hot.
H=/srv/heat
Z=$H/sys/class/thermal/thermal_zone0 P=$H/sys/devices/system/cpu/cpufreq/policy0
mkdir -p $Z $P $H/proc/device-tree
printf 'vendor,board\0' > $H/proc/device-tree/compatible
echo cpu-thermal > $Z/type; echo critical > $Z/trip_point_0_type; echo 110000 > $Z/trip_point_0_temp; echo 80000 > $Z/temp
echo "480000 1008000 1416000" > $P/scaling_available_frequencies
echo 480000 > $P/cpuinfo_min_freq; echo 1416000 | tee $P/cpuinfo_max_freq > $P/scaling_max_freq
mkdir -p /run/systemd/system/segap-heat.service.d
printf '[Service]\nEnvironment=SEGAP_HEAT_ROOT=%s\nReadWritePaths=%s\n' $H $H > /run/systemd/system/segap-heat.service.d/test.conf
systemctl daemon-reload
systemctl restart segap-heat.service
slow() { [ "$(cat $P/scaling_max_freq)" = 1008000 ]; }
yes_ "a hot board is slowed down" until_ 10 slow

echo "== the board's own USB port"
# The real program, except that "up" says it worked: there is no USB device here.
E=0.9.6-1
cat > /tmp/segapd <<'END'
#!/bin/sh
if [ "$*" = "usbport up" ]; then
	/usr/lib/segap/real usbport up
	[ ! -e /run/up-fails ]
	exit
fi
exec /usr/lib/segap/real "$@"
END
variant "$(deb $B)" $E /tmp/e.deb 'mv usr/sbin/segapd usr/lib/segap/real; install -m 755 /tmp/segapd usr/sbin/segapd'
port free
mkdir -p /run/systemd/system/segap-usbport.service.d
printf '[Unit]\nConditionPathIsDirectory=\n[Service]\nEnvironment=SEGAP_SYS=%s\n' "$SEGAP_SYS" > /run/systemd/system/segap-usbport.service.d/test.conf
systemctl daemon-reload
now_is() { sleep 1; is "$1" "$(prop ActiveState segap-usbport.service) $(prop ActiveState segap-usbport-watch.service)" "$2"; }
yes_ "an upgrade" dpkg -i /tmp/e.deb
now_is "it doesn't start a port that wasn't running" "inactive inactive"
yes_ "a hot board stays slow" until_ 10 slow
systemctl start usb-gadget.target
now_is "the target of a USB device controller starts it, and that its watcher" "active active"
since=$(prop ActiveEnterTimestampMonotonic segap-usbport.service) OLD=$(prop MainPID segap-usbport-watch.service)
yes_ "an upgrade" dpkg -i /tmp/e.deb
now_is "both run after it" "active active"
is "the port ran all the time" "$(prop ActiveEnterTimestampMonotonic segap-usbport.service)" "$since"
no_ "the watcher is the new program's" test "$(prop MainPID segap-usbport-watch.service)" = "$OLD"
yes_ "removed" dpkg -r segap
is "nothing of it runs" "$(pgrep -a segapd; pgrep -af 'segap/(real|heat)')" ""
is "the hot board has its full speed back" "$(cat $P/scaling_max_freq)" 1416000
yes_ "installed again" dpkg -i /tmp/e.deb
now_is "it runs at once" "active active"
yes_ "purge" dpkg -P segap
port gadget
yes_ "installed where another program has the port" dpkg -i /tmp/e.deb
says "it says so" "another program uses this board's USB port (rescue)"
now_is "that one keeps it" "inactive inactive"
is "also at the next start of the board" "$(systemctl is-enabled segap-usbport.service)" disabled
yes_ "started by hand all the same: no error" systemctl start segap-usbport.service
now_is "and that one still keeps it" "inactive inactive"
port free
systemctl enable -q --now segap-usbport.service
now_is "freed, and started as the text says" "active active"
yes_ "an upgrade" dpkg -i /tmp/e.deb
now_is "it still runs" "active active"
yes_ "purge" dpkg -P segap
touch /run/up-fails
yes_ "a port that doesn't start: it installs" dpkg -i /tmp/e.deb
now_is "the watcher goes on trying" "failed active"

echo "== a removal typed on the port's console"
port segap
mknod /dev/ttyGS0 c 1 3 # /dev/null by that name
wanted() { [ "$(dpkg-query -W -f '${db:Status-Abbrev}' segap)" = "ii " ]; }
for how in -r -P; do
	no_ "dpkg $how is refused" sh -c "dpkg $how segap < /dev/ttyGS0"
	says "  it says what to do" "sudo systemd-run apt-get remove -y segap"
	no_ "  dpkg goes on noting it" wanted
	yes_ "  and soon counts it as installed again, which SegAP's upgrade goes by" until_ 20 wanted
done
rm /dev/ttyGS0

echo "== removed, on a board that systemd-networkd runs"
systemctl stop NetworkManager.service
systemctl unmask -q systemd-networkd.service
printf '[Match]\nName=net-*\n[Network]\nLinkLocalAddressing=no\nAddress=192.0.2.9/24\n' > /etc/systemd/network/10-mine.network
printf '[Match]\nName=net-given\n[Link]\nUnmanaged=yes\n' > /etc/systemd/network/03-segap-radio.network
printf '[Match]\nName=net-spare\n[Link]\nUnmanaged=yes\n' > /etc/systemd/network/05-segap-halow.network
mkdir -p /etc/systemd/networkd.conf.d
printf '[Network]\nManageForeignRoutingPolicyRules=no\n' > /etc/systemd/networkd.conf.d/90-segap.conf
systemctl start systemd-networkd.service
for i in net-given net-spare net-mine; do ip link add $i type dummy; done
has() { ip -4 addr show dev "$1" | grep -q 192.0.2.9; }
yes_ "the user's interface has its address" until_ 10 has net-mine
is "the held ones have none" "$(ip -4 addr show dev net-given)$(ip -4 addr show dev net-spare)" ""
since=$(prop ActiveEnterTimestampMonotonic systemd-networkd.service)
yes_ "remove" dpkg -r segap
is "SegAP's files are gone" "$(find /etc/systemd/network /etc/systemd/networkd.conf.d -name '*segap*')" ""
yes_ "a radio that SegAP had is systemd-networkd's again" until_ 10 has net-given
no_ "an unused HaLow board isn't taken at once" has net-spare
is "systemd-networkd wasn't started again" "$(prop ActiveEnterTimestampMonotonic systemd-networkd.service)" "$since"
rm -r /run/systemd/system/segap-heat.service.d /run/systemd/system/segap-usbport.service.d; systemctl daemon-reload
is "no unit runs or has failed" "$(systemctl list-units --all --plain --no-legend 'segap*' | grep -v segap-test)" ""
yes_ "purge" dpkg -P segap
is "nothing is left" "$(find /etc /usr/lib /usr/sbin /run /var/lib /var/cache -path /var/lib/dpkg -prune -o -name '*segap*' ! -name '*segap-test*' -print)" ""
end
