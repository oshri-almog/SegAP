# The server's own Tailscale, as far as it goes without logging in, and the watch over the old server.
section "the server's own Tailscale"
if [ ! -x /opt/tailscale/tailscaled ]; then
	mkdir -p /opt/tailscale
	T=$(curl -fsSL 'https://pkgs.tailscale.com/stable/?mode=json' | json Tarballs.amd64)
	curl -fsSL "https://pkgs.tailscale.com/stable/$T" | tar -xzf - -C /opt/tailscale --strip-components=1
fi
install -m 755 /opt/tailscale/tailscaled /usr/sbin/tailscaled; install -m 755 /opt/tailscale/tailscale /usr/bin/tailscale
TS="--socket=/run/segap-mgmt-tailscale/tailscaled.sock"
segap-mgmt restart >/dev/null
yes_ "verify segap-mgmt-tailscaled.service" systemd-analyze verify segap-mgmt-tailscaled.service
yes_ "both units run" until_ 20 sh -c "systemctl is-active segap-mgmt-tailscaled.service && systemctl is-active segap-mgmt-tshelper.service"
yes_ "it answers the server's user" until_ 20 as $U tailscale $TS status --json
p=$(prop MainPID segap-mgmt-tailscaled.service)
is "user, rights, none to be had" "$(ps -o user:20= -p "$p" | tr -d ' ') $(sed -n 's/^CapEff:\t//p; s/^CapBnd:\t//p; s/^NoNewPrivs:\t//p' "/proc/$p/status" | tr '\n' ' ')" "$U 0000000000000000 0000000000000000 1 "
is "it can't reach the other programs on 127.0.0.1" "$(prop IPAddressDeny segap-mgmt-tailscaled.service | xargs -n 1 | sort | xargs)" "127.0.0.1/32 ::1/128"
is "no network interface of its own" "$(ip -br link | grep -c tailscale)" 0
for who in segapduser nobody; do
	no_ "$who can't reach its socket" as $who tailscale $TS status --json
	no_ "  nor the helper's" as $who curl -fs --unix-socket /run/segap-mgmt-tshelper/helper.sock http://x/v1/status
	no_ "  nor its state" as $who ls /var/lib/segap-mgmt/tailscale
done
yes_ "the server's user may change it" as $U tailscale $TS set --hostname=made-up-name
is "the server sees it" "$(until_ 30 sh -c "/usr/lib/segap-mgmt/ctl status </dev/null | grep -q NeedsLogin"; ctl status </dev/null | json details.tailscale.state)" NeedsLogin
segap-mgmt status | sed 's/^/     /'
cp /etc/resolv.conf /tmp/resolv; echo "nameserver 127.0.0.1" >/etc/resolv.conf
no_ "setup on a board with a DNS server on 127.0.0.1" segap-mgmt setup </dev/null; says "  it says what to do" "sudo systemctl edit segap-mgmt-tailscaled.service"
cat /tmp/resolv >/etc/resolv.conf
(timeout -s INT 25 segap-mgmt setup --name made-up-name </dev/null >/tmp/setup 2>&1); sed -E 's#(login\.tailscale\.com/a/).*#\1...#; s/^/     /' /tmp/setup
has "setup shows a login link" "$(cat /tmp/setup)" "https://login.tailscale.com/a/"
pkill -f 'bin/tailscale --socket'; sleep 1
# named <what>: the name in the setup without --name. It ends before anybody logs in.
named() { (timeout -s INT 8 segap-mgmt setup </dev/null >/tmp/setup 2>&1); pkill -f 'bin/tailscale --socket'; has "$1" "$(cat /tmp/setup)" "in your Tailscale network, named $2."; }
named "again without --name: the name it has" made-up-name
yes_ "  another one, as the page or an admin may set it" as $U tailscale $TS set --hostname=another-name
segap-mgmt restart >/dev/null; until_ 20 as $U tailscale $TS status --json
named "  that stays, also after a restart" another-name
as $U tailscale $TS set --hostname=
cp -p /etc/segap-mgmt/server.env /tmp/server.env; sed -i 's#^MGMT_PUBLIC_URL=.*#MGMT_PUBLIC_URL=https://kept-name.example.ts.net#' /etc/segap-mgmt/server.env
named "its Tailscale knows none any more: the name in the page's address" kept-name
cp -p /tmp/server.env /etc/segap-mgmt/server.env; as $U tailscale $TS set --hostname=
named "a new server" segap-mgmt
is "its log is the journal, and names the user" "$(journalctl -u segap-mgmt-tailscaled -o json -n 1 --no-pager | json _UID)" "$(id -u $U)"
for u in segap-mgmt segap-mgmt-tailscaled segap-mgmt-tshelper; do
	p=$(prop MainPID $u.service); echo "     memory of $u: $(awk '/^Pss:/ { print int($2 / 1024) }' "/proc/$p/smaps_rollup") MB"
done

section "somebody else where the page is published"
segap-mgmt stop >/dev/null
as nobody node -e 'require("http").createServer((q, a) => a.end("not the server")).listen(8080, "127.0.0.77")' &
until_ 10 healthy
systemctl start --no-block segap-mgmt.target; sleep 24
hasnt "the server's Tailscale doesn't start" "$(pgrep -a tailscaled)" tailscaled
has "  the log says why" "$(journal segap-mgmt-tailscaled)" "The server doesn't listen on 127.0.0.77:8080"
pkill -u nobody node
yes_ "it starts by itself when the server has its place back" until_ 60 pgrep tailscaled
yes_ "  the server runs" healthy

section "the old server still runs"
echo "https://old-server.example.ts.net" >/etc/segap-mgmt/moved
# The board's own Tailscale, which knows the old server and reaches it, or not.
mv /usr/bin/tailscale /opt/tailscale/real
cat >/usr/bin/tailscale <<'END'
#!/bin/sh
case "$*" in
--socket*) exec /opt/tailscale/real "$@" ;;
"ip -4 old-server.example.ts.net") echo 100.64.0.99 ;;
ping*) [ -e /tmp/old-runs ] ;;
esac
END
chmod 755 /usr/bin/tailscale; touch /tmp/old-runs; chmod 644 /tmp/old-runs
mkdir -p /run/systemd/system/segap-mgmt-tailscaled.service.d
printf '[Service]\nPrivateTmp=no\nRestartSec=3\n' >/run/systemd/system/segap-mgmt-tailscaled.service.d/test.conf; systemctl daemon-reload
systemctl restart segap-mgmt-tailscaled.service >/dev/null 2>&1; sleep 4
hasnt "its Tailscale doesn't start" "$(pgrep -a tailscaled)" tailscaled
has "  the log says why" "$(journal segap-mgmt-tailscaled)" "The old server still runs as old-server.example.ts.net"
yes_ "  the server itself runs" healthy
rm /tmp/old-runs
yes_ "it starts by itself when the old one has stopped" until_ 30 pgrep tailscaled
rm -rf /run/systemd/system/segap-mgmt-tailscaled.service.d /etc/segap-mgmt/moved; systemctl daemon-reload
