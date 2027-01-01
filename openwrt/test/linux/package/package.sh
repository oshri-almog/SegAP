#!/bin/bash
# The package itself and its scripts: modes and owners, installed, upgraded, removed, purged, each also twice, half
# installed and without systemd. systemctl is a stand-in (lib.sh); systemd.sh has the real one.
set -u
. "$(dirname "$0")/lib.sh"
tools lintian shellcheck file
W=/var/lib/segap-root/upgrade
WANTS=/etc/systemd/system/multi-user.target.wants
GADGET=/etc/systemd/system/usb-gadget.target.wants
port none

echo "== the scripts"
for f in "$PKG"/install.sh "$PKG"/debian/{postinst,prerm,postrm} "$PKG"/files/usr/lib/segap/* "$PKG"/*/files/usr/lib/segap/* "$PKG"/*/files/usr/sbin/* \
	"$ROOT"/segapd/build-pi.sh "$ROOT"/segapd/internal/linux/debup/run.sh "$ROOT"/test/linux/ci.sh; do
	[ -f "$f" ] || continue
	yes_ "shellcheck ${f#"$ROOT"/}" shellcheck -s dash "$f"
	yes_ "dash -n ${f##*/}" dash -n "$f"
done

echo "== the package"
D=$(deb $A)
dpkg-deb -I "$D"
dpkg-deb -c "$D" | awk '{ print $1, $2, $6 }' > /tmp/list
cat /tmp/list
is "every file is root's" "$(awk '$2 != "root/root"' /tmp/list)" ""
is "folders are 755" "$(awk '/^d/ && $1 != "drwxr-xr-x"' /tmp/list)" ""
is "programs are 755, the rest 644" "$(awk '!/^d/ { want = ($3 ~ /^\.\/usr\/(sbin|lib\/segap)\/[^\/]*$/) ? "-rwxr-xr-x" : "-rw-r--r--"; if ($1 != want) print }' /tmp/list)" ""
is "nothing outside /usr" "$(awk '$3 !~ /^\.\/(usr\/|$)/' /tmp/list)" ""
is "only root opens the terminal of the USB console" "$(dpkg-deb --fsys-tarfile "$D" | tar -xO ./usr/lib/udev/rules.d/60-segap-usbport.rules | grep -c '^SUBSYSTEM=="tty", KERNEL=="ttyGS0", OWNER="root", GROUP="root", MODE="0600"')" 1
is "no conffiles, so dpkg asks nothing" "$(dpkg-deb --ctrl-tarfile "$D" | tar -t | grep conffiles)" ""
lintian --no-tag-display-limit "$D" > /tmp/lintian 2>&1
grep -E '^(E|W)' /tmp/lintian | sed 's/^/     lintian /'

network() { # <suffix>
	nft list ruleset > "/tmp/nft$1" 2>&1
	ip rule > "/tmp/rule$1"
	ip -br link > "/tmp/link$1"
	grep -r . /proc/sys/net/ipv4/ip_forward /proc/sys/net/ipv4/conf/*/{forwarding,rp_filter,accept_redirects} > "/tmp/sysctl$1"
}
same_network() { for x in nft rule link sysctl; do yes_ "$1: $x" cmp /tmp/${x}0 /tmp/${x}1; done; }
same_files() { snapshot /tmp/after; if diff /tmp/before /tmp/after > /tmp/diff; then ok "$1"; else bad "$1"; head -20 /tmp/diff; fi; }
shadow() { getent shadow segapduser | cut -d: -f"$1"; }

apt-get -s install -o APT::Install-Recommends=true "$D" 2>&1 | grep '^Inst' | grep -v '^Inst segap ' > /tmp/more
is "with its recommendations it brings no other network service" "$(cat /tmp/more)" ""

echo "== every program segapd calls comes with a package it depends on"
depends=" $(dpkg-deb -f "$D" Depends | tr -d ,) "
for p in hostapd dnsmasq nft ip ss iw udhcpc conntrack ping kill modprobe journalctl systemctl udevadm chpasswd; do
	f=$(type -P $p) || { bad "$p isn't there"; continue; }
	owner=$(dpkg -S "$f" "$(readlink -f "$f")" 2>/dev/null | head -n 1 | cut -d: -f1)
	case $depends in *" $owner "*) ok "$p: $owner" ;; *) bad "$p: '$owner' is no dependency" ;; esac
done

echo "== a first installation (with a stand-in for systemctl)"
fake_systemd
mkdir -p /etc/NetworkManager/conf.d /etc/udev/rules.d # as on a Pi
network 0
snapshot /tmp/before
getent passwd > /tmp/passwd0; getent group > /tmp/group0
yes_ "it installs" dpkg -i "$D"
sed 's/^/     /' /tmp/out
is "segapd runs" "$(segap_state)" active
is "the helper runs" "$(systemctl show -P ActiveState segap-root.service)" active
sleep 1
is "it answers" "$(segapd ctl ping)" '{"ok":true}'
is "enabled at boot" "$(cd $WANTS && echo *segap*)" "segap-heat.service segap-root.service segap-upgrade.service segap.service"
is "and the USB port, for a board that gets one" "$(ls $GADGET)" segap-usbport.service
is "but it isn't started here" "$(grep -cE '^(re)?start segap-usbport' /run/fake/calls) $(grep -c 'USB port' /tmp/out)" "0 0"
is "the heat protection was started" "$(grep -c '^restart segap-heat.service' /run/fake/calls)" 1
is "nothing was built or fetched for the Wi-Fi driver" "$(find /var/lib /etc/kernel -name 'segap-rtw88*')" ""
network 1
same_network "no network setting changed"
is "no access point was started" "$(grep -c hostapd /run/fake/calls)" 0
is "segapduser: no password" "$(shadow 2)" '!'
is "segapduser: expired" "$(shadow 8)" 1
is "segapduser: no shell" "$(getent passwd segapduser | cut -d: -f7)" /usr/sbin/nologin
is "segapduser: groups" "$(id -nG segapduser | tr ' ' '\n' | sort | tr '\n' ' ')" "segap-tty segapduser "
is "folders" "$(stat -c '%a %U:%G %n' /etc/segap /etc/segap-root /var/lib/segap /var/lib/segap-root $W /var/cache/segap-root /run/segap /run/segap/hostapd /run/segap-root | tr '\n' ',')" \
	"700 segapduser:segapduser /etc/segap,755 root:root /etc/segap-root,700 segapduser:segapduser /var/lib/segap,700 root:root /var/lib/segap-root,700 root:root $W,700 root:root /var/cache/segap-root,700 segapduser:segapduser /run/segap,700 segapduser:segapduser /run/segap/hostapd,755 root:root /run/segap-root,"
for d in /var/lib/segap-root /var/cache/segap-root /etc/segap-root /run/segap-root; do
	no_ "segapduser can't write in $d" setpriv --reuid=segapduser --regid=segapduser --clear-groups touch $d/x
done

echo "== segapd has failed for good, and what takes its networks down hangs"
mkdir /tmp/td
printf '#!/bin/sh\n[ "$1" != ctl ] || exit 1\nexec sleep 30\n' > /tmp/td/segapd
printf '#!/bin/sh\n: > /tmp/td/off\n' > /tmp/td/ap-off
chmod 755 /tmp/td/segapd /tmp/td/ap-off
unit=/usr/lib/systemd/system/segap-teardown.service
line=$(sed -n "s/^ExecStart=\/bin\/sh -c '\(.*\)'\$/\1/p" $unit)
limit=$(echo "$line" | sed -n 's/.*timeout -k \([0-9]*\) \([0-9]*\) .*/\1 + \2/p')
is "it has less time than systemd gives all of it" "$([ $((${limit:-999} + 30)) -lt "$(sed -n 's/^TimeoutStartSec=//p' $unit)" ] && echo yes)" yes
timeout 15 sh -c "$(echo "$line" | sed 's#/usr/sbin/segapd#/tmp/td/segapd#g; s#/usr/lib/segap/ap-off#/tmp/td/ap-off#; s#timeout -k [0-9]* [0-9]*#timeout -k 1 1#')"
yes_ "the access points are switched off all the same" test -e /tmp/td/off

echo "== the same again, and upgrades"
echo '{"test":1}' > /etc/segap/config.json
echo "test-only-Password-1" | segapd passwd > /dev/null
hash=$(shadow 2)
usermod --append --groups dialout,systemd-journal segapduser
usermod --shell /bin/bash --expiredate '' segapduser
yes_ "the same version again" dpkg -i "$D"
says "it says that it was running" "was running and runs again"
is "a right that somebody opened is closed" "$(id -nG segapduser | grep -cE 'dialout|systemd-journal') $(shadow 8) $(getent passwd segapduser | cut -d: -f7)" "0 1 /usr/sbin/nologin"
is "the password stays" "$(shadow 2)" "$hash"
touch /run/segap/hostapd/of-a-running-hostapd; echo a-lease > /run/segap/dhcp.leases
systemctl restart segap.service
yes_ "a restart of segapd removes nothing in /run/segap" test -e /run/segap/hostapd/of-a-running-hostapd
# What a broken-into segapd could leave: a program, a link for root, a program for a SegAP that runs as root.
as_them() { setpriv --reuid=segapduser --regid=segapduser --clear-groups "$@"; }
as_them setsid sleep 7777 &
as_them sh -c 'ln -s /etc/shadow /etc/segap/config.json.tmp; mkdir -p /var/lib/segap/tailscale; cp /bin/true /var/lib/segap/tailscale/tailscaled'
: > /run/fake/calls
yes_ "the next version" dpkg -i "$(deb $B)"
is "its program" "$(segapd version)" $B
is "it runs" "$(segap_state)" active
is "the settings stay" "$(cat /etc/segap/config.json)" '{"test":1}'
is "the leases stay, and nothing else from before" "$(cat /run/segap/dhcp.leases) $(ls /run/segap/hostapd)" "a-lease "
is "no program of segapduser's outlives the upgrade" "$(pgrep -af 'sleep 7777')" ""
is "nor what it left for root" "$(ls -d /etc/segap/config.json.tmp /var/lib/segap/tailscale/tailscaled 2>/dev/null)" ""
is "stopped once by the old version" "$(grep -cE '^stop segap.service' /run/fake/calls)" 1
systemctl stop segap.service
yes_ "the older version by hand, SegAP off" dpkg -i "$D"
says "it says that it was off" "was not running and stays off"
is "and it stays off" "$(segap_state)" inactive
rm $WANTS/segap.service # as "systemctl disable"
yes_ "an upgrade while it is disabled" dpkg -i "$(deb $B)"
is "it stays disabled and off" "$(segap_state) $(find $WANTS -name segap.service)" "inactive "
yes_ "postinst once more" /var/lib/dpkg/info/segap.postinst configure $B
systemctl start segap.service
yes_ "prerm twice" sh -c "/var/lib/dpkg/info/segap.prerm upgrade $B && /var/lib/dpkg/info/segap.prerm upgrade $B"
yes_ "and postinst" /var/lib/dpkg/info/segap.postinst configure $B
is "it runs again" "$(segap_state)" active

echo "== remove"
echo "[device-x]" > /etc/NetworkManager/conf.d/90-segap-radio.conf
echo "# x" > /etc/udev/rules.d/90-segap-boards.rules
mkdir -p /var/lib/segap/ts/g1; echo login > /var/lib/segap/ts/g1/state
echo from=x > $W/plan; echo 1 > $W/pid
cp /var/lib/dpkg/info/segap.postrm /tmp/postrm
yes_ "remove" dpkg -r segap
sed 's/^/     /' /tmp/out
is "nothing of it runs" "$(pgrep -a segapd)" ""
is "the settings stay" "$(cat /etc/segap/config.json)" '{"test":1}'
is "no unit, rule, link or file in /run is left" "$(find /etc/systemd /usr/lib/systemd /etc/NetworkManager /usr/lib/NetworkManager /usr/lib/udev /etc/udev /usr/lib/tmpfiles.d /usr/lib/segap /run /var/lib/systemd -path /run/fake -prune -o -name '*segap*' -print 2>/dev/null)" ""
is "an upgrade that waited doesn't come back, or block the next one" "$(cd $W && ls plan pid 2>/dev/null)" ""
yes_ "postrm remove twice" sh /tmp/postrm remove
yes_ "installed again after a removal" dpkg -i "$D"
is "it runs again with its settings" "$(segap_state) $(cat /etc/segap/config.json)" 'active {"test":1}'
is "and is enabled again" "$(find $WANTS $GADGET -name '*segap*' | wc -l)" 5

echo "== purge"
yes_ "purge" dpkg -P segap
sed 's/^/     /' /tmp/out
says "it names the Tailscale machines" "may remain in your Tailscale network"
yes_ "postrm purge twice" sh /tmp/postrm purge
same_files "every file is as before the first installation"
yes_ "accounts" sh -c "getent passwd | cmp - /tmp/passwd0"
yes_ "groups" sh -c "getent group | cmp - /tmp/group0"
network 1
same_network "network as before"

echo "== half installed"
# The account's name is taken by somebody: the script refuses, and the package can still be finished or purged.
useradd --uid 1500 segapduser
no_ "a user of that name that isn't SegAP's" dpkg -i "$D"
says "it says so" "isn't SegAP's"
is "dpkg knows that it isn't complete" "$(dpkg-query -W -f '${db:Status-Status}' segap)" half-configured
userdel -r segapduser 2>/dev/null
yes_ "finished later" dpkg --configure -a
is "it runs" "$(segap_state)" active
yes_ "purge" dpkg -P segap
yes_ "unpacked only" dpkg --unpack "$D"
yes_ "purge" dpkg -P segap
same_files "every file is as before"

echo "== the board's own USB port"
F=/run/fake
calls() { grep -E -- "$1" $F/calls | tr '\n' ','; }
fresh() { # <text> <kind of port> <package>: installed for the first time
	dpkg -P segap > /dev/null 2>&1
	port "$2"; : > $F/calls
	yes_ "$1: it installs" dpkg -i "$3"
}
port_is() { is "  $1" "$(systemctl show -P ActiveState segap-usbport.service) $(ls $GADGET 2>/dev/null)" "$2"; }
on="active segap-usbport.service" off="inactive "
start='^start segap-usbport.service$' again='^try-restart segap-usbport-watch.service$'
others='^(start|stop|restart|disable --now) segap-usbport.service'
fresh "a free port" free "$D"
port_is "it is started and enabled" "$on"
is "  after udev and systemd have read the new files" "$(calls "^udevadm control|^daemon-reload|$start" | cut -d, -f1-3)" "udevadm control --reload,daemon-reload,start segap-usbport.service"
: > $F/calls
yes_ "postinst once more" /var/lib/dpkg/info/segap.postinst configure $A
yes_ "an upgrade" dpkg -i "$(deb $B)"
is "  both only start the port's watcher again" "$(calls "$others|$again")" "try-restart segap-usbport-watch.service,try-restart segap-usbport-watch.service,"
is "  systemd-networkd hears of nothing" "$(calls networkctl)" ""
port_is "it still runs" "$on"
: > $F/calls
systemctl disable --now segap-usbport.service > /dev/null 2>&1
yes_ "an upgrade after somebody has switched the port off" dpkg -i "$D"
port_is "it stays off" "$off"
for kind in gadget driver hub; do
	fresh "a port in use ($kind)" $kind "$D"
	says "  it says so" "SegAP leaves the USB port as it is: "
	sed -n 's/^SegAP leaves/     &/p' /tmp/out
	says "  and how to change that" "systemctl enable --now segap-usbport"
	port_is "nothing is started or enabled" "$off"
	yes_ "  an upgrade" dpkg -i "$(deb $B)"
	is "  leaves it alone, too" "$(calls "$others")" ""
	port free
	yes_ "  an upgrade when it is free" dpkg -i "$D"
	port_is "nor does that one take it" "$off"
	systemctl enable segap-usbport.service > /dev/null 2>&1; systemctl start segap-usbport.service
	yes_ "  one after the user has switched it on" dpkg -i "$(deb $B)"
	port_is "it is on" "$on"
	systemctl disable --now segap-usbport.service > /dev/null 2>&1
	yes_ "  and one after that was taken back" dpkg -i "$D"
	port_is "it is off" "$off"
	yes_ "  removed" dpkg -r segap
done
port free
yes_ "installed again when the port is free" dpkg -i "$D"
port_is "it is started and enabled" "$on"
touch $F/port-fails
fresh "a port that doesn't start" free "$D"
says "  it says so" "segap-usbport.service doesn't start"
rm $F/port-fails
is "  SegAP runs" "$(segap_state)" active
variant "$D" $A /tmp/unknown.deb 'mv usr/sbin/segapd usr/lib/segap/real; printf "%s\n" "#!/bin/sh" "[ \"\$1\" != usbport ] || { echo \"usage: segapd <command>\" >&2; exit 2; }" "exec /usr/lib/segap/real \"\$@\"" > usr/sbin/segapd; chmod 755 usr/sbin/segapd'
fresh "a segapd that doesn't know the port" free /tmp/unknown.deb
port_is "nothing is started or enabled" "$off"
is "  and nothing said" "$(grep -c usbport /tmp/out)" 0
yes_ "removed" dpkg -r segap
yes_ "and again" dpkg -i /tmp/unknown.deb
yes_ "the next version knows it" dpkg -i "$(deb $B)"
port_is "it is started and enabled" "$on"

port segap
mknod /dev/ttyGS0 c 1 3
pid=$(systemctl show -P MainPID segap.service)
# As under apt: dpkg itself doesn't have that terminal.
bash -c 'set -o pipefail; dpkg -r segap < /dev/null 2>&1 | cat' < /dev/ttyGS0 > /tmp/out 2>&1
is "a removal typed on the port's console is refused" "$?" 1
says "  it says what to do" "sudo systemd-run apt-get remove -y segap"
is "  nothing has changed" "$(systemctl show -P MainPID segap.service) $(dpkg-query -W -f '${db:Status-Status}' segap)" "$pid installed"
is "  and dpkg has nothing to repair" "$(dpkg --audit)" ""
yes_ "  an upgrade there works" sh -c "dpkg -i '$D' < /dev/ttyGS0"
port gadget
yes_ "but one on the console of another program's USB device isn't" sh -c 'dpkg -r segap < /dev/ttyGS0'
rm /dev/ttyGS0
port free
yes_ "installed again" dpkg -i "$D"
: > $F/calls
yes_ "removed" dpkg -r segap
is "  the service first, then the program itself" "$(calls "$others|^stop segap-usbport-watch.service segap" | sed 's/ segap-usbport-dhcp.*//')" \
	"disable --now segap-usbport.service,stop segap-usbport.service,stop segap-usbport-watch.service"
port_is "nothing of it is left" "$off"
is "  not in /run either" "$(ls -d /run/segap /run/segap-heat 2>/dev/null)" ""

echo "== an upgrade from a package without heat protection, driver tool and USB port"
dpkg -P segap > /dev/null 2>&1
port free
yes_ "the old one" dpkg -i "$(deb $O)"
echo '{"test":1}' > /etc/segap/config.json
: > $F/calls
yes_ "the upgrade" dpkg -i "$D"
sed 's/^/     /' /tmp/out
port_is "the port is started and enabled" "$on"
is "  the heat protection, too" "$(systemctl show -P ActiveState segap-heat.service) $(cd $WANTS && echo *heat*)" "active segap-heat.service"
is "  SegAP runs with its settings" "$(segap_state) $(cat /etc/segap/config.json)" 'active {"test":1}'
yes_ "removed" dpkg -r segap
is "  the heat protection has ended" "$(systemctl show -P ActiveState segap-heat.service)" inactive
yes_ "purge" dpkg -P segap
port none
same_files "every file is as before"

for driver in segap-rtw88-sdio segap-rtw88-usb; do
	echo "== the Wi-Fi driver: $driver"
	# A stand-in for its program, which finds the faulty driver and notes what it is told.
	cat > /tmp/driver <<END
#!/bin/sh
echo "driver \$*" >> /run/fake/calls
[ "\$*" != "status --short" ] || { echo faulty; exit 1; }
[ "\$1" != remove ] || rm -r /var/lib/$driver
echo "Repair it with: sudo $driver install"
exit 1
END
	variant "$D" $A /tmp/faulty.deb "cat /tmp/driver > usr/sbin/$driver"
	: > $F/calls
	yes_ "a board with the fault: it installs" dpkg -i /tmp/faulty.deb
	says "  it says how to repair it" "sudo $driver install"
	is "  and does nothing by itself" "$(calls '^driver')" "driver status --short,driver status,"
	mkdir /var/lib/$driver # repaired
	yes_ "an upgrade" dpkg -i /tmp/faulty.deb
	is "  keeps the repaired one" "$(calls '^driver remove') $(ls -d /var/lib/$driver)" " /var/lib/$driver"
	yes_ "removed" dpkg -r segap
	is "  with the repaired one, once SegAP has stopped" "$(calls '^driver remove|^stop segap.service' | tail -c 33)" "stop segap.service,driver remove,"
	# As if its program had failed: a purge takes what is left.
	mkdir /var/lib/$driver
	made=
	for d in /etc/kernel /etc/kernel/postinst.d /etc/kernel/postrm.d; do [ -d $d ] || { mkdir $d; made="$d $made"; }; done
	ln -s /usr/lib/segap/rtw88-kernel-hook /etc/kernel/postinst.d/$driver
	ln -s /usr/lib/segap/rtw88-kernel-hook /etc/kernel/postrm.d/$driver
	yes_ "purge" dpkg -P segap
	is "  takes what is left of it" "$(find /etc/kernel /var/lib -name 'segap-rtw88*')" ""
	[ -z "$made" ] || rmdir $made
	same_files "every file is as before"
done

echo "== a board that systemd-networkd runs"
networkd_files() {
	mkdir -p /etc/systemd/networkd.conf.d
	for f in 03-segap.network 03-segap.link 03-segap-board-1.network 03-segap-radio.network 05-segap-halow.network 10-mine.network; do
		echo "# x" > /etc/systemd/network/$f
	done
	echo "# x" > /etc/systemd/networkd.conf.d/90-segap.conf
}
for runs in systemd-networkd.service ''; do
	echo "$runs" > $F/others
	yes_ "${runs:-without it}: it installs" dpkg -i "$D"
	is "  systemd-networkd hears of nothing" "$(calls networkctl)" ""
	networkd_files # as a segapd that crashed leaves them
	: > $F/calls
	yes_ "  removed" dpkg -r segap
	is "  only the user's file is left" "$(find /etc/systemd/network /etc/systemd/networkd.conf.d -type f)" /etc/systemd/network/10-mine.network
	# segapd does it itself. Each reload is noted with the files that are there: the last one without SegAP's .network
	# files, and none of them without the one for unused HaLow boards.
	calls networkctl | tr , '\n' > /tmp/heard
	[ -z "$runs" ] || is "  it has heard of that" "$(tail -n 1 /tmp/heard | grep -c '03-segap[^ ]*[.]network')" 0
	is "  but not that the unused HaLow boards' file is gone" "$(grep '^networkctl' /tmp/heard | grep -vc ' 05-segap-halow.network ')" 0
	networkd_files # and where segapd can't
	: > $F/calls
	yes_ "  postrm alone" sh /tmp/postrm remove
	is "  only the user's file is left" "$(find /etc/systemd/network /etc/systemd/networkd.conf.d -type f)" /etc/systemd/network/10-mine.network
	want=
	[ -z "$runs" ] || want="networkctl reload: 05-segap-halow.network 10-mine.network,"
	is "  it hears of all but the unused HaLow boards" "$(calls networkctl)" "$want"
	: > $F/calls
	yes_ "  purge" dpkg -P segap
	yes_ "  postrm purge twice" sh /tmp/postrm purge
	is "  and of nothing more" "$(calls networkctl)" ""
	rm /etc/systemd/network/10-mine.network
	same_files "  every file is as before"
done
rm -f $F/others

echo "== without a running systemd"
mv /run/systemd/system /run/systemd/off; mv /usr/local/sbin/systemctl /tmp/systemctl
yes_ "it installs" dpkg -i "$D"
says "it says when it starts" "at the next boot"
is "nothing runs" "$(pgrep -a segapd)" ""
is "enabled for the next boot" "$(find $WANTS $GADGET -name '*segap*' | wc -l)" 5
yes_ "upgrade" dpkg -i "$(deb $B)"
yes_ "remove" dpkg -r segap
yes_ "purge" dpkg -P segap
mv /run/systemd/off /run/systemd/system; mv /tmp/systemctl /usr/local/sbin/systemctl
same_files "every file is as before"

echo "== arm64"
rm -rf /tmp/arm
arm=$(find "$DIST" "$DIST/../pi" -name 'segap_*_arm64.deb' 2>/dev/null | head -1)
dpkg-deb -R "$arm" /tmp/arm
file /tmp/arm/usr/sbin/segapd | tee /tmp/kind
yes_ "a static arm64 program" sh -c "grep 'ELF 64-bit LSB executable, ARM aarch64' /tmp/kind | grep -q 'statically linked'"
end
