#!/bin/bash
# Attacks on the move of SegAP's folders between root and segapduser (package/linux/root/files/usr/lib/segap/folders.sh): a
# program of segapduser's that goes on running, and what it leaves behind for root. Needs the package of packages.sh, and no download:
#
#   docker run --rm -v <repository>:/src debian:trixie bash /src/openwrt/test/linux/package/folders.sh
#
# FOLDERS names another script to try, for example an older one.
set -u
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
SRC=$(cd "$(dirname "$0")/../../.." && pwd)/package/linux/root/files/usr/lib/segap
F=${FOLDERS:-$SRC/folders.sh}
dpkg-deb -x "$(dirname "$0")/../../../segapd/dist/pi-test/segap_0.9.4-1_amd64.deb" /tmp/package || exit 1
export SEGAP_BIN=/tmp/package/usr/sbin/segapd # cleans the Tailscale logins
fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: '$2' instead of '$3'"; fi; } # text got wanted
yes_() { t=$1; shift; if "$@" > /tmp/out 2>&1; then ok "$t"; else bad "$t (exit $?): $(tail -n 4 /tmp/out | tr '\n' '|')"; fi; }

sh "$SRC/account.sh" segapduser
U=$(id -u segapduser)
export SEGAP_ROOT=/tmp/r
R=$SEGAP_ROOT
fresh() {
	pkill_
	rm -rf $R /tmp/victim
	mkdir -p $R/etc/segap-root $R/run/segap-root/usbport $R/var/lib/segap-root $R/etc/segap $R/var/lib/segap $R/run/segap /tmp/victim
	echo secret > /tmp/victim/shadow; chmod 600 /tmp/victim/shadow
}
as() { setpriv --reuid=segapduser --regid=segapduser --clear-groups --no-new-privs "$@"; }
theirs() { grep -lsE "^Uid:.*[[:space:]]$U([[:space:]]|\$)" /proc/[0-9]*/status | wc -l; }
# By root, one by one: some of them stop whoever runs as segapduser.
pkill_() {
	for _ in $(seq 50); do
		p=$(grep -lsE "^Uid:.*[[:space:]]$U([[:space:]]|\$)" /proc/[0-9]*/status | xargs -r grep -LsE '^State:[[:space:]]*[ZX]' | cut -d/ -f3)
		[ -n "$p" ] || return 0
		# shellcheck disable=SC2086 # several numbers
		kill -s KILL $p 2>/dev/null
		sleep 0.05
	done
}

# attacker: stays in folders of its own inside /var/lib/segap, makes more of them, and swaps a folder in each for a link to
# root's, over and over. Whoever goes there by a path, after having looked, ends in root's folder.
cat > /tmp/attacker.pl <<'END2'
use strict;
chdir "$ENV{SEGAP_ROOT}/var/lib/segap/d" or die;
open STDIN, "<", "/dev/null"; open STDOUT, ">", "/dev/null"; open STDERR, ">", "/dev/null";
my $n = 0;
while (1) {
	$n++;
	if ($n < 60 && mkdir "n$$-$n") {
		next if fork;
		chdir "n$$-$n" or chdir "n" . getppid() . "-$n" or exit;
		while (1) {
			if (mkdir "b") { open my $f, ">", "b/shadow"; close $f; }
			rename "b", "c"; symlink "/tmp/victim", "b"; select undef, undef, undef, 0.0005;
			unlink "b"; rename "c", "b"; select undef, undef, undef, 0.0005;
		}
	}
	select undef, undef, undef, 0.002;
}
END2

echo "== a program of segapduser's goes on while the folders change their owner"
fresh
yes_ "to segapduser" sh "$F" to-user
as mkdir $R/var/lib/segap/d
as sh -c "cd $R/var/lib/segap/d && for i in \$(seq 1500); do : > f\$i; done"
as setsid perl /tmp/attacker.pl &
sleep 1
is "it runs" "$([ "$(theirs)" -gt 5 ] && echo yes)" yes
rounds=0
for _ in $(seq 20); do
	rounds=$((rounds + 1))
	sh "$F" to-root > /tmp/to-root 2>&1 || break
	[ $rounds -gt 1 ] || { first=$(theirs); left=$(find $R/var/lib/segap ! -user root | head -n 3); }
	sh "$F" to-user > /tmp/to-user 2>&1 || break
	[ "$(stat -c %U /tmp/victim/shadow)" = root ] || break
done
is "a file of root's elsewhere stays root's" "$(stat -c %U /tmp/victim /tmp/victim/shadow | tr '\n' ' ')" "root root "
is "nothing of segapduser's runs after the move" "$first" 0
is "and nothing in the folders is still segapduser's" "$left" ""
echo "     rounds: $rounds $(head -c 300 /tmp/to-root /tmp/to-user | tr '\n' ' ')"

# The same with a program that can't be ended: the change of the owner must be safe by itself.
if grep -q '^alone()' "$F"; then
	sed 's/^alone() {$/alone() { return 0/' "$F" > /tmp/not-alone.sh
	fresh
	sh "$F" to-user
	as mkdir $R/var/lib/segap/d
	as sh -c "cd $R/var/lib/segap/d && for i in \$(seq 1500); do : > f\$i; done"
	as setsid perl /tmp/attacker.pl &
	sleep 1
	for _ in $(seq 8); do
		sh /tmp/not-alone.sh to-root > /dev/null 2>&1; sh /tmp/not-alone.sh to-user > /dev/null 2>&1
		[ "$(stat -c %U /tmp/victim/shadow)" = root ] || break
	done
	is "also when it can't be ended (it ran: $([ "$(theirs)" -gt 5 ] && echo yes))" "$(stat -c %U /tmp/victim /tmp/victim/shadow | tr '\n' ' ')" "root root "
fi

echo "== a program of segapduser's that stops whoever comes to end it"
cat > /tmp/stopper.pl <<'END2'
use strict;
open STDIN, "<", "/dev/null"; open STDOUT, ">", "/dev/null"; open STDERR, ">", "/dev/null";
fork; fork;
while (1) {
	my $p = fork // next;
	exit unless $p;
	waitpid $p, 0;
	for (1 .. 300) { kill "STOP", $_ for $p + 1 .. $p + 12; }
}
END2
fresh
sh "$F" to-user
as setsid perl /tmp/stopper.pl &
sleep 1
is "it runs" "$([ "$(theirs)" -gt 2 ] && echo yes)" yes
yes_ "the folders go back to root in spite of it" timeout -k 1 90 sh "$F" to-root
is "and it has ended" "$(theirs)" 0
pkill_

echo "== a second name, outside the folders, for what root uses later"
fresh
mkdir -p $R/var/lib/segap/tailscale /tmp/theirs; chown segapduser /tmp/theirs; rm -f /tmp/theirs/*
echo good > $R/var/lib/segap/tailscale/tailscaled; chmod 755 $R/var/lib/segap/tailscale/tailscaled
echo '{"test":1}' > $R/etc/segap/config.json
sh "$F" to-user
as sh -c "ln $R/var/lib/segap/tailscale/tailscaled /tmp/theirs/program; ln $R/etc/segap/config.json /tmp/theirs/settings; chmod 777 /tmp/theirs/program
	mkdir -p $R/run/segap/dhcp.leases/x"
yes_ "back to root" sh "$F" to-root
as sh -c 'echo evil > /tmp/theirs/program'
is "the program for root isn't the one that segapduser can write" "$(cat $R/var/lib/segap/tailscale/tailscaled)" good
is "the settings are still there, under this name only" "$(cat $R/etc/segap/config.json) $(stat -c %h $R/etc/segap/config.json)" '{"test":1} 1'
is "no folder in place of the leases" "$(ls $R/run/segap | tr '\n' ' ')" "usbport "

echo "== what segapduser leaves for an older SegAP, which runs as root"
fresh
mkdir -p $R/var/lib/segap/tailscale
printf '#!/bin/sh\n' > $R/var/lib/segap/tailscale/tailscaled; chmod 755 $R/var/lib/segap/tailscale/tailscaled
yes_ "from root to segapduser" sh "$F" to-user
yes_ "and back" sh "$F" to-root
yes_ "a program that root's SegAP had downloaded is still there" test -x $R/var/lib/segap/tailscale/tailscaled
yes_ "to segapduser" sh "$F" to-user
as sh -c "echo evil > $R/var/lib/segap/tailscale/tailscaled; printf 'evil' > $R/var/lib/segap/tailscale/tailscale; chmod 755 $R/var/lib/segap/tailscale/tailscale
	ln -s /tmp/victim/shadow $R/etc/segap/config.json.tmp; ln -s /tmp/victim $R/var/lib/segap/blobs; mkfifo $R/etc/segap/mgmt.json
	echo '{\"files\":[{\"path\":\"/etc/cron.d/x\"}]}' > $R/run/segap/state.json; echo lease > $R/run/segap/dhcp.leases
	mkdir $R/run/segap/usbport; echo evil > $R/run/segap/usbport/state.json; echo '{}' > $R/etc/segap/config.json"
yes_ "back to root" sh "$F" to-root
is "no program that segapduser wrote" "$(find $R/var/lib/segap -type f -perm /111)" ""
is "no link and no pipe" "$(find $R/etc/segap $R/var/lib/segap $R/run/segap ! -type f ! -type d)" ""
# The USB port's folder is root's own copy; "fresh" made a port that has no state yet.
is "no state that root would go by" "$(ls $R/run/segap | tr '\n' ' ')" "dhcp.leases usbport "
is "and root wrote what is there of the USB port" "$(ls $R/run/segap/usbport) $(stat -c %U $R/run/segap/usbport)" "copied root"
is "the settings are still there" "$(ls $R/etc/segap)" config.json
# The Tailscale of SegAP's own, which it downloaded as segapduser: known by its sum.
export SEGAP_SUMS=/tmp/ours
echo ours > /tmp/a; echo "$(sha256sum < /tmp/a | cut -d' ' -f1)  tailscale_1.2.3_arm64/tailscaled" > $SEGAP_SUMS
yes_ "to segapduser" sh "$F" to-user
as sh -c "cp /tmp/a $R/var/lib/segap/tailscale/tailscaled; echo evil > $R/var/lib/segap/tailscale/tailscale; chmod 755 $R/var/lib/segap/tailscale/*"
yes_ "back to root" sh "$F" to-root
is "the Tailscale of SegAP's own stays, and nothing beside it" "$(find $R/var/lib/segap -type f -perm /111 -printf '%f %u ')" "tailscaled root "
echo newer > $R/var/lib/segap/tailscale/tailscale; chmod 755 $R/var/lib/segap/tailscale/tailscale
yes_ "to segapduser once more" env PATH=".:$PATH" sh "$F" to-user
is "with all that is there" "$(find $R/etc/segap $R/var/lib/segap $R/run/segap ! -user segapduser)" ""

yes_ "to root, twice" sh -c "sh $F to-root && sh $F to-root"
is "what the older SegAP had downloaded meanwhile is still there" "$(cat $R/var/lib/segap/tailscale/tailscale)" newer

echo "== a Tailscale login, by which root would let others in"
# login <setting>: one in Tailscale's form, as 17-tailscale.sh shows it to the real one.
login() {
	printf '{"_machinekey":"%s","_current-profile":"%s","profile-1ab0":"%s","_serve/1ab0":"e30="}' "$(printf 'privkey:%064d' 7 | base64 -w0)" \
		"$(printf profile-1ab0 | base64 -w0)" "$(printf '{"Hostname":"lab","Config":{"NodeID":"n1"},"%s":true}' "$1" | base64 -w0)"
}
L=$R/var/lib/segap/ts/g1
settings() { sed -n 's/.*"profile-1ab0": *"\([^"]*\)".*/\1/p' $L/tailscaled.state | base64 -d; }
fresh
yes_ "to segapduser" sh "$F" to-user
as mkdir -p $L/ssh
login RunSSH > /tmp/login
as sh -c "cat /tmp/login > $L/tailscaled.state; echo 3 > $L/slot; echo x > $L/ssh/key"
is "(it is there)" "$(settings | grep -c RunSSH)" 1
yes_ "back to root" sh "$F" to-root
is "it is the same machine, and nothing else" "$(settings) $(grep -c _machinekey $L/tailscaled.state) $(grep -c _serve $L/tailscaled.state)" \
	'{"Config":{"NodeID":"n1"},"CorpDNS":false,"Hostname":"lab","NetfilterMode":0,"RouteAll":false} 1 0'
is "the folder has the login and its slot" "$(ls $L | tr '\n' ' ') $(stat -c '%a %U' $L/tailscaled.state)" "slot tailscaled.state  600 root"
yes_ "to segapduser" sh "$F" to-user
as sh -c "cat /tmp/login > $L/tailscaled.state"
yes_ "back to root, and nobody can look at it" env SEGAP_BIN=/bin/false sh "$F" to-root
is "then no login stays" "$(ls $R/var/lib/segap)" ""

echo "== the web page's logins"
fresh
yes_ "to segapduser" sh "$F" to-user
as sh -c "echo mine > $R/run/segap/webui-sessions.json"
yes_ "back to root" sh "$F" to-root
yes_ "once more" sh "$F" to-root
is "the SegAP that runs as root doesn't get them" "$(ls $R/run/segap) $(stat -c '%a %U' $R/run/segap-root/sessions)" "usbport 600 root"
yes_ "to segapduser" sh "$F" to-user
is "after an upgrade they are there again" "$(stat -c %U $R/run/segap/webui-sessions.json) $(cat $R/run/segap/webui-sessions.json) $(ls $R/run/segap-root)" "segapduser mine usbport"
yes_ "back to root" sh "$F" to-root
echo newer > $R/run/segap/webui-sessions.json
yes_ "to segapduser" sh "$F" to-user
is "an older SegAP's are newer" "$(cat $R/run/segap/webui-sessions.json) $(ls $R/run/segap-root)" "newer usbport"

echo "== broken off in the middle"
fresh
yes_ "to segapduser" sh "$F" to-user
echo '{"role":"lan"}' > $R/etc/segap-root/usbport.json
as sh -c "echo '{\"role\":\"wan\"}' > $R/etc/segap/usbport.json; echo evil > $R/run/segap/networkd.conf; mkdir -p $R/run/segap/usbport; echo evil > $R/run/segap/usbport/state.json"
# As if the power went in the moment after the first folder was closed.
mkdir -p /tmp/bin; printf '#!/bin/sh\nexit 1\n' > /tmp/bin/find; chmod 755 /tmp/bin/find
PATH=/tmp/bin:$PATH sh "$F" to-root > /dev/null 2>&1
chown root:root $R/etc/segap $R/run/segap
yes_ "to segapduser again" sh "$F" to-user
is "the USB port has root's settings, not segapduser's" "$(cat $R/etc/segap-root/usbport.json)" '{"role":"lan"}'
is "and nothing else of segapduser's came into root's folders" "$(grep -rl evil $R/run/segap-root $R/etc/segap-root)" ""

echo "== a folder for hostapd"
fresh
mkdir -p /tmp/victim/hostapd
yes_ "to segapduser" sh "$F" to-user
is "it is there" "$(stat -c '%a %U' $R/run/segap/hostapd)" "700 segapduser"

echo "== a file with two names"
fresh
ln /tmp/victim/shadow $R/etc/segap/second
yes_ "to segapduser" sh "$F" to-user
is "stays root's" "$(stat -c %U /tmp/victim/shadow)" root

echo "== the upgrade looks at the settings with the eyes of their owner"
fresh
ln -s /tmp/victim/shadow $R/etc/segap/config.json
sed -n '/^as_owner()/,/^}/p' "$(dirname "$0")/../../../segapd/internal/linux/debup/run.sh" > /tmp/as_owner.sh
echo 'ETC=$SEGAP_ROOT/etc/segap; as_owner "$@"' >> /tmp/as_owner.sh
yes_ "root's folder: as root" sh /tmp/as_owner.sh sha256sum $R/etc/segap/config.json
yes_ "to segapduser" sh "$F" to-user
if sh /tmp/as_owner.sh sha256sum $R/etc/segap/config.json > /dev/null 2>&1; then bad "a link in segapduser's folder is followed by root"; else ok "a link in segapduser's folder leads to nothing that is closed to it"; fi
pkill_
[ $fail = 0 ] && echo "ALL GOOD"
exit $fail
