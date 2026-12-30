#!/bin/sh
# render.sh <case-dir>...: runs inside the OpenWrt 22.03 container (check-render.sh starts it).
#
# For each folder of segapd render output, on a fresh copy of the GL-MT1300's /etc/config (test/fixtures):
#   1. uci batch < uci.batch      no error output (uci batch exits 0 even on parse errors), and nothing but
#                                 segap_* sections changes (plus the channel/htmode/txpower of a radio)
#   2. fw4 check                  fw4 renders the whole ruleset, SegAP's zones included, and nft checks it
#   3. nft -c -f segap.nft        SegAP's own table, checked by the kernel (needs CAP_NET_ADMIN)
#   4. dnsmasq --test             the drop-in in conf-dir, with the router's main config
#   5. ip -batch                  the ip link/addr/rule/route commands (ip.batch, or those in segapd's
#                                 commands.sh), with real bridges and dummy uplinks (ip-full from the feed)
#   6. ip -batch usb.sh           the USB links' addresses, routes (protocol 83, tables 61000+) and rules, on
#                                 dummy board interfaces
#   7. sh ts.sh                    the Tailscale nodes (P3): namespaces, veth links, rules and nft inside, exit
#                                 tables, the private /etc seen by a stub tailscaled, the container's /etc unchanged
# Prints PASS/FAIL per check; exits 1 if anything failed.
set -u

T=/segap-test
FIX=$T/fixtures/mt1300
CONFIGS="network wireless firewall dhcp"
failed=0
checks=0

mkdir -p /var/lock /var/run /tmp/dnsmasq.d /tmp/hosts

say() { printf '%s\n' "$*"; }
pass() { checks=$((checks + 1)); say "  PASS  $1"; }
fail() { checks=$((checks + 1)); failed=$((failed + 1)); say "  FAIL  $1"; [ -n "${2:-}" ] && printf '%s\n' "$2" | sed 's/^/        | /'; }
skip() { say "  skip  $1"; }

# first <dir> <pattern>...: the first file in <dir> matching one of the patterns
first() {
	d=$1; shift
	for p in "$@"; do
		for f in "$d"/$p; do
			[ -f "$f" ] && { printf '%s\n' "$f"; return 0; }
		done
	done
	return 0
}

reset_config() {
	for c in $CONFIGS; do
		cp "$FIX/etc/config/$c" "/etc/config/$c"
	done
	rm -rf /tmp/.uci
	rm -f /tmp/dnsmasq.d/*
}

uci_state() {
	for c in $CONFIGS; do uci -q show "$c"; done | sort
}

check_uci() {
	batch=$1
	before=/tmp/uci.before; after=/tmp/uci.after
	uci_state > "$before"
	out=$(sed 's/\r$//' "$batch" | uci batch 2>&1)
	rc=$?
	if [ $rc -ne 0 ] || [ -n "$out" ]; then
		fail "uci batch $(basename "$batch") (exit $rc)" "$out"
		return
	fi
	uci commit
	uci_state > "$after"

	# Sections SegAP doesn't own must not change; a radio's channel, htmode and txpower may.
	own='^[a-z]*\.segap_'
	radio='^wireless\.radio[0-9]*\.\(channel\|htmode\|txpower\)='
	grep -v "$own" "$before" | grep -v "$radio" > /tmp/uci.before.other
	grep -v "$own" "$after" | grep -v "$radio" > /tmp/uci.after.other
	# (busybox has no diff here) lines gone and lines new
	gone=$(grep -vxFf /tmp/uci.after.other /tmp/uci.before.other | sed 's/^/- /')
	new=$(grep -vxFf /tmp/uci.before.other /tmp/uci.after.other | sed 's/^/+ /')
	if [ -n "$gone$new" ]; then
		fail "uci batch changed sections SegAP doesn't own" "$(printf '%s\n%s\n' "$gone" "$new" | sed '/^$/d' | head -40)"
		return
	fi
	n=$(grep -c "$own" "$after")
	# Anonymous sections would be cfgXXXXXX: every SegAP section must be named segap_*.
	if grep -q '^add ' "$batch"; then
		fail "uci batch adds anonymous sections (SegAP's sections must be named segap_*)" "$(grep '^add ' "$batch" | head -5)"
		return
	fi
	pass "uci batch: $n segap_* option lines, nothing else changed"
}

check_fw4() {
	out=$(fw4 check 2>&1)
	rc=$?
	if [ $rc -ne 0 ] || ! printf '%s' "$out" | grep -q 'Ruleset passes nftables check'; then
		fail "fw4 check (exit $rc)" "$(printf '%s\n' "$out" | grep -v '^Unable to connect to ubus' | tail -30)"
		return
	fi
	zones=$(fw4 print 2>/dev/null | grep -c '^	chain input_s[gu]')
	warn=$(printf '%s\n' "$out" | grep '^\[!\]' | grep -i 'segap\|sg_' || true)
	if [ -n "$warn" ]; then
		fail "fw4 warns about SegAP's sections" "$warn"
		return
	fi
	pass "fw4 check: ruleset with $zones SegAP zone(s) passes nft"
}

check_nft() {
	f=$1
	if grep -q '^[[:space:]]*table[[:space:]]' "$f"; then
		out=$(sed 's/\r$//' "$f" | nft -c -f - 2>&1)
	else
		# A fragment for /etc/nftables.d: fw4 includes it inside "table inet fw4".
		mkdir -p /etc/nftables.d
		sed 's/\r$//' "$f" > /etc/nftables.d/90-segap-test.nft
		out=$(fw4 check 2>&1 | grep -v '^Unable to connect to ubus\|^\[!\]')
		rm -f /etc/nftables.d/90-segap-test.nft
		printf '%s' "$out" | grep -q 'Ruleset passes nftables check' && out=''
	fi
	if [ -n "$out" ]; then
		fail "nft -c $(basename "$f")" "$out"
	else
		pass "nft -c $(basename "$f")"
	fi
}

check_dnsmasq() {
	f=$1
	sed 's/\r$//' "$f" > /tmp/dnsmasq.d/segap.conf
	out=$(dnsmasq --test -C "$FIX/dnsmasq.conf" 2>&1)
	rc=$?
	rm -f /tmp/dnsmasq.d/segap.conf
	if [ $rc -ne 0 ]; then
		fail "dnsmasq --test with $(basename "$f") in conf-dir" "$out"
	else
		pass "dnsmasq --test with $(basename "$f") in conf-dir"
	fi
}

# ip commands: from ip.batch (one per line, with or without the leading "ip"), or the "ip link|addr|rule|route"
# lines of segapd's commands.sh. The router's uplinks exist as dummy links with their addresses (from the case's
# sysinfo.json, else the GL-MT1300's wan, wlan-sta0 and eth1), so routes via their gateways resolve. Bridges are
# real. Writes to /proc/sys are not run (read-only in the container): their paths must exist afterwards.
# uplink <dev> <addr/prefix>...: a dummy interface, up, with those addresses.
uplink() {
	dev=$1; shift
	ip link show "$dev" >/dev/null 2>&1 || ip link add "$dev" type dummy 2>/dev/null
	ip link set "$dev" up 2>/dev/null
	for a in "$@"; do ip addr replace "$a" dev "$dev" 2>/dev/null; done
}

# usb_devs <sysinfo.json>: the boards' interfaces as dummies; an up link's with the router's address on it.
usb_devs() {
	si=$1
	[ -f "$si" ] || return 0
	i=0
	while jsonfilter -i "$si" -e "@.usb.links[$i]" >/dev/null 2>&1; do
		dev=$(jsonfilter -i "$si" -e "@.usb.links[$i].iface" 2>/dev/null)
		st=$(jsonfilter -i "$si" -e "@.usb.links[$i].state" 2>/dev/null)
		addr=$(jsonfilter -i "$si" -e "@.usb.links[$i].ip" 2>/dev/null)
		pfx=$(jsonfilter -i "$si" -e "@.usb.links[$i].prefix" 2>/dev/null)
		if [ -n "$dev" ] && [ "$st" = up ] && [ -n "$addr" ]; then uplink "$dev" "$addr/$pfx"; elif [ -n "$dev" ]; then uplink "$dev"; fi
		i=$((i + 1))
	done
	for dev in $(jsonfilter -i "$si" -e '@.usb.netdevs[*]' 2>/dev/null); do uplink "$dev"; done
}

# a clean namespace for the next case
ip_cleanup() {
	ip rule show | sed -n 's/^\([89][0-9][0-9]\):.*/\1/p' | while read -r pref; do ip rule del pref "$pref"; done
	for t in $(seq 61000 61003) $(seq 61100 61115); do ip route flush table "$t" 2>/dev/null; done
	ip -4 route flush table main proto 83 2>/dev/null
	for dev in $(ip -o link show | sed -n 's/^[0-9]*: \(br-sg[^:@]*\).*/\1/p'); do ip link del "$dev"; done
	for dev in $(ip -o link show type dummy | sed -n 's/^[0-9]*: \([^:@]*\).*/\1/p'); do ip link del "$dev"; done
}

# check_usb <usb.sh> <sysinfo.json>: the USB links' routing, on dummy board interfaces.
check_usb() {
	f=$1
	if ! ip -V 2>&1 | grep -q iproute2; then
		skip "$(basename "$f"): ip-full is not installed in this container"
		return
	fi
	usb_devs "$2"
	for dev in $(grep -o ' dev [a-z0-9]*' "$f" | awk '{print $2}' | sort -u); do uplink "$dev"; done
	grep -E '^ip (addr|rule|route) ' "$f" | sed 's/\r$//; s/^ip //' > /tmp/usb.batch
	n=$(wc -l < /tmp/usb.batch | tr -d ' ')
	out=$(ip -batch /tmp/usb.batch 2>&1)
	rc=$?
	if [ $rc -ne 0 ]; then
		fail "ip -batch usb.sh ($n commands)" "$out"
	elif ! ip -4 route show table main proto 83 | grep -q . && grep -q 'proto 83' /tmp/usb.batch; then
		fail "usb.sh: no protocol-83 route in main afterwards"
	else
		pass "ip -batch usb.sh: $n commands ($(grep -c '^rule ' /tmp/usb.batch) rules, $(grep -c '^route ' /tmp/usb.batch) routes)"
	fi
	ip_cleanup
}

check_ip() {
	f=$1
	si=$2
	if ! ip -V 2>&1 | grep -q iproute2; then
		skip "ip commands in $(basename "$f"): ip-full is not installed in this container"
		return
	fi
	case "$f" in
		*commands.sh) grep -E '^ip (link|addr|rule|route) ' "$f" | sed 's/\r$//; s/^ip //' > /tmp/ip.batch ;;
		*) sed -e 's/\r$//' -e 's/^[[:space:]]*ip[[:space:]]\{1,\}//' -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' "$f" > /tmp/ip.batch ;;
	esac
	n=$(wc -l < /tmp/ip.batch | tr -d ' ')
	if [ "$n" = 0 ]; then
		skip "no ip commands in $(basename "$f")"
		return
	fi
	if [ -f "$si" ] && jsonfilter -i "$si" -e '@.interfaces[0]' >/dev/null 2>&1; then
		i=0
		while jsonfilter -i "$si" -e "@.interfaces[$i]" >/dev/null 2>&1; do
			dev=$(jsonfilter -i "$si" -e "@.interfaces[$i].device" 2>/dev/null)
			addrs=$(jsonfilter -i "$si" -e "@.interfaces[$i].addrs[*]" 2>/dev/null)
			# shellcheck disable=SC2086
			[ -n "$dev" ] && [ "$dev" != lo ] && uplink "$dev" $addrs
			i=$((i + 1))
		done
	else
		uplink wan 192.168.112.101/24
		uplink wlan-sta0 192.168.8.103/24
		uplink eth1 192.168.172.100/24
	fi
	usb_devs "$si"
	for dev in $(grep -o 'br-sg[a-z0-9-]*' /tmp/ip.batch | sort -u); do
		grep -q "link add name $dev " /tmp/ip.batch || uplink "$dev"
	done
	out=$(ip -batch /tmp/ip.batch 2>&1)
	rc=$?
	missing=""
	if [ $rc -eq 0 ] && [ "${f##*/}" = commands.sh ]; then
		for p in $(sed -n 's/^echo [0-9]* > \(\/proc\/sys\/[^ ]*\)$/\1/p' "$f"); do
			[ -e "$p" ] || missing="$missing $p"
		done
	fi
	if [ $rc -ne 0 ]; then
		fail "ip -batch ($n commands from $(basename "$f"))" "$out"
	elif [ -n "$missing" ]; then
		fail "sysctl paths of $(basename "$f") don't exist" "$missing"
	else
		pass "ip -batch: $n commands from $(basename "$f") ($(grep -c '^rule ' /tmp/ip.batch) rules, $(grep -c '^route ' /tmp/ip.batch) routes)"
	fi
	ip_cleanup
}

# check_ts <ts.sh>: the Tailscale nodes' setup (P3), as segapd runs it, in this container's kernel: namespaces,
# veth links, addresses, the rules and nft table inside each namespace, the exit tables, then the daemon line with
# a stub tailscaled: it must see the node's private /etc (its own resolv.conf) and its state dir (bound past the
# private /etc when on flash), while the container's own /etc stays byte-identical. Needs CAP_SYS_ADMIN.
check_ts() {
	f=$1
	if ! ip -V 2>&1 | grep -q iproute2; then
		skip "$(basename "$f"): ip-full is not installed in this container"
		return
	fi
	if ! ip netns add sgts-probe 2>/dev/null; then
		skip "$(basename "$f"): no network namespaces here (needs --cap-add SYS_ADMIN)"
		return
	fi
	ip netns del sgts-probe
	before=$(find /etc -type f ! -path '/etc/segap/*' -exec md5sum {} + 2>/dev/null | sort)
	# Stub daemons where the case's tailscaled is (on the storage, or the router's own).
	for d in $(sed -n "s/.* exec \(\/[^ ]*tailscaled\) .*/\1/p" "$f" | sort -u); do
		mkdir -p "$(dirname "$d")"
		cat > "$d" <<'STUB'
#!/bin/sh
# stub tailscaled (check_ts): records what it sees.
for a; do case $a in --statedir=*) sd=${a#--statedir=} ;; --socket=*) so=${a#--socket=} ;; esac; done
mkdir -p "$sd"
{ grep -q "SegAP: the Tailscale node" /etc/resolv.conf && echo private-etc; [ -e /etc/ssl ] && echo ssl
  ip -o addr show | grep -o 'inet 198\.18\.[0-9.]*' | head -1; } > "$sd/stub-saw"
STUB
		chmod 755 "$d"
	done
	for id in $(sed -n 's/^ip netns add sgts-\(.*\)$/\1/p' "$f"); do mkdir -p "/etc/segap/ts/$id"; done
	sed 's/\r$//' "$f" > /tmp/ts.sh
	out=$(sh -e /tmp/ts.sh 2>&1)
	rc=$?
	sleep 1
	if [ $rc -ne 0 ]; then
		fail "sh ts.sh (exit $rc)" "$out"
	else
		bad=""
		for id in $(sed -n 's/^ip netns add sgts-\(.*\)$/\1/p' "$f"); do
			n=$(sed -n "s/^ip link add sg\([0-9]*\) type veth peer name sg[0-9]*p netns sgts-$id\$/\1/p" "$f")
			ip netns exec "sgts-$id" nft list table inet segap_ts >/dev/null 2>&1 || bad="$bad $id:nft"
			[ "$(ip netns exec "sgts-$id" cat /proc/sys/net/ipv4/ip_forward)" = 1 ] || bad="$bad $id:forwarding"
			ip -n "sgts-$id" rule | grep -q "^120:.*iif tailscale0.*lookup main" || bad="$bad $id:rule120"
			ping -c 1 -W 2 "198.18.$n.2" >/dev/null 2>&1 || bad="$bad $id:ping"
			ip route show table $((60000 + n)) | grep -q "default via 198.18.$n.2 dev sg$n" || bad="$bad $id:exit-table"
			sd=$(sed -n "s/.*sgts-$id sh -c .* --statedir=\([^ ]*\) .*/\1/p" "$f")
			case $sd in /var/run/segap/ts/*/state) real=/etc/segap/ts/$id ;; *) real=$sd ;; esac
			saw=$(cat "$real/stub-saw" 2>/dev/null | tr '\n' ' ')
			exp="private-etc "; [ -e /etc/ssl ] && exp="${exp}ssl "
			case $saw in "${exp}inet 198.18.$n.2 "*) ;; *) bad="$bad $id:daemon-saw[$saw]" ;; esac
		done
		after=$(find /etc -type f ! -path '/etc/segap/*' -exec md5sum {} + 2>/dev/null | sort)
		[ "$before" = "$after" ] || bad="$bad /etc-changed"
		if [ -n "$bad" ]; then
			fail "ts.sh: nodes set up wrongly:$bad"
		else
			pass "ts.sh: $(grep -c '^ip netns add' "$f") node(s): namespace, veth (ping), rules and nft inside, exit table, private /etc seen by the daemon; the container's /etc unchanged"
		fi
	fi
	for ns in $(ip netns list | awk '/^sgts-/ {print $1}'); do ip netns del "$ns"; done
	for dev in $(ip -o link show | sed -n 's/^[0-9]*: \(sg[0-9]*\)[:@].*/\1/p'); do ip link del "$dev" 2>/dev/null; done
	for t in $(seq 60001 60010); do ip route flush table "$t" 2>/dev/null; done
	rm -rf /var/run/segap /etc/segap/ts
}

for dir in "$@"; do
	[ -d "$dir" ] || continue
	say "== $(basename "$dir")"
	reset_config
	batch=$(first "$dir" uci.batch '*.uci' 'uci*.txt' '*.batch')
	nftf=$(first "$dir" segap.nft '*.nft')
	dnsf=$(first "$dir" dnsmasq.conf segap.conf '*.dnsmasq' 'dnsmasq*')
	ipf=$(first "$dir" ip.batch ip.cmds 'ip*.txt' '*.ip' 'ip.sh' commands.sh)
	if [ -z "$batch$nftf$dnsf$ipf" ]; then
		skip "no render output here (uci.batch, segap.nft, dnsmasq conf): an invalid-config case?"
		continue
	fi
	if [ -n "$batch" ]; then check_uci "$batch"; check_fw4; else skip "no uci.batch"; fi
	if [ -n "$nftf" ]; then check_nft "$nftf"; else skip "no nft file"; fi
	if [ -n "$dnsf" ]; then check_dnsmasq "$dnsf"; else skip "no dnsmasq conf"; fi
	[ -n "$ipf" ] && check_ip "$ipf" "$dir/sysinfo.json"
	[ -f "$dir/usb.sh" ] && check_usb "$dir/usb.sh" "$dir/sysinfo.json"
	[ -f "$dir/ts.sh" ] && check_ts "$dir/ts.sh"
done

say ""
if [ $failed -gt 0 ]; then
	say "render checks: $failed of $checks FAILED"
	exit 1
fi
say "render checks: all $checks passed"
