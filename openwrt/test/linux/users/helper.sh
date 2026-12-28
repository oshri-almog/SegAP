#!/bin/sh
# Tries "segapd root-helper" and "segapd passwd" with Debian's own programs and, if systemd runs this container, as the
# real service. The program and the test are built before (README.md). Only for a throw-away debian:trixie container.
set -eu
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
cd "$(dirname "$0")/../../.."
F=package/linux/root/files
P1=test-only-Password-1
P2=test-only-Password-2
P3='signs :$"\ and spaces ~'
fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }
yes_() { t=$1; shift; if "$@" >/tmp/out 2>&1; then ok "$t"; else bad "$t (exit $?): $(tail -n 3 /tmp/out | tr '\n' ' ')"; fi; }
no_() { t=$1; shift; if "$@" >/tmp/out 2>&1; then bad "$t"; else ok "$t"; fi; }
status() { segapd passwd --status | grep "^$1 "; }
crypt() { perl -e 'print crypt($ARGV[0], $ARGV[1])' "$1" "\$6\$rounds=$2\$testsalttestsalt\$"; }

echo "== installed as the package would"
install -m 755 segapd/dist/segapd-pi-amd64 /usr/sbin/segapd
install -m 755 segapd/dist/roothelper.test /usr/local/bin/roothelper.test
install -D -m 755 $F/usr/lib/segap/account.sh /usr/lib/segap/account.sh
install -D -m 644 $F/usr/lib/tmpfiles.d/segap-root.conf /usr/lib/tmpfiles.d/segap-root.conf
no_ "no password without the account" sh -c "echo '$P1' | segapd passwd"
/usr/lib/segap/account.sh segapduser
/usr/lib/segap/account.sh segapmanaguser
[ "$(id -nG segapduser) $(id -nG segapmanaguser)" = "segapduser segapmanaguser" ] && ok "no common group" || bad "groups"
SYSTEMD=
if [ -d /run/systemd/system ]; then
	SYSTEMD=1
	systemd-tmpfiles --create segap-root.conf
	install -m 644 $F/usr/lib/systemd/system/segap-root.service /usr/lib/systemd/system/
	systemctl daemon-reload
	yes_ "the unit is right" systemd-analyze verify segap-root.service
	yes_ "the service starts" systemctl enable --now segap-root.service
	[ "$(systemctl show -P ActiveState segap-root)" = active ] || systemctl status segap-root --no-pager
	log() { journalctl --no-pager; }
else
	echo "note no systemd here: the helper runs by hand"
	segapd root-helper 2>/tmp/helper.log &
	sleep 1
	log() { cat /tmp/helper.log; }
fi
[ "$(stat -c '%a %U %G' /run/segap-root /run/segap-root/helper.sock /var/lib/segap-root /var/lib/segap-root/passwd.json | tr '\n' ' ')" = \
	"755 root root 660 root segapduser 700 root root 600 root root " ] && ok "modes and owners" || bad "$(stat -c '%n %a %U %G' /run/segap-root/* /var/lib/segap-root/*)"

echo "== segapd passwd"
no_ "not without root" setpriv --reuid=nobody --regid=nogroup --clear-groups segapd passwd
echo "$P3" | segapd passwd >/dev/null && ok "set from one line" || bad "set from one line"
printf '%s\0' "$P3" | /usr/sbin/unix_chkpwd segapduser nonull && ok "Debian agrees, signs and spaces included" || bad "Debian doesn't agree"
cat > /tmp/passwd.exp <<'END'
set timeout 10
lassign $argv user first second
spawn segapd passwd $user
expect "New password for $user: "
send "$first\r"
expect { "again: " {} "segapd passwd:" { expect eof; exit 1 } timeout { exit 3 } }
send "$second\r"
expect eof
catch wait result
exit [lindex $result 3]
END
cat > /tmp/break.exp <<'END'
set timeout 10
spawn sh -c "trap : INT; segapd passwd; stty -a"
expect "New password for segapduser: "
send "test\003"
expect -re { -echo[ ;]} { exit 1 } -re { echo[ ;]} { exit 0 } timeout { exit 3 }
exit 4
END
if command -v expect >/dev/null; then
	yes_ "typed twice on a terminal" expect /tmp/passwd.exp segapmanaguser "$P1" "$P1"
	grep -q "$P1" /tmp/out && bad "the terminal showed it" || ok "the terminal didn't show it"
	no_ "two that differ" expect /tmp/passwd.exp segapmanaguser "$P1" "$P2"
	yes_ "Ctrl-C leaves the terminal as it was" expect /tmp/break.exp
	no_ "too short" expect /tmp/passwd.exp segapmanaguser short short
fi
status segapduser | grep -q "set on the board" && ok "the status says so" || bad "$(segapd passwd --status)"

echo "== the helper with the real programs, as root and as segapduser"
H1=$(crypt "$P1" 25000)
H2=$(crypt "$P2" 5000)
# Everybody's command line and environment, while passwords are set and checked.
(while [ ! -e /tmp/stop ]; do cat /proc/[0-9]*/cmdline /proc/[0-9]*/environ 2>/dev/null | tr '\0' '\n' >>/tmp/seen; done) &
export ROOTHELPER_REAL=1
printf '%s\n%s\n%s\n%s\n' "$P1" "$P2" "$H1" "$H2" >/tmp/secrets
chmod 644 /tmp/secrets
yes_ "as root" roothelper.test -test.run '^TestReal$' -test.v
grep -E '^ +real' /tmp/out || true
yes_ "as segapduser" setpriv --reuid=segapduser --regid=segapduser --clear-groups env ROOTHELPER_REAL=segapd roothelper.test -test.run '^TestReal$' -test.v
no_ "as segapmanaguser" setpriv --reuid=segapmanaguser --regid=segapmanaguser --clear-groups env ROOTHELPER_REAL=segapd roothelper.test -test.run '^TestReal$'
no_ "as nobody" setpriv --reuid=nobody --regid=nogroup --clear-groups env ROOTHELPER_REAL=segapd roothelper.test -test.run '^TestReal$'
no_ "as nobody in segapduser's group" setpriv --reuid=nobody --regid=segapduser --clear-groups env ROOTHELPER_REAL=segapd roothelper.test -test.run '^TestReal$'
touch /tmp/stop
sleep 0.5

echo "== passwd by somebody with sudo"
echo "segapduser:$P1" | chpasswd
status segapduser | grep -q "set on the board" && ok "noticed" || bad "$(segapd passwd --status)"
usermod --expiredate '' segapduser
no_ "no password for an account that is open elsewhere" sh -c "echo '$P1' | segapd passwd"
/usr/lib/segap/account.sh segapduser
yes_ "account.sh closes it again" sh -c "echo '$P1' | segapd passwd"

echo "== links that segapduser plants"
no_ "segapduser can't write in root's folders" setpriv --reuid=segapduser --regid=segapduser --clear-groups \
	sh -c 'ln -s /etc/hostname /run/segap-root/x || ln -s /etc/hostname /var/lib/segap-root/x'
if [ -n "$SYSTEMD" ]; then
	systemctl stop segap-root
	rm -rf /run/segap-root
	mkdir /tmp/planted
	chown segapduser /tmp/planted
	ln -s /tmp/planted /run/segap-root
	no_ "the helper doesn't start in a planted folder" systemctl start segap-root
	[ -z "$(ls -A /tmp/planted)" ] && ok "and wrote nothing there" || bad "it wrote in the planted folder"
	systemctl stop segap-root
	rm /run/segap-root
	systemd-tmpfiles --create segap-root.conf
	yes_ "with its own folder it starts again" systemctl restart segap-root

	echo "== stopped while it changes a password"
	# Holds the lock of the system's password files (lckpwdf), so that chpasswd has to wait.
	perl -MFcntl -e '$l = pack("s s x4 q q i x4", F_WRLCK, 0, 0, 0, 0); open(F, "+>>", "/etc/.pwd.lock") or die;
		fcntl(F, F_SETLK, $l) or die; open(G, ">", "/tmp/held"); sleep 5' &
	holder=$!
	until [ -e /tmp/held ] || ! kill -0 $holder 2>/dev/null; do sleep 0.1; done
	[ -e /tmp/held ] || bad "can't hold the lock"
	ROOTHELPER_REAL=change roothelper.test -test.run '^TestReal$' >/tmp/change 2>&1 &
	change=$!
	i=0
	until grep -qs chpasswd $(sed 's|^|/proc/|; s|$|/comm|' /sys/fs/cgroup$(systemctl show -P ControlGroup segap-root)/cgroup.procs); do
		i=$((i + 1)); [ $i -lt 40 ] || { bad "chpasswd didn't start: $(cat /tmp/change)"; break; }
		sleep 0.1
	done
	systemctl stop segap-root
	[ "$(systemctl show -P ActiveState segap-root)" = inactive ] && ok "it stops" || bad "$(systemctl show -P ActiveState segap-root)"
	wait $change && ok "the change is finished and answered" || bad "the change: $(cat /tmp/change)"
	[ "$(getent shadow segapduser | cut -d: -f2)" = "$H2" ] && ok "the password is in place" || bad "the password isn't in place"
	status segapduser | grep -q "set by the management server" && ok "the record says so" || bad "$(segapd passwd --status)"

	echo "== the service sees the board's own networks"
	systemctl start segap-root
	if grep -q ' lo$' /proc/net/if_inet6 2>/dev/null; then
		ROOTHELPER_REAL=wrong ROOTHELPER_FROM=::5 roothelper.test -test.run '^TestReal$' >/tmp/out 2>&1 || bad "$(cat /tmp/out)"
		ROOTHELPER_REAL=wrong ROOTHELPER_FROM=2001:db8::5 roothelper.test -test.run '^TestReal$' >/tmp/out 2>&1 || bad "$(cat /tmp/out)"
		log | grep -q 'wrong, from ::5$' && log | grep -q 'wrong, from 2001:db8::/64$' && ok "one address there, a /64 elsewhere" || bad "$(log | grep 'wrong, from')"
	else
		echo "note no IPv6 in this container"
	fi
fi

echo "== secrets"
for s in "$P1" "$P2" "$P3" "$H1" "$H2" '$6$' '$y$'; do
	log | grep -qF -- "$s" && bad "in the log: $s" || ok "not in the log"
	grep -qF -- "$s" /var/lib/segap-root/passwd.json && bad "in the record: $s" || true
done
[ -s /tmp/seen ] && grep -q unix_chkpwd /tmp/seen && ok "the process list was watched" || bad "the process list was not watched"
grep -qF -f /tmp/secrets /tmp/seen && bad "in the process list" || ok "not in the process list"
[ $fail = 0 ] && echo "ALL GOOD"
exit $fail
