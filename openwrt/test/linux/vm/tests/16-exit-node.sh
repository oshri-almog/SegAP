#!/bin/bash
# A network with an exit node, with a stand-in for Tailscale (guest/tailscale.py). Its internet goes through the exit node. While that
# can't be used, the network has the normal internet, as on a router, and the status says so. Its Tailscale runs without any right on
# the Pi and sees nothing of SegAP's; it outlives segapd, and comes back when it, or its namespace, is killed.
# On a device that forbids user namespaces it can't run at all: then the network has no internet, and the status says why.
# limit: 1200
. /lab/guest/lib.sh

until_ 20 online || fail "the Pi has no connection"
own_wifi > /dev/null || fail "the Pi's own Wi-Fi doesn't connect"
stand_in
exit_on
N1=$(network 1 first-password)
N2=$(network 2 second-password '{"dns1": "1.1.1.1"}')
EXIT=$(network 2 second-password "{\"dns1\": \"1.1.1.1\", \"exitNodeIp\": \"$EXIT_IP\", \"exitNodeName\": \"office\"}")
plain() { [ "$(get c2 198.51.100.10 2)" = "inet 203.0.113.2" ]; }
through() { [ "$(get c2 198.51.100.10 2)" = "inet $(ts_ g2 .ip)" ]; } # the web server sees the node's own address
in_use() { ts_is g2 .exit.active true; }
yes_ "two networks, one with an exit node" setup "$(config '{}' "$N1" "$EXIT")" "$PLATFORM"
yes_ "c1 joins the first" join c1 first-password
yes_ "c2 the second" join c2 second-password
yes_ "its Tailscale waits for a login" until_ 30 ts_is g2 .state NeedsLogin
yes_ "until then the network has the normal internet" until_ 10 plain
yes_ "it signs in" sign_in g2
yes_ "the exit node is in use" until_ 30 in_use
yes_ "the internet goes through it" until_ 20 through
is "the other network's doesn't" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
is "the home is still there" "$(get c2 10.77.0.10 | cut -d' ' -f1)" nas
is "the status has no warning about it" "$(state '.warnings | map(select(contains("exit node") or contains("Tailscale"))) | length')" 0
ID=$(ts_ g2 .nodeId); PID=$(node_pid g2)

echo "== what its Tailscale may do"
is "it runs as segapduser" "$(stat -c %U "/proc/$PID")" segapduser
is "with two rights" "$(sed -n 's/^Cap\(Eff\|Bnd\|Amb\):[[:space:]]*//p' "/proc/$PID/status" | tr '\n' ' ')" "0000000000003000 0000000000003000 0000000000000000 "
is "which count in a user namespace of its own" "$([ "$(readlink "/proc/$PID/ns/user")" != "$(readlink /proc/1/ns/user)" ] && echo yes)" yes
yes_ "(a command in there)" inside g2 true
is "it sees no other program" "$(inside g2 'cat /proc/[0-9]*/comm' | sort | uniq | grep -vxE 'tailscaled|python3|sh|cat|sort|uniq|grep' | tr '\n' ' ')" ""
no_ "can't end segapd" inside g2 "kill -9 $(main_pid)"
no_ "nor its namespace's keeper" inside g2 "kill -9 $(cut -d' ' -f1 /run/segap/netns/sgts-g2)"
for f in /etc/segap /run/segap/segapd.sock /run/segap-root /run/segap/netns /var/lib/segap-root /run/dbus /run/segap/ts/g2/tailscaled.log /home; do
	yes_ "(there is a $f)" test -e $f
	no_ "it isn't there for it" inside g2 "ls -d $f"
done
is "of the run files it has its socket" "$(inside g2 'find /run/segap -type f -o -type s')" /run/segap/ts/g2/own/tailscaled.sock
no_ "it can't change which link is its own" inside g2 "echo 9 > /var/lib/segap/ts/g2/slot || rm -f /var/lib/segap/ts/g2/slot || mv /var/lib/segap/ts/g2/slot /tmp/x"
no_ "can't mount" inside g2 "mount -t tmpfs x /tmp || umount /usr"
no_ "can't be root in another user namespace" inside g2 "unshare --user --map-root-user true"
is "nothing of root's is asked for" "$(journalctl -o cat --no-pager -u segap-root | grep -ciE 'tailscale|sgts')" 0

echo "== its Tailscale is silent for a while and goes on"
# silent <seconds>: it is paused, as on a board that has too much to do. What c2 reaches the internet by meanwhile goes to $T/ways.
silent() {
	exec_ c2 sh -c 'while :; do echo "$(date +%s.%N) $(curl -s -m 1 http://198.51.100.10/)"; sleep 0.1; done' > $T/ways 2>&1 < /dev/null &
	local tries=$! on
	kill -STOP "$PID"
	sleep "$1"
	note "meanwhile: $(ts_ g2 '"\(.state), in use: \(.exit.active), \(.error)"')"
	kill -CONT "$PID"; on=$(date +%s.%N)
	sleep 12
	kill -- -$tries
	note "$1 s: $(awk '{ print $2, $3 }' $T/ways | sort | uniq -c | tr '\n' ',') through it again $(awk -v on="$on" -v ip="$(ts_ g2 .ip)" '$1 > on && $3 == ip { printf "%.1f", $1 - on; exit }' $T/ways) s after it went on"
}
for s in 12 40; do
	silent $s
	is "$s seconds: it is in use again, with nothing to complain about" "$(ts_ g2 '"\(.state) \(.exit.active) \(.error)"')" "Running true null"
	yes_ "the internet goes through it" until_ 10 through
	[ $s = 12 ] || is "meanwhile the network had the normal internet" "$([ "$(grep -c 203.0.113.2 $T/ways)" -gt 20 ] && echo yes)" yes
done
is "it is the same one, and its socket has two names" "$(node_pid g2) $(stat -c %h /run/segap/ts/g2.sock) $(ls /run/segap/ts/g2/socket 2>&1 | grep -c 'No such')" "$PID 2 1"

# A link in the place of its socket, to another program's. segapd has the socket under a name out of its reach.
inside g2 "cd /run/segap/ts/g2/own && mv tailscaled.sock mine && ln -s /run/segap/segapd.sock tailscaled.sock" > /dev/null
sleep 20 # after 15 without an answer the exit node would not be used any more
is "a link in place of its socket misleads nobody" "$(ts_ g2 '"\(.state) \(.exit.active)"') $(stat -c %F /run/segap/ts/g2.sock)" "Running true socket"
silent 12
is "nor after a silence" "$(ts_ g2 '"\(.state) \(.exit.active)"') $(stat -c %F /run/segap/ts/g2.sock)" "Running true socket"

echo "== what is killed comes back"
# What c2 reaches the internet by, while segapd is away and starts again: one line for each try.
exec_ c2 sh -c 'while :; do curl -s -m 1 http://198.51.100.10/; sleep 0.1; done' > $T/ways 2>&1 < /dev/null &
tries=$!
OLD=$(main_pid); kill -9 "$OLD"
yes_ "segapd starts again" until_ 30 sh -c "[ \"\$(systemctl show -P MainPID segap.service)\" != $OLD ] && segapd ctl ping"
yes_ "the exit node is in use again" until_ 40 in_use
is "it was the same Tailscale all the time" "$(node_pid g2)" "$PID"
yes_ "the internet goes through it" until_ 20 through
kill -- -$tries
note "meanwhile: $(sort $T/ways | uniq -c | tr '\n' ',')"
is "meanwhile nothing went out by the normal internet" "$(grep -c 203.0.113.2 $T/ways) $([ "$(grep -c "$(ts_ g2 .ip)" $T/ways)" -gt 20 ] && echo tried)" "0 tried"
K=$(cut -d' ' -f1 /run/segap/netns/sgts-g2); kill -9 "$K"
yes_ "only the keeper of its namespace is killed: a new one" until_ 40 sh -c "k=\$(cut -d' ' -f1 /run/segap/netns/sgts-g2) && [ \"\$k\" != $K ] && kill -0 \"\$k\""
yes_ "with a Tailscale in it, which is used" until_ 60 sh -c "[ \"\$(cat /run/segap/ts/g2/pid)\" != $PID ] && segapd ctl status | jq -e '.groups[] | select(.id == \"g2\").ts.exit.active'"
yes_ "the internet goes through it" until_ 20 through
PID=$(node_pid g2)
kill -9 "$PID"
yes_ "a killed Tailscale is started again" until_ 40 sh -c "p=\$(cat /run/segap/ts/g2/pid) && [ \"\$p\" != $PID ]"
yes_ "and used again" until_ 40 in_use
PID=$(node_pid g2)
kill -STOP "$PID"; sleep 8; kill -9 "$PID" # segapd has asked in vain, and is about to take its socket anew
yes_ "killed while it is silent: a new one" until_ 40 sh -c "p=\$(cat /run/segap/ts/g2/pid) && [ \"\$p\" != $PID ]"
yes_ "which is used" until_ 40 in_use
yes_ "the internet goes through it" until_ 20 through
is "segapd has the new one's socket" "$(stat -c %i /run/segap/ts/g2.sock)" "$(stat -c %i /run/segap/ts/g2/own/tailscaled.sock)"
ip -o link | cut -d: -f2 | sort > $T/links; ip rule > $T/rules; nft list ruleset | grep -v counter | sha256sum > $T/nft
inside g2 "ip link set dev eth0 down; ip rule add pref 1 lookup main; nft flush ruleset; ip link add name br-x type bridge; ip link set dev sg1p netns 1" > /dev/null 2>&1
is "what it does to the network stays with it" "$(ip -o link | cut -d: -f2 | sort | diff - $T/links; ip rule | diff - $T/rules; nft list ruleset | grep -v counter | sha256sum | diff - $T/nft)" ""
# It has spoilt its own namespace by that: a new one has everything as it should be.
kill -9 "$(cut -d' ' -f1 /run/segap/netns/sgts-g2)"; kill -9 "$(node_pid g2)"
yes_ "the keeper of its namespace is killed, too: a new one" until_ 60 sh -c 'kill -0 "$(cut -d" " -f1 /run/segap/netns/sgts-g2)"'
yes_ "used again" until_ 60 in_use
yes_ "the internet goes through it" until_ 20 through
is "it is still the same machine" "$(ts_ g2 .nodeId)" "$ID"

echo "== the exit node goes"
exit_off
yes_ "the status says that it isn't in use" until_ 40 ts_is g2 .exit.active false
yes_ "the network has the normal internet" until_ 20 plain
is "and isn't called blocked" "$(ts_ g2 .exit.blocked)" null
exit_on
yes_ "it is back: in use" until_ 40 in_use
yes_ "the internet goes through it" until_ 20 through

echo "== stop and start"
yes_ "stop" ctl stop
is "nothing of it is left" "$(pgrep -fa 'tailscaled|sleep infinity'; ls -d /sys/class/net/sg1 /run/segap/ts 2>/dev/null; ls /run/segap/netns 2>/dev/null; ip route show table 60001 2>/dev/null)" ""
yes_ "start" ctl start
yes_ "the exit node is in use" until_ 60 in_use
is "without a new login" "$(ts_ g2 .nodeId)" "$ID"
yes_ "the internet goes through it" until_ 40 through

echo "== a device that forbids user namespaces"
sysctl -qw kernel.unprivileged_userns_clone=0
systemctl restart segap
until_ 30 ctl ping
yes_ "the access point is there" until_ 60 ap_up 2g
yes_ "the home, too" until_ 60 sh -c "ip netns exec c2 curl -s -m 2 http://10.77.0.10/ | grep -q nas"
exec_ c2 sh -c 'while :; do curl -s -m 1 -o /dev/null -w "%{http_code}\n" http://198.51.100.10/; sleep 0.2; done' > $T/tries 2>&1 < /dev/null &
tries=$!
sleep 15; kill -- -$tries
is "it has no internet" "$(grep -c 200 $T/tries) $([ "$(wc -l < $T/tries)" -gt 5 ] && echo tried)" "0 tried"
no_ "nor pings" ping_ c2 198.51.100.10
is "nor names from SegAP" "$(in_ c2 dig +short +time=2 +tries=1 @10.99.2.1 internet.test 2>&1 | grep -v '^;')" ""
is "the status says why" "$(state '.warnings | map(select(startswith("Net g2 has no internet: it is set to an exit node") and contains("unprivileged_userns_clone"))) | length')" 1
is "and so does its Tailscale" "$(ts_ g2 '"\(.state) \(.exit.blocked)"')" "error true"
is "the other network has the internet" "$(get c1 198.51.100.10)" "inet 203.0.113.2"
sysctl -qw kernel.unprivileged_userns_clone=1
systemctl restart segap
until_ 30 ctl ping
yes_ "allowed again: in use" until_ 60 in_use
yes_ "the internet goes through it" until_ 40 through
is "still without a new login" "$(ts_ g2 .nodeId)" "$ID"

echo "== the exit node is taken out"
yes_ "a change" change "$(config '{}' "$N1" "$N2")"
yes_ "it has the normal internet" until_ 30 plain
yes_ "its Tailscale has signed out and is gone" until_ 260 sh -c '! ls -d /var/lib/segap/ts/g2 && ! pgrep -f "[t]ailscaled"'
end
