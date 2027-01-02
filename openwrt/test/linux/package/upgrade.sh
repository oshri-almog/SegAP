#!/bin/bash
# The upgrade: with the real segapd, a stand-in for GitHub and Debian's own apt and dpkg. Good and bad new versions, then
# the upgrade killed and the "power" cut at every step: each time one of the two versions must be installed and work.
# systemctl is a stand-in (lib.sh). What a real power cut does to files that are not yet on the disk isn't shown here.
#   upgrade.sh             all of it: about an hour
#   upgrade.sh quick       without the cuts
#   upgrade.sh disturbed   only with other things going on: a locked dpkg, a removal, a restart, ...
#   upgrade.sh <part...>   the cuts: "power" (the good version, at every step), "kill" and "bad" (some steps), "any" (any time)
set -u
. "$(dirname "$0")/lib.sh"
tools python3 openssl procps hello
W=/var/lib/segap-root/upgrade
CACHE=/var/cache/segap-root
C=0.9.5-1
export SEGAP_WAIT=5 SEGAP_STEADY=1 SEGAP_PAUSE=1 SEGAP_LOCK=20
github
fake_systemd
mkdir -p /tmp/debs

script='#!/bin/sh
case "$1" in version) echo 0.9.5-1 ;; ctl) echo "{\"ok\":true}" ;; unit-stop | unit-teardown) ;; '

result() { python3 -c "import json; r = json.load(open('$W/result.json')); print(($1))" 2>&1 | tail -n 1; }
ended() { # waits for the end of an upgrade
	for _ in $(seq 120); do
		sleep 0.5
		segapd ctl upgrade_status > /tmp/status 2>/dev/null || continue
		grep -q '"running":false' /tmp/status && return 0
	done
	return 1
}
# upgrade <version>: as the web page does it.
upgrade() { segapd ctl upgrade_release "{\"version\":\"$1\"}" > /tmp/out 2>&1 && ended; }
# good <text> <version>: that version is installed completely and works, and nothing is left of the upgrade.
good() {
	p=
	[ "$(dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap)" = "ii $2" ] || p="$p; dpkg: $(dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap)"
	[ -z "$(dpkg --verify segap)" ] || p="$p; files differ"
	[ "$(segapd version)" = "$2" ] || p="$p; the program is $(segapd version)"
	[ "$(segapd ctl ping)" = '{"ok":true}' ] || p="$p; it doesn't answer"
	[ "$(readlink "/proc/$(systemctl show -P MainPID segap.service)/exe")" = /usr/sbin/segapd ] || p="$p; another program runs"
	[ "$(ls $CACHE)" = "segap_$2_amd64.deb" ] || p="$p; kept: $(ls $CACHE | tr '\n' ' ')"
	# "phase" alone may stay after a cut: without a plan it counts for nothing, and the next upgrade deletes it first.
	[ -z "$(cd $W && ls -d plan pid dl ./*.tmp etc.sum 2>/dev/null)" ] || p="$p; left: $(ls $W | tr '\n' ' ')"
	[ "$(result 'r["installed"]')" = "$2" ] || p="$p; result: $(cat $W/result.json)"
	[ "$(cat /etc/segap/config.json)" = '{"test":1}' ] || p="$p; the settings changed"
	if [ -z "$p" ]; then ok "$1"; else bad "$1$p"; tail -n 15 $W/log; fi
}

case "${1:-quick}" in quick) first=1 ;; *) first= ;; esac
part() { [ -z "$parts" ] || case " $parts " in *" $1 "*) ;; *) return 1 ;; esac; }
parts=$*

yes_ "version $A" dpkg -i "$(deb $A)"
echo '{"test":1}' > /etc/segap/config.json
cp "$(deb $A)" $CACHE/
release $A "$(deb $A)"
release $B "$(deb $B)"

if [ -n "$first" ]; then # not indented: it is all of the first half
echo "== a good one"
no_ "an older version" segapd ctl upgrade_release '{"version":"0.9.2-1"}'
says "  it says why" older
no_ "another address" segapd ctl upgrade_release "{\"version\":\"$B\",\"base\":\"https://github.com/other/release\"}"
no_ "an .ipk" segapd ctl upgrade '{"ipk":"/tmp/x.ipk"}'
yes_ "the upgrade ends" upgrade $B
good "$A -> $B" $B
is "the result" "$(result 'r["ok"], r["from"], r["to"], r["rolledBack"], r["wasRunning"], r["running"], r["etcKept"]')" "(True, '$A', '$B', False, True, True, True)"
if grep -q '"result":{"ok":true' /tmp/status; then ok "the page can read it"; else bad "status: $(cat /tmp/status)"; fi
stat -c '     %a %U %n' $W $W/* $CACHE $CACHE/*
no_ "segapduser can't read them" setpriv --reuid=segapduser --regid=segapduser --clear-groups cat $W/log

echo "== without the running version's package"
bad_version() { # <text> <shell commands in the unpacked package>
	variant "$(deb $B)" $C /tmp/debs/c.deb "$2"
	release $C /tmp/debs/c.deb
	upgrade $C || bad "$1: it doesn't end: $(cat /tmp/out)"
	good "$1" $B
	is "  its result" "$(result 'r["ok"], r["rolledBack"]')" "(False, True)"
	echo "     $(result 'r["message"]')"
}
rm "${CACHE:?}"/*
mv $HUBDIR/linux-v$B /tmp/gone
variant "$(deb $B)" $C /tmp/debs/c.deb :
release $C /tmp/debs/c.deb
segapd ctl upgrade_release "{\"version\":\"$C\"}" > /dev/null; sleep 2
segapd ctl upgrade_status > /tmp/out
says "none in the releases either: no upgrade, and it says why" "needed for the way back"
is "nothing has begun" "$(segapd version) $(ls $W/plan 2>/dev/null)" "$B "
mv /tmp/gone $HUBDIR/linux-v$B

echo "== bad ones"
bad_version "its program ends at once" 'printf "%s run) exit 1 ;; esac\n" "$script" > usr/sbin/segapd'
is "the missing package was fetched for the way back" "$(ls $CACHE)" "segap_${B}_amd64.deb"
bad_version "its program ends after a second" 'printf "%s run) sleep 1; exit 1 ;; esac\n" "$script" > usr/sbin/segapd'
bad_version "another program answers" 'printf "%s run) exec sleep 1000 ;; esac\n" "$script" > usr/sbin/segapd'
bad_version "its program can't run at all" 'echo x > usr/sbin/segapd'
bad_version "its program has another version" ':'
bad_version "its preinst fails" 'printf "#!/bin/sh\nexit 1\n" > DEBIAN/preinst; chmod 755 DEBIAN/preinst'
bad_version "its postinst fails" 'printf "#!/bin/sh\nexit 1\n" > DEBIAN/postinst'
bad_version "all its scripts fail" 'for f in postinst prerm postrm; do printf "#!/bin/sh\nexit 1\n" > DEBIAN/$f; done'
bad_version "it needs a package that doesn't exist" 'sed -i "s/^Depends: /Depends: no-such-package, /" DEBIAN/control'
bad_version "a file of it belongs to another package" 'mkdir -p usr/bin; echo x > usr/bin/dpkg'
bad_version "it has no unit any more" 'rm usr/lib/systemd/system/segap.service'
systemctl stop segap.service
segapd ctl upgrade_release "{\"version\":\"$C\"}" > /tmp/out 2>&1
yes_ "with the service off" ended
is "  it stays off" "$(segap_state) $(result 'r["wasRunning"], r["running"]')" "inactive (False, False)"
systemctl start segap.service
fi
# Packages without compression: quicker.
for v in $A $B; do variant "$(deb $v)" $v "/tmp/debs/$v.deb" :; done
variant "$(deb $B)" $C /tmp/debs/bad.deb 'printf "%s run) exit 1 ;; esac\n" "$script" > usr/sbin/segapd'

# calm: no cut comes any more, not even by a late program of the run before, and the last one is over (it was started by what it ends).
calm() {
	echo 999999 > /tmp/cut.at
	while pgrep -f '^/bin/sh /tmp/die' > /dev/null; do sleep 0.05; done
}
prepare() { # <from> <to> <to's file>
	calm
	if [ "$(dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap)" != "ii $1" ]; then dpkg -i "/tmp/debs/$1.deb" > /dev/null 2>&1; fi
	find /var/cache/segap-root /var/lib/segap-root/upgrade -type f -delete
	cp "/tmp/debs/$1.deb" "$CACHE/segap_$1_amd64.deb"
	mkdir -p $W/dl
	cp "$3" "$W/dl/segap_$2_amd64.deb"
	cp "$ROOT/segapd/internal/linux/debup/run.sh" $W/run.sh
	systemctl start segap-root.service segap.service
	new=$W/dl/segap_$2_amd64.deb kept=$CACHE/segap_$1_amd64.deb
	printf 'from=%s\nto=%s\nnew=%s\nkept=%s\nnewsum=%s\nkeptsum=%s\nactive=1\n' "$1" "$2" "$new" "$kept" \
		"$(sha256sum < "$new" | cut -d' ' -f1)" "$(sha256sum < "$kept" | cut -d' ' -f1)" > $W/plan
}

if [ -n "$first" ] || part disturbed; then # what else can happen on the device meanwhile
echo "== disturbed"
begin() { # <to> <file>: run.sh in the background, up to the check of the new version
	prepare $A "$1" "$2"
	touch $W/log
	setsid -w sh $W/run.sh > /tmp/run.log 2>&1 < /dev/null &
	job=$!
	for _ in $(seq 500); do [ "$(cat $W/phase 2>/dev/null)" != checking ] || return 0; sleep 0.2; done
	bad "it doesn't get to the check"
}
gone() { ! [ -e "/proc/$1" ]; }
within() { s=$1; shift; for _ in $(seq "$s"); do "$@" && return 0; sleep 1; done; return 1; }

begin $C /tmp/debs/bad.deb
python3 - <<'END' &
import fcntl, time
f = [open("/var/lib/dpkg/" + n, "w") for n in ("lock-frontend", "lock")]
for x in f: fcntl.lockf(x, fcntl.LOCK_EX)
time.sleep(25)
END
lock=$!
wait $job $lock
good "another program holds dpkg's lock on the way back" $A

export SEGAP_STEADY=8
begin $B /tmp/debs/$B.deb
yes_ "SegAP is removed while the new version is checked" dpkg -r segap
wait $job
is "  it stays removed" "$(dpkg-query -W -f '${db:Status-Status}' segap) $(pgrep -a segapd)" "config-files "

export SEGAP_STEADY=30
begin $B /tmp/debs/$B.deb
p=$(cat $W/pid); kill "$p"
yes_ "a restart of the device needn't wait for the check" within 14 gone "$p"
is "  which goes on afterwards" "$(cat $W/phase) $(ls $W/plan)" "checking $W/plan"
kill -9 "$p" 2>/dev/null
export SEGAP_STEADY=1
sh $W/run.sh > /dev/null 2>&1
good "  and keeps the good version" $B

prepare $A $B /tmp/debs/$B.deb
: > $W/plan # its text was not on the card yet when the power went
echo 1 > $W/pid
sh $W/run.sh > /dev/null 2>&1
rm -rf "${W:?}/dl"
good "an empty plan changes nothing" $A
is "  and says so" "$(result '"damaged" in r["message"]')" True

echo '{}' > /etc/segap/platform.json
variant "$(deb $B)" $B /tmp/debs/pipe.deb 'sed -i "2i rm -f /etc/segap/platform.json; mkfifo /etc/segap/platform.json" DEBIAN/postinst'
prepare $A $B /tmp/debs/pipe.deb
yes_ "a pipe in the place of a settings file stops nothing" timeout -k 1 60 sh $W/run.sh
rm -f /etc/segap/platform.json
good "  it ends" $B

variant "$(deb $B)" $B /tmp/debs/conflict.deb 'sed -i "s/^Depends: /Conflicts: hello\nDepends: /" DEBIAN/control'
prepare $A $B /tmp/debs/conflict.deb
sh $W/run.sh > /dev/null 2>&1
good "a version that would remove a package of the user's" $A
is "  which stays" "$(dpkg-query -W -f '${db:Status-Status}' hello)" installed

(cd /tmp && apt-get -qq download bc && mv bc_*.deb /tmp/bc.deb) > /dev/null 2>&1
prepare $A $B /tmp/debs/$B.deb
echo installing > $W/phase
dpkg --unpack /tmp/bc.deb > /dev/null # a new dependency, cut in the middle
sh $W/run.sh > /dev/null 2>&1
good "cut while a new dependency was put in" $A
is "  no package is left half installed: apt works" "$(dpkg --audit)" ""
dpkg -P bc > /dev/null 2>&1

variant "$(deb $B)" $B /tmp/debs/needs.deb 'sed -i "s/^Depends: /Depends: bc, /" DEBIAN/control'
prepare $A $B /tmp/debs/needs.deb
find /var/lib/apt/lists -type f -delete
sh $W/run.sh > /dev/null 2>&1
good "a new dependency, and the package lists are out of date" $B
fi
[ "$parts" != quick ] || end
part power || part kill || part bad || part any || end

echo "== cut at every step"

# These programs, when the upgrade or a script of the package calls them, count, and at the given number everything dies.
mkdir -p /tmp/cut
for c in apt-get dpkg dpkg-query sync mv cp rm systemctl sha256sum timeout date install getent usermod deb-systemd-helper; do
	cat > /tmp/cut/$c <<END
#!/bin/sh
n=\$((\$(cat /tmp/cut.n) + 1)); echo \$n > /tmp/cut.n
if [ "\$n" = "\$(cat /tmp/cut.at)" ]; then echo "$c \$*" > /tmp/cut.what; /tmp/die; exit 1; fi
exec $(command -v $c) "\$@"
END
done
cat > /tmp/die <<'END'
#!/bin/sh
echo dead > /tmp/cut.done
# Until nothing is left: a program that is started while pkill looks around would go on by itself, as after no power cut.
for n in 1 2 3 4 5 6 7 8 9; do
	pkill -9 -f 'upgrade/[r]un.sh|^apt-get |^/usr/bin/dpkg |^dpkg |info/segap\.(prerm|postinst|postrm)|/dpkg/tmp.ci/|/tmp/cut/' || break
	[ $n = 1 ] || echo "round $n" >> /tmp/die.rounds
	sleep 0.05
done
END
chmod 755 /tmp/cut/* /tmp/die
echo 'DPkg::Path "/tmp/cut:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin";' > /etc/apt/apt.conf.d/99segap-test

run() { PATH=/tmp/cut:$PATH setsid -w sh $W/run.sh > /tmp/run.log 2>&1 < /dev/null; }
# power: what is left after a power cut and the next start: /run is empty, and the enabled units start.
power() {
	pkill -9 segapd
	rm -rf /run/segap /run/segap-root /run/segapd.sock
	find /run/fake -name '*.pid' -delete
	mkdir -p /run/segap/hostapd /run/segap-root
	! getent passwd segapduser > /dev/null || chown -R segapduser: /run/segap # as tmpfiles.d has it
	(cd /etc/systemd/system/multi-user.target.wants && ls) | grep segap | grep -v upgrade | xargs systemctl start 2>/dev/null
}
# after <text> <from> <to>: the unit goes on until it ends; then one of the two works.
after() {
	echo 999999 > /tmp/cut.at
	for _ in 1 2 3; do [ ! -e $W/plan ] || run; done
	now=$(dpkg-query -W -f '${Version}' segap)
	case "$now" in "$2") back=$((back + 1)) ;; "$3") forth=$((forth + 1)) ;; *) bad "$1: $now" ;; esac
	good "$1: $now" "$now"
}
# every <text> <from> <to> <to's file> <kill|power> <step>
every() {
	back=0 forth=0 at=1
	while :; do
		prepare "$2" "$3" "$4"
		echo 0 > /tmp/cut.n; echo $at > /tmp/cut.at; rm -f /tmp/cut.done
		run
		[ -e /tmp/cut.done ] || break
		calm
		sleep 0.1
		[ "$5" = kill ] || power
		after "$1, $5 at $at ($(cut -c1-70 /tmp/cut.what))" "$2" "$3"
		at=$((at + $6))
	done
	echo "     $1, $5: $((back + forth)) cuts; $back times $2, $forth times $3"
	[ $((back + forth)) -gt 5 ] || bad "$1: hardly any cut"
}
part power && every "good version" $A $B /tmp/debs/$B.deb power 1
part kill && every "good version" $A $B /tmp/debs/$B.deb kill 4
part bad && every "bad version" $A $C /tmp/debs/bad.deb power 3
part any || end

echo "== the power cut at any time"
back=0 forth=0
for i in $(seq 24); do
	if [ $((i % 2)) = 0 ]; then to=$B file=/tmp/debs/$B.deb; else to=$C file=/tmp/debs/bad.deb; fi
	prepare $A $to $file
	echo 0 > /tmp/cut.n; echo 999999 > /tmp/cut.at
	run &
	job=$! # not a plain "wait": the stand-in for GitHub never ends
	ms=$((RANDOM % 4000))
	sleep "$(printf '%d.%03d' $((ms / 1000)) $((ms % 1000)))"
	/tmp/die
	wait $job
	power
	after "after $ms ms" $A $to
done
echo "     $back times $A, $forth times the new one; programs that one round of pkill left: $(grep -c . /tmp/die.rounds 2>/dev/null)"
end
