#!/bin/bash
# The real Tailscale that SegAP downloads, in the version it is made for, without the internet and without a login: it starts for a
# network, in its own view and with two rights, and takes settings. And the Pi's own node, which is the way to a management server: with
# the real one that far, and with the stand-in (guest/tailscale.py) up to a server behind Tailscale.
# limit: 620
. /lab/guest/lib.sh
REAL=/var/lib/segap/tailscale
V=1.106.6

# The lab's view of the radios covers a part of /sys, and then the kernel gives a namespace no /sys of its own, which the real one needs.
usb_view off
until_ 20 online || fail "the Pi has no connection"
own_wifi > /dev/null || fail "the Pi's own Wi-Fi doesn't connect"
yes_ "(the real one is here)" test -x /lab/tailscale/tailscaled
install -d -o segapduser -g segapduser $REAL
install -o segapduser -g segapduser -m 755 /lab/tailscale/tailscale /lab/tailscale/tailscaled $REAL
echo $V > $REAL/version
yes_ "a network that shares its subnet" setup "$(config '{}' "$(network 1 first-password '{"shareSubnet": true}')")" "$(jq -nc --arg a $AP1_MAC '{country: "DE", radios: {"2g": $a}}')"
S=/run/segap/ts/g1/own/tailscaled.sock
yes_ "its Tailscale runs" until_ 60 test -S $S
yes_ "and waits for a login" until_ 60 ts_is g1 .state NeedsLogin
P=$(node_pid g1)
is "it is the real one" "$(ts_ g1 .version) $(tr '\0' '\n' < "/proc/$P/cmdline" | head -n 1)" "$V $REAL/tailscaled"
is "as segapduser, with two rights" "$(stat -c %U "/proc/$P") $(sed -n 's/^CapEff:[[:space:]]*//p' "/proc/$P/status")" "segapduser 0000000000003000"
is "it sees neither SegAP's settings nor its sockets" "$(ls "/proc/$P/root/etc/segap" "/proc/$P/root/run/segap-root" "/proc/$P/root/run/segap/segapd.sock" 2>/dev/null)" ""
is "it has its interface" "$(nsenter --net="/proc/$P/ns/net" ip -o link show tailscale0 | wc -l)" 1
is "the Pi has none of it" "$(ls /sys/class/net | grep -c tailscale)" 0
yes_ "it takes settings" setpriv --reuid=segapduser --regid=segapduser --init-groups $REAL/tailscale --socket=$S set --hostname=lab --advertise-routes=10.99.1.0/24
for s in 12 40; do
	kill -STOP "$P"; sleep $s; kill -CONT "$P"
	sleep 12
	is "silent for $s seconds: then it is there as before" "$(ts_ g1 '"\(.state) \(.error)"') $(node_pid g1)" "NeedsLogin null $P"
done
yes_ "after kill -9 it comes back" sh -c "kill -9 $P; for i in \$(seq 40); do sleep 1; p=\$(cat /run/segap/ts/g1/pid 2>/dev/null) && [ \"\$p\" != $P ] && [ -S $S ] && exit 0; done; exit 1"
note "$(grep -ciE 'operation not permitted' /run/segap/ts/g1/tailscaled.log) lines 'not permitted': $(grep -iE 'operation not permitted' /run/segap/ts/g1/tailscaled.log | sed 's/^[0-9/]* [0-9:]* //' | sort | uniq -c | head -n 4 | tr '\n' '|')"
until_ 30 sh -c "segapd ctl status | jq -e '.groups[0].ts.memMB'"
note "memory: $(ts_ g1 .memMB) MB"
yes_ "stop" ctl stop
is "nothing is left" "$(pgrep -fa 'tailscaled|sleep infinity'; ls -d /sys/class/net/sg1 2>/dev/null)" ""

echo "== what an older SegAP's Tailscale, which runs as root, finds of a login"
L=$T/old/var/lib/segap/ts # (only such a folder is cleaned)
mkdir -p $L/g1
python3 -Ic 'import base64, json, sys
key = "privkey:" + "0123456789abcdef" * 4
prefs = {"ControlURL": "https://controlplane.tailscale.com", "RouteAll": False, "CorpDNS": False, "RunSSH": True, "WantRunning": True, "Hostname": "segap-lab",
  "NetfilterMode": 0, "Config": {"PrivateNodeKey": key, "UserProfile": {"ID": 1, "LoginName": "lab@example.com"}, "NodeID": "nLABCNTRL"}}
t = {"_machinekey": key, "_current-profile": "profile-1ab0", "profile-1ab0": json.dumps(prefs), "_profiles": json.dumps({"1ab0": {"ID": "1ab0",
  "Name": "lab@example.com", "Key": "profile-1ab0", "NodeID": "nLABCNTRL", "UserProfile": {"ID": 1, "LoginName": "lab@example.com"}}})}
json.dump({k: base64.b64encode(v.encode()).decode() for k, v in t.items()}, open(sys.argv[1], "w"))' $L/g1/tailscaled.state
# as_root: what the real one, as root, makes of the file: does it let others in by SSH, its name, its key.
as_root() {
	$REAL/tailscaled --tun=userspace-networking --statedir=$L/g1 --socket=$L/socket --no-logs-no-support > $L/log 2>&1 &
	until_ 20 $REAL/tailscale --socket=$L/socket debug prefs
	$REAL/tailscale --socket=$L/socket debug prefs | jq -r '"\(.RunSSH) \(.Hostname)"'
	grep -o 'n=\[[^]]*\] u="[^"]*"' $L/log | head -n 1
	kill $!; wait $! 2> /dev/null
}
as_root > $T/before
is "(the real one would let the tailnet in)" "$(head -n 1 $T/before)" "true segap-lab"
yes_ "the package cleans it" segapd root-logins $L
as_root > $T/after
is "nobody is let in, and it is the same login" "$(cat $T/after)" "$(sed 's/^true /false /' $T/before)"
is "(which has a key)" "$(grep -c 'n=\[.....\] u="lab@example.com"' $T/after)" 1

echo "== the Pi's own node"
# What an enrollment through a public address leaves. The server is behind Tailscale, at the exit node's address.
enrolled() {
	jq -nc --arg until "$(date -u -d '+1 day' +%Y-%m-%dT%H:%M:%SZ)" '{serverUrl: "http://100.101.102.103:8088", deviceId: "lab", token: "lab", serverName: "Lab",
		enabled: true, routerNode: true, routerHostname: "segap-lab", routerKey: "tskey-stand-in-0001", routerKeyUntil: $until}' > /etc/segap/mgmt.json
}
own() { ctl mgmt_status | jq -r ".routerNode | $1"; }
own_is() { [ "$(own "$1")" = "$2" ]; }
enrolled
systemctl restart segap
yes_ "the real one runs" until_ 60 test -S /run/segap/router/tailscaled.sock
R=$(cat /run/segap/router/pid)
is "as segapduser, with segapd's three rights" "$(stat -c %U "/proc/$R") $(sed -n 's/^CapEff:[[:space:]]*//p' "/proc/$R/status")" "segapduser 0000000000003400"
yes_ "it has made its interface and its rules" until_ 20 sh -c 'ip link show tailscale0 && ip rule | grep -q "lookup 52"'
note "state: $(own .state)"
rm -f /etc/segap/mgmt.json
systemctl restart segap
yes_ "without an enrollment it goes" until_ 40 sh -c '! pgrep -f "[t]ailscaled" && ! ip link show tailscale0'

rm -rf /var/lib/segap/ts/router # the real one's
stand_in
exit_on
in_ inet setsid python3 -I -c '
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        open("/run/lab/server.txt", "a").write(self.client_address[0] + " " + self.path + "\n")
        self.send_error(503)
    do_POST = do_GET
http.server.HTTPServer(("0.0.0.0", 8088), H).serve_forever()' > /run/lab/server.log 2>&1 < /dev/null &
enrolled
systemctl restart segap
yes_ "the stand-in signs in with the enrollment's key" until_ 60 own_is .state Running
yes_ "segapd asks the server, from its Tailscale address" until_ 60 grep -q "^$(own .ip) " /run/lab/server.txt
ID=$(own .nodeId)
OLD=$(main_pid); R=$(cat /run/segap/router/pid); kill -9 "$OLD"
yes_ "segapd is killed: back" until_ 40 own_is .state Running
is "with the same Tailscale" "$(cat /run/segap/router/pid) $(own .nodeId)" "$R $ID"
yes_ "stopped as a service" systemctl stop segap
until_ 5 sh -c '! pgrep -f "[t]ailscaled"' # systemd collects what has ended
is "nothing of it is left" "$(pgrep -fa tailscaled; ip rule | grep -E '^(898|899):')" ""
systemctl reset-failed segap # so many starts in two minutes are this test's
yes_ "started" systemctl start segap
yes_ "it runs again" until_ 60 own_is .state Running
is "as the same machine" "$(own .nodeId)" "$ID"
end
