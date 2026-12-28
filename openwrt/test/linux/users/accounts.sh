#!/bin/sh
# Proves with Debian's own programs what the accounts segapduser and segapmanaguser rest on (PI-USERS-DESIGN.md, section 9,
# items 1 and 2): their password can be checked and set, and nobody gets in with it. Every refusal has a counterpart, an
# ordinary user or the same account without the expiry, that does get in: so a refusal is not just a broken test.
# Only for a throw-away debian:trixie container (README.md).
set -eu
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
cd "$(dirname "$0")/../../.."
if ! command -v sshpass >/dev/null; then
	apt-get -qq update
	apt-get -qq install -y --no-install-recommends openssh-server openssh-client sshpass login passwd expect netcat-openbsd >/dev/null 2>&1
fi
U=segapduser
P=test-only-Password-1
P2=test-only-Password-2
fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }
yes_() { t=$1; shift; if "$@" >/tmp/out 2>&1; then ok "$t"; else bad "$t (exit $?): $(tail -n 2 /tmp/out | tr '\n' ' ')"; fi; }
no_() { t=$1; shift; if "$@" >/tmp/out 2>&1; then bad "$t"; else ok "$t"; fi; }

# As the helper does it: the password in a pipe, ended by a zero byte.
check() { printf '%s\0' "$2" | /usr/sbin/unix_chkpwd "$1" nonull; }
field() { getent shadow "$1" | cut -d: -f"$2"; }
crypt() { perl -e 'print crypt($ARGV[0], $ARGV[1])' "$1" "\$6\$rounds=$2\$testsalttestsalt\$"; }

echo "== the account"
sh package/linux/root/files/usr/lib/segap/account.sh $U
[ "$(field $U 2)" = '!' ] && ok "made without a password" || bad "password field after making it"
[ "$(field $U 8)" = 1 ] && ok "expired" || bad "expiry: $(field $U 8)"
[ "$(getent passwd $U | cut -d: -f7)" = /usr/sbin/nologin ] && ok "no shell" || bad "shell"
[ "$(id -nG $U)" = $U ] && ok "no other group" || bad "groups: $(id -nG $U)"
for p in '' '!' '*' "$P"; do no_ "locked: refuses '$p'" check $U "$p"; done

echo "== chpasswd and unix_chkpwd on the expired account"
yes_ "chpasswd, plain" sh -c "echo '$U:$P' | chpasswd"
case "$(field $U 2)" in '$'*) ok "a hash, made by Debian: $(field $U 2 | cut -c1-3)" ;; *) bad "no hash" ;; esac
yes_ "right password" check $U "$P"
no_ "wrong password" check $U "$P2"
no_ "empty password" check $U ""
rc=0; check $U "$P2" || rc=$?
[ $rc = 7 ] && ok "wrong password is exit 7 (PAM_AUTH_ERR)" || bad "wrong password is exit $rc"
yes_ "the check that also asks for the expiry refuses" sh -c "! /usr/sbin/unix_chkpwd $U chkexpiry </dev/null"
no_ "another user can't check it" su -s /bin/sh nobody -c "printf '%s\\0' '$P' | /usr/sbin/unix_chkpwd $U nonull"
for r in 5000 25000 200000; do
	h=$(crypt "$P2" $r)
	yes_ "chpasswd -e, $r rounds" sh -c "echo '$U:$h' | chpasswd -e"
	[ "$(field $U 2)" = "$h" ] && ok "stored as it is" || bad "stored differently"
	a=$(date +%s%N)
	yes_ "right password" check $U "$P2"
	echo "     $((($(date +%s%N) - a) / 1000000)) ms"
	no_ "old password" check $U "$P"
done
[ "$(field $U 8)" = 1 ] && ok "still expired" || bad "chpasswd changed the expiry"
sh package/linux/root/files/usr/lib/segap/account.sh $U >/dev/null 2>&1
yes_ "making the account again keeps the password" check $U "$P2"

echo "== sshd"
useradd --create-home --shell /bin/bash tester
echo "tester:$P2" | chpasswd
mkdir -p /run/sshd /etc/ssh/keys
rm -f /tmp/key*
ssh-keygen -q -t ed25519 -N '' -f /tmp/key
for u in $U tester; do cp /tmp/key.pub /etc/ssh/keys/$u; done
chmod 644 /etc/ssh/keys/*
echo "tunnel works" > /tmp/hello
SSHD=
sshd_with() { # UsePAM yes|no
	[ -z "$SSHD" ] || { kill "$SSHD"; sleep 0.5; }
	cat > /tmp/sshd_config <<END
Port 2022
ListenAddress 127.0.0.1
HostKey /etc/ssh/ssh_host_ed25519_key
UsePAM $1
PasswordAuthentication yes
KbdInteractiveAuthentication $1
AuthorizedKeysFile /etc/ssh/keys/%u
AllowTcpForwarding yes
MaxStartups 100
PerSourcePenalties no
LogLevel VERBOSE
END
	/usr/sbin/sshd -D -e -f /tmp/sshd_config 2>>/tmp/sshd.log &
	SSHD=$!
	sleep 1
}
O="-p 2022 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 -o NumberOfPasswordPrompts=1"
# These run a command: with nologin it would fail even after a login, so they need an account with a shell.
by_password() { sshpass -p "$P2" ssh $O -o PubkeyAuthentication=no -o PreferredAuthentications="$2" "$1"@127.0.0.1 true; }
by_key() { ssh $O -o BatchMode=yes -i /tmp/key "$1"@127.0.0.1 true; }
# A tunnel asks for no shell: it would also work for an account whose shell is nologin. ssh opens its end after the login
# and ends itself when it is refused: a slow login must not pass for a refusal.
by_tunnel() { # user, key|password
	T="-o ExitOnForwardFailure=yes -N -L 127.0.0.1:2099:127.0.0.1:2098"
	if [ "$2" = key ]; then
		ssh $O $T -o BatchMode=yes -i /tmp/key "$1"@127.0.0.1 &
	else
		sshpass -p "$P2" ssh $O $T -o PubkeyAuthentication=no -o PreferredAuthentications=password "$1"@127.0.0.1 &
	fi
	ssh_pid=$!
	nc -N -l 127.0.0.1 2098 < /tmp/hello >/dev/null &
	nc_pid=$!
	got=
	for i in $(seq 200); do
		if grep -q ':0833 00000000:0000 0A' /proc/net/tcp; then # it listens on port 2099
			got=$(nc -w 5 127.0.0.1 2099 </dev/null 2>/dev/null || true)
			break
		fi
		kill -0 $ssh_pid 2>/dev/null || break
		[ $i -lt 200 ] || bad "neither a tunnel nor a refusal after 20 s"
		sleep 0.1
	done
	kill $ssh_pid $nc_pid 2>/dev/null || true
	wait $ssh_pid $nc_pid 2>/dev/null || true
	[ "$got" = "tunnel works" ]
}
# Every way in, each of which must work (yes_) or be refused (no_).
shell_ways() { # yes_|no_ user text
	$1 "$3 by password" by_password $2 password
	[ $pam = no ] || $1 "$3 by keyboard-interactive" by_password $2 keyboard-interactive
	$1 "$3 by key" by_key $2
}
tunnel_ways() {
	$1 "$3 a tunnel by password" by_tunnel $2 password
	$1 "$3 a tunnel by key" by_tunnel $2 key
}
for pam in yes no; do
	: > /tmp/sshd.log
	sshd_with $pam
	shell_ways yes_ tester "UsePAM $pam: tester"
	tunnel_ways yes_ tester "UsePAM $pam: tester"
	# As it is installed, and with a shell, so that only the expiry stands in the way.
	tunnel_ways no_ $U "UsePAM $pam: $U refused,"
	usermod --shell /bin/bash $U
	shell_ways no_ $U "UsePAM $pam: $U with a shell refused,"
	if [ $pam = yes ]; then reason="Access denied for user $U by PAM account" ways=4; else reason="User $U not allowed because account is locked" ways=4; fi
	# keyboard-interactive: PAM says no inside its own questions, and sshd gives no reason.
	n=$(grep -c "$reason" /tmp/sshd.log || true)
	[ "$n" -ge $ways ] && ok "UsePAM $pam: sshd's reason is the account each time" || bad "UsePAM $pam: $n times '$reason': $(cat /tmp/sshd.log)"
	grep -q "Accepted .* for $U " /tmp/sshd.log && bad "UsePAM $pam: a login of $U was accepted" || ok "UsePAM $pam: no login of $U was accepted"
	# The same without the expiry.
	usermod --expiredate '' $U
	shell_ways yes_ $U "UsePAM $pam: $U with a shell, without the expiry,"
	usermod --shell /usr/sbin/nologin $U
	tunnel_ways yes_ $U "UsePAM $pam: $U without a shell, without the expiry,"
	usermod --expiredate 1970-01-02 $U
done
kill $SSHD

echo "== login and su"
# As the console's login prompt: a terminal, and the password typed.
cat > /tmp/login.exp <<'END'
set timeout 10
lassign $argv user password
spawn login $user
expect "assword:" { sleep 0.3; send "$password\r" } timeout { exit 3 }
expect "incorrect" { exit 4 } "expired" { exit 5 } eof { exit 6 } timeout { exit 7 } -re {[$#] $} { send "echo in-as-\$(id -un)\r" }
expect "in-as-$user" { exit 0 } timeout { exit 8 }
exit 9
END
# login closes its terminal once and opens it again. On a busy computer expect may take that for the end, before the
# question for the password: then once more.
by_login() {
	for i in 1 2 3 4 5; do
		rc_=0
		expect /tmp/login.exp "$1" "$P2" > /tmp/typed 2>&1 || rc_=$?
		grep -q assword: /tmp/typed && break
	done
	return $rc_
}
by_su() { echo "$P2" | setpriv --reuid=nobody --regid=nogroup --clear-groups timeout 10 su -s /bin/sh "$1" -c "echo in"; }
yes_ "login: tester" by_login tester
usermod --shell /bin/bash $U # so that only the expiry stands in the way
rc=0; by_login $U || rc=$?
[ $rc = 5 ] && ok "login: $U, with a shell: $(grep -a -i -m 1 expired /tmp/typed)" || bad "login: $U: $rc $(tail -n 2 /tmp/typed)"
yes_ "su: tester" by_su tester
no_ "su: $U, with a shell" by_su $U
grep -q expired /tmp/out && ok "su says that the account has expired" || bad "su gave another reason"
usermod --expiredate '' $U
yes_ "login: $U with a shell and without the expiry" by_login $U
usermod --shell /usr/sbin/nologin --expiredate 1970-01-02 $U
if su -s /bin/sh $U -c true >/dev/null 2>&1; then echo "note root's own su still works"; else echo "note root's own su is refused too"; fi
yes_ "root can still run a program as $U (setpriv, as systemd does)" setpriv --reuid=$U --regid=$U --clear-groups true

[ $fail = 0 ] && echo "ALL GOOD"
exit $fail
