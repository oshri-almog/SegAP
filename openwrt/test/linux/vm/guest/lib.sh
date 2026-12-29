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
fail() { echo "FAIL $*"; failed=1; }
note() { echo "     $*"; }
end() { exit "$failed"; }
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

# join <device> <password> [name of the Wi-Fi]: connects and gets an address by DHCP. 0: it has both.
join() {
	local c=$1 dir=/run/lab/$1
	leave "$c"
	mkdir -p "$dir"
	printf 'ctrl_interface=%s/wpa\nnetwork={\n ssid="%s"\n psk="%s"\n key_mgmt=WPA-PSK\n scan_ssid=1\n}\n' "$dir" "${3:-$SSID}" "$2" > "$dir/wpa.conf"
	in_ "$c" wpa_supplicant -B -i wlan0 -c "$dir/wpa.conf" -P "$dir/wpa.pid" -f "/run/lab/$c-wpa.log" > /dev/null || return 1
	joined "$c" 20 || { echo "$c did not connect: $(tail -n 2 "/run/lab/$c-wpa.log" | tr '\n' '|')"; return 1; }
	dhcp "$c"
}
wpa() { local c=$1; shift; wpa_cli -p "/run/lab/$c/wpa" -i wlan0 "$@"; }
connected() { wpa "$1" status 2>/dev/null | grep -q '^wpa_state=COMPLETED'; }
joined() { until_ "$2" connected "$1"; } # <device> <seconds>
dhcp() { # <device>
	in_ "$1" udhcpc -i wlan0 -n -q -t 8 -T 1 -s /lab/guest/udhcpc.sh > "/run/lab/$1-dhcp.log" 2>&1 || { echo "$1 got no address"; return 1; }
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
		echo "== nft"; nft list ruleset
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
