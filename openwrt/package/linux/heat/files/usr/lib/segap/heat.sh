#!/bin/sh
# Slows the processor down when it gets too hot, on boards where nothing else does it: the device tree has a temperature
# sensor but connects no cooling to it, so under full load the kernel can only switch the board off. Everywhere else it
# says why it isn't needed and ends with exit code 3.
#
# The temperatures are shares of the board's own switch-off temperature, the speeds shares of its own full speed. Measured
# on an Allwinner H616 that switches off at 110 C: from 76 C 1008 MHz, from 84 C 720, from 92 C the lowest; free at 66 C.
#
# State for SegAP's page: /run/segap-heat/state.json (README.md).
#
#   heat.sh            watches until it is stopped
#   heat.sh restore    gives the speed back after a crash; systemd calls it whenever the service has ended
# shellcheck disable=SC1007,SC2015,SC2017,SC2086,SC2154 # variables set by eval, whole MHz
set -u
R=${SEGAP_HEAT_ROOT:-} # for the tests: a made-up /sys, /proc and /run
THERMAL=$R/sys/class/thermal
CPUFREQ=$R/sys/devices/system/cpu/cpufreq
RUN=$R/run/segap-heat
NOT_NEEDED=3
# There while a service of that name runs. Two programs on one speed limit would take each other's for the user's.
GUARD=$R/sys/fs/cgroup/system.slice/heat-guard.service

value() { v=; read -r v 2>/dev/null <"$1" && [ -n "$v" ]; }
number() { value "$1" && case $v in *[!0-9]*) false ;; esac; }

# state STATE [REASON]
state() {
	list=
	for p in $policies; do
		eval "n=\$normal_$p l=\$set_$p"
		list="$list${list:+,}{\"name\":\"$p\",\"normal_khz\":$n,\"limit_khz\":${l:-$n}}"
	done
	mkdir -p "$RUN" && printf '{"state":"%s","reason":"%s","level":%d,"temp_c":%d,"slow_c":%d,"free_c":%d,"critical_c":%d,"since":%d,"pid":%d,"policies":[%s]}\n' \
		"$1" "${2:-}" "$level" $((temp / 1000)) $((t1 / 1000)) $((t0 / 1000)) $((crit / 1000)) "$(date +%s)" $$ "$list" >"$RUN/state.new" &&
		mv "$RUN/state.new" "$RUN/state.json"
}

leave() { # STATE REASON TEXT
	policies=
	state "$1" "$2"
	echo "$3"
	exit $NOT_NEEDED
}

# Does the kernel slow this policy down by itself?
kernel_cools() {
	for c in "$THERMAL"/thermal_zone*/cdev[0-9]*; do
		value "$c/type" || continue
		case $v in "cpufreq-cpu${1#policy}" | thermal-cpufreq-*) return 0 ;; esac
	done
	return 1
}

# The sensors at the processor's cores, or else the one for the whole chip. $answer is set when one of them can be read.
find_zones() {
	zones=
	answer=
	for kind in "cpu core" "soc package"; do
		for z in "$THERMAL"/thermal_zone*; do
			value "$z/type" || continue
			case $v in *"${kind% *}"* | *"${kind#* }"*) ;; *) continue ;; esac
			zones="$zones $z"
			hot "$z" && answer=1
		done
		[ -z "$zones" ] || return 0
	done
}

# The temperature of a sensor, in v. Nonsense counts as an error; so does exactly 0, the answer of a dead sensor.
hot() {
	value "$1/temp" || return 1
	case ${v#-} in *[!0-9]*) return 1 ;; esac
	[ "$v" -ne 0 ] && [ "$v" -gt -40000 ] && [ "$v" -lt 200000 ]
}

find_policies() {
	policies=
	cooled=
	for p in "$CPUFREQ"/policy*; do
		number "$p/cpuinfo_max_freq" && number "$p/scaling_max_freq" || continue
		if kernel_cools "${p##*/}"; then
			cooled="$cooled ${p##*/}"
		else
			policies="$policies ${p##*/}"
		fi
	done
}

# speed POLICY SHARE: the highest speed of the policy that isn't above that share of its full speed, in percent
speed() {
	number "$CPUFREQ/$1/cpuinfo_min_freq" || v=0
	best=$v
	number "$CPUFREQ/$1/cpuinfo_max_freq"
	limit=$((v / 100 * $2))
	if value "$CPUFREQ/$1/scaling_available_frequencies"; then
		for f in $v; do
			[ "$f" -le "$limit" ] && [ "$f" -gt "$best" ] && best=$f
		done
	elif [ "$limit" -gt "$best" ]; then
		best=$limit # no list: the kernel takes the nearest
	fi
}

# The limits as found, for the next start if this one is killed while it slows down.
remember() {
	for p in $policies; do
		eval "echo \"$p \$normal_$p \$set_$p\""
	done >"$RUN/limits"
}

# After a crash: the limits that were ours, not the user's. apply sees whether they still are.
recall() {
	[ -r "$RUN/limits" ] || return 0
	while read -r p n s; do
		case " $policies " in *" $p "*) ;; *) continue ;; esac
		[ -z "$s" ] || eval "normal_$p=\$n set_$p=\$s"
	done <"$RUN/limits"
}

# settled FILE = VALUE, or FILE != VALUE: the kernel takes a new limit over a moment after it was written. Waits for it, half a
# second at most; what it is then is in v.
settled() {
	tries=0
	until number "$1" && test "$v" "$2" "$3"; do
		[ $tries -lt 10 ] || return 1
		tries=$((tries + 1))
		sleep 0.05
	done
}

# held FILE OURS NOW: the limit is lower than the one written last. Does something else in the kernel hold it down for now, on
# top of ours? Then ours changes nothing when it is written again. Otherwise it was the user, and he gets his back.
held() {
	[ "$3" -lt "$2" ] && echo "$2" 2>/dev/null >"$1" || return 1
	settled "$1" != "$3" || return 0
	echo "$3" 2>/dev/null >"$1"
	settled "$1" = "$3"
	return 1
}

# Brings every policy to the current level. A limit that isn't ours is the user's: a lower one stays as it is, and what is
# set meanwhile is what comes back at the end.
apply() {
	for p in $policies; do
		file=$CPUFREQ/$p/scaling_max_freq
		number "$file" || continue
		eval "normal=\$normal_$p set=\$set_$p seen=\$seen_$p want=\${speed${level}_$p:-0}"
		have=${set:-$normal} now=$v
		if [ "$now" != "$have" ] && [ "$now" != "$seen" ] && ! held "$file" "$have" "$now"; then
			normal=$now have=$now set=
		fi
		eval "seen_$p=\$now"
		if [ "$level" = 0 ] || [ "$want" -ge "$normal" ]; then
			want=$normal
		fi
		if [ "$want" = "$have" ]; then
			eval "normal_$p=\$normal set_$p=\$set"
			continue
		fi
		[ "$want" = "$normal" ] && set= || set=$want
		eval "normal_$p=\$normal set_$p=\$set" # before it is written: finish may come in between
		remember
		if ! echo "$want" 2>/dev/null >"$file" && [ -z "$refused" ]; then
			refused=1
			echo "The kernel refuses a new speed limit for $p. The board may get too hot." >&2
		fi
		# What the kernel made of it: it may round, or have a lower limit of its own.
		settled "$file" = "$want"
		eval "seen_$p=\$v"
	done
}

finish() {
	level=0
	apply
	rm -f "$RUN/state.json" "$RUN/limits"
	exit 0
}

mhz() { # the speeds now, for the log
	out=
	for p in $policies; do
		eval "f=\${set_$p:-\$normal_$p}"
		out="$out${out:+ and }$((f / 1000))"
	done
	echo "$out MHz"
}

level=0 temp=0 crit=0 t0=0 t1=0 policies= refused=

if [ "${1:-}" = restore ]; then
	find_policies
	policies="$policies$cooled"
	for p in $policies; do
		number "$CPUFREQ/$p/scaling_max_freq"
		eval "normal_$p=\$v set_$p= seen_$p="
	done
	recall
	apply
	rm -f "$RUN/limits"
	# What it said last isn't true any more, unless it ended by itself because it isn't needed.
	[ "${EXIT_STATUS:-}" = $NOT_NEEDED ] || rm -f "$RUN/state.json"
	exit 0
fi

by_guard() {
	leave not-needed service "Not needed: the service heat-guard does it. To use SegAP's instead: sudo systemctl disable --now heat-guard && sudo systemctl restart segap-heat"
}
[ ! -d "$GUARD" ] || by_guard
[ -d "$R/proc/device-tree" ] || leave not-needed firmware "Not needed: this isn't a board with a device tree. Its firmware watches the temperature."
# On a Raspberry Pi the firmware slows the processor down, and the kernel's list of cooling devices doesn't show it.
case $(tr '\0' ' ' 2>/dev/null <"$R/proc/device-tree/compatible") in
*raspberrypi,* | *brcm,bcm2*) leave not-needed firmware "Not needed: a Raspberry Pi slows itself down when it gets hot." ;;
esac

# Early at boot the drivers of the sensor and of the speed may still be missing.
try=0
while :; do
	find_zones
	find_policies
	[ -n "$cooled" ] && [ -z "$policies" ] && leave not-needed kernel "Not needed: the kernel slows the processor down when it gets hot."
	[ -n "$answer" ] && [ -n "$policies" ] && break
	try=$((try + 1))
	[ $try -lt 7 ] || break
	sleep 5
done
[ -n "$zones" ] || leave not-possible no-sensor "This board has no temperature sensor for the processor. Nothing to do."
[ -n "$policies" ] || leave not-possible no-speed-limit "This board's kernel can't limit the processor's speed. Nothing to do."

# The lowest temperature at which the kernel switches off. 100 C where the board doesn't say.
for z in $zones; do
	for t in "$z"/trip_point_*_type; do
		value "$t" && [ "$v" = critical ] && number "${t%_type}_temp" || continue
		[ "$v" -ge 80000 ] && [ "$v" -le 130000 ] || continue
		[ "$crit" -gt 0 ] && [ "$crit" -le "$v" ] || crit=$v
	done
done
[ "$crit" -gt 0 ] || crit=100000
at() { eval "$1=$((crit / 110 * $2 / 1000 * 1000))"; }
at t0 66
at tb 74
at t1 76
at t2 84
at t3 92

for p in $policies; do
	speed "$p" 72; s1=$best
	speed "$p" 56; s2=$best
	speed "$p" 0; s3=$best
	number "$CPUFREQ/$p/scaling_max_freq"
	eval "speed1_$p=$s1 speed2_$p=$s2 speed3_$p=$s3 normal_$p=$v set_$p= seen_$p="
	# Does the kernel take a limit at all? The one that is there changes nothing.
	echo "$v" 2>/dev/null >"$CPUFREQ/$p/scaling_max_freq" ||
		leave not-possible no-speed-limit "This board's kernel can't limit the processor's speed. Nothing to do."
done
mkdir -p "$RUN"
recall
trap finish TERM INT HUP

bad=0 top=0 blind=
echo "Watching the processor's temperature: slower from $((t1 / 1000)) C, free again at $((t0 / 1000)) C. The board switches off at $((crit / 1000)) C."
for z in $zones; do
	hot "$z" && [ "$v" -gt $temp ] && temp=$v
done
state normal
while :; do
	new=$level
	max=
	failed=
	for z in $zones; do
		if hot "$z"; then
			[ -n "$max" ] && [ "$max" -ge "$v" ] || max=$v
		else
			value "$z/type"
			failed="$failed${failed:+ and }$v"
		fi
	done
	[ -z "$max" ] || temp=$max
	if [ -n "$failed" ]; then
		bad=$((bad + 1))
	else
		bad=0
	fi
	if [ -n "$max" ]; then
		if [ "$max" -ge "$t3" ]; then
			new=3
		elif [ "$max" -ge "$t2" ]; then
			[ "$level" -ge 2 ] || new=2
		elif [ "$max" -ge "$t1" ]; then
			[ "$level" -ge 1 ] || new=1
		elif [ -n "$failed" ]; then
			: # a sensor is missing: never faster
		elif [ "$max" -le "$t0" ]; then
			new=0
		elif [ "$max" -le "$tb" ] && [ "$level" -gt 1 ]; then
			new=1
		fi
	fi
	# Without the temperature, after three tries: a speed that is safe without knowing.
	if [ $bad -ge 3 ] && [ "$new" -lt 2 ]; then
		new=2
	fi
	old=$level
	level=$new
	if [ "$old" = 0 ] && [ "$new" != 0 ]; then
		[ ! -d "$GUARD" ] || by_guard
		for p in $policies; do
			! kernel_cools "$p" || leave not-needed kernel "Not needed any more: the kernel slows the processor down when it gets hot."
		done
	fi
	apply
	if [ $bad -ge 3 ] && [ -z "$blind" ]; then
		blind=1
		echo "No answer from the temperature sensor $failed. The processor stays at $(mhz) until there is one." >&2
		state blind
	elif [ $bad = 0 ] && [ -n "$blind" ]; then
		blind=
		echo "Every temperature sensor answers again: $((temp / 1000)) C, processor at $(mhz)."
		[ "$level" = 0 ] && state normal || state slowed
	elif [ "$old" != "$new" ]; then
		if [ "$new" = 0 ]; then
			echo "$((temp / 1000)) C: the processor may run freely again, $(mhz)."
			state normal
		else
			echo "$((temp / 1000)) C: processor limited to $(mhz)."
			[ -n "$blind" ] && state blind || state slowed
		fi
	fi
	# A minute at the lowest speed and still too hot: say so once.
	if [ "$level" = 3 ] && [ "$temp" -ge "$t3" ]; then
		top=$((top + 1))
		[ $top != 30 ] || echo "Still $((temp / 1000)) C at the lowest speed. The board needs a heat sink or more air." >&2
	elif [ "$level" = 0 ]; then
		top=0
	fi
	pause=2
	[ "$level" = 0 ] && [ $bad = 0 ] && [ "$temp" -lt $((t0 - 6000)) ] && pause=5
	sleep $pause &
	wait $! # and not just sleep: a stop comes through at once
done
