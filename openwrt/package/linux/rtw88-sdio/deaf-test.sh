#!/bin/sh
# Shows on a real board whether the built-in Wi-Fi goes deaf as an access point. A USB Wi-Fi adapter on the same board is the
# client, in a network namespace of its own, so everything goes through the air. Nothing else may use the two radios.
#
#   deaf-test.sh ACCESS-POINT-INTERFACE CLIENT-INTERFACE [SECONDS] [STARTS] [MBIT]
#
# Each start: connect, then five pings a second and MBIT up and MBIT down until SECONDS are over or five answers in a row are
# missing. Needs hostapd, wpa_supplicant, iw and iperf3. Puts both interfaces back; IPv4 only, 192.0.2.0/24.
set -u
AP=${1:?} CL=${2:?} SECS=${3:-60} STARTS=${4:-3} MBIT=${5:-3}
NS=segap-deaf
PHY=$(cat "/sys/class/net/$CL/phy80211/name") || exit 1
D=$(mktemp -d /run/segap-deaf.XXXXXX)
umask 077
[ "$(cat "/sys/class/net/$AP/flags")" = 0x1002 ] && [ "$(cat "/sys/class/net/$CL/flags")" = 0x1002 ] || { echo "Both interfaces must be down and unused." >&2; rm -r "$D"; exit 1; }
in_ns() { ip netns exec $NS "$@"; }
stop() {
	for p in "$D"/*.pid; do [ -s "$p" ] && kill "$(cat "$p")" 2>/dev/null; done
	sleep 1
	rm -f "$D"/*.pid
	ip addr flush dev "$AP" 2>/dev/null
	ip link set "$AP" down 2>/dev/null
}
finish() {
	stop
	# Back by hand: unsent data of the killed test can keep a deleted namespace, and the radio in it, for minutes.
	in_ns ip addr flush dev "$CL" 2>/dev/null
	in_ns ip link set "$CL" down 2>/dev/null
	in_ns iw phy "$PHY" set netns 1
	ip netns del $NS 2>/dev/null
	iw dev "$AP" set type managed 2>/dev/null
	rm -rf "$D"
}
trap finish EXIT
trap 'exit 1' INT TERM HUP

ip netns add $NS || exit 1
iw phy "$PHY" set netns name $NS || exit 1
in_ns ip link set lo up
in_ns ip link set "$CL" up
in_ns ip addr add 192.0.2.2/24 dev "$CL"
pass=$(od -An -N10 -tx1 /dev/urandom | tr -d ' \n')
cat >"$D/hostapd.conf" <<END
interface=$AP
driver=nl80211
ssid=segap-deaf-test
hw_mode=g
channel=${CHANNEL:-6}
ieee80211n=1
wmm_enabled=1
wpa=2
wpa_key_mgmt=WPA-PSK
rsn_pairwise=CCMP
wpa_passphrase=$pass
END
cat >"$D/client.conf" <<END
network={
	ssid="segap-deaf-test"
	psk="$pass"
}
END

deaf=0 n=0
while [ $n -lt "$STARTS" ]; do
	n=$((n + 1))
	hostapd -B -P "$D/hostapd.pid" "$D/hostapd.conf" >"$D/hostapd.log" 2>&1 || { echo "start $n: hostapd doesn't start: $(tail -n 1 "$D/hostapd.log")"; exit 1; }
	ip addr add 192.0.2.1/24 dev "$AP"
	in_ns wpa_supplicant -B -P "$D/client.pid" -i "$CL" -D nl80211 -c "$D/client.conf" >/dev/null
	t0=$(date +%s)
	until in_ns ping -c 1 -W 1 -q 192.0.2.1 >/dev/null 2>&1; do
		[ $(($(date +%s) - t0)) -lt 40 ] || break
	done
	joined=$(($(date +%s) - t0))
	if [ $joined -ge 40 ]; then
		echo "start $n: DEAF, the client didn't get in within 40 s"
		deaf=$((deaf + 1))
		stop
		continue
	fi
	iperf3 -s -D -I "$D/server.pid"
	ip netns exec $NS iperf3 -c 192.0.2.1 --bidir -b "${MBIT}M" -t $((SECS + 5)) -i 0 >/dev/null 2>&1 &
	echo $! >"$D/traffic.pid"
	t0=$(date +%s) sent=0 lost=0 row=0
	while [ $(($(date +%s) - t0)) -lt "$SECS" ] && [ $row -lt 5 ]; do
		sent=$((sent + 1))
		if in_ns ping -c 1 -W 1 -q 192.0.2.1 >/dev/null 2>&1; then
			row=0
			sleep 0.2
		else
			row=$((row + 1)) lost=$((lost + 1))
		fi
	done
	ran=$(($(date +%s) - t0))
	bytes=$(cat "/sys/class/net/$AP/statistics/rx_bytes" "/sys/class/net/$AP/statistics/tx_bytes" | tr '\n' ' ')
	if [ $row -ge 5 ]; then
		echo "start $n: joined after $joined s, DEAF after $ran s ($lost of $sent pings lost)"
		deaf=$((deaf + 1))
	else
		echo "start $n: joined after $joined s, good for $ran s ($lost of $sent pings lost, received and sent $bytes bytes in all)"
	fi
	stop
done
echo "$deaf of $STARTS starts went deaf"
[ $deaf = 0 ]
