#!/bin/bash
# The package itself and its scripts: modes and owners, installed, upgraded, removed, purged, each also twice, half
# installed and without systemd. systemctl is a stand-in (lib.sh); systemd.sh has the real one.
set -u
. "$(dirname "$0")/lib.sh"
tools lintian shellcheck file
W=/var/lib/segap-root/upgrade
WANTS=/etc/systemd/system/multi-user.target.wants

echo "== the scripts"
for f in "$PKG"/install.sh "$PKG"/debian/{postinst,prerm,postrm} "$PKG"/files/usr/lib/segap/* "$PKG"/root/files/usr/lib/segap/* \
	"$ROOT"/segapd/build-pi.sh "$ROOT"/segapd/internal/linux/debup/run.sh; do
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
is "enabled at boot" "$(cd $WANTS && echo *segap*)" "segap-root.service segap-upgrade.service segap.service"
network 1
same_network "no network setting changed"
is "no access point was started" "$(grep -c hostapd /run/fake/calls)" 0
is "segapduser: no password" "$(shadow 2)" '!'
is "segapduser: expired" "$(shadow 8)" 1
is "segapduser: no shell" "$(getent passwd segapduser | cut -d: -f7)" /usr/sbin/nologin
is "segapduser: groups" "$(id -nG segapduser)" "segapduser segap-tty"
is "folders" "$(stat -c '%a %U:%G %n' /etc/segap /etc/segap-root /var/lib/segap /var/lib/segap-root $W /var/cache/segap-root /run/segap /run/segap/hostapd /run/segap-root | tr '\n' ',')" \
	"700 root:root /etc/segap,755 root:root /etc/segap-root,700 root:root /var/lib/segap,700 root:root /var/lib/segap-root,700 root:root $W,700 root:root /var/cache/segap-root,700 root:root /run/segap,700 root:root /run/segap/hostapd,755 root:root /run/segap-root,"
for d in /var/lib/segap-root /var/cache/segap-root /etc/segap /etc/segap-root; do
	no_ "segapduser can't write in $d" setpriv --reuid=segapduser --regid=segapduser --clear-groups touch $d/x
done

echo "== the same again, and upgrades"
echo '{"test":1}' > /etc/segap/config.json
echo "test-only-Password-1" | segapd passwd > /dev/null
hash=$(shadow 2)
usermod --append --groups dialout segapduser
usermod --shell /bin/bash --expiredate '' segapduser
yes_ "the same version again" dpkg -i "$D"
says "it says that it was running" "was running and runs again"
is "a right that somebody opened is closed" "$(id -nG segapduser) $(shadow 8) $(getent passwd segapduser | cut -d: -f7)" "segapduser segap-tty 1 /usr/sbin/nologin"
is "the password stays" "$(shadow 2)" "$hash"
: > /run/fake/calls
touch /run/segap/hostapd/of-a-running-hostapd
yes_ "the next version" dpkg -i "$(deb $B)"
is "its program" "$(segapd version)" $B
is "it runs" "$(segap_state)" active
is "the settings stay" "$(cat /etc/segap/config.json)" '{"test":1}'
yes_ "a restart of segapd removes nothing in /run/segap" test -e /run/segap/hostapd/of-a-running-hostapd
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
is "and is enabled again" "$(find $WANTS -name '*segap*' | wc -l)" 3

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

echo "== without a running systemd"
mv /run/systemd/system /run/systemd/off; mv /usr/local/sbin/systemctl /tmp/systemctl
yes_ "it installs" dpkg -i "$D"
says "it says when it starts" "at the next boot"
is "nothing runs" "$(pgrep -a segapd)" ""
is "enabled for the next boot" "$(find $WANTS -name '*segap*' | wc -l)" 3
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
