#!/bin/sh
# Who owns SegAP's folders. segapd runs as segapduser and owns /etc/segap, /var/lib/segap and /run/segap; up to version 0.9.4 it
# ran as root. Root writes in none of the three while they are segapduser's (PI-USERS-DESIGN.md 14).
#
#   folders.sh to-user    the package's postinst: after this segapd can work as segapduser
#   folders.sh adopt      segap.service before each start: a settings file that somebody wrote with sudo is segapduser's, too
#   folders.sh to-root    its prerm, before another version or a removal: as an older version left them
#
# The USB port is root's. Its files were in the same folders; now they are in /etc/segap-root and /run/segap-root/usbport, and a
# copy goes along both ways. Each way can be broken off anywhere and run again: as long as a folder's owner isn't the right one,
# all in it is looked at again.
#
# segapduser may have been broken into, and what is found in its folders may have been put there for root. So first every
# program of its is ended, and root never goes to a file by a path that leads through a folder of segapduser's: a program that
# has such a folder open could swap a part of the path for a link. test/linux/package/folders.sh tries it.
set -eu
R=${SEGAP_ROOT:-} # for the tests
USER=segapduser
PORT_FILES="usbport.json usbport.prev.json usbport-id.json"
# find refuses -execdir with a folder in PATH that isn't a full one.
case ":$PATH:" in *::* | *:[!/]*) PATH=/usr/sbin:/usr/bin:/sbin:/bin ;; esac

owner() { stat -c %U "$1" 2>/dev/null || :; }

# programs: the numbers of segapduser's programs that run, whichever names they have.
programs() {
	# shellcheck disable=SC2013 # names without spaces
	for f in $(grep -lsE "^Uid:.*[[:space:]]$1([[:space:]]|\$)" /proc/[0-9]*/status); do
		grep -qsE '^State:[[:space:]]*[ZX]' "$f" || [ ! -e "$f" ] || { f=${f#/proc/}; echo "${f%/status}"; }
	done
}

# alone: ends every program of segapduser's. SegAP is stopped by now, so what still runs as segapduser is none of it, and
# would be there after an upgrade, too. First what systemd keeps in the units' groups: nothing gets out of these. Then, in case
# there is more, each by its number, and all at once as segapduser itself, so that none gets away by making new ones. That one
# they could stop (they have the same user) or use to reach the terminal of whoever upgrades: so it has a time limit and no
# terminal.
alone() {
	for g in /sys/fs/cgroup/system.slice/segap.service /sys/fs/cgroup/system.slice/system-segap*.slice; do
		[ ! -w "$g/cgroup.kill" ] || echo 1 2>/dev/null > "$g/cgroup.kill" || :
	done
	id=$(id -u "$USER" 2>/dev/null) || return 0
	n=0
	while pids=$(programs "$id") && [ -n "$pids" ]; do
		[ $n -lt 50 ] || { echo "SegAP: programs of $USER still run" >&2; return 0; }
		n=$((n + 1))
		# shellcheck disable=SC2086 # several numbers
		kill -s KILL $pids 2>/dev/null || :
		timeout -s KILL 2 setsid setpriv --reuid="$id" --regid="$(id -g "$USER")" --clear-groups sh -c 'kill -s KILL -- -1' \
			</dev/null >/dev/null 2>&1 || :
		sleep 0.1
	done
}

# close <folder>: root's, and nobody else gets in.
close() { chown -h root:root "$1" && chmod 0700 "$1"; }

# to_them <folder>: with everything in it. -execdir changes the owner from within the folder that find is in, without following
# a link. A plain file with a second name stays root's: it could be any file of the system.
to_them() {
	[ "$(owner "$1")" != "$USER" ] || { chmod 0700 "$1"; return 0; }
	close "$1"
	find "$1" -xdev -mindepth 1 \( -type d -o -links 1 \) -execdir chown -h "$USER:$USER" {} +
	find "$1" -xdev -mindepth 1 -type f -links +1 -exec echo "SegAP can't read this file, because it has a second name:" {} \; >&2
	chown "$USER:$USER" "$1"
}

# to_us <folder>: the same for root. SegAP makes no links and keeps no pipes and sockets there while it is off; an older
# SegAP, which runs as root, would write through them. Nor does it give a file a second name: outside of here that one stays
# open to whom it was open to, also when the file is root's. A small one, such as settings somebody has a copy of, is made anew.
to_us() {
	close "$1"
	find "$1" -xdev -mindepth 1 -type f -links +1 ! -user root -size -1025k -execdir sed -i -- '' {} + || :
	find "$1" -xdev -mindepth 1 -type f -links +1 ! -user root -delete
	for _ in 1 2 3; do # again, if something was made meanwhile
		find "$1" -xdev -mindepth 1 \( ! -user root -o ! -group root \) -execdir chown -h root:root {} +
	done
	find "$1" -xdev -mindepth 1 ! -type f ! -type d -delete
}

# MOVING is there while to-root works: broken off, root's own folders still have the newest of the USB port, and what is found
# beside it may be segapduser's.
MOVING=$R/etc/segap-root/moving
from_root() { [ -d "$1" ] && [ "$(owner "$1")" = root ] && [ ! -e "$MOVING" ]; }

# PROGRAMS are the sums of the programs that were there while the folder was root's: a SegAP that ran as root had downloaded
# them. Any other is segapduser's, and the older SegAP would start it as root. But for the Tailscale that SegAP downloads itself:
# TAILSCALE has the sums of its programs. Without it the networks' Tailscale would be gone after each upgrade.
PROGRAMS=$R/var/lib/segap-root/programs
TAILSCALE=${SEGAP_SUMS:-/usr/lib/segap/tailscale/SHA256SUMS}
note_programs() {
	from_root "$R/var/lib/segap" || return 0
	find "$R/var/lib/segap" -xdev -type f -perm /111 -exec sha256sum {} + > "$PROGRAMS.tmp"
	mv "$PROGRAMS.tmp" "$PROGRAMS"
}
drop_programs() {
	find "$R/var/lib/segap" -xdev -type f -perm /111 -size +262144k -delete # no program is that large, and its sum would take for ever
	# shellcheck disable=SC2016 # for the inner shell
	find "$R/var/lib/segap" -xdev -type f -perm /111 -exec sh -c 'list=$1 ours=$2; shift 2
		for f; do grep -qs "^$(sha256sum < "$f" | cut -d" " -f1) " "$list" "$ours" || rm -f "$f"; done' sh "$PROGRAMS" "$TAILSCALE" {} +
}

# clean_logins: the networks' Tailscale wrote in the folders of its logins, and an older SegAP starts it as root with them. So only the
# login itself stays of what is there (segapd/internal/linux/logins), and nothing where that can't be made sure.
clean_logins() {
	[ -d "$R/var/lib/segap/ts" ] || return 0
	"${SEGAP_BIN:-/usr/sbin/segapd}" root-logins "$R/var/lib/segap/ts" ||
		{ echo "SegAP: the Tailscale logins can't be checked and are deleted: sign in again" >&2; rm -rf "$R/var/lib/segap/ts"; }
}

# SESSIONS are the web page's logins meanwhile, so that an upgrade logs nobody out. A SegAP that runs as root doesn't get them: who had
# broken into segapduser could have put one of its own there.
SESSIONS=$R/run/segap-root/sessions
keep_sessions() {
	[ -z "$(find "$R/run/segap/webui-sessions.json" -type f -size -1025k 2>/dev/null)" ] || install -m 600 "$R/run/segap/webui-sessions.json" "$SESSIONS"
}
give_sessions() {
	! from_root "$R/run/segap" || [ ! -f "$SESSIONS" ] || [ -e "$R/run/segap/webui-sessions.json" ] || cp "$SESSIONS" "$R/run/segap/webui-sessions.json"
	rm -f "$SESSIONS"
}

# paths <from> <to> <file>: the port's own files name its folder.
paths() { [ ! -f "$3" ] || sed -i "s#$1/#$2/#g" "$3"; }

to_user() {
	for d in "$R/etc/segap" "$R/var/lib/segap" "$R/run/segap"; do
		[ "$(owner "$d")" = "$USER" ] || { alone; break; }
	done
	old=$R/etc/segap new=$R/etc/segap-root
	if from_root "$old"; then
		# What an older version, or to-root, left is the newest.
		for f in $PORT_FILES; do
			if [ -f "$old/$f" ] && [ ! -L "$old/$f" ]; then
				cmp -s "$old/$f" "$new/$f" || { cp "$old/$f" "$new/$f.tmp" && chmod 644 "$new/$f.tmp" && mv "$new/$f.tmp" "$new/$f"; }
			else
				rm -f "${new:?}/$f"
			fi
		done
	fi
	old=$R/run/segap new=$R/run/segap-root
	if from_root "$old"; then
		[ ! -f "$old/networkd.conf" ] || cp "$old/networkd.conf" "$new/networkd.conf"
		# The port may be the way in, and goes on while this is done. Not over the state of a port that runs with this version.
		if [ ! -d "$old/usbport" ]; then
			:
		elif [ -f "$new/usbport/state.json" ] && [ -z "$(find "$old/usbport" -type f -newer "$old/usbport/copied" 2>/dev/null)" ]; then
			rm -rf "${old:?}/usbport" # only to-root's copy. Else it stays, as a sign that an older version's programs still run
		else
			mkdir -p "$new/usbport"
			find "$old/usbport" -maxdepth 1 -type f ! -name copied ! -name lock -exec cp -p {} "$new/usbport/" \;
			chmod 755 "$new/usbport"
			find "$new/usbport" -type f -exec chmod 644 {} +
			paths /run/segap/usbport /run/segap-root/usbport "$new/usbport/dnsmasq.conf"
		fi
	fi
	note_programs
	give_sessions
	for d in "$R/etc/segap" "$R/var/lib/segap" "$R/run/segap"; do
		[ -d "$d" ] || install -d -o "$USER" -g "$USER" -m 0700 "$d"
		to_them "$d"
	done
	rm -f "$MOVING"
	# As segapduser: root makes nothing in its folders.
	# shellcheck disable=SC2016 # for the inner shell
	setpriv --reuid="$USER" --regid="$USER" --clear-groups sh -c '[ -d "$1" ] || mkdir -m 0700 "$1"' sh "$R/run/segap/hostapd" || :
}

to_root() {
	[ ! -d "$R/etc/segap-root" ] || : > "$MOVING"
	alone
	for d in "$R/etc/segap" "$R/var/lib/segap" "$R/run/segap"; do
		[ ! -d "$d" ] || to_us "$d"
	done
	[ ! -d "$R/var/lib/segap" ] || { drop_programs; clean_logins; }
	[ ! -d "$R/run/segap-root" ] || keep_sessions
	# Of the state only the leases stay. SegAP is off and has given everything back; the plan that root would find there says
	# which files and interfaces to take away.
	[ ! -d "$R/run/segap" ] || find "$R/run/segap" -xdev -mindepth 1 \( ! -path "$R/run/segap/dhcp.leases" -o ! -type f \) -delete
	if [ -d "$R/etc/segap" ]; then
		for f in $PORT_FILES; do
			rm -rf "$R/etc/segap/${f:?}"
			[ ! -f "$R/etc/segap-root/$f" ] || cp "$R/etc/segap-root/$f" "$R/etc/segap/$f"
		done
	fi
	old=$R/run/segap new=$R/run/segap-root
	if [ -d "$old" ]; then
		[ ! -f "$new/networkd.conf" ] || cp "$new/networkd.conf" "$old/networkd.conf"
		if [ -d "$new/usbport" ]; then
			mkdir "$old/usbport"
			find "$new/usbport" -maxdepth 1 -type f ! -name lock -exec cp -p {} "$old/usbport/" \;
			paths /run/segap-root/usbport /run/segap/usbport "$old/usbport/dnsmasq.conf"
			touch "$old/usbport/copied" # what an older version writes there is newer
		fi
	fi
	rm -f "$MOVING"
}

# adopt: plain files right in /etc/segap. Root's own can't get there otherwise: a file with a second name is left alone (it could
# be any file of the system), and find changes the owner from within the folder, without following a link.
adopt() {
	[ "$(owner "$R/etc/segap")" = "$USER" ] || return 0
	find "$R/etc/segap" -maxdepth 1 -type f -user root -links 1 -execdir chown -h "$USER:$USER" {} +
}

case "${1:-}" in
adopt) adopt ;;
to-user) to_user ;;
to-root) to_root ;;
*)
	echo "usage: folders.sh to-user | to-root | adopt" >&2
	exit 2
	;;
esac
