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
by_password() { sshpass -p "$P2" ssh $O -o PubkeyAuthentication=no -o PreferredAuthentications="$2" "$1"@127.0.0.1 true; }
by_key() { ssh $O -o BatchMode=yes -i /tmp/key "$1"@127.0.0.1 true; }
# A tunnel asks for no shell: it would also work for an account whose shell is nologin.
by_tunnel() {
	ssh $O -o BatchMode=yes -o ExitOnForwardFailure=yes -i /tmp/key -N -L 127.0.0.1:2099:127.0.0.1:2098 "$1"@127.0.0.1 &
	ssh_pid=$!
	nc -N -l 127.0.0.1 2098 < /tmp/hello >/dev/null &
	nc_pid=$!
	sleep 1.5
	got=$(nc -w 2 127.0.0.1 2099 </dev/null 2>/dev/null || true)
	kill $ssh_pid $nc_pid 2>/dev/null || true
	wait $ssh_pid $nc_pid 2>/dev/null || true
	[ "$got" = "tunnel works" ]
}
for pam in yes no; do
	sshd_with $pam
	yes_ "UsePAM $pam: tester gets in by password" by_password tester password
	yes_ "UsePAM $pam: tester gets in by key" by_key tester
	yes_ "UsePAM $pam: tester gets a tunnel" by_tunnel tester
	no_ "UsePAM $pam: $U by password" by_password $U password
	[ $pam = no ] || {
		yes_ "UsePAM $pam: tester by keyboard-interactive" by_password tester keyboard-interactive
		no_ "UsePAM $pam: $U by keyboard-interactive" by_password $U keyboard-interactive
	}
	no_ "UsePAM $pam: $U by key" by_key $U
	no_ "UsePAM $pam: $U by tunnel" by_tunnel $U
	# What nologin alone would leave open.
	usermod --expiredate '' $U
	yes_ "UsePAM $pam: without the expiry the tunnel is open" by_tunnel $U
	usermod --expiredate 1970-01-02 $U
done
kill $SSHD
grep -iE 'expired|not allowed because account' /tmp/sshd.log | sed 's/^/     /' | sort | uniq -c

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
by_login() { expect /tmp/login.exp "$1" "$P2" > /tmp/typed 2>&1; }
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
