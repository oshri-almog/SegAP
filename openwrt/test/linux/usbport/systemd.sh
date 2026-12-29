#!/bin/sh
# Tries the port's units with a real systemd: the watcher runs whenever the port does, and `down` ends everything also
# after a start that failed. There is no USB device here, so `up` does what it can and then says that it worked. Only for
# a throw-away debian:trixie container, whose first process this has to be (README.md). It ends with the test's result.
set -eu
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }

if [ "${1:-}" != checks ]; then
	[ $$ = 1 ] || { echo "this has to be the container's first process: exec it" >&2; exit 1; }
	cd "$(dirname "$0")/../../.."
	apt-get -qq update
	apt-get -qq install -y --no-install-recommends systemd nftables iproute2 >/dev/null 2>&1
	install -m 755 segapd/dist/segapd-usbport-amd64 /usr/local/sbin/segapd-real
	cat > /usr/sbin/segapd <<'END'
#!/bin/sh
if [ "$*" = "usbport up" ]; then
	/usr/local/sbin/segapd-real usbport up
	[ ! -e /up-fails ]
	exit
fi
exec /usr/local/sbin/segapd-real "$@"
END
	chmod 755 /usr/sbin/segapd
	cp package/linux/usbport/files/usr/lib/systemd/system/*.service /etc/systemd/system/
	mkdir -p /etc/systemd/system/segap-usbport.service.d /etc/segap
	printf '[Unit]\nConditionPathIsDirectory=\n[Service]\nExecCondition=\n' > /etc/systemd/system/segap-usbport.service.d/test.conf
	echo '{"serial":"020000000001"}' > /etc/segap/usbport-id.json
	cp "$0" /checks.sh
	cat > /etc/systemd/system/checks.service <<'END'
[Unit]
DefaultDependencies=no
[Service]
Type=oneshot
ExecStart=/bin/sh /checks.sh checks
StandardOutput=append:/checks.log
StandardError=append:/checks.log
END
	# Nothing else of the system starts.
	printf '[Unit]\nDefaultDependencies=no\nWants=checks.service\n' > /etc/systemd/system/checks.target
	: > /checks.log
	tail -f /checks.log &
	mount -o remount,rw /sys/fs/cgroup
	exec /lib/systemd/systemd --unit=checks.target --log-target=null
fi

fail=1
trap 'sleep 1; systemctl exit $fail' EXIT # the container ends with this script, also when it breaks off
bad=0
now() { # <what happened> <the port's state> <the watcher's>
	sleep 1
	got="$(systemctl is-active segap-usbport.service || true) $(systemctl is-active segap-usbport-watch.service || true)"
	if [ "$got" = "$2 $3" ]; then echo "ok   $1: $got"; else echo "FAIL $1: $got, want $2 $3"; bad=1; fi
}
port=segap-usbport.service
systemctl start $port || true
now "start" active active
systemctl restart $port || true
now "restart" active active
systemctl stop $port
now "stop" inactive inactive
systemctl start $port || true
now "start again" active active
systemctl stop $port
touch /up-fails
systemctl start $port || true
now "a start that fails" failed active
# What the package does when it is removed.
systemctl disable --now $port 2>/dev/null || true
/usr/sbin/segapd usbport down || true
now "removed after that" failed inactive
[ $bad = 0 ] && fail=0 && echo "ALL GOOD"
