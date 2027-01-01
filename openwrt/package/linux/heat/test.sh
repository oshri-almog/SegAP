#!/bin/sh
# Tests of heat.sh on a made-up /sys: no board and no root needed, only a POSIX shell. sh test.sh
# "sleep" is a stand-in that plays a script: each call takes one line from $T/plan, and the last one ends the program.
set -u
HEAT=$(cd "$(dirname "$0")" && pwd)/files/usr/lib/segap/heat.sh
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=1; }
is() { [ "$2" = "$3" ] && ok "$1" || bad "$1: got '$2', not '$3'"; }
has() { case $2 in *"$3"*) ok "$1" ;; *) bad "$1: no '$3' in '$2'" ;; esac; }

mkdir "$T/bin"
cat >"$T/bin/sleep" <<'END'
#!/bin/sh
# What the limit is for whoever reads it: the lowest of all, and only after a moment.
takes_over() { read -r l <"$T/limit"; read -r c <"$T/cap"; [ "$c" = none ] || [ "$l" -le "$c" ] || l=$c; echo "$l" >"$T/now"; }
case $1 in 0.*) takes_over; exit ;; esac
# A line of the plan: "T [LIMIT [CAP]]" sets the temperature (or "err": unreadable), as a user would the speed limit ("-": not),
# and what something else in the kernel allows at most ("none": no more).
echo "$(cat "$T/limit") $1" >>"$T/seen"
line=$(head -n 1 "$T/plan")
sed 1d "$T/plan" >"$T/plan.new"; mv "$T/plan.new" "$T/plan"
set -- $line
case ${1:-end} in
end) takes_over; kill "$PPID"; exit ;;
crash) takes_over; kill -9 "$PPID"; exit ;;
err) echo >"$T/temp" ;;
*) echo "$1" >"$T/temp" ;;
esac
[ "${2:--}" = - ] || echo "$2" >"$T/limit"
[ -z "${3:-}" ] || echo "$3" >"$T/cap"
takes_over
END
chmod +x "$T/bin/sleep"
# As the kernel does it: what is read isn't what has just been written.
cat >"$T/now.sh" <<'END'
value() {
	f=$1
	case $f in */policy0/scaling_max_freq) f=$T/now ;; esac
	v=; read -r v 2>/dev/null <"$f" && [ -n "$v" ]
}
END
sed "/^level=0 temp=0/i . \"$T/now.sh\"" "$HEAT" >"$T/heat.sh"
export T

# board CRITICAL FREQUENCIES: one sensor, one policy, nothing that cools
board() {
	rm -rf "$T/sys" "$T/proc" "$T/run"
	echo none >"$T/cap"
	Z=$T/sys/class/thermal/thermal_zone0 C=$T/sys/devices/system/cpu/cpufreq/policy0
	mkdir -p "$Z" "$C" "$T/proc/device-tree"
	printf 'vendor,board\0vendor,soc\0' >"$T/proc/device-tree/compatible"
	echo cpu-thermal >"$Z/type"
	echo passive >"$Z/trip_point_0_type"; echo 60000 >"$Z/trip_point_0_temp"
	if [ "$1" != none ]; then echo critical >"$Z/trip_point_1_type"; echo "$1" >"$Z/trip_point_1_temp"; fi
	echo "$2 " >"$C/scaling_available_frequencies"
	set -- $2
	echo "$1" >"$C/cpuinfo_min_freq"
	for f; do :; done
	echo "$f" >"$C/cpuinfo_max_freq"
	echo "$f" >"$T/limit"; ln -s "$T/limit" "$C/scaling_max_freq"
	echo 50000 >"$T/temp"; ln -s "$T/temp" "$Z/temp"
}
# run LINES...: plays them; the limits before each step go to $limits, the output to $out
run() {
	cp "$T/limit" "$T/now"; : >"$T/seen"; printf '%s\n' "$@" >"$T/plan"
	SEGAP_HEAT_ROOT=$T PATH="$T/bin:$PATH" sh "$T/heat.sh" >"$T/out" 2>&1; rc=$?
	out=$(cat "$T/out"); limits=$(awk '{printf "%s%d", (NR>1?" ":""), $1/1000}' "$T/seen")
	waits=$(awk '{printf "%s%s", (NR>1?" ":""), $2}' "$T/seen")
}
restore() { cp "$T/limit" "$T/now"; SEGAP_HEAT_ROOT=$T EXIT_STATUS=$1 PATH="$T/bin:$PATH" sh "$T/heat.sh" restore; }
H616="480000 720000 936000 1008000 1104000 1200000 1320000 1416000"

echo "== the board it was measured on"
board 110000 "$H616"
run 75999 76000 70000 84000 80000 75000 74000 66001 66000 92000 85000 75000 74000 60000
is "same limits as measured" "$limits" "1416 1416 1008 1008 720 720 720 1008 1008 1416 480 480 480 1008 1416"
is "full speed again at the end" "$(cat "$T/limit") $rc" "1416000 0"
[ -z "$(ls "$T/run/segap-heat")" ] && ok "no state left" || bad "state left"
has "says when it slows" "$out" "76 C: processor limited to 1008 MHz."
has "says when it frees" "$out" "66 C: the processor may run freely again, 1416 MHz."
is "looks more often when it is warm" "$waits" "5 2 2 2 2 2 2 2 2 2 2 2 2 2 2"

echo "== other boards"
board 95000 "408000 816000 1104000 1416000 1608000 1800000"
run 65000 72000 79000 56000
is "95 C, up to 1800 MHz" "$limits" "1800 1104 816 408 1800"
board none "$H616"
run 68999 69000
is "no critical temperature: as if 100 C" "$limits" "1416 1416 1008"
board 110000 "$H616"
rm "$C/scaling_available_frequencies"
run 76000
is "no list of speeds: a share of the full one" "$limits" "1416 1019"
board 110000 "$H616"
mkdir -p "$T/sys/class/thermal/thermal_zone1" "$T/sys/devices/system/cpu/cpufreq/policy4"
echo gpu-thermal >"$T/sys/class/thermal/thermal_zone1/type"; echo 99000 >"$T/sys/class/thermal/thermal_zone1/temp"
echo 408000 >"$T/sys/devices/system/cpu/cpufreq/policy4/cpuinfo_min_freq"
echo 2400000 | tee "$T/sys/devices/system/cpu/cpufreq/policy4/cpuinfo_max_freq" >"$T/sys/devices/system/cpu/cpufreq/policy4/scaling_max_freq"
echo "408000 1200000 1608000 2400000" >"$T/sys/devices/system/cpu/cpufreq/policy4/scaling_available_frequencies"
run 76000
has "two kinds of cores, both limited; the graphics sensor doesn't count" "$out" "76 C: processor limited to 1008 and 1608 MHz."
is "both free at the end" "$(cat "$T/limit" "$T/sys/devices/system/cpu/cpufreq/policy4/scaling_max_freq" | tr '\n' ' ')" "1416000 2400000 "

echo "== a service heat-guard"
GUARD=$T/sys/fs/cgroup/system.slice/heat-guard.service
board 110000 "$H616"; mkdir -p "$GUARD"
run 76000
is "it runs: ours ends" "$rc $limits" "3 "
has "says so" "$out" "Not needed: the service heat-guard does it."
has "in the state, too" "$(cat "$T/run/segap-heat/state.json")" '"state":"not-needed","reason":"service"'
board 110000 "$H616"
cp "$T/bin/sleep" "$T/sleep"
sed "2i [ \"\$1\" != 2 ] || mkdir -p '$GUARD'" "$T/sleep" >"$T/bin/sleep"
run 65000 76000
is "it starts later: ours ends before it slows down" "$rc $(cat "$T/limit")" "3 1416000"
cp "$T/sleep" "$T/bin/sleep"

echo "== a limit of the user's"
board 110000 "$H616"; echo 720000 >"$T/limit"
run 76000 84000 92000 60000
is "lower than ours: stays, and comes back" "$limits" "720 720 720 480 720"
is "and at the end" "$(cat "$T/limit")" 720000
board 110000 "$H616"
run 76000 "77000 1200000" 77000 60000
is "raised while hot: slowed again, then his" "$limits" "1416 1008 1008 1008 1200"
board 110000 "$H616"
run 76000 "77000 936000" 77000 60000
is "lowered while hot: kept" "$limits" "1416 1008 936 936 936"
board 110000 "$H616"
run 76000 "77000 1416000" 77000 60000
is "raised to full speed while hot: slowed again" "$limits" "1416 1008 1008 1008 1416"

echo "== something else in the kernel lowers the limit for a while"
board 110000 "$H616"
run 76000 "77000 - 936000" 77000 "77000 - none" 77000 60000
is "while slowed: full speed again" "$(cat "$T/limit") ${limits##* }" "1416000 1416"
has "and says so" "$out" "60 C: the processor may run freely again, 1416 MHz."
board 110000 "$H616"
run 76000 "77000 - 936000" 60000 "60000 - none" 60000
is "until after it is free: full speed too" "$(cat "$T/limit") ${limits##* }" "1416000 1416"
board 110000 "$H616"
run "60000 - 936000" 85000 "85000 - none" 60000
is "before it slows: full speed too" "$limits" "1416 1416 720 720 1416"
board 110000 "$H616"
run 76000 "77000 - 936000" "77000 - none" "77000 936000" 77000 60000
is "and then the user sets the same: his" "${limits##* } $(cat "$T/limit")" "936 936000"
board 110000 "$H616"
run "60000 720000" 60000 "60000 1200000" 60000
is "the user, while it is free" "$limits" "1416 720 720 1200 1200"

echo "== the sensor fails"
board 110000 "$H616"
run err err err err 50000
is "two errors change nothing, the third slows" "$limits" "1416 1416 1416 720 720 1416"
has "says so" "$out" "No answer from the temperature sensor cpu-thermal. The processor stays at 720 MHz"
has "and when it is back" "$out" "answers again: 50 C, processor at 1416 MHz"
board 110000 "$H616"
run 92000 err err err err
is "never faster without it" "$limits" "1416 480 480 480 480 480"
board 110000 "$H616"
run 0 250000 -- -50000
is "nonsense is an error" "$limits" "1416 1416 1416 720 720"
# A second sensor, for the other cores
second() {
	mkdir -p "$T/sys/class/thermal/thermal_zone1"
	echo cpu1-thermal >"$T/sys/class/thermal/thermal_zone1/type"
	ln -sf "$T/temp" "$T/sys/class/thermal/thermal_zone1/temp"
	rm "$Z/temp"; echo 50000 >"$Z/temp"
}
board 110000 "$H616"; second; echo >"$T/temp"
run 105000 50000
is "one of two silent at the start: watched as soon as it answers" "$limits" "1416 480 1416"
board 110000 "$H616"; second; echo >"$T/temp"
run err err err 50000
is "still silent: slowed, not ignored" "$limits" "1416 1416 720 720 1416"
has "says which one" "$out" "sensor cpu1-thermal. The"

echo "== killed while it slows down"
board 110000 "$H616"
run 76000 crash
is "killed" "$rc $(cat "$T/limit")" "137 1008000"
run 60000
is "the next start knows the limit is ours" "$limits $(cat "$T/limit")" "1008 1416 1416000"
board 110000 "$H616"
run 76000 crash
restore 9
is "or nobody starts it again: full speed" "$(cat "$T/limit") $(ls "$T/run/segap-heat")" "1416000 "
board 110000 "$H616"
run 76000 crash
echo 936000 >"$T/limit"
restore 9
is "a limit set by the user meanwhile stays" "$(cat "$T/limit")" 936000
board 110000 "$H616"
run 76000 "77000 - 936000" crash
restore 9
is "with another limit in the kernel: ours is gone all the same" "$(cat "$T/limit")" 1416000
board 110000 "$H616"; echo 720000 >"$T/limit"
run 92000 crash
restore 9
is "the user's own from before comes back" "$(cat "$T/limit")" 720000

echo "== the state for SegAP"
board 110000 "$H616"
run 76000 crash
s=$(cat "$T/run/segap-heat/state.json")
has "slowed" "$s" '"state":"slowed","reason":"","level":1,"temp_c":76,"slow_c":76,"free_c":66,"critical_c":110,'
has "speeds" "$s" '"policies":[{"name":"policy0","normal_khz":1416000,"limit_khz":1008000}]}'
if perl -MJSON::PP -e1 2>/dev/null; then
	perl -MJSON::PP -e 'local $/; decode_json(<STDIN>)' <"$T/run/segap-heat/state.json" && ok "is JSON" || bad "not JSON"
fi

echo "== not needed"
board 110000 "$H616"
mkdir -p "$Z/cdev0"; echo cpufreq-cpu0 >"$Z/cdev0/type"
run 99000
is "the kernel cools: ends at once" "$rc $limits" "3 "
has "says why" "$out" "Not needed: the kernel slows the processor down"
restore 3
has "state, also after systemd has cleaned up" "$(cat "$T/run/segap-heat/state.json")" '"state":"not-needed","reason":"kernel"'
echo pwm-fan >"$Z/cdev0/type"
run 76000
is "only a fan: needed" "$rc $limits" "0 1416 1008"
board 110000 "$H616"; printf 'raspberrypi,4-model-b\0brcm,bcm2711\0' >"$T/proc/device-tree/compatible"
run 99000
is "Raspberry Pi: ends at once" "$rc $limits" "3 "
has "state" "$(cat "$T/run/segap-heat/state.json")" '"state":"not-needed","reason":"firmware"'
board 110000 "$H616"; rm -r "$T/proc/device-tree"
run 99000
is "no device tree: ends at once" "$rc $limits" "3 "
board 110000 "$H616"; rm -r "$Z"
run 1 1 1 1 1 1 1
is "no sensor: waits half a minute, then ends" "$rc $waits" "3 5 5 5 5 5 5"
has "state" "$(cat "$T/run/segap-heat/state.json")" '"state":"not-possible","reason":"no-sensor"'
board 110000 "$H616"; rm -r "$C"
run 1 1 1 1 1 1 1
is "no speed limit" "$rc" 3
has "state" "$(cat "$T/run/segap-heat/state.json")" '"state":"not-possible","reason":"no-speed-limit"'

[ $fail = 0 ] && echo "all good"
exit $fail
