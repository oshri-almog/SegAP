# For the tests, which run in the machine: . /lab/guest/lib.sh
# A test prints lines "PASS ..." and "FAIL ..." and ends with "end". README.md lists what is here.
# shellcheck shell=bash
# shellcheck source=radios.sh
. /lab/guest/radios.sh
export LC_ALL=C.UTF-8
PHASE=${PHASE:-1}
T=/var/tmp/lab # survives a reset
mkdir -p $T
failed=$(cat $T/failed 2>/dev/null || echo 0) # of the phases before

pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; failed=1; [ -z "${STOP:-}" ] || exit 1; }
note() { echo "     $*"; }
# end: also, nothing that segapd tried needs more rights than segapduser has (since the last start of the machine).
end() {
	local o; o=$(journalctl -o cat --no-pager -u segap.service 2>/dev/null | grep -iE 'permission denied|not permitted|interactive authentication|access denied' | sort | uniq -c | head -n 5)
	[ -z "$o" ] || fail "segapd was refused something: $o"
	exit "$failed"
}
is() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1: '$2' instead of '$3'"; fi; } # text got wanted
yes_() { local t=$1 o rc; shift; o=$("$@" 2>&1) && pass "$t" || { rc=$?; fail "$t (exit $rc): $(tail -n 3 <<< "$o" | tr '\n' '|')"; }; }
no_() { local t=$1 o; shift; if o=$("$@" 2>&1); then fail "$t: it worked: $(tail -n 2 <<< "$o" | tr '\n' '|')"; else pass "$t"; fi; }
# until_ <seconds> <command...>: tries again until it works.
until_() { local t=$(($(date +%s) + $1)); shift; until "$@" > /dev/null 2>&1; do [ "$(date +%s)" -lt $t ] || return 1; sleep 0.3; done; }

# host cable <eth0|eth1> <on|off>: the driver pulls a cable of the Pi or puts it in. Works without any network.
host() {
	local answer
	exec 7<> /dev/virtio-ports/segap.host
	echo "$*" >&7
	read -r -t 20 answer <&7
	exec 7>&-
	[ "$answer" = ok ] || { echo "host $*: $answer" >&2; return 1; }
}
# power_cut [sync]: the power goes off and on at once. The test starts again with PHASE one higher. Without "sync" what isn't on
# the disk is lost, as with a real one.
power_cut() {
	echo "$failed" > $T/failed; sync $T/failed
	[ "${1:-}" != sync ] || sync
	echo "PHASE $((PHASE + 1)) FOLLOWS"
	sleep 0.5 # for the line to go out
	exec 7<> /dev/virtio-ports/segap.host
	echo reset >&7
	sleep 60
}
# reboot_: in order.
reboot_() {
	echo "$failed" > $T/failed
	echo "PHASE $((PHASE + 1)) FOLLOWS"
	sleep 0.5
	systemctl --no-block reboot
	sleep 100
}

# ---------------------------------------------------------------- the devices c1 to c4

in_() { ip netns exec "$@"; } # <ns> <command...>
exec_() { exec setsid ip netns exec "$@"; } # the same for the background: $! is then the program itself

# join <device> <password> [name of the Wi-Fi] [2g|5g]: connects and gets an address by DHCP. 0: it has both.
join() {
	local c=$1 dir=/run/lab/$1 only=
	case "${4:-}" in
	2g) only=$'\n freq_list=2412 2417 2422 2427 2432 2437 2442 2447 2452 2457 2462' ;;
	5g) only=$'\n freq_list=5180 5200 5220 5240 5745 5765 5785 5805 5825' ;;
	esac
	leave "$c"
	mkdir -p "$dir"
	printf 'ctrl_interface=%s/wpa\nnetwork={\n ssid="%s"\n psk="%s"\n key_mgmt=WPA-PSK\n scan_ssid=1%s\n}\n' "$dir" "${3:-$SSID}" "$2" "$only" > "$dir/wpa.conf"
	in_ "$c" wpa_supplicant -B -i wlan0 -c "$dir/wpa.conf" -P "$dir/wpa.pid" -f "/run/lab/$c-wpa.log" > /dev/null || return 1
	joined "$c" 20 || { echo "$c did not connect: $(tail -n 2 "/run/lab/$c-wpa.log" | tr '\n' '|')"; return 1; }
	dhcp "$c"
}
wpa() { local c=$1; shift; wpa_cli -p "/run/lab/$c/wpa" -i wlan0 "$@"; }
connected() { wpa "$1" status 2>/dev/null | grep -q '^wpa_state=COMPLETED'; }
joined() { until_ "$2" connected "$1"; } # <device> <seconds>
dhcp() { # <device>
	in_ "$1" udhcpc -i wlan0 -n -q -t 8 -T 1 -x hostname:"$1-phone" -s /lab/guest/udhcpc.sh > "/run/lab/$1-dhcp.log" 2>&1 || { echo "$1 got no address"; return 1; }
}
leave() { # <device>
	local dir=/run/lab/$1
	[ ! -e "$dir/wpa.pid" ] || { kill "$(cat "$dir/wpa.pid")" 2>/dev/null; until_ 5 test ! -e "$dir/wpa.pid"; }
	ip -n "$1" addr flush dev wlan0
	ip -n "$1" neigh flush dev wlan0
	return 0
}
addr() { ip -n "$1" -j -4 addr show dev wlan0 | jq -r '[.[].addr_info[]?.local] | join(" ")'; } # <device>
get() { in_ "$1" curl -s --noproxy '*' -m "${3:-4}" "http://$2/"; } # <device> <host> [seconds]: what the web server says
ping_() { in_ "$1" ping -c 2 -i 0.2 -W 1 "$2"; }                    # <device> <address>
# nc_ <address> <port>: a TCP connection opens. A program, so that it also works in a namespace.
printf '#!/bin/sh\nexec timeout 4 socat -u OPEN:/dev/null "TCP:$(case "$1" in *:*) echo "[$1]" ;; *) echo "$1" ;; esac):$2,connect-timeout=3"\n' > /usr/local/bin/nc_
chmod 755 /usr/local/bin/nc_
mac() { echo "02:00:00:00:0c:0${1#c}"; } # <device>
# serve <device>: a web server on it, which answers with its name and the asker's address. For the time of the test.
serve() { in_ "$1" setsid python3 /lab/guest/web.py "$1" 0.0.0.0 > "/run/lab/$1-web.log" 2>&1 < /dev/null & }

# watch <device> <sender's address> <file>: records what of the sender's arrives on the device's own radio, with the MACs.
# watched <file>: ends it and prints how many frames there were.
watch() {
	exec_ "$1" tcpdump -l -nne -tt -i wlan0 "src host $2 and (arp or icmp[icmptype] = icmp-echo)" > "$3" 2> "$3.err" < /dev/null &
	echo $! > "$3.pid"
	until_ 5 grep -q 'listening on' "$3.err"
}
watched() { sleep 0.3; kill "$(cat "$1.pid")"; sleep 0.2; grep -c . "$1"; }
# direct <from> <to>: the sender believes that the other one is a neighbour of its own, with its real MAC: what it sends is
# unicast to that device, whatever the network says. (A device decides that alone, so the network has to stop it.)
direct() {
	local ip; ip=$(addr "$2")
	ip -n "$1" route replace "$ip/32" dev wlan0
	ip -n "$1" neigh replace "$ip" lladdr "$(mac "$2")" dev wlan0 nud permanent
}
# arrived <from> <to>: sends 5 such pings and 2 broadcasts, and prints how many of them the other device's radio received.
arrived() {
	direct "$1" "$2"
	watch "$2" "$(addr "$1")" $T/watch
	in_ "$1" ping -c 5 -i 0.1 -W 1 "$(addr "$2")" > /dev/null 2>&1
	in_ "$1" arping -b -c 2 -w 2 -i 0.2 -I wlan0 "$(addr "$2")" > /dev/null 2>&1
	watched $T/watch
}
# none_ <text> <from> <to>, some_ <text> <from> <to>: nothing arrives, or all pings do.
none_() { local n; n=$(arrived "$2" "$3"); if [ -z "$(addr "$2")" ] || [ -z "$(addr "$3")" ]; then fail "$1: a device has no address"; else is "$1" "$n" 0; [ "$n" = 0 ] || sed 's/^/     /' $T/watch; fi; }
some_() { local n; n=$(arrived "$2" "$3"); if [ "$n" -ge 5 ]; then pass "$1 ($n frames)"; else fail "$1: only $n frames arrived"; fi; }

# ---------------------------------------------------------------- SegAP

ctl() { segapd ctl "$@"; }
SSID=LabNet
# network <number> <password> [more JSON]: one network of a config. Its addresses are 10.99.<number>.0/24.
network() {
	jq -nc --arg id "g$1" --arg p "$2" --arg n "10.99.$1" --argjson more "${3:-{\}}" '{id: $id, name: ("Net " + $id), password: $p, gateway: ($n + ".1"), prefix: 24,
		dhcpStart: ($n + ".100"), dhcpEnd: ($n + ".199"), leaseHours: 12, internet: true, devicesSeeEachOther: false, dns1: ($n + ".1"), dns2: "",
		tailscale: false, canReach: [], exitNodeIp: "", exitNodeName: "", shareSubnet: false, enabled: true} + $more'
}
# config <more JSON> <network...>: a whole config, on 2.4 GHz.
config() {
	local more=$1
	shift
	printf '%s\n' "$@" | jq -sc --arg ssid "$SSID" --argjson more "$more" '{ssid: $ssid, channel: 0, hidden: false, maxClients: 10, strictIsolation: true, groups: .,
		staticLeases: [], blockedMacs: [], band5: false, channel5: 0, txPower: 0, bandwidth40: false, usbLinks: [], bands: ["2g"]} + $more'
}
# apply <config> [platform.json] [seconds until the rollback]: asks for a change. Its answer is in $T/apply.json; it isn't confirmed.
apply() {
	jq -nc --argjson c "$1" --argjson p "${2:-null}" --argjson s "${3:-90}" '{config: $c, rollbackS: $s} + (if $p then {platform: $p} else {} end)' |
		ctl apply > $T/apply.json || { cat $T/apply.json; return 1; }
	jq -e '.ok == true' $T/apply.json > /dev/null || { cat $T/apply.json; return 1; }
}
confirm() { ctl confirm "$(jq -c '{token}' $T/apply.json)"; }
# setup <config> [platform.json]: apply and confirm.
setup() { apply "$@" && confirm; }
PLATFORM='{"country": "DE", "radios": {}}'
BOTH=$(jq -nc --arg a $AP1_MAC --arg b $AP2_MAC '{country: "DE", radios: {"2g": $a, "5g": $b}}') # wlan1 for 2.4 GHz, wlan2 for 5
state() { ctl status | jq -r "$1"; } # <jq filter>
# settled [seconds]: the guard has ended its watch after a confirmed change (150 s when the country changed), so that another one can come.
settled() { until_ "${1:-170}" sh -c 'segapd ctl status | jq -e ".pending == null"'; }
# change <config> [platform.json]: setup, once the change before is settled.
change() { settled && setup "$@"; }
main_pid() { systemctl show -P MainPID segap.service; }
ap_up() { iw dev "segap-$1" info 2>/dev/null | grep -q "ssid $SSID"; } # <2g|5g>
# services: the Pi's own SSH server and web server, for tests of who may reach them.
services() {
	ssh-keygen -A > /dev/null && systemctl start ssh
	setsid python3 /lab/guest/web.py pi 0.0.0.0 > /run/lab/pi-web.log 2>&1 < /dev/null & # (a second one ends at once)
	until_ 10 sh -c 'nc_ 127.0.0.1 22 && nc_ 127.0.0.1 80'
}
own_ip() { ip -j -4 addr show "$1" | jq -r '.[0].addr_info[0].local // empty'; } # <the Pi's interface>

# ---------------------------------------------------------------- Tailscale's stand-in (tailscale.py)

# stand_in [folder]: both programs there; without one, as a package of the system installs them.
stand_in() {
	mkdir -p "${1:-/usr/sbin}"
	install -m 755 /lab/guest/tailscale.py "${1:-/usr/sbin}/tailscaled"
	install -m 755 /lab/guest/tailscale.py "${1:-/usr/bin}/tailscale"
}
EXIT_IP=100.101.102.103
# exit_on, exit_off: the exit node "office" on the internet.
exit_on() {
	install -m 755 /lab/guest/tailscale.py /usr/local/bin/exit-node # (no program starts from /run)
	in_ inet setsid /usr/local/bin/exit-node > /run/lab/exit-node.log 2>&1 < /dev/null &
}
exit_off() { pkill -f '^/usr/bin/python3 -I /usr/local/bin/exit-node'; }
ts_() { ctl status | jq -r --arg id "$1" ".groups[] | select(.id == \$id).ts | $2"; } # <network> <jq filter>: its node
ts_is() { [ "$(ts_ "$1" "$2")" = "$3" ]; }
sign_in() { ctl ts_auth_key "{\"id\":\"$1\",\"key\":\"tskey-stand-in-0001\"}"; } # <network>
node_pid() { cat "/run/segap/ts/$1/pid"; }
# inside <network> <command>: as its Tailscale, with the rights and the view that has (the stand-in's "run").
inside() { local g=$1; shift; /usr/bin/tailscale --socket="/run/segap/ts/$g.sock" run "$*"; }
# login_has <network> <word>: the file of its Tailscale's login has that word in one of its entries.
login_has() { python3 -Ic 'import base64, json, sys; sys.exit(not any(sys.argv[2].encode() in base64.b64decode(v) for v in json.load(open(sys.argv[1])).values()))' "/var/lib/segap/ts/$1/tailscaled.state" "$2"; }
# with_ssh <network>: what somebody who has taken over its Tailscale writes there: who of the tailnet asks by SSH is root.
with_ssh() {
	python3 -Ic 'import base64, json, sys
f = sys.argv[1]; t = json.load(open(f)); k = [k for k in t if k.startswith("profile-")][0]
p = json.loads(base64.b64decode(t[k])); p["RunSSH"] = True; t[k] = base64.b64encode(json.dumps(p).encode()).decode()
open(f, "w").write(json.dumps(t))' "/var/lib/segap/ts/$1/tailscaled.state"
}

# ---------------------------------------------------------------- the web page

# page <command>...: the browser of somebody at home (page.py). OUT: what the driver keeps of the test.
page() { in_ nas python3 /lab/guest/page.py "$@"; }
OUT=$T/out
# shots <name>: the page as it is, wide and on a phone, light and dark.
shots() {
	local s
	for s in light dark; do
		page size 1280 900 $s; page shot "$OUT/$1-1280-$s.png"
		page size 375 812 $s; page shot "$OUT/$1-375-$s.png"
	done
	page size 1280 900
}
# wide <page>: fits on a phone. The page needs a moment to change its form after the window did (as in "shots").
wide() {
	page size 375 812
	sleep 1
	is "$1: nothing is wider than a phone" "$(page js '(w => w <= 375 ? "fits" : w + " " +
		[...document.querySelectorAll("body *")].filter(e => e.getBoundingClientRect().right > 376).slice(0, 4).map(e => e.tagName + "." + e.className).join(" ")
		)(document.documentElement.scrollWidth)')" fits
	page size 1280 900
}
# slowest: the page's calls that took longest, since it was loaded.
slowest() { note "slowest calls: $(page js 'performance.getEntriesByType("resource").map(e => [Math.round(e.duration), e.name.replace(/.*api\//, "")]).sort((a, b) => b[0] - a[0]).slice(0, 8).map(e => e.join(" ms ")).join(", ")')"; }
password_on_page() { page js 'document.querySelector("[data-testid=password]").innerText'; }
# page_start: a browser on the page, of a Pi without a country. URL, and PASSWORD for the login (page_login sets it).
page_start() {
	mkdir -p $OUT
	PASSWORD=$(head -c 12 /dev/urandom | base64 | tr -d '/+=')
	until_ 20 online || fail "the Pi has no connection"
	iw reg set 00; sleep 1
	until_ 20 ctl ping
	URL=https://$(own_ip eth0):8443
	yes_ "the page is reachable" until_ 30 in_ nas curl -sk -m 3 -o /dev/null "$URL/" # it follows the Pi's address within 5 seconds
	yes_ "the browser starts" page start
	page open "$URL/"
}
setup_code() { segapd webui setup-code | grep -oE '[A-Z0-9]{4}-[A-Z0-9]{4}(-[A-Z0-9]+)?' | head -n 1; }
page_login() {
	page see "Setup code" 40
	page fill "Setup code" "$(setup_code)"; page fill "New password" "$PASSWORD"; page fill "The password again" "$PASSWORD"; page click "Set the password"
	yes_ "somebody logs in, with a new password" page see "The Pi's own connection" 60
}

# ---------------------------------------------------------------- before and after

# snapshot <file>: the machine's network as it is: links, addresses, rules, routes, firewalls, settings, NetworkManager's view.
# (With the permanent MAC of a radio: NetworkManager gives an idle one another MAC for every scan.)
snapshot() {
	{
		echo "== links"
		ip -j -d link | jq -r '.[] | [.ifname, .permaddr // .address, .mtu, .master // "-", (.flags - ["DYNAMIC"] | sort | join(",")), .linkinfo.info_kind // "-", .inet6_addr_gen_mode // "-"] | @tsv' | sort
		echo "== addresses"
		ip -j addr | jq -r '.[] | .ifname as $i | .addr_info[] | [$i, .local, .prefixlen, .scope] | @tsv' | sort
		echo "== rules"; ip rule; ip -6 rule
		echo "== routes"; { ip route show table all; ip -6 route show table all; } | sed 's/ expires [0-9]*sec//; s/  *$//' | sort
		echo "== namespaces"; ip netns list | sed 's/ (id.*//' | sort
		echo "== nft"; nft list ruleset | sed 's/counter packets [0-9]* bytes [0-9]*/counter/'
		echo "== iptables"; iptables-save 2>/dev/null | grep -v '^#' | sed 's/\[[0-9:]*\]//'
		echo "== sysctls"
		sysctl -a 2>/dev/null | grep -E '^net\.(ipv[46]\.(conf|ip_forward|neigh)|bridge|core)' | grep -vE 'stable_secret|flow_limit_cpu|rss_key'
		echo "== NetworkManager"; nmcli -t -f DEVICE,TYPE,STATE,CONNECTION device | sort
		find /etc/NetworkManager /etc/udev/rules.d /etc/systemd/network -type f 2>/dev/null | sort
		echo "== radios"; iw dev | grep -E '^phy|Interface|type' | paste -sd ' ' | sed 's/phy#/\nphy#/g' | sort
		echo "== services"; systemctl list-units --plain --no-legend --state=active,failed 'segap*' hostapd.service dnsmasq.service 'wpa_supplicant*' NetworkManager.service | awk '{print $1, $3}' | sort
		echo "== programs"; ps -eo comm= | grep -E '^(hostapd|dnsmasq|udhcpc|conntrack|nft|wpa_supplicant)$' | sort | uniq -c
	} > "$1" 2>&1
}
# same <text> <file> <file>: two snapshots are the same.
same() {
	local d
	if d=$(diff "$2" "$3"); then pass "$1"; else fail "$1:"; sed 's/^/     /' <<< "$d" | head -n 60; fi
}
# online: the Pi's own connections are up: the cable, and its Wi-Fi if a test asked for that.
online() { ip route | grep -q '^default via 10.77.0.1 dev eth0'; }
# own_wifi: gives the Pi a saved profile for the home Wi-Fi, bound to no radio as Raspberry Pi OS makes it, and connects.
own_wifi() {
	cat > /etc/NetworkManager/system-connections/preconfigured.nmconnection <<-END
		[connection]
		id=preconfigured
		uuid=00000000-0000-4000-8000-000000000002
		type=wifi
		autoconnect=false
		[wifi]
		mode=infrastructure
		ssid=HomeNet
		[wifi-security]
		key-mgmt=wpa-psk
		psk=home-password
		[ipv4]
		method=auto
		[ipv6]
		method=disabled
	END
	chmod 600 /etc/NetworkManager/system-connections/preconfigured.nmconnection
	nmcli connection reload
	nmcli -w 30 connection up preconfigured ifname wlan0 || return 1
	# Only now, so that NetworkManager doesn't take one of SegAP's radios for it first. After a restart it may.
	nmcli connection modify preconfigured connection.autoconnect yes
}
