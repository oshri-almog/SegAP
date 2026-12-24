#!/bin/sh
# SegAP: fastcall.sh <method> [params JSON]: segapd's local API over HTTP on 127.0.0.1, without starting segapd
# (unpacking it takes about 0.7 s on a MIPS router). The request goes through BusyBox nc (about 10 ms), else
# uclient-fetch (0.3-0.4 s: it loads its TLS libraries). The token segapd wrote at its start goes in the request
# body, in a 0600 file: never on a command line.
#   exit 0: segapd answered; its result is printed
#   exit 1: segapd didn't serve the call (not running, not connected, or it refused the request: nothing ran) -
#           the caller may run segapd instead
#   exit 2: segapd answered with an error (printed on stderr), or the call may have run without an answer (a
#           connection cut, a time-out): it must not be sent again
D=/var/run/segapd
method=$1
params=${2:-"{}"}
case "$method" in ''|*[!a-z_-]*) exit 1 ;; esac
[ -r "$D/token" ] || exit 1
tok=$(cat "$D/token")
port=$(cat "$D/port" 2>/dev/null)
case "$port" in ''|*[!0-9]*) port=7380 ;; esac
# The daemon listens on 127.0.0.1:<port> (/proc/net/tcp: the address in host byte order, state 0A).
hex=$(printf ':%04X 00000000:0000 0A' "$port")
grep -q -e "0100007F$hex" -e "7F000001$hex" /proc/net/tcp 2>/dev/null || exit 1
NC=
for x in /usr/bin/nc /bin/nc; do [ -x "$x" ] && { NC=$x; break; }; done
[ -n "$NC" ] || [ -x /bin/uclient-fetch ] || exit 1
body=$(mktemp "$D/body.XXXXXX") || exit 1
printf '{"token":"%s","params":%s}' "$tok" "$params" > "$body"

if [ -n "$NC" ]; then
	req=$(mktemp "$D/req.XXXXXX") || { rm -f "$body"; exit 1; }
	{
		printf 'POST /ctl/%s HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: %s\r\n\r\n' \
			"$method" "$(wc -c < "$body" | tr -d ' ')"
		cat "$body"
	} > "$req"
	T=
	command -v timeout >/dev/null 2>&1 && T="timeout 30"
	resp=$($T "$NC" 127.0.0.1 "$port" < "$req" 2>"$req.err")
	err=$(cat "$req.err" 2>/dev/null)
	rm -f "$body" "$req" "$req.err"
	if [ -z "$resp" ]; then
		case "$err" in *"can't connect"*) exit 1 ;; esac
		echo "segapd closed the connection without an answer" >&2
		exit 2
	fi
	code=$(printf '%s\n' "$resp" | head -n 1 | cut -d ' ' -f 2)
	case "$code" in
		200) ;;
		4??) exit 1 ;;
		*) echo "segapd's local API answered: $code" >&2; exit 2 ;;
	esac
	out=$(printf '%s\n' "$resp" | tr -d '\r' | sed '1,/^$/d')
else
	out=$(/bin/uclient-fetch -q -T 30 -O - --post-file="$body" "http://127.0.0.1:$port/ctl/$method" 2>/dev/null)
	rc=$?
	rm -f "$body"
	case $rc in
		0) ;;
		8) exit 1 ;;
		*) echo "uclient-fetch exit $rc" >&2; exit 2 ;;
	esac
fi
case "$out" in
	'{"result":'*) printf '%s\n' "$out"; exit 0 ;;
esac
printf '%s\n' "$out" >&2
exit 2
