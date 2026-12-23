#!/bin/sh
# The segap package's upgrade on a router whose flash can't hold the old and the new package at once (segapd
# upgrade, segapd ctl upgrade). segapd runs this detached: removing the old package stops segapd and, when SegAP had
# GL's tethering, gives it back, which restarts GL's Tailscale and with it the management connection (and an SSH
# session over the tailnet). Steps: back up /etc/segap; rebuild the installed package as an .ipk (also kept on SegAP
# storage, which survives a reboot); opkg remove --force-depends segap; put back anything of /etc/segap that went;
# stop whatever still runs the removed segapd (jffs2 can't free a file a process still runs from); wait for the flash
# to show the freed space (it frees it lazily) and install only then; check segapd version; if that fails, clear
# what the failed install left and put the old package back the same way (retried); running and enabled as before.
# Nothing is installed when the space doesn't show: a full overlay is worse than a missing package.
# Arguments: <ipk> <work dir> <from> <to> <new KB> <old KB> <margin KB> <free KB before>. Progress: <work>/log; the
# outcome: <work>/result.json (and /etc/segap/upgrade-failed.json when neither version is installed).
trap '' HUP INT PIPE
IPK=$1 W=$2 FROM=$3 TO=$4 NEWKB=${5:-0} OLDKB=${6:-0} MARGIN=${7:-256} FREE0=${8:-0}
BIN=${SEGAP_BIN:-/usr/sbin/segapd}
INIT=${SEGAP_INIT:-/etc/init.d/segap}
INFO=${OPKG_INFO:-/usr/lib/opkg/info}
ETC=${SEGAP_ETC:-/etc}
OVL=${SEGAP_OVERLAY:-/overlay}
MNT=${SEGAP_MNT:-/mnt}
MOUNTS=${SEGAP_MOUNTS:-/proc/mounts}
TSWAIT=${SEGAP_TS_WAIT:-60}
SPACEWAIT=${SEGAP_SPACE_WAIT:-120}
POLL=${SEGAP_SPACE_POLL:-2}
PROC=${SEGAP_PROC:-/proc}
KILL=${SEGAP_KILL:-kill}
LOG=$W/log
echo $$ > "$W/pid"
[ -d "$OVL" ] || OVL=/

log() {
	echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"
	logger -t segap-upgrade "$*" 2>/dev/null
}
q() { printf '%s' "$1" | sed 's/["\\]/\\&/g'; }
# gl_ts: the pid of the router's own tailscaled (not one of SegAP's nodes).
gl_ts() {
	for p in $(pidof tailscaled 2>/dev/null); do
		grep -q /var/run/segap "/proc/$p/cmdline" 2>/dev/null || { echo "$p"; return; }
	done
}
same() { [ -f "$1" ] && [ -f "$2" ] && [ "$(md5sum < "$1")" = "$(md5sum < "$2")" ]; }
# version: what the installed segapd says it is ("" when there is none).
version() { "$BIN" version 2>/dev/null | head -n 1 | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'; }
freekb() { df -Pk "$OVL" 2>/dev/null | awk 'NR > 1 { v = $4 } END { print v + 0 }'; }
# storage: SegAP storage's segap folder (the config's tailscaleStorage, else a disk mounted under /mnt with segap/).
storage() {
	s=$(jsonfilter -q -i "$ETC/segap/config.json" -e '@.tailscaleStorage' 2>/dev/null)
	if [ -n "$s" ]; then
		[ -d "${s%/}/segap" ] && echo "${s%/}/segap"
		return
	fi
	sort -k2,2 "$MOUNTS" 2>/dev/null | while read -r dev dir fs rest; do
		case "$dev:$fs:$dir" in
		*:overlay:* | *:tmpfs:* | *:squashfs:* | *:jffs2:* | *:ubifs:* | *:ramfs:*) ;;
		/dev/*:*:"$MNT"/?*) [ -d "$dir/segap" ] && { echo "$dir/segap"; break; } ;;
		esac
	done
}
# holders: the processes (not this one) still running the removed segapd: its file's space can't be freed while
# they do (the CLI following an upgrade, a daemon not gone yet).
holders() {
	for d in "$PROC"/[0-9]*; do
		p=${d##*/}
		[ "$p" = "$$" ] && continue
		if [ "$(readlink "$d/exe" 2>/dev/null)" = "$BIN (deleted)" ] || grep -qsF "$BIN (deleted)" "$d/maps" 2>/dev/null; then
			echo "$p"
		fi
	done
}
who() { for p in $(holders); do printf 'pid %s (%s) ' "$p" "$(tr '\0' ' ' < "$PROC/$p/cmdline" 2>/dev/null | cut -c1-80)"; done; }
# release: asks each holder to exit, and kills the ones still there 5 s later.
release() {
	for p in $(holders); do
		log "pid $p ($(tr '\0' ' ' < "$PROC/$p/cmdline" 2>/dev/null | cut -c1-80)) still runs the removed segapd: asking it to exit"
		$KILL "$p" 2>/dev/null
	done
	n=0
	while [ -n "$(holders)" ] && [ $n -lt 5 ]; do
		sleep 1
		n=$((n + 1))
	done
	for p in $(holders); do
		log "pid $p didn't exit: killed"
		$KILL -9 "$p" 2>/dev/null
	done
}
# debris <ipk>: what a failed install of <ipk> left (an extraction cut short by a full flash): opkg's record, the
# package's files (its data's list) and opkg's info files.
debris() {
	opkg remove --force-depends segap >> "$LOG" 2>&1
	n=0
	for f in $(tar -xzOf "$1" ./data.tar.gz 2>/dev/null | tar -tzf - 2>/dev/null | sed 's#^\./##; s#^/##'); do
		if [ -n "$f" ] && { [ -f "/$f" ] || [ -L "/$f" ]; }; then
			rm -f "/$f" && n=$((n + 1))
		fi
	done
	rm -f "$INFO"/segap.*
	[ $n = 0 ] || log "removed $n file(s) the failed install left"
	sync
}
# opkg_install <ipk> <its KB>: opkg install once the flash shows room for it plus the margin by df (jffs2 frees a
# removed package's space lazily), after stopping whatever still runs the removed segapd. Returns 2 when the space
# doesn't show (nothing is installed then). --force-space only when df shows the room and opkg's own check is just
# more conservative.
opkg_install() {
	release
	sync
	need=$(($2 + MARGIN))
	n=0
	while [ "$(freekb)" -lt $need ] && [ $n -lt "$SPACEWAIT" ]; do
		[ $n = 0 ] && log "waiting for the flash to show the freed space ($(freekb) KB free, $need KB wanted)"
		sleep "$POLL"
		n=$((n + POLL))
	done
	if [ "$(freekb)" -lt $need ]; then
		log "the flash shows $(freekb) KB free after ${n} s, $need KB wanted: $1 not installed"
		return 2
	fi
	[ $n = 0 ] || log "$(freekb) KB free after ${n} s"
	opkg install "$1" > "$W/opkg.out" 2>&1
	rc=$?
	cat "$W/opkg.out" >> "$LOG"
	if [ $rc != 0 ] && grep -q "Only have .* available" "$W/opkg.out" && [ "$(freekb)" -ge $need ]; then
		log "opkg's own space check refused although the flash shows $(freekb) KB free ($need KB wanted): opkg install --force-space"
		opkg install --force-space "$1" >> "$LOG" 2>&1
		rc=$?
	fi
	return $rc
}
# finish ok installed rolledBack message
finish() {
	ts=null
	if [ -n "$TS0" ]; then
		ts=false
		n=0
		# GL restarts its Tailscale when its tethering comes back up (DHCP first): wait for it when it is due.
		while [ "$(gl_ts)" = "$TS0" ] && $HANDBACK && [ $n -lt "$TSWAIT" ]; do sleep 1; n=$((n + 1)); done
		[ "$(gl_ts)" = "$TS0" ] || ts=true
	fi
	run=false
	"$INIT" running >/dev/null 2>&1 && run=true
	kept=true
	for f in config.json mgmt.json; do
		[ ! -f "$W/e/segap/$f" ] || same "$W/e/segap/$f" "$ETC/segap/$f" || kept=false
	done
	r=$(printf '{"ok":%s,"from":"%s","to":"%s","installed":"%s","rolledBack":%s,"wasRunning":%s,"running":%s,"restartedTailscale":%s,"etcKept":%s,"previous":"%s","kept":"%s","log":"%s","message":"%s"' \
		"$1" "$(q "$FROM")" "$(q "$TO")" "$(q "$2")" "$3" "$WAS" "$run" "$ts" "$kept" "$(q "$PREV")" "$(q "$KEEP")" "$(q "$LOG")" "$(q "$4")")
	log "$4"
	echo "$r}" > "$W/result.json.tmp"
	mv "$W/result.json.tmp" "$W/result.json"
	if [ -z "$2" ]; then
		# Neither version installed: said where it survives a reboot, with the log.
		lines=$(tail -n 40 "$LOG" | sed 's/["\\]/\\&/g; s/	/ /g; s/.*/"&"/' | tr '\n' ',' | sed 's/,$//')
		mkdir -p "$ETC/segap" && echo "$r,\"logLines\":[$lines]}" > "$ETC/segap/upgrade-failed.json"
	else
		rm -f "$ETC/segap/upgrade-failed.json"
	fi
	rm -f "$W/pid"
	exit 0
}

TS0=$(gl_ts)
HANDBACK=false
[ -f "$ETC/segap/state/tethering-off" ] && HANDBACK=true
WAS=false
"$INIT" running >/dev/null 2>&1 && WAS=true
EN=false
"$INIT" enabled >/dev/null 2>&1 && EN=true
PREV= KEEP=
log "segap $FROM -> $TO ($IPK)"
rm -rf "$W/e"
mkdir -p "$W/e" && tar -czf "$W/etc-segap.tgz" -C "$ETC" segap 2>> "$LOG" && tar -xzf "$W/etc-segap.tgz" -C "$W/e" ||
	finish false "$FROM" false "can't back up $ETC/segap: nothing changed"

# The installed package as an .ipk (its files and maintainer scripts): put back if the new one doesn't install.
P=$W/previous
files=$(sed -n 's#^/##p' "$INFO/segap.list" 2>/dev/null | while read -r f; do [ -f "/$f" ] && echo "$f"; done)
rm -rf "$P" && mkdir -p "$P/c" && [ -n "$files" ] && cp "$INFO/segap.control" "$P/c/control" &&
	for f in conffiles preinst postinst prerm postrm; do [ ! -f "$INFO/segap.$f" ] || cp "$INFO/segap.$f" "$P/c/$f"; done &&
	tar -czf "$P/data.tar.gz" -C / $files && tar -czf "$P/control.tar.gz" -C "$P/c" . && echo 2.0 > "$P/debian-binary" &&
	tar -czf "$W/segap_${FROM}_previous.ipk" -C "$P" ./debian-binary ./data.tar.gz ./control.tar.gz ||
	{ rm -rf "$P"; finish false "$FROM" false "can't keep a copy of segap $FROM in $W: nothing changed"; }
rm -rf "$P"
PREV=$W/segap_${FROM}_previous.ipk
# A copy that survives a reboot (or a power cut in the middle), on SegAP storage when there is some.
S=$(storage)
if [ -n "$S" ] && mkdir -p "$S/pkg" && cp "$PREV" "$S/pkg/segap_${FROM}_previous.ipk" 2>> "$LOG"; then
	KEEP=$S/pkg/segap_${FROM}_previous.ipk
	log "segap $FROM kept as $KEEP"
fi

if $HANDBACK; then
	log "removing segap $FROM: SegAP stops and gives GL's tethering back, so GL's Tailscale restarts once (the management connection drops and comes back)"
else
	log "removing segap $FROM: SegAP stops"
fi
opkg remove --force-depends segap >> "$LOG" 2>&1
# /etc/segap stays (opkg keeps it): anything missing comes back before the new segapd starts, but SegAP's state (the
# tethering marker its stop removed when it gave GL's tethering back).
for f in $(cd "$W/e" && find segap -type f ! -path 'segap/state/*'); do
	[ -e "$ETC/$f" ] && continue
	mkdir -p "$ETC/${f%/*}" && cp -p "$W/e/$f" "$ETC/$f" && log "put back $ETC/$f"
done

opkg_install "$IPK" "$NEWKB"
r=$?
if [ $r = 0 ] && [ "$(version)" = "$TO" ]; then
	ok=true rolled=false msg="segap $FROM -> $TO: done"
else
	ok=false rolled=false nospace=false
	[ $r != 0 ] || log "the installed segapd says it is $(version), not $TO"
	[ $r != 2 ] || nospace=true
	log "segap $TO is not installed: putting segap $FROM back"
	last=$IPK
	for try in 1 2 3; do
		debris "$last"
		last=$PREV
		opkg_install "$PREV" "$OLDKB"
		r=$?
		if [ $r = 0 ] && [ "$(version)" = "$FROM" ]; then
			rolled=true
			break
		fi
		if [ $r = 2 ]; then
			nospace=true
			break
		fi
		log "putting segap $FROM back failed (attempt $try of 3)"
	done
	where=$PREV
	[ -z "$KEEP" ] || where=$KEEP
	if $rolled; then
		msg="segap $TO did not install (see $LOG): segap $FROM is back"
	elif $nospace; then
		h=$(who)
		msg="flash space not freed (${h:-no process runs the removed segapd; }$(freekb) KB free): neither segap $TO nor $FROM is installed; once df shows the space: opkg install $where"
	else
		msg="segap $TO did not install and segap $FROM could not be put back: install it by hand: opkg install $where"
	fi
fi
# The pages of the new version (an upgrade from a release: <work>/extras lists luci-app-segap and segap-gl-ui when
# they are installed): installed after a good upgrade; their failure is logged, the upgrade stands.
if $ok && [ -s "$W/extras" ]; then
	while read -r x; do
		[ -f "$x" ] || continue
		if opkg install "$x" >> "$LOG" 2>&1; then log "installed ${x##*/}"
		else log "could not install ${x##*/} (SegAP works without it)"; msg="$msg; ${x##*/} not installed"; fi
		rm -f "$x"
	done < "$W/extras"
fi
rm -f "$W/extras"
# Running and enabled at boot as before (the postinst enables it, and starts it when there is a config).
if $WAS; then
	"$INIT" running >/dev/null 2>&1 || "$INIT" start >> "$LOG" 2>&1
else
	"$INIT" running >/dev/null 2>&1 && "$INIT" stop >> "$LOG" 2>&1
fi
$EN || "$INIT" disable >> "$LOG" 2>&1
finish "$ok" "$(version)" "$rolled" "$msg"
