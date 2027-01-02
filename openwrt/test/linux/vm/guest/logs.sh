#!/bin/bash
# Prints a tar with everything that explains a failed test.
O=/tmp/logs
mkdir -p $O/run-segap $O/run-segap-root $O/run-lab
cd $O || exit 1
# (of every start of the machine, not only the last one)
journalctl --no-pager -o short-precise > journal.txt 2>&1
journalctl --no-pager -o short-precise -u 'segap*' > segap.txt 2>&1
dmesg > dmesg.txt 2>&1
{
	for c in "ip -d addr" "ip rule" "ip route show table all" "ip neigh" "bridge -d link" "iw dev" "iw reg get" "nft list ruleset" "nmcli device" \
		"nmcli connection" "systemctl --failed --no-pager" "systemctl status segap* --no-pager" "ss -tulnp" "ps axf" "free -m" "cat /etc/resolv.conf"; do
		echo "######## $c"
		timeout 10 bash -c "$c" 2>&1
	done
} > state.txt
timeout 20 iw phy > iw-phy.txt 2>&1
timeout 20 segapd ctl status > status.json 2>&1
timeout 20 segapd ctl platform_get > platform.json 2>&1
for n in home nas inet lan2 c1 c2 c3 c4; do
	echo "######## $n"
	timeout 10 ip -n $n addr 2>&1
	timeout 10 ip -n $n route 2>&1
	timeout 10 ip netns exec $n iw dev 2>&1
done > hosts.txt
cp -r /run/segap/. run-segap/ 2>/dev/null
cp -r /run/segap-root/. run-segap-root/ 2>/dev/null
for f in /run/lab/*.log /run/lab/*.conf /run/lab/*.leases /run/lab/*.txt; do cp "$f" run-lab/ 2>/dev/null; done
find . -type s -delete
tar -cf - .
