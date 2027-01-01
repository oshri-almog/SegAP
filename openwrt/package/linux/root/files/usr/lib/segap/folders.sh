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
set -eu
R=${SEGAP_ROOT:-} # for the tests
USER=segapduser
PORT_FILES="usbport.json usbport.prev.json usbport-id.json"

owner() { stat -c %U "$1" 2>/dev/null || :; }

# give <user> <folder>: the folder with everything in it. In between it is root's and closed, so nobody can change what is found
# there; links are given away themselves, not what they lead to.
give() {
	[ "$(owner "$2")" != "$1" ] || { chmod 0700 "$2"; return 0; }
	chown -h root:root "$2"
	chmod 0700 "$2"
	find "$2" -xdev -mindepth 1 -exec chown -h "$1:$(id -gn "$1")" {} +
	chown "$1:$(id -gn "$1")" "$2"
}

# paths <from> <to> <file>: the port's own files name its folder.
paths() { [ ! -f "$3" ] || sed -i "s#$1/#$2/#g" "$3"; }

to_user() {
	old=$R/etc/segap new=$R/etc/segap-root
	if [ -d "$old" ] && [ "$(owner "$old")" = root ]; then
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
	if [ -d "$old" ] && [ "$(owner "$old")" = root ]; then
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
	for d in "$R/etc/segap" "$R/var/lib/segap" "$R/run/segap"; do
		[ -d "$d" ] || install -d -o "$USER" -g "$USER" -m 0700 "$d"
		give "$USER" "$d"
	done
}

to_root() {
	for d in "$R/etc/segap" "$R/var/lib/segap" "$R/run/segap"; do
		[ ! -d "$d" ] || give root "$d"
	done
	if [ -d "$R/etc/segap" ]; then
		for f in $PORT_FILES; do
			rm -rf "$R/etc/segap/${f:?}"
			[ ! -f "$R/etc/segap-root/$f" ] || cp "$R/etc/segap-root/$f" "$R/etc/segap/$f"
		done
	fi
	old=$R/run/segap new=$R/run/segap-root
	if [ -d "$old" ]; then
		rm -rf "${old:?}/networkd.conf" "${old:?}/usbport"
		[ ! -f "$new/networkd.conf" ] || cp "$new/networkd.conf" "$old/networkd.conf"
		if [ -d "$new/usbport" ]; then
			mkdir "$old/usbport"
			find "$new/usbport" -maxdepth 1 -type f ! -name lock -exec cp -p {} "$old/usbport/" \;
			paths /run/segap-root/usbport /run/segap/usbport "$old/usbport/dnsmasq.conf"
			touch "$old/usbport/copied" # what an older version writes there is newer
		fi
	fi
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
