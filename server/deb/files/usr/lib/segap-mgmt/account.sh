#!/bin/sh
# Makes the Linux account of the management server, or puts it right again: no shell, no home, expired and, until somebody
# sets one, no password. Expired closes SSH (also keys and tunnels), login and su. A password that is set stays.
# The rules are those of SegAP's package (/usr/lib/segap/account.sh). Each package has its own copy, so that each can be
# installed alone.
set -eu
name=segapmanaguser
SHELL_NONE=/usr/sbin/nologin
EXPIRED=1970-01-02 # day 1: day 0 is not clear to every program

if ! line=$(getent passwd $name); then
	useradd --system --user-group --no-create-home --home-dir /nonexistent --shell $SHELL_NONE --comment "SegAP management server" $name
	line=$(getent passwd $name)
fi
uid=$(echo "$line" | cut -d: -f3)
if [ "$uid" -lt 1 ] || [ "$uid" -ge 1000 ]; then
	echo "There is a user $name on this system that isn't SegAP's (number $uid). Rename or delete it first." >&2
	exit 1
fi
if [ "$(id -gn $name)" != $name ]; then
	getent group $name >/dev/null || groupadd --system $name
	usermod --gid $name $name
fi
# Always: useradd --system says nothing and leaves out an expiry date.
usermod --shell $SHELL_NONE --expiredate $EXPIRED $name >/dev/null
