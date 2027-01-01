#!/bin/sh
# The web server of the real program with the real root helper, against curl, openssl and Chromium. Only for a throw-away
# debian:trixie container (NET_ADMIN and SYS_ADMIN for its network namespaces). Before it, in golang:alpine, in segapd/:
#
#	cp -r <the GUI's build> internal/web/dist && CGO_ENABLED=0 go build -tags webui -o dist/segapd-pi-gui ./cmd/segapd-pi
#	rm -r internal/web/dist; cp -r internal/web/testdata/page internal/web/dist
#	CGO_ENABLED=0 go build -tags webui -o dist/segapd-pi-page ./cmd/segapd-pi; rm -r internal/web/dist
#
# then here: sh internal/web/testdata/real.sh
set -u
[ -e /.dockerenv ] || { echo "only in a container" >&2; exit 1; }
cd "$(dirname "$0")/../../.."
P1=test-only-Password-1
P2='test only "P" \2 <x>'
fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }
is() { [ "$2" = "$3" ] && ok "$1" || bad "$1: '$2', not '$3'"; }
has() { case $2 in *"$3"*) ok "$1" ;; *) bad "$1: '$2'" ;; esac; }
hasnt() { case $2 in *"$3"*) bad "$1: '$2'" ;; *) ok "$1" ;; esac; }
json() { perl -MJSON::PP -0777 -ne 'my $v = eval { decode_json($_) }; for my $k (split /\./, $ENV{K}) { $v = ref $v eq "ARRAY" ? $v->[$k] : ref $v eq "HASH" ? $v->{$k} : undef } binmode STDOUT, ":utf8"; print ref $v ? $v ? "true" : "false" : $v // ""'; }
get() { K=$1 json; }

F=../package/linux/root/files
install -m 755 dist/segapd-pi-gui /usr/sbin/segapd
install -D -m 755 $F/usr/lib/segap/account.sh /usr/lib/segap/account.sh
/usr/lib/segap/account.sh segapduser
/usr/lib/segap/account.sh segapmanaguser
mkdir -p /etc/segap /run/segap
chmod 700 /etc/segap /run/segap

echo "== networks: a visitor on a VLAN port, a device in a SegAP network, one in Docker's"
wire() { # namespace, bridge or "", the device here, address here, address there
	ip netns add "$1"
	ip link add "v$1" type veth peer name p0 netns "$1"
	ip link set "v$1" up
	ip -n "$1" link set lo up
	ip -n "$1" link set p0 up
	if [ -n "$2" ]; then
		ip link add "$2" type bridge
		ip link set "$2" up
		ip link set "v$1" master "$2"
		ip addr add "$3/24" dev "$2"
		ip -n "$1" addr add "$4/24" dev p0
	else
		ip link add link "v$1" name "v$1.7" type vlan id 7
		ip link set "v$1.7" up
		ip -n "$1" link add link p0 name p0.7 type vlan id 7
		ip -n "$1" link set p0.7 up
		ip addr add "$3/24" dev "v$1.7"
		ip -n "$1" addr add "$4/24" dev p0.7
	fi
	ip -n "$1" route add default via "$3"
}
wire visitor "" 10.7.7.1 10.7.7.2
wire guest br-sg-g1 10.77.1.1 10.77.1.2
wire docked docker0 10.99.1.1 10.99.1.2
OWN=$(ip -4 -o addr show eth0 | awk '{sub("/.*","",$4); print $4}')
V="ip netns exec visitor"
U=https://10.7.7.1:8443

segapd root-helper >/tmp/helper.log 2>&1 &
HELPER=$!
sleep 1
segapd run >/tmp/segapd.log 2>&1 &
DAEMON=$!
for i in 1 2 3 4 5 6 7 8 9 10; do $V curl -sk -o /dev/null $U/ && break; sleep 1; done
grep "web:" /tmp/segapd.log

H="-H content-type:application/json -H x-requested-with:segap-ui"
api() { p=$1; shift; $V curl -sk -m 60 $H -b /tmp/jar -c /tmp/jar --data-binary @- "$@" "$U/api/$p"; }

echo "== where it listens"
is "the visitor gets the page" "$($V curl -sk -o /tmp/index -w '%{http_code}' $U/)" 200
has "it is the GUI" "$(cat /tmp/index)" 'id="root"'
is "programs on the device, by its address" "$(curl -sk -o /dev/null -w '%{http_code}' https://$OWN:8443/)" 200
closed() { # what, namespace, address
	rm -f "/tmp/$2.pcap" # tcpdump's own user made it: a second one could not write to it
	ip netns exec "$2" tcpdump -U -i p0 -nn -w "/tmp/$2.pcap" "tcp port 8443" >/dev/null 2>&1 &
	T=$!
	sleep 1
	c=$(ip netns exec "$2" curl -sk -m 5 -o /dev/null -w '%{http_code} %{exitcode}' "https://$3:8443/")
	sleep 1
	kill -INT $T
	wait $T
	# What came back: only packets that refuse, no handshake and no data.
	back=$(tcpdump -nn -r "/tmp/$2.pcap" "src host $3" 2>/dev/null)
	is "$1: refused" "$c" "000 7"
	[ -n "$(tcpdump -nn -r "/tmp/$2.pcap" "dst host $3" 2>/dev/null)" ] && ok "$1: the question was recorded" || bad "$1: nothing was recorded"
	if [ -n "$back" ] && ! echo "$back" | grep -qv 'Flags \[R'; then ok "$1: nothing but a reset came back"; else bad "$1: '$back'"; fi
}
closed "a SegAP network, its own gateway" guest 10.77.1.1
closed "a SegAP network, the device's home address" guest "$OWN"
closed "a SegAP network, the visitor's side" guest 10.7.7.1
closed "Docker, its gateway" docked 10.99.1.1
closed "Docker, the device's home address" docked "$OWN"
is "not on 127.0.0.1" "$(curl -sk -m 5 -o /dev/null -w '%{exitcode}' https://127.0.0.1:8443/)" 7
ip addr add 10.7.7.9/24 dev vvisitor.7
sleep 7
is "a new address is served without a restart" "$($V curl -sk -o /dev/null -w '%{http_code}' https://10.7.7.9:8443/)" 200
ip addr del 10.7.7.9/24 dev vvisitor.7
sleep 7
ss -Hltn "sport = :8443" | grep -q 10.7.7.9 && bad "still listening on an address that is gone" || ok "an address that is gone is let go"

echo "== HTTPS"
echo | $V openssl s_client -connect 10.7.7.1:8443 2>/dev/null >/tmp/tls
$V sh -c "echo | openssl s_client -connect 10.7.7.1:8443 2>/dev/null" | openssl x509 -noout -fingerprint -sha256 -text >/tmp/cert
grep -E "Not (Before|After)|Public-Key|DNS:" /tmp/cert
PRINT=$(sed -n 's/.*Fingerprint=//p' /tmp/cert)
has "the certificate names the page's address" "$(cat /tmp/cert)" "Address:10.7.7.1,"
hasnt "but no SegAP network" "$(cat /tmp/cert)" "10.77.1.1"
hasnt "and not Docker's" "$(cat /tmp/cert)" "10.99.1.1"
is "the key's file" "$(stat -c '%a %U' /etc/segap/tls /etc/segap/tls/webui.pem | tr '\n' ' ')" "700 root 600 root "
$V sh -c "echo | openssl s_client -connect 10.7.7.1:8443 -tls1_1 -cipher 'ALL:@SECLEVEL=0'" >/tmp/old 2>&1 && bad "TLS 1.1 is taken" || ok "TLS 1.1 is refused"
$V sh -c "echo | openssl s_client -connect 10.7.7.1:8443 -tls1_2" 2>/dev/null | grep -q "Protocol *: TLSv1.2" && ok "TLS 1.2 is taken" || bad "TLS 1.2"
has "plain HTTP gets an error" "$($V curl -s -i http://10.7.7.1:8443/ | head -n 1)" " 400 "

echo "== requests"
$V curl -sk -D - -o /dev/null $U/ | grep -iE "^(content-security|x-|referrer|cache|cross)"
is "another Host" "$($V curl -sk -o /dev/null -w '%{http_code}' -H 'Host: evil.example:8443' $U/)" 421
is "a path out of the files" "$($V curl -sk --path-as-is $U/../../../../etc/passwd | head -c 15)" "<!doctype html>"
is "no such asset" "$($V curl -sk -o /dev/null -w '%{http_code}' $U/assets/x.js)" 404
JS=$(sed -n 's/.*src="\([^"]*\.js\)".*/\1/p' /tmp/index)
$V curl -sk -D - -o /tmp/gui.js -H 'Accept-Encoding: gzip' "$U$JS" | grep -iE "^(HTTP|cache|content-(type|enc|len))"

# held: another program has the lock of the system's password files (lckpwdf) until free.
held() {
	rm -f /tmp/held
	perl -MFcntl -e '$l = pack("s s x4 q q i x4", F_WRLCK, 0, 0, 0, 0); open(F, "+>>", "/etc/.pwd.lock") or die; fcntl(F, F_SETLKW, $l) or die; open(G, ">", "/tmp/held"); sleep 100' &
	HOLDER=$!
	for i in 1 2 3 4 5; do [ -e /tmp/held ] && return; sleep 1; done
	bad "can't hold the lock"
}
free() { kill $HOLDER; wait $HOLDER 2>/dev/null; }

echo "== the first password, with the real helper"
is "state" "$($V curl -sk $U/api/session | get state)" setup
CODE=$(segapd webui setup-code)
is "a wrong code" "$(printf '{"code":"AAAA-AAAA-AA","password":"%s"}' "$P1" | api setup | get code)" wrong_code
held
printf '{"code":"%s","password":"%s"}' "$CODE" "$P1" | api setup -o /tmp/busy -w '%{http_code}' >/tmp/code &
SET=$!
sleep 8
is "a request while the helper waits" "$($V curl -sk -o /tmp/other -w '%{http_code}' $U/api/session) $(get code </tmp/other)" "423 busy"
wait $SET
is "the right one, but another program has the password files" "$(cat /tmp/code) $(get code </tmp/busy)" "423 busy"
has "it says what to do" "$(get error </tmp/busy)" "Try again"
free
is "the right one" "$(printf '{"code":"%s","password":"%s"}' "$CODE" "$P1" | api setup | get state)" ok
is "used up" "$(printf '{"code":"%s","password":"%s"}' "$CODE" "$P1" | api setup | get code)" already_set
printf '%s\0' "$P1" | /usr/sbin/unix_chkpwd segapduser nonull && ok "Debian has it" || bad "Debian doesn't have it"
is "logged in" "$($V curl -sk -b /tmp/jar $U/api/session | get state)" ok
is "the fingerprint is the certificate's" "$($V curl -sk -b /tmp/jar $U/api/session | get fingerprint)" "$PRINT"
is "no cookie, no session" "$($V curl -sk $U/api/session)" '{"state":"login","version":"dev"}'

echo "== methods"
is "status" "$(echo '{}' | api rpc/status | get state)" stopped
C=$(echo '{}' | api rpc/config_get)
is "Wi-Fi passwords are masked" "$(echo "$C" | get config.groups.0.password)" "••••••"
WIFI=$(K=groups.0.password json </etc/segap/config.json)
is "secret_get gives one" "$(echo '{"kind":"network","id":"g1"}' | api rpc/secret_get | get secret)" "$WIFI"
hasnt "no Wi-Fi password in the settings" "$C" "$WIFI"
for m in confirm usb_console teardown upgrade usb_hotplug; do is "$m" "$(echo '{}' | api rpc/$m | get code)" not_allowed; done
is "upgrade_release with base" "$(echo '{"version":"1.0.0-1","base":"https://x.example"}' | api rpc/upgrade_release | get error)" "upgrade_release: base is unknown"
is "without the header" "$(echo '{}' | $V curl -sk -b /tmp/jar -H content-type:application/json --data-binary @- -o /dev/null -w '%{http_code}' $U/api/rpc/status)" 403
is "from another site" "$(echo '{}' | api rpc/status -H 'Origin: https://evil.example' | get code)" cross_site
head -c 700000 /dev/zero | tr '\0' ' ' | api rpc/validate -o /tmp/big -w '%{http_code}' >/tmp/code
is "700 KB" "$(cat /tmp/code)" 413
echo "$C" | perl -MJSON::PP -0777 -ne 'my $c = decode_json($_); print encode_json({config => $c->{config}, baseRev => "x"})' | api rpc/apply >/tmp/conflict
is "an old revision" "$(get code </tmp/conflict)" conflict
hasnt "its answer is masked, too" "$(cat /tmp/conflict)" "$WIFI"
echo "$C" | perl -MJSON::PP -0777 -ne 'my $c = decode_json($_); print encode_json({config => $c->{config}})' | api rpc/validate >/tmp/valid
echo "note validate says: $(head -c 300 /tmp/valid)"

echo "== passwords"
cp /tmp/jar /tmp/jar.before
printf '%s' "$P1" >/tmp/p1; printf '%s' "$P2" >/tmp/p2
change() { perl -MJSON::PP -e 'local $/; my @p = map { open my $f, "<", $_; <$f> } @ARGV; print encode_json({current => $p[0], new => $p[1]})' "$1" "$2"; }
held
is "a change while another program has the password files" "$(change /tmp/p1 /tmp/p2 | api password | get code)" busy
is "the session stays" "$($V curl -sk -b /tmp/jar $U/api/session | get state)" ok
free
is "changed on the page" "$(change /tmp/p1 /tmp/p2 | api password | get state)" ok
printf '%s\0' "$P2" | /usr/sbin/unix_chkpwd segapduser nonull && ok "Debian has it, signs included" || bad "Debian doesn't have it"
is "the session of before has ended" "$($V curl -sk -b /tmp/jar.before $U/api/session | get state)" login
is "the new one is there" "$($V curl -sk -b /tmp/jar $U/api/session | get state)" ok
echo "$P1" | segapd passwd >/dev/null
sleep 3
is "sudo segapd passwd ends it" "$($V curl -sk -b /tmp/jar $U/api/session | get state)" login
for i in 1 2 3 4 5; do printf '{"password":"wrong-%s"}' $i | api login; echo; done
is "then a wait" "$(printf '{"password":"%s"}' "$P1" | api login | get code)" wait
sleep 3
is "and in again" "$(printf '{"password":"%s"}' "$P1" | api login | get state)" ok
kill $HELPER; wait $HELPER 2>/dev/null
sleep 3
is "without the helper" "$($V curl -sk -b /tmp/jar -o /tmp/gone -w '%{http_code}' $U/api/session) $(get code </tmp/gone)" "503 helper"
is "no login either" "$(printf '{"password":"%s"}' "$P1" | api login | get code)" helper
segapd root-helper >>/tmp/helper.log 2>&1 &
sleep 3
is "with it again" "$($V curl -sk -b /tmp/jar $U/api/session | get state)" ok
cp /tmp/jar /tmp/jar.stolen
echo '{}' | api logout >/dev/null
is "a stolen cookie after the logout" "$($V curl -sk -b /tmp/jar.stolen $U/api/session | get state)" login

echo "== many and slow connections"
$V perl -MIO::Socket::INET -e '
	my @c = map { IO::Socket::INET->new(PeerAddr => "10.7.7.1:8443", Timeout => 3) } 1 .. 60;
	sleep 1; my $open = 0;
	for (@c) { next unless $_; $_->blocking(0); my $n = sysread $_, my $b, 1; $open++ if !defined $n && $!{EAGAIN} }
	print "$open\n"; $| = 1; sleep 14; my $left = 0;
	for (@c) { next unless $_; my $n = sysread $_, my $b, 1; $left++ if !defined $n && $!{EAGAIN} }
	print "$left\n"' >/tmp/many &
M=$!
sleep 4
is "another visitor during that" "$(curl -sk -m 5 -o /dev/null -w '%{http_code}' https://$OWN:8443/)" 200
wait $M
is "of 60 connections that say nothing stay, and after 14 s" "$(tr '\n' ' ' </tmp/many)" "20 0 "

echo "== a real browser"
browse() { # url: the page after its scripts ran, and what the browser complained about
	timeout 120 chromium --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --ignore-certificate-errors --user-data-dir=/tmp/chrome \
		--enable-logging=stderr --v=0 --virtual-time-budget=20000 --dump-dom "$1" 2>/tmp/chrome.log
}
swap() { # to another build of segapd; the logins stay
	kill $DAEMON; wait $DAEMON 2>/dev/null
	install -m 755 "$1" /usr/sbin/segapd
	segapd run >>/tmp/segapd.log 2>&1 &
	DAEMON=$!
	sleep 4
}
if command -v chromium >/dev/null; then
	browse "https://$OWN:8443/" >/tmp/dom
	grep -E "CONSOLE" /tmp/chrome.log | cut -c1-300
	grep -q "Content Security Policy" /tmp/chrome.log && bad "the GUI breaks the page's policy" || ok "the GUI runs within the page's policy"
	grep -q 'data-mantine' /tmp/dom && ok "the GUI drew itself" || bad "the GUI didn't draw: $(head -c 400 /tmp/dom)"
	swap dist/segapd-pi-page
	browse "https://$OWN:8443/?p=$P1" >/tmp/dom
	OUT=$(sed -n '/<pre id="out">/,/<\/pre>/p' /tmp/dom | sed 's/<[^>]*>//g')
	echo "$OUT"
	for w in inline-script=blocked "inline-style=123px 77px" eval=blocked other-host=blocked before=login "login=200 ok" after=ok cookie-in-script=hidden status=200 \
		password=•••••• no-header=403 logout=200 end=login; do has "browser: $w" "$OUT" "$w"; done
	# Logged in with that page, the GUI has the session: its pages.
	browse "https://$OWN:8443/?stay=1&p=$P1" >/tmp/dom
	swap dist/segapd-pi-gui
	for p in "" status devices networks usb wifi profiles fixed tailscale management system logs; do
		browse "https://$OWN:8443/#/$p" >/tmp/dom
		echo "page '$p': $(perl -0777 -ne 's/<(style|script).*?<\/\1>//gs; s/<[^>]*>/ /g; s/\s+/ /g; print substr($_, 0, 260)' /tmp/dom)"
		grep "CONSOLE" /tmp/chrome.log | cut -c1-300
		grep -q "Content Security Policy" /tmp/chrome.log && bad "page '$p' breaks the policy" || ok "page '$p' is within the policy"
	done
else
	echo "note no chromium here: not tried"
fi

echo "== as segapduser, with the network rights only"
kill $DAEMON; wait $DAEMON 2>/dev/null
rm -f /run/segapd.sock
chown -R segapduser: /etc/segap /run/segap
chmod 1777 /run # the local API's socket still is there
NET=+net_admin,+net_raw
setpriv --reuid=segapduser --regid="$(id -g segapduser)" --init-groups --bounding-set=-all,$NET --inh-caps=-all,$NET --ambient-caps=-all,$NET --no-new-privs \
	segapd run >>/tmp/segapd.log 2>&1 &
DAEMON=$!
sleep 5
is "whose process it is" "$(stat -c %U /proc/$DAEMON)" segapduser
is "the visitor gets the page" "$($V curl -sk -o /dev/null -w '%{http_code}' $U/)" 200
is "the same certificate" "$($V sh -c "echo | openssl s_client -connect 10.7.7.1:8443 2>/dev/null" | openssl x509 -noout -fingerprint -sha256 | sed 's/.*=//')" "$PRINT"
rm -f /tmp/jar
is "a login" "$(printf '{"password":"%s"}' "$P1" | api login | get state)" ok
closed "a SegAP network, its own gateway" guest 10.77.1.1
closed "a SegAP network, the device's home address" guest "$OWN"
closed "Docker, the device's home address" docked "$OWN"

echo "== secrets"
kill $DAEMON; wait $DAEMON 2>/dev/null
for s in "$P1" "$P2" "$CODE" "$WIFI" wrong-1; do
	grep -qF -- "$s" /tmp/segapd.log /tmp/helper.log && bad "'$s' is in a log" || ok "not in a log"
	grep -rqF -- "$s" /run/segap /etc/segap/webui* /var/lib/segap-root 2>/dev/null && bad "'$s' is in a file" || ok "not in a file of the web server"
done
stat -c '%a %n' /etc/segap/* /run/segap/webui*
grep "web:" /tmp/segapd.log | tail -n 30
[ $fail = 0 ] && echo "ALL OK" || echo "SOMETHING FAILED"
exit $fail
