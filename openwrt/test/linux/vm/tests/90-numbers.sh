#!/bin/bash
# Numbers, not a verdict: memory, programs started at rest, and the time from an apply to a device's address. This is a PC with
# another processor and system library calls than a Pi's: they say what grew since the last time, not what a Pi needs.
# limit: 500
. /lab/guest/lib.sh
mkdir -p $OUT
until_ 20 online || fail "the Pi has no connection"
until_ 20 ctl ping
systemctl stop apt-listchanges.timer dpkg-db-backup.timer systemd-tmpfiles-clean.timer 2> /dev/null # Debian's own, at the full hour
say() { note "$*"; echo "$*" >> $OUT/numbers.txt; }

echo "== from an apply to a device's address"
# The device is looking for the network already, as a phone does that knows it.
mkdir -p /run/lab/c1
printf 'ctrl_interface=/run/lab/c1/wpa\nnetwork={\n ssid="%s"\n psk="first-password"\n key_mgmt=WPA-PSK\n}\n' "$SSID" > /run/lab/c1/wpa.conf
in_ c1 wpa_supplicant -B -i wlan0 -c /run/lab/c1/wpa.conf -P /run/lab/c1/wpa.pid > /dev/null
C=$(config '{"bands": ["2g", "5g"]}' "$(network 1 first-password)" "$(network 2 second-password)")
at=$(date +%s%N)
since() { echo $((($(date +%s%N) - at) / 1000000)); }
( until_ 60 ap_up 2g; echo "the first access point was up after $(since) ms" > $T/up ) &
( until_ 60 connected c1; echo "the device was connected after $(since) ms" > $T/joined; dhcp c1 > /dev/null; echo "and had its address after $(since) ms" > $T/address ) &
yes_ "two networks on two radios" apply "$C" "$BOTH"
applied=$(since)
confirm > /dev/null
wait
say "a first start with two networks on two radios (the country is new): apply answered after $applied ms"
say "$(cat $T/up); $(cat $T/joined); $(cat $T/address)"
yes_ "the device has an address" test -n "$(addr c1)"
settled
at=$(date +%s%N)
change "$(config '{"bands": ["2g", "5g"]}' "$(network 1 first-password)" "$(network 2 other-password)")" > /dev/null
say "a new password for one network: applied and confirmed after $(since) ms; the other's device stayed connected: $(connected c1 && echo yes || echo no)"
settled
sleep 20

echo "== at rest"
for x in "segapd:$(main_pid)" "the root helper:$(systemctl show -P MainPID segap-root)" "hostapd 2.4 GHz:$(systemctl show -P MainPID segap-hostapd@2g)" "hostapd 5 GHz:$(systemctl show -P MainPID segap-hostapd@5g)" \
	"dnsmasq dhcp:$(systemctl show -P MainPID segap-dnsmasq@dhcp)" "dnsmasq dns:$(systemctl show -P MainPID segap-dnsmasq@dns)" "nft monitor:$(pgrep -x nft | head -n 1)"; do
	p=${x##*:}
	say "memory of ${x%:*}: $(awk '/^Rss/ {r = $2} /^Pss:/ {p = $2} /^Private_(Clean|Dirty)/ {o += $2} END {printf "%.1f MB resident, %.1f MB shared out, %.1f MB its own", r / 1024, p / 1024, o / 1024}' "/proc/$p/smaps_rollup")"
done
tr=/sys/kernel/tracing
mountpoint -q $tr || mount -t tracefs none $tr
cpu() { awk '{print $14 + $15 + $16 + $17}' "/proc/$(main_pid)/stat"; }
echo > $tr/trace; echo 1 > $tr/events/sched/sched_process_exec/enable; a=$(cpu)
sleep 120
echo 0 > $tr/events/sched/sched_process_exec/enable; b=$(cpu)
grep -o 'filename=[^ ]*' $tr/trace | sed 's/.*[=/]//' | sort | uniq -c | sort -rn > $T/execs
say "programs started in 120 s at rest, by all of the machine: $(awk '{n += $1} END {printf "%d (%.2f a second)", n, n / 120}' $T/execs)"
say "  $(awk '{printf "%s %s, ", $2, $1}' $T/execs)"
say "processor time of segapd and the programs it ran in those 120 s: $(((b - a) * 10)) ms"
# Which modules the kernel asks for all the time: it doesn't have them, and SegAP's questions make it look again.
printf '#!/bin/sh\necho "$*" >> /run/lab/modprobe.txt\nexec /sbin/modprobe "$@"\n' > /usr/local/bin/modprobe_; chmod 755 /usr/local/bin/modprobe_
echo /usr/local/bin/modprobe_ > /proc/sys/kernel/modprobe; sleep 30; echo /sbin/modprobe > /proc/sys/kernel/modprobe
say "modules the kernel asked for in 30 s: $(sort /run/lab/modprobe.txt 2>/dev/null | uniq -c | sort -rn | awk '{printf "%s, ", $0}' | tr -s ' ')"
yes_ "it isn't more than two programs a second" awk '{n += $1} END {exit n > 240}' $T/execs
end
