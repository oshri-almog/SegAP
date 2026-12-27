# What stands in for the phone in TsMainEngineTest, sourced into the engine's shell after fake-iptables.sh and
# fake-ip.sh. $R is the test's directory. A tailscaled is the file $R/run/<group> (what it was started with) and its tun;
# everything is written down in $R/ipt/log, among the firewall's and ip's calls.
P0=$PATH
note() { echo "$*" >> "$FAKE_IPT/log"; }

# A firewall that lacks something: $R/refuse holds a piece of the rule it doesn't take.
eval "fk_$(declare -f iptables)"
iptables() {
  if [ -s "$R/refuse" ] && [[ " $* " == *" -"[AI]" "* && "$*" == *"$(<"$R/refuse")"* ]]; then return 2; fi
  fk_iptables "$@"
}

# setsid <tailscaled> --tun=sg<N> --statedir=<dir> ...: the daemon comes up, unless the test says otherwise.
setsid() {
  local g t e="PATH=$PATH IPCMD=$TS_DEBUG_USE_IP_COMMAND PORTLIST=$TS_PORTLIST"
  PATH=$P0
  t=${2#--tun=}; g=${3##*/}
  note "daemon $g $t"
  [ -e "$R/notun" ] && return 0
  [ -e "$R/steal" ] && { fk_iptables -D INPUT -j sg_IN; }            # netd restarts just now
  [ -e "$R/foreign" ] && ip rule add pref 5270 from all lookup 52     # a version that ignores the wrapper
  mkdir -p "$SYS/class/net/$t" "$PROCSYS/net/ipv4/conf/$t"
  cat "$R/ip.$g" > "$SYS/class/net/$t/ip4" 2>/dev/null
  echo "$e $*" > "$R/run/$g"
  echo 0x1003 > "$SYS/class/net/$t/flags"
}
# The test kills a daemon: its tun goes with it.
die() { local n; n=$(<"$TSD/$1/slot"); rm -f "${R:?}/run/${1:?}"; fi_link_gone "sg$n"; }
ts_daemon_ok() { [ -s "$R/run/$1" ]; }
ts_daemon_kill() { ts_daemon_ok $1 || return 0; note "kill $1"; die $1; }
sleep() { [ -n "$tm_v" ] && [ -e "$SYS/class/net/$tm_v/flags" ] && return 0; command sleep 0.05; }
pkill() { return 1; }; pgrep() { return 1; }; kill() { :; }; getprop() { :; }; usb_inet_table() { return 1; }
# The CLI: "set" is written down; a group's state is $R/probe.<group>, as ts_probe prints it.
tsc() { local g=$1; shift; case "$1" in set) note "set $g ${*:2}" ;; exit-node) echo " 100.99.0.1  home.ts.net "; echo " 100.99.0.2  work.ts.net " ;; esac; return 0; }
ts_probe() { if ts_daemon_ok $1; then cat "$R/probe.$1" 2>/dev/null || echo "Starting 0 0 -"; else echo "down 0 0 -"; fi; }
ts_session() { :; }; ts_self() { :; }
# A namespace (namespace mode): made and set up without one.
unshare() { :; }; nsenter() { case "$*" in *SETUP-OK*) echo SETUP-OK ;; *tailscaled\ --tun*) note "daemon in the namespace"; echo ns > "$R/run/${TS_G:-g1}" ;; esac; }
ts_holder() { [ -e "$R/holder" ] && echo 77; }

# Everything the instances left, for "nothing is left".
left() {
  local f t
  for f in "$FAKE_IPT"/*/sg_* "$FAKE_IPT"/*/mh_*; do [ -e "$f" ] && echo "chain ${f#"$FAKE_IPT"/}"; done
  for t in filter nat mangle; do for f in INPUT FORWARD OUTPUT POSTROUTING PREROUTING; do [ -s "$FAKE_IPT/$t/$f" ] && echo "hook $t $f: $(<"$FAKE_IPT/$t/$f")"; done; done
  for f in 4 6; do [ -s "$FAKE_IP/rules$f" ] && echo "rules$f: $(<"$FAKE_IP/rules$f")"; done
  [ -s "$FAKE_IP/routes" ] && echo "routes: $(<"$FAKE_IP/routes")"
  for f in "$TSD"/*/uptable "$TSD"/*/netready "$TSD"/*/starting "$TSD"/*/started "$TSD"/*/addr "$TSD"/*/err "$TSD"/fwkey "$TSD"/ipw; do [ -e "$f" ] && echo "file ${f#"$TSD"/}"; done
  return 0
}
