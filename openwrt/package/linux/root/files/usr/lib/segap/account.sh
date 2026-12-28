#!/bin/sh
# Makes the Linux account of a SegAP service, or puts it right again: no shell, no home, expired and, until somebody sets
# one, no password. Expired closes SSH (also keys and tunnels), login and su; SegAP itself still checks the password.
# A password that is set stays.
#
#   account.sh segapduser          the user of segapd
#   account.sh segapmanaguser      the user of the management server
set -eu
name=${1:-}
case "$name" in
segapduser) text="SegAP" ;;
segapmanaguser) text="SegAP management server" ;;
*)
	echo "usage: account.sh segapduser | segapmanaguser" >&2
	exit 2
	;;
esac
SHELL_NONE=/usr/sbin/nologin
EXPIRED=1970-01-02 # day 1: day 0 is not clear to every program

if ! line=$(getent passwd "$name"); then
	useradd --system --user-group --no-create-home --home-dir /nonexistent --shell "$SHELL_NONE" --comment "$text" "$name"
	line=$(getent passwd "$name")
fi
uid=$(echo "$line" | cut -d: -f3)
if [ "$uid" -lt 1 ] || [ "$uid" -ge 1000 ]; then
	echo "There is a user $name on this system that isn't SegAP's (number $uid). Rename or delete it first." >&2
	exit 1
fi
# Always: useradd --system says nothing and leaves out an expiry date.
usermod --shell "$SHELL_NONE" --expiredate "$EXPIRED" "$name" >/dev/null
