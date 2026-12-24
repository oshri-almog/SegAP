#!/bin/sh
# The upgrade of SegAP's full edition from storage (segap-launcher), run detached by segapd (ctl upgrade_release,
# the server's segapd.upgrade): restarting SegAP stops the segapd that started this. The new segapd was fetched
# next to the old one as <storage>/segap/bin/segapd.new and checked against the release's SHA256SUMS. Steps: the old
# segapd kept as segapd.prev; the new one in its place (a rename: the running daemon keeps its old file); the new
# one must say its version, else the old one goes back and nothing else changes; the launcher package of the new
# version (opkg: a few KB; its postinst restarts SegAP when it runs); the LuCI pages on the storage (segapd
# luci-install) and the GL page of the new version, when they were there (their failure is logged: SegAP works
# without them); SegAP running as before, and the launcher saying the new version. If the launcher package doesn't
# install, the old segapd goes back.
# Arguments: <work dir> <storage>/segap <from> <to> <segapd.new> <launcher ipk> "<luci ipk> <gl ipk>" (either may be
# missing). Progress: <work>/log; the outcome: <work>/result.json (the shape of the full edition's runner).
trap '' HUP INT PIPE
W=$1 S=$2 FROM=$3 TO=$4 NEW=$5 IPK=$6 EXTRAS=${7:-}
INIT=${SEGAP_INIT:-/etc/init.d/segap}
LAUNCHER=${SEGAP_BIN:-/usr/sbin/segapd}
BIN=$S/bin/segapd
PREV=$S/bin/segapd.prev
LOG=$W/log
echo $$ > "$W/pid"

log() {
	echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"
	logger -t segap-upgrade "$*" 2>/dev/null
}
q() { printf '%s' "$1" | sed 's/["\\]/\\&/g'; }
ver() { "$1" version 2>/dev/null | head -n 1 | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'; }
WAS=false
"$INIT" running >/dev/null 2>&1 && WAS=true
# finish ok installed rolledBack message
finish() {
	run=false
	"$INIT" running >/dev/null 2>&1 && run=true
	r=$(printf '{"ok":%s,"edition":"launcher","from":"%s","to":"%s","installed":"%s","rolledBack":%s,"wasRunning":%s,"running":%s,"previous":"%s","log":"%s","message":"%s"}' \
		"$1" "$(q "$FROM")" "$(q "$TO")" "$(q "$2")" "$3" "$WAS" "$run" "$(q "$PREV")" "$(q "$LOG")" "$(q "$4")")
	log "$4"
	echo "$r" > "$W/result.json.tmp"
	mv "$W/result.json.tmp" "$W/result.json"
	rm -f "$W/pid"
	exit 0
}
restart() {
	if $WAS; then
		"$INIT" restart >> "$LOG" 2>&1 || "$INIT" start >> "$LOG" 2>&1
	fi
}

log "SegAP $FROM -> $TO (the full edition from $S)"
[ -f "$NEW" ] || finish false "$FROM" false "the new segapd is missing ($NEW): nothing changed"
chmod 755 "$NEW"
v=$(ver "$NEW")
[ "$v" = "$TO" ] || { rm -f "$NEW"; finish false "$FROM" false "the new segapd says '$v', not $TO: nothing changed"; }
cp -p "$BIN" "$PREV" 2>>"$LOG" || { rm -f "$NEW"; finish false "$FROM" false "can't keep the old segapd as $PREV: nothing changed"; }
mv -f "$NEW" "$BIN" || finish false "$FROM" false "can't put the new segapd in place: nothing changed"
log "segapd $TO is in place ($FROM kept as $PREV)"

if [ -n "$IPK" ]; then
	log "opkg install $(basename "$IPK")"
	if ! opkg install "$IPK" >> "$LOG" 2>&1; then
		log "the launcher package did not install: putting segapd $FROM back"
		mv -f "$PREV" "$BIN"
		restart
		finish false "$(ver "$BIN")" true "segap-launcher $TO did not install (see $LOG): SegAP $FROM is back"
	fi
	rm -f "$IPK"
fi
for x in $EXTRAS; do
	[ -f "$x" ] || continue
	case "$x" in
	*luci-app-segap_*)
		if "$LAUNCHER" luci-install "$x" >> "$LOG" 2>&1; then log "LuCI pages $TO on $S/luci"
		else log "the LuCI pages $TO could not be put on the storage (SegAP works without them)"; fi ;;
	*)
		if opkg install "$x" >> "$LOG" 2>&1; then log "installed $(basename "$x")"
		else log "could not install $(basename "$x") (SegAP works without it)"; fi
		rm -f "$x" ;;
	esac
done

# The launcher's postinst restarts a running SegAP; restart it here when it didn't (no new launcher package).
if $WAS; then
	sleep 2
	"$INIT" running >/dev/null 2>&1 || "$INIT" start >> "$LOG" 2>&1
	[ -n "$IPK" ] || "$INIT" restart >> "$LOG" 2>&1
fi
now=$(ver "$LAUNCHER")
if [ "$now" = "$TO" ]; then
	finish true "$now" false "SegAP $FROM -> $TO: done"
fi
log "the launcher says '$now', not $TO: putting segapd $FROM back"
mv -f "$PREV" "$BIN"
restart
finish false "$(ver "$LAUNCHER")" true "SegAP $TO did not start (see $LOG): segapd $FROM is back"
