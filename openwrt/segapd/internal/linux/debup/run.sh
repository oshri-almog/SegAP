#!/bin/sh
# Installs a new version of SegAP's Debian package, and the old version's package again if the new one doesn't work.
# segapd puts this file and the plan in place and starts it as segap-upgrade.service: stopping segapd doesn't end it.
#
# It can be killed at any point, also by a power cut. The unit then starts it again (after a power cut: at the next boot)
# and it goes on by what <work>/phase says:
#
#   (none)      nothing was changed yet: it begins
#   installing  dpkg may have been in the middle: the old version comes back
#   checking    the new version is installed: it is checked again
#   returning   the old version was being put back: once more
#   done        only the tidying up is left
#
# The plan (written by debup.go, which checked every value): from, to, new and kept (the two packages), newsum and keptsum
# (their SHA-256), active (1: the service ran). Progress: <work>/log. The outcome: <work>/result.json, in the format of the
# routers' upgrade. <work>/pid names this process while it runs; segapd puts its own mark there before.
set -u
W=${SEGAP_WORK:-/var/lib/segap-root/upgrade}
ETC=${SEGAP_ETC:-/etc/segap}
BIN=${SEGAP_BIN:-/usr/sbin/segapd}
PROC=${SEGAP_PROC:-/proc}
WAIT=${SEGAP_WAIT:-60}     # seconds the new version has to work
STEADY=${SEGAP_STEADY:-10} # seconds the same segapd must answer
PAUSE=${SEGAP_PAUSE:-10}   # seconds between two tries to put the old one back
LOCK=${SEGAP_LOCK:-300}    # seconds to wait for another apt or dpkg
# A reboot waits for what runs (TimeoutStopSec=). Not '': the children would inherit that.
trap : TERM HUP INT

log() {
	echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$W/log"
	echo "$*"
}
# put <name> <text>: replaces a file of <work> so that a power cut leaves the old or the new one.
put() {
	printf '%s\n' "$2" > "$W/$1.tmp" && sync "$W/$1.tmp" && mv "$W/$1.tmp" "$W/$1" && sync "$W"
}
get() { sed -n "s/^$1=//p" "$W/plan" | head -n 1; }
# as_owner <command...>: as the user whose folder $ETC is, for ten seconds at most. It may be segapduser's, who could have a link
# or a pipe there: root reads nothing through that.
as_owner() {
	set -- "$(stat -c %u "$ETC")" "$(stat -c %g "$ETC")" "$@"
	if [ "$1" = 0 ]; then
		shift 2
		timeout 10 "$@"
	else
		u=$1 g=$2
		shift 2
		timeout 10 setpriv --reuid="$u" --regid="$g" --clear-groups "$@"
	fi
}
sum() { sha256sum "$1" 2>/dev/null | cut -d' ' -f1; }
# mark, since: the log's size now, and what was added after it.
mark() { MARK=$(wc -c < "$W/log"); }
since() { tail -c "+$((MARK + 1))" "$W/log"; }
# apt_install <options>: it brings what the new version needs besides, but never removes a package of the user's.
apt_install() {
	mark
	apt-get install -y --no-install-recommends --no-remove -o "DPkg::Lock::Timeout=$LOCK" -o APT::Sandbox::User=root \
		-o Dpkg::Options::=--force-confold "$@" "$NEW" < /dev/null >> "$W/log" 2>&1
}
# unwanted: the package's removal took the plan away. Then nothing may come back.
unwanted() { [ ! -f "$W/plan" ]; }
# up: seconds since boot. The clock can jump: a Raspberry Pi has none of its own.
up() { cut -d. -f1 /proc/uptime; }

# installed: the version that is installed completely, "" if none is.
installed() { dpkg-query -W -f '${db:Status-Abbrev}${Version}' segap 2>/dev/null | sed -n 's/^ii *//p'; }
# whole: the installed package's files are all there and unchanged.
whole() { [ -z "$(dpkg --verify segap 2>&1)" ]; }
state() { systemctl show -P ActiveState segap.service 2>/dev/null; }

# answers <pid>: segapd runs from the installed program and its local API answers.
answers() {
	[ "$(state)" = active ] || return 1
	[ "$(readlink "$PROC/$1/exe" 2>/dev/null)" = "$BIN" ] || return 1 # "... (deleted)": still the old program
	timeout -k 2 10 "$BIN" ctl ping >/dev/null 2>&1
}

# works <version>: it is installed, and its segapd begins to answer within $WAIT seconds and does so for $STEADY seconds
# without a restart. Else $why says what is wrong.
works() {
	why=
	[ "$(installed)" = "$1" ] || { why="it isn't installed completely"; return 1; }
	says=$(timeout -k 2 10 "$BIN" version 2>/dev/null)
	[ "$says" = "$1" ] || { why="its program says it is version ${says:-(nothing)}"; return 1; }
	[ "$ACTIVE" = 1 ] || return 0
	begin=$(up) last='' since=0
	while ! unwanted; do
		now=$(up)
		pid=$(systemctl show -P MainPID segap.service 2>/dev/null)
		if answers "$pid"; then
			[ "$pid" = "$last" ] || { last=$pid since=$now; }
			[ $((now - since)) -lt "$STEADY" ] || return 0
		else
			last=
		fi
		# One that began just before the end may go on.
		[ $((now - begin)) -lt "$WAIT" ] || [ -n "$last" ] || break
		[ $((now - begin)) -lt $((WAIT + STEADY)) ] || break
		sleep 1
	done
	why="its service didn't work within $WAIT seconds (it is $(state))"
	return 1
}

# tidy: what an ended upgrade leaves behind. The package of the version that is installed now stays, for the next time.
# The plan goes last: without it nothing goes on.
tidy() {
	if [ -f "$NEW" ] && [ "$(installed)" = "$TO" ] && grep -q '"ok":true' "$W/result.json"; then
		cache=${KEPT%/*}
		if cp "$NEW" "$cache/new.tmp" && sync "$cache/new.tmp" && mv "$cache/new.tmp" "$cache/${NEW##*/}" && sync "$cache"; then
			for f in "$cache"/segap_*.deb; do
				[ "$f" = "$cache/${NEW##*/}" ] || rm -f "$f"
			done
		else
			log "can't keep the package of SegAP $TO: it will be downloaded for the next upgrade"
			rm -f "$cache/new.tmp"
		fi
	fi
	rm -rf "${W:?}/dl"
	rm -f "${W:?}/etc.sum" "${W:?}/pid" "${W:?}/plan"
	sync "$W"
	rm -f "${W:?}/phase"
	exit 0
}

# finish <ok> <rolledBack> <message>
finish() {
	running=false same=true was=false
	[ "$(state)" = active ] && running=true
	[ "$ACTIVE" = 1 ] && was=true
	[ ! -s "$W/etc.sum" ] || as_owner sha256sum --status -c - < "$W/etc.sum" 2>/dev/null || same=false
	log "$3"
	msg=$(printf '%s' "$3" | tr -d '\000-\037' | sed 's/["\\]/\\&/g')
	put result.json "$(printf '{"ok":%s,"from":"%s","to":"%s","installed":"%s","rolledBack":%s,"wasRunning":%s,"running":%s,"restartedTailscale":null,"etcKept":%s,"kept":"%s","log":"%s","message":"%s"}' \
		"$1" "$FROM" "$TO" "$(installed)" "$2" "$was" "$running" "$same" "$KEPT" "$W/log" "$msg")"
	put phase "done"
	tidy
}

# back <why>: the old version again.
back() {
	trap : TERM
	! unwanted || exit 0
	put phase returning
	log "SegAP $TO: $1. Going back to SegAP $FROM"
	rm -rf "${W:?}/dl" # not needed any more, and the card may be full
	try=0 begin=$(up)
	until [ "$(installed)" = "$FROM" ] && whole; do
		! unwanted || exit 0
		# More than one try: the card may have been full.
		[ $try -lt 5 ] || finish false false "SegAP $TO doesn't work ($1), and SegAP $FROM could not be put back. Do it by hand: sudo apt install --reinstall --allow-downgrades $KEPT"
		if [ $try -gt 0 ]; then
			sleep "$PAUSE"
			dpkg --configure -a --force-confold < /dev/null >> "$W/log" 2>&1
		fi
		try=$((try + 1))
		mark
		dpkg --install --force-confold "$KEPT" < /dev/null >> "$W/log" 2>&1
		# Another program installs something, which can take long on a small device: that doesn't count as a try.
		if since | grep -q 'lock was locked by ' && [ $(($(up) - begin)) -lt $((LOCK * 6)) ]; then
			try=1
		fi
	done
	# A package that the new version brought along may be half installed: every later "apt install" would stop at that.
	dpkg --configure -a --force-confold < /dev/null >> "$W/log" 2>&1
	if [ "$ACTIVE" = 1 ]; then
		# The package's script leaves a service off that it found off, and the new version's may have given up.
		systemctl reset-failed segap.service >/dev/null 2>&1
		systemctl start segap.service >> "$W/log" 2>&1
	fi
	if works "$FROM"; then
		finish false true "SegAP $TO was not kept ($1): SegAP $FROM is back"
	fi
	finish false true "SegAP $TO was not kept ($1): SegAP $FROM is installed again, but $why"
}

check() {
	# Nothing is changed while it waits: a restart of the device needn't, and the check begins again after it.
	trap 'exit 0' TERM
	works "$TO" || back "$why"
	trap : TERM
	finish true false "SegAP $FROM -> $TO: done"
}

echo $$ > "$W/pid"
if [ ! -f "$W/plan" ]; then
	rm -f "${W:?}/pid"
	exit 0
fi
FROM=$(get from) TO=$(get to) NEW=$(get new) KEPT=$(get kept) ACTIVE=$(get active)
if [ -z "$FROM" ] || [ -z "$TO" ] || [ -z "$NEW" ] || [ -z "$KEPT" ] || [ -z "$ACTIVE" ]; then
	finish false false "The upgrade's plan is damaged: nothing was changed. Try again"
fi

case "$(cat "$W/phase" 2>/dev/null)" in
installing | returning) back "the upgrade was interrupted" ;;
checking) check ;;
"done") tidy ;;
esac

log "SegAP $FROM -> $TO"
# Both packages once more: a power cut may have damaged them since they were checked.
[ "$(sum "$NEW")" = "$(get newsum)" ] || finish false false "The package of SegAP $TO is damaged: nothing was changed. Try again"
[ "$(sum "$KEPT")" = "$(get keptsum)" ] || finish false false "The package of SegAP $FROM is damaged: nothing was changed. Try again"
for f in config.json mgmt.json platform.json; do
	[ ! -f "$ETC/$f" ] || as_owner sha256sum "$ETC/$f"
done > "$W/etc.sum"
# SegAP still runs here, and maybe the way to Debian's servers goes through it. Old package lists name files that are gone.
if ! apt_install --download-only; then
	log "Once more, with new package lists"
	apt-get update < /dev/null >> "$W/log" 2>&1
fi
put phase installing || finish false false "Can't write in $W (is the card full?): nothing was changed"
if ! apt_install; then
	back "it could not be installed ($(since | grep -E '^(E|dpkg): ' | head -n 1))"
fi
put phase checking
check
