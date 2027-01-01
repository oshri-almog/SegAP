# Shared by the tests of SegAP's Debian package. Only for a throw-away debian:trixie container (README.md): they replace
# systemctl, /etc/hosts and the trusted certificates, and install and purge packages.
# shellcheck shell=bash
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
ROOT=$(cd "$(dirname "$0")/../../.." && pwd) # openwrt/
DIST=$ROOT/segapd/dist/pi-test
PKG=$ROOT/package/linux
O=0.9.2-1 A=0.9.3-1 B=0.9.4-1 # O: before heat protection, the driver tool and the USB port (packages.sh)
export LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive

fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: '$2' instead of '$3'"; fi; } # text got wanted
yes_() { t=$1; shift; if "$@" > /tmp/out 2>&1; then ok "$t"; else bad "$t (exit $?): $(tail -n 4 /tmp/out | tr '\n' '|')"; fi; }
no_() { t=$1; shift; if "$@" > /tmp/out 2>&1; then bad "$t: it worked"; else ok "$t"; fi; }
says() { if grep -q -- "$2" /tmp/out; then ok "$1"; else bad "$1: no '$2' in: $(tail -n 5 /tmp/out | tr '\n' '|')"; fi; } # text pattern, of the last yes_ or no_
end() { [ $fail = 0 ] && echo "ALL GOOD"; exit $fail; }

# tools <package...>: what the test needs and SegAP's own dependencies, so that comparisons see only SegAP. The downloads
# stay in $DIST/apt for the next test.
tools() {
	# From a test before this one: with its systemctl, so that nothing goes on running.
	if dpkg-query -W segap > /dev/null 2>&1; then
		dpkg --configure -a > /dev/null 2>&1 # it may have been stopped in the middle
		dpkg -P segap > /dev/null 2>&1
	fi
	rm -f /usr/local/sbin/systemctl /usr/local/sbin/udevadm /usr/local/sbin/networkctl /etc/apt/apt.conf.d/99segap-test
	rm -rf /run/fake /run/systemd/system
	mkdir -p "$DIST/apt/partial"
	echo force-unsafe-io > /etc/dpkg/dpkg.cfg.d/quick
	apt-get -qq update
	deps=$(sed -n 's/^Depends: //p' "$PKG/debian/control.in" | tr -d ,)
	# shellcheck disable=SC2086
	apt-get -qq install -y --no-install-recommends -o "Dir::Cache::archives=$DIST/apt" -o APT::Keep-Downloaded-Packages=true \
		-o APT::Sandbox::User=root $deps "$@" > /dev/null 2>&1 || { echo "FAIL the tools could not be installed"; exit 1; }
	rm /etc/dpkg/dpkg.cfg.d/quick
}

deb() { echo "$DIST/segap_$1_amd64.deb"; }

# port <kind>: a made-up /sys for the board's own USB port ($SEGAP_SYS): "none", "free", used by another program ("gadget")
# or driver ("driver"), a host with a hub on it ("hub"), SegAP's own ("segap").
port() {
	export SEGAP_SYS=/tmp/sys
	rm -rf $SEGAP_SYS
	[ "$1" != none ] || return 0
	dev=$SEGAP_SYS/devices/soc/5100000.usb
	mkdir -p "$dev/udc/udc.1" $SEGAP_SYS/class/udc $SEGAP_SYS/kernel/config/usb_gadget
	ln -s ../.. "$dev/udc/udc.1/device"
	ln -s ../../devices/soc/5100000.usb/udc/udc.1 $SEGAP_SYS/class/udc/udc.1
	echo > "$dev/udc/udc.1/function"
	case "$1" in
	gadget | segap)
		name=rescue
		[ "$1" != segap ] || name=segap
		mkdir $SEGAP_SYS/kernel/config/usb_gadget/$name
		echo udc.1 > $SEGAP_SYS/kernel/config/usb_gadget/$name/UDC
		echo configfs-gadget > "$dev/udc/udc.1/function"
		;;
	driver) echo g_ether > "$dev/udc/udc.1/function" ;;
	hub) mkdir -p "$dev/usb1/1-0:1.0" "$dev/usb1/1-1" ;;
	esac
}

# fake_systemd: a systemctl that runs segapd, the root helper and the upgrade as real processes, and does nothing else of
# systemd. It knows what the package and the upgrade ask of it. A unit named in /run/fake/others runs, too; the USB port and
# the heat protection are only noted there. The USB port doesn't start with a file /run/fake/port-fails.
fake_systemd() {
	mkdir -p /run/systemd/system /run/fake
	cat > /usr/local/sbin/systemctl <<'END'
#!/bin/sh
F=/run/fake
echo "$*" >> $F/calls
case " $* " in
*" disable --now "*) shift 2; for u; do "$0" stop "$u"; done; exec /usr/bin/systemctl --root=/ disable "$@" ;;
*" preset "* | *" enable "* | *" disable "* | *" is-enabled "*) exec /usr/bin/systemctl --root=/ "$@" ;; # only links in /etc
esac
verb='' prop='' named='' units='' quiet=''
while [ $# -gt 0 ]; do
	case "$1" in
	-P) prop=$2; shift ;;
	-p) named="$named $2"; shift ;;
	-q | --quiet) quiet=1 ;;
	-*) ;;
	*) if [ -z "$verb" ]; then verb=$1; else units="$units $1"; fi ;;
	esac
	shift
done
pid() { cat "$F/$1.pid" 2>/dev/null || echo 0; }
alive() { p=$(pid "$1"); [ "$p" != 0 ] && [ -e "/proc/$p/exe" ]; }
noted() { grep -qxF -- "$1" $F/others 2>/dev/null; }
state() { if noted "$1" || alive "$1"; then echo active; elif [ -e "$F/$1.pid" ]; then echo failed; else echo inactive; fi; }
forget() { rm -f "/run/fake/${1:?}.pid"; }
start() {
	[ -e "/usr/lib/systemd/system/$1" ] || { echo "Failed to start $1: Unit $1 not found." >&2; return 5; }
	! alive "$1" || return 0
	case "$1" in
	segap.service)
		u=$1
		set -- /usr/sbin/segapd run
		# As the unit says: a version before 0.9.5 runs as root.
		if grep -q '^User=segapduser' /usr/lib/systemd/system/segap.service; then
			rights=-all,+net_admin,+net_raw,+net_bind_service
			! grep -q '^ExecStartPre=.*folders.sh adopt' /usr/lib/systemd/system/segap.service || /usr/lib/segap/folders.sh adopt
			set -- setpriv --reuid=segapduser --regid=segapduser --init-groups --inh-caps=$rights --ambient-caps=$rights --bounding-set=$rights --no-new-privs "$@"
		fi
		set -- "$u" "$@" ;;
	segap-root.service) set -- "$1" /usr/sbin/segapd root-helper ;;
	segap-usbport.service)
		/usr/lib/segap/usbport-free > /dev/null || return 0
		[ ! -e $F/port-fails ] || { echo "Job for $1 failed." >&2; return 1; }
		noted "$1" || printf '%s\n' "$1" segap-usbport-watch.service >> $F/others
		return 0 ;;
	segap-heat.service) noted "$1" || echo "$1" >> $F/others; return 0 ;;
	segap-upgrade.service)
		[ -e /var/lib/segap-root/upgrade/plan ] || return 0
		# Restart=on-failure
		set -- "$1" sh -c 'until sh /var/lib/segap-root/upgrade/run.sh; do sleep 1; done' ;;
	*) return 0 ;;
	esac
	u=$1; shift
	setsid "$@" > "$F/$u.log" 2>&1 < /dev/null &
	echo $! > "$F/$u.pid"
	sleep 0.3
	alive "$u" || { echo "Job for $u failed." >&2; return 1; }
}
stop() {
	if alive "$1"; then
		p=$(pid "$1")
		[ "$1" != segap.service ] || SERVICE_RESULT=success timeout 30 /usr/sbin/segapd unit-stop > "$F/unit-stop.log" 2>&1
		kill "$p"
		for i in $(seq 50); do alive "$1" || break; sleep 0.1; done
		! alive "$1" || kill -9 "$p"
	fi
	forget "$1"
	! noted "$1" || { grep -vxF -- "$1" $F/others > $F/others.new; mv $F/others.new $F/others; }
}
rc=0
case "$verb" in
start) for u in $units; do start "$u" || rc=$?; done ;;
stop) for u in $units; do stop "$u"; done ;;
restart) for u in $units; do stop "$u"; start "$u" || rc=$?; done ;;
reset-failed) for u in $units; do alive "$u" || forget "$u"; done ;;
is-active) rc=3; for u in $units; do s=$(state "$u"); [ -n "$quiet" ] || echo "$s"; [ "$s" != active ] || rc=0; done ;;
show) for u in $units; do
	case "$prop" in ActiveState) state "$u" ;; MainPID) pid "$u" ;; esac
	for p in $named; do case "$p" in ActiveState) v=$(state "$u") ;; MainPID) v=$(pid "$u") ;; *) v='' ;; esac; echo "$p=$v"; done
done ;;
esac
exit $rc
END
	chmod 755 /usr/local/sbin/systemctl
	# apt gives dpkg a PATH of its own.
	echo 'DPkg::Path "/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin";' > /etc/apt/apt.conf.d/99segap-test
	# They would ask a running udev and systemd-networkd.
	printf '#!/bin/sh\necho "udevadm $*" >> /run/fake/calls\n' > /usr/local/sbin/udevadm
	printf '#!/bin/sh\necho "networkctl $*:" $(ls /etc/systemd/network) >> /run/fake/calls\n' > /usr/local/sbin/networkctl
	chmod 755 /usr/local/sbin/udevadm /usr/local/sbin/networkctl
}

segap_state() { /usr/local/sbin/systemctl show -P ActiveState segap.service; }

# snapshot <file>: every file, folder and link with its mode, owner and content, but what apt and the test itself change.
snapshot() {
	skip='-path /proc -o -path /sys -o -path /dev -o -path /src -o -path /tmp -o -path /run/fake -o -path /var/lib/dpkg
		-o -path /var/log -o -path /var/cache/apt -o -path /var/cache/debconf -o -path /var/lib/apt -o -path /root
		-o -path /etc/.pwd.lock -o -path /etc/passwd- -o -path /etc/shadow- -o -path /etc/group- -o -path /etc/gshadow- -o -path /etc/subuid- -o -path /etc/subgid-'
	{
		# shellcheck disable=SC2086
		find / -xdev \( $skip \) -prune -o -printf '%y %m %U:%G %p %l\n'
		# shellcheck disable=SC2086
		find / -xdev \( $skip \) -prune -o -type f -print0 | xargs -0 sha256sum
	} 2>/dev/null | LC_ALL=C sort > "$1"
}

# github: github.com and api.github.com on this container, with a certificate the container trusts. Its files: /tmp/hub.
# A file with a second one named "<name>.cut" beside it is sent only by half, with "<name>.endless" it never ends.
github() {
	pkill -f /tmp/ca/hub.py # of a test before this one
	find /tmp/hub /tmp/ca -delete 2>/dev/null
	mkdir -p /tmp/hub /tmp/ca
	(
		cd /tmp/ca || exit
		openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=test CA" -keyout ca.key -out ca.crt
		openssl req -newkey rsa:2048 -nodes -subj /CN=github.com -keyout hub.key -out hub.csr
		printf 'subjectAltName=DNS:github.com,DNS:api.github.com\n' > ext
		openssl x509 -req -in hub.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile ext -out hub.crt
	) > /dev/null 2>&1
	cp /tmp/ca/ca.crt /usr/local/share/ca-certificates/segap-test.crt
	update-ca-certificates > /dev/null 2>&1
	echo "127.0.0.1 github.com api.github.com" >> /etc/hosts
	cat > /tmp/ca/hub.py <<'END'
import http.server, os, ssl, sys
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def do_GET(self):
        path = self.path
        if path.startswith("/repos/"):
            path = "/api/page" + (path.split("&page=")[1] if "&page=" in path else "1")
        name = "/tmp/hub" + path.split("?")[0]
        if not os.path.isfile(name):
            self.send_response(404); self.send_header("Content-Length", "0"); self.end_headers(); return
        data = open(name, "rb").read()
        if path.startswith("/oshri-almog/") and "?" not in path:  # as GitHub does
            to = open("/tmp/hub/redirect").read().strip() if os.path.exists("/tmp/hub/redirect") else "https://github.com"
            self.send_response(302); self.send_header("Location", to + path + "?signed")
            self.send_header("Content-Length", "0"); self.end_headers(); return
        if os.path.exists(name + ".endless"):
            self.send_response(200); self.send_header("Connection", "close"); self.end_headers()
            while True: self.wfile.write(b"x" * 65536)
        self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers()
        if os.path.exists(name + ".cut"):
            self.wfile.write(data[:len(data) // 2]); self.wfile.flush(); self.close_connection = True; return
        self.wfile.write(data)
    def log_message(self, *a): pass
s = http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H)
if sys.argv[2] == "tls":
    c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain("/tmp/ca/hub.crt", "/tmp/ca/hub.key")
    s.socket = c.wrap_socket(s.socket, server_side=True)
s.serve_forever()
END
	python3 /tmp/ca/hub.py 443 tls > /tmp/hub.log 2>&1 &
	python3 /tmp/ca/hub.py 80 plain > /tmp/hub80.log 2>&1 &
	sleep 1
}

HUBDIR=/tmp/hub/oshri-almog/SegAP/releases/download
# release <version> <file>: a release linux-v<version> with that file as its amd64 package.
release() {
	d=$HUBDIR/linux-v$1
	mkdir -p "$d"
	cp "$2" "$d/segap_$1_amd64.deb"
	(cd "$d" && sha256sum segap_*.deb > SHA256SUMS)
}

# variant <from .deb> <version> <to .deb> <shell commands>: the package changed: the commands run in its unpacked folder.
variant() {
	v=$(mktemp -d)
	dpkg-deb -R "$1" "$v/x"
	sed -i "s/^Version: .*/Version: $2/" "$v/x/DEBIAN/control"
	(cd "$v/x" && eval "$4" && find usr -type f | sort | xargs md5sum > DEBIAN/md5sums)
	dpkg-deb --root-owner-group -Znone -b "$v/x" "$3" > /dev/null
	rm -rf "${v:?}"
}
