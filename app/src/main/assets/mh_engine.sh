#!/system/bin/sh
# SegAP engine - runs as root (via su).
#
# One access point, several passwords. Each password (hostapd keyid) is a "group"
# with its own subnet, DHCP range, DNS and firewall policy.
#
# usage:
#   mh_engine.sh start <cfgdir>   start (or restart) with config files from <cfgdir>
#   mh_engine.sh stop             stop and undo every change
#   mh_engine.sh status [helper]  print state and connected clients (helper = path of the native stats tool)
#   mh_engine.sh daemon           (internal) event loop + watchdog
#   mh_engine.sh wifi-back        (internal) Wi-Fi back on once Android's own hotspot is off (see restore_wifi)
#   mh_engine.sh wake-start       (internal) the hotspot again, after a sleep that ended it (see "back after a sleep")
#   mh_engine.sh ts-install <tgz> <sha256>   install the official Tailscale package (exit nodes)
#   mh_engine.sh ts-up <group> [hostname]    start a group's Tailscale instance (prints ts-status)
#   mh_engine.sh ts-status <group>           instance state, login URL and status JSON
#   mh_engine.sh ts-down <group> | ts-logout <group>
#   mh_engine.sh ts-authkey <group> <key file> [hostname]   sign a group's instance in with the management server's key
#   mh_engine.sh wifi-mac                    the phone's factory Wi-Fi MAC, from every place it may be kept
#   mh_engine.sh wifi-ifaces                 the Wi-Fi adapters the hotspot can run on (see "the radio" below)
#   mh_engine.sh usb start <cfgdir>          start (or update) the USB links (RC32 boards), cfg: <cfgdir>/usb.conf
#   mh_engine.sh usb stop | usb status       stop them and undo every change | boards on USB and link states
#   mh_engine.sh usb console <serial> <line> send one line to an RC32's serial console, print its reply
#   mh_engine.sh acl <cfgdir>                the access policy share in <cfgdir>/acl.conf (none: no share) applies
#                                            now, without a restart (see "access policy" below)
#   (the USB links are independent of the hotspot: see "USB links" below)
#
# <cfgdir> must contain:
#   engine.conf  KEY=VALUE lines: IFACE, MAC (address or "hw" = the AP interface's own hardware MAC), WIFI_MODE (keep|off),
#                UPSTREAM (auto|<iface>), DEFAULT_GROUP, WL_HELPER, TXPOWER (dBm limit, 0/absent = none)
#                IFACE is the Wi-Fi the hotspot runs on:
#                  swlan0     the built-in Wi-Fi: swlan0 if there is one, else wlan0 with the phone's Wi-Fi off
#                  wlan0      the phone's own Wi-Fi interface (WIFI_MODE off)
#                  usb        any plugged-in USB Wi-Fi adapter (the phone's own Wi-Fi may stay on)
#                  usb:<mac>  the USB Wi-Fi adapter with this permanent address (lower case)
#   hostapd.conf complete hostapd config (wpa_psk_file must point to $HD/psk.txt); its interface= line holds IFACE's
#                value, the running copy gets the real interface
#   psk.txt      hostapd wpa_psk_file, one "keyid=<group> 00:00:00:00:00:00 <passphrase>" per group
#   groups.conf  ID GW PREFIX NETCIDR NETMASK INTERNET(0|1) ISOLATE(0|1) DHCP_START DHCP_END LEASE DNS(csv) TAILSCALE(0|1) REACH(csv ids|-)
#   static.conf  MAC GROUP IP   (optional fixed addresses)
#   deny.txt     blocked MACs   (optional)
#   ts.conf      GROUP EXIT_NODE_IP|- SUBNET(0|1) HOSTNAME   (optional: groups with their own Tailscale instance)
#   acl.conf     the access policy share (optional; see "access policy")
#
# All sh variables are global: helpers called from loops use their own prefixes (h_, p_, d_...).

ST=/data/adb/multihotspot
HD=/data/vendor/wifi/hostapd/mh
CTRL_DIR=/data/vendor/wifi/hostapd/ctrl
HOSTAPD=/vendor/bin/hw/hostapd
DNSMASQ=/system/bin/dnsmasq
PREF=21500     # ip rule: forwarded traffic from the AP -> upstream table
TS_PREF=21400  # ip rule: groups with Tailscale access -> Tailscale VPN table (checked first)
LOCAL_PREF=10500  # ip rule: the phone's own traffic to hotspot subnets -> local_network (see start())
IPT="iptables -w"
DRV=$ST/drivers   # USB Wi-Fi drivers that come with the app, see "drivers for USB adapters" below
DRV_TIME=60       # so many seconds after a start began to look for a driver, it tries no further one
DRV_ERR=${MH_DRV_ERR:-}   # why the app couldn't put them there (start only)
UST=$ST/usb       # state of the USB links (RC32 boards), see "USB links" below
# sysfs and /proc/sys roots of the USB links and the shared ip_forward helpers: the real ones on the phone; the
# engine's tests point them at a fake tree.
SYS=${MH_SYS:-/sys}
PROCSYS=${MH_PROCSYS:-/proc/sys}
CRYPTO=/proc/crypto
MODULES=/proc/modules   # loaded kernel modules; Android's code that loads the Wi-Fi driver; where driver files are
WIFI_HAL="/vendor/lib64/libwifi-hal.so /vendor/lib/libwifi-hal.so /odm/lib64/libwifi-hal.so"
KO_DIRS="/vendor/lib/modules /vendor_dlkm/lib/modules /odm/lib/modules /mnt/vendor /system/lib/modules /lib/modules"
TIMERS=/proc/timer_list UPTIME=/proc/uptime   # the clock that stops while the device sleeps, and the one that doesn't

log() { printf '%s\n' "$(date '+%m-%d %H:%M:%S') $*" >> $ST/engine.log; }   # (Android's echo changes backslashes)
fail() { log "ERROR: $*"; echo "ERROR: $*"; echo failed > $ST/state; echo "$*" > $ST/reason; }

cfg() { sed -n "s/^$1=//p" $ST/cfg/engine.conf 2>/dev/null | head -1; }

# The interface the hotspot runs on ($ST/iface, "-" = none; see "the radio"). A hotspot started by an engine without
# that file runs on the interface its config names. Nothing while stopped: the interface may be the phone's own again.
ap_if() {
  ai_i=""
  if [ -r $ST/iface ]; then
    read -r ai_i < $ST/iface
  elif [ "$(cat $ST/state 2>/dev/null)" != stopped ]; then
    ai_i=$(cfg IFACE)
    case "$ai_i" in usb|usb:*) ai_i="" ;; esac
  fi
  [ "$ai_i" = - ] || echo "$ai_i"
}

# The radio helper (libmhwl.so). Its path changes when the app is updated, so the one recorded at start may be
# gone by the time the hotspot stops: then look for the installed app's copy.
wl_helper() {
  wh_w=$(cfg WL_HELPER)
  # (Android 10 has the app's directory right in /data/app, later versions one level down.)
  [ -x "$wh_w" ] || wh_w=$(ls /data/app/*/com.oshri.multihotspot*/lib/arm64/libmhwl.so /data/app/com.oshri.multihotspot*/lib/arm64/libmhwl.so 2>/dev/null | head -1)
  [ -x "$wh_w" ] && echo "$wh_w"
}

is_mac() { echo "$1" | grep -qiE '^([0-9a-f]{2}:){5}[0-9a-f]{2}$'; }

# pid exists AND its command line contains $2. Pid files survive reboots: never signal a recycled pid.
pid_ok() {
  [ -n "$1" ] && [ -r "/proc/$1/cmdline" ] || return 1
  # Never feed /proc/<pid>/cmdline straight into tr: if the process exits mid-read, toybox tr spins forever on the
  # read error (this hung "Apply"). cat exits on errors, and the timeout bounds it anyway.
  timeout 2 cat "/proc/$1/cmdline" 2>/dev/null | tr '\0' ' ' | grep -q -- "$2"
}

# Lock files, for processes of the engine that may run side by side. The file holds "<uptime when taken> <pid>" and is made
# with "noclobber", which is atomic. (Not a directory: Android 12's toybox answers 0 to "mkdir" of one that is there, so
# such a lock kept nobody out.) A holder may be killed at any time - a head unit ends its apps when it goes to sleep, and
# the calls of theirs - so a lock whose holder is gone counts for nothing.
# lock_take <file>: one try.
lock_take() {
  read -r lo_me lo_x < /proc/self/stat   # (not $$, which in a subshell is the parent's pid)
  ( set -C; echo "$(ts_uptime) $lo_me" > $1 ) 2>/dev/null
}
# lock_drop <file>: gives it back - not when it was broken meanwhile and is another's now.
lock_drop() {
  read -r lo_me lo_x < /proc/self/stat; lo_p=""
  { read -r lo_u lo_p < $1; } 2>/dev/null
  [ "$lo_p" != "$lo_me" ] || rm -f $1
}
# lock_free <file>: removes it if its holder is gone. An empty one is being written just now.
lock_free() {
  lo_o=$(cat $1 2>/dev/null)
  [ -n "$lo_o" ] || [ -d $1 ] || return 1
  lock_dead $lo_o && lock_rm $1 "$lo_o"
}
# lock_force <file> <what is in it>: removes the lock the caller has waited for long enough, whoever has it.
lock_force() { [ -s $1.old ] || rm -f $1.old; lock_rm $1 "$2"; }
# lock_rm <file> <what was in it>: one process at a time does this (<file>.old, a lock too), and only to the lock it has
# looked at - another may have been faster, and what is there now is a new one.
lock_rm() {
  if ! lock_take $1.old; then
    lr_o=$(cat $1.old 2>/dev/null); [ -n "$lr_o" ] && lock_dead $lr_o && rm -f $1.old   # (killed right here)
    return 1
  fi
  [ "$(cat $1 2>/dev/null)" != "$2" ] || rm -rf $1
  rm -f $1.old
}
# lock_dead <uptime> [<pid>]: taken before a reboot, or by a process that is gone (its pid may be another's after a
# while), or no lock of this kind. (The USB links' processes, "mh_engine.sh usb ...", take none.)
lock_dead() {
  case "$1" in ''|*[!0-9]*) return 0 ;; esac
  ld_a=$(($(ts_uptime) - $1)); [ $ld_a -ge 0 ] || return 0
  if [ -z "$2" ]; then [ $ld_a -ge 120 ]; return; fi
  [ -d /proc/$2 ] || return 0
  [ $ld_a -ge 120 ] && ! pid_ok "$2" "mh_engine[.]sh [^u]"
}

hostapd_pid() { pgrep -f "hostapd $HD/hostapd[.]conf" | head -1; }
dnsmasq_pid() { d_p=$(cat $ST/dnsmasq.pid 2>/dev/null); pid_ok "$d_p" dnsmasq && echo "$d_p"; }
# "mh_engine.sh daemon", not just "mh_engine": a recycled pid must never match the USB loop ("mh_engine.sh usb loop").
daemon_alive() { pid_ok "$(cat $ST/daemon.pid 2>/dev/null)" "mh_engine[.]sh daemon"; }

# Android's own hostapd service (Samsung Mobile Hotspot, Quick Share, Smart View...) shares the radio with us.
system_hotspot_running() { [ "$(getprop init.svc.hostapd)" = running ]; }

# ...or Android tried to start it recently: its attempt alone tears our AP down, even if it then fails itself.
system_hotspot_recent() {
  system_hotspot_running && return 0
  r_since=$(date -d @$(( $(date +%s) - 40 )) '+%m-%d %H:%M:%S.000' 2>/dev/null) || return 1
  logcat -d -T "$r_since" -s WifiService:I 2>/dev/null | grep -q -E 'startTetheredHotspot|startSoftAp|startLocalOnlyHotspot'
}

# settings wifi_on: 1 = on, 2 = on in airplane mode.
wifi_is_on() { case "$(settings get global wifi_on 2>/dev/null)" in 1|2) return 0 ;; esac; return 1; }

# "cmd wifi" has set-wifi-enabled, status and stop-softap from Android 11 (SDK 30); Android 10 has svc and dumpsys.
SDK=$(getprop ro.build.version.sdk 2>/dev/null); case "$SDK" in ''|*[!0-9]*) SDK=30 ;; esac
wifi_set() {  # enabled | disabled
  if [ "$SDK" -ge 30 ]; then cmd wifi set-wifi-enabled "$1"
  elif [ "$1" = enabled ]; then svc wifi enable; else svc wifi disable; fi
}
wifi_enabled_now() {  # the radio's state, not the setting
  if [ "$SDK" -ge 30 ]; then cmd wifi status 2>/dev/null | grep -q "Wifi is enabled"
  else dumpsys wifi 2>/dev/null | grep -q "^Wi-Fi is enabled"; fi
}

# Another tethering (USB, Bluetooth, Android hotspot) has rules in netd's chain besides the final DROP.
other_tethering_active() { $IPT -S tetherctrl_FORWARD 2>/dev/null | grep -v -e '^-N ' -e '^-A tetherctrl_FORWARD -j DROP$' | grep -q .; }

# in_cidr <ip> <net/prefix>
in_cidr() {
  awk -v ip="$1" -v cidr="$2" 'function n(a,  p) { split(a, p, "."); return ((p[1]*256 + p[2])*256 + p[3])*256 + p[4] }
    BEGIN { split(cidr, c, "/"); m = 2 ^ (32 - c[2]); exit !(int(n(ip) / m) == int(n(c[1]) / m)) }'
}

# reset_stale [keepwifi]: state left from before a reboot is meaningless (processes, sysctls, rules are gone).
stale_boot() { [ -f $ST/boot_id ] && [ "$(cat $ST/boot_id)" != "$(cat /proc/sys/kernel/random/boot_id)" ]; }
reset_stale() {
  stale_boot || return 1
  for rt_f in uptable starting started netready; do rm -f "${ST:?}"/ts/*/$rt_f; done
  rm -f "${ST:?}/ts/fwkey" "${ST:?}/ts/noveth"
  rm -f $ST/*.pid $ST/*.orig $ST/pins $ST/boot_id
  rm -f $ST/iface $ST/radio $ST/ifindex $ST/channel $ST/wifi_module $ST/usb_modules $ST/kmsg
  fwd_base >/dev/null || rm -f $ST/ip_forward.base
  rm -f $ST/ts/*/*.pid $ST/ts/*/exit $ST/ts/*/route $ST/ts/*/routeip $ST/ts/*/bstate $ST/ts/*/subnet $ST/ts/*/subnetok $ST/ts/ip_forward.orig
  rm -rf $ST/ts/*/.lock $ST/ts/*/.lock.old $ST/acl.lock $ST/acl.lock.old $ST/wake $ST/wake_exits
  : > $ST/connected; : > $ST/upstream; : > $ST/map
  [ "$(cat $ST/state 2>/dev/null)" = stopped ] || echo stopped > $ST/state
  # Except this: the device went down while the hotspot had its only Wi-Fi interface, and Android starts with Wi-Fi off.
  [ "$1" != keepwifi ] && [ "$(cat $ST/wifi_was_on 2>/dev/null)" = own ] && restore_wifi
  return 0
}

# ---------------------------------------------------------------- ip_forward
# Three independent owners need forwarding: the hotspot, the Tailscale instances (even while the hotspot is off)
# and the USB links. Each used to save "the value before me", so whoever started second saved the 1 the first had
# set, and forwarding stayed on for good after both stopped (or one turned it off under the other). Now the value
# from before *any* of them is saved once, with the boot it belongs to, and only the last owner to leave puts it
# back.

# fwd_base: the saved value, if it was saved during this boot.
fwd_base() {
  fb_v=""; fb_b=""
  [ -r $ST/ip_forward.base ] && read -r fb_v fb_b < $ST/ip_forward.base
  [ -n "$fb_v" ] && [ "$fb_b" = "$(cat $PROCSYS/kernel/random/boot_id 2>/dev/null)" ] && echo "$fb_v"
}

fwd_need() {
  fwd_base >/dev/null || echo "$(cat $PROCSYS/net/ipv4/ip_forward) $(cat $PROCSYS/kernel/random/boot_id 2>/dev/null)" > $ST/ip_forward.base
  echo 1 > $PROCSYS/net/ipv4/ip_forward
}

# fwd_release [hotspot|ts|usb]: the named owner is leaving (it may still look alive to the checks below).
fwd_release() {
  fr_v=$(fwd_base) || { rm -f $ST/ip_forward.base; return 0; }
  # (Starting: a restart after a sleep runs side by side with the app's calls. One that fails says "stopped" first.)
  [ "$1" != hotspot ] && case "$(cat $ST/state 2>/dev/null)" in running|starting) return 0 ;; esac
  [ "$1" != usb ] && [ -f $UST/forwarding ] && usb_loop_alive && return 0
  [ "$1" != ts ] && ts_holders_alive && return 0
  # Leave forwarding on if another tethering needs it; netd turns it off itself later.
  [ "$fr_v" = 0 ] && other_tethering_active && return 0
  echo "$fr_v" > $PROCSYS/net/ipv4/ip_forward
  rm -f $ST/ip_forward.base
}

# ---------------------------------------------------------------- groups

# group_field <id> <column>   (1-based column of groups.conf)
group_field() { awk -v g="$1" -v c="$2" '$1==g {print $c; exit}' $ST/cfg/groups.conf; }

group_exists() { [ -n "$1" ] && awk -v g="$1" '$1==g {f=1} END {exit !f}' $ST/cfg/groups.conf; }

# ---------------------------------------------------------------- upstream

upstream_table() {
  # An RC32 used as internet source (USB links), while it works.
  usb_inet_table && return 0
  U=$(cfg UPSTREAM)
  if [ -z "$U" ] || [ "$U" = auto ]; then
    netd_default_table
  else
    echo "$U"
  fi
}

# The table of Android's default network (netd names it after the interface, e.g. wlan0 or rmnet_data1).
netd_default_table() {
  # Ask as "protected from VPN" (netd's mark 0x20000): root's own lookups follow the Tailscale app's VPN, and
  # with an exit node selected there that VPN covers 8.8.8.8 - it must never become the hotspot's upstream.
  ip route get 8.8.8.8 mark 0x20000 2>/dev/null | grep -v ' dev tun' | sed -n 's/.* table \([^ ]*\).*/\1/p' | head -1
}

apply_upstream() {
  IF=$(ap_if)
  T=$(upstream_table)
  if [ -z "$T" ]; then
    [ -s $ST/upstream ] && log "upstream lost"
    while ip rule del pref $PREF 2>/dev/null; do :; done
    : > $ST/upstream
    return 1
  fi
  # (The table too: an upstream interface that came back under its name has a new number, and netd's table with it.)
  if [ "$T" = "$(cat $ST/upstream 2>/dev/null)" ] && ip rule | grep -qE "^$PREF:.*iif $IF( \[detached\])? lookup $T( |\$)"; then
    return 0
  fi
  while ip rule del pref $PREF 2>/dev/null; do :; done
  ip rule add pref $PREF iif $IF lookup $T
  echo "$T" > $ST/upstream
  log "upstream -> $T"
}

# ---------------------------------------------------------------- tailscale
# The Tailscale app is an Android VPN: its tun interface holds the node's 100.64.0.0/10 address and Android
# keeps a routing table named after it with the tailnet routes. Groups with Tailscale access look that table
# up first; destinations it doesn't cover fall through to the upstream rule.

# Newest interface holding a 100.64.0.0/10 address: while Tailscale rebuilds its VPN (any change: peers, exit
# node, network) the old and new tun briefly coexist, and the name alternates tun0/tun1. Never SegAP's own instances
# (sg<N>), whose tuns hold such addresses too where they have no namespace.
tailscale_iface() {
  ip -4 -o addr show 2>/dev/null | awk '{ split($4, a, "/"); split(a[1], o, ".");
    if ($2 !~ /^sg[0-9]/ && o[1] == 100 && o[2] >= 64 && o[2] <= 127 && $1 + 0 > m) { m = $1 + 0; n = $2 } } END { if (n != "") print n }'
}

# $ST/tailscale = "<iface> <ifindex> <app-exit 0|1>": a rebuilt tun gets a new ifindex and so a new table number
# (netd: 1000 + ifindex), even under the same name - the rules must follow it.
apply_tailscale() {
  IF=$(ap_if)
  a_ts=$(tailscale_iface)
  a_want=$(awk '$1 !~ /^#/ && $12 == "1" {print $4}' $ST/cfg/groups.conf)
  [ -z "$a_want" ] && a_ts=""
  a_key=""; a_exit=0
  if [ -n "$a_ts" ]; then
    [ -n "$(ip -4 route show table $a_ts match 1.1.1.1 2>/dev/null)" ] && a_exit=1
    a_key="$a_ts $(cat /sys/class/net/$a_ts/ifindex 2>/dev/null) $a_exit"
  fi
  if [ "$a_key" = "$(cat $ST/tailscale 2>/dev/null)" ] && { [ -z "$a_ts" ] || ip rule | grep -q "^$TS_PREF:"; }; then
    return 0
  fi
  while ip rule del pref $TS_PREF 2>/dev/null; do :; done
  if [ -n "$a_ts" ]; then
    # Remember the tailnet's subnet routes while they're visible (never replace them with an empty list: a table
    # being rebuilt is briefly empty) - needed if the app's exit node shows up as blocks instead of a default route.
    if [ $a_exit = 0 ]; then
      ip -4 route show table $a_ts 2>/dev/null |
        awk '$1 != "default" && $1 ~ /^[0-9]/ && $1 !~ /^100\./ {print $1}' > $ST/ts_subnets.new
      if [ -s $ST/ts_subnets.new ]; then mv $ST/ts_subnets.new $ST/ts_subnets; else rm -f $ST/ts_subnets.new; fi
    fi
    # Tailscale access means the tailnet, not the app's exit node. A plain default route (the app's exit node
    # without "Allow LAN access") is skipped with suppress_prefixlength 0 and every tailnet/subnet route still
    # applies. With LAN access the exit node is a set of blocks around the local networks: then only tailnet
    # addresses and the remembered subnet routes go there.
    a_def=""; [ $a_exit = 1 ] && a_def=$(ip -4 route show table $a_ts default 2>/dev/null)
    for a_net in $a_want; do
      if [ $a_exit = 0 ]; then
        ip rule add pref $TS_PREF from $a_net iif $IF lookup $a_ts
      elif [ -n "$a_def" ]; then
        ip rule add pref $TS_PREF from $a_net iif $IF lookup $a_ts suppress_prefixlength 0
      else
        ip rule add pref $TS_PREF from $a_net to 100.64.0.0/10 iif $IF lookup $a_ts
        for a_s in $(cat $ST/ts_subnets 2>/dev/null); do ip rule add pref $TS_PREF from $a_net to $a_s iif $IF lookup $a_ts; done
      fi
    done
    if [ $a_exit = 1 ]; then log "tailscale -> $a_ts (the Tailscale app uses an exit node: tailnet only)"; else log "tailscale -> $a_ts"; fi
  elif [ -n "$a_want" ] && [ -s $ST/tailscale ]; then
    log "tailscale disconnected"
  fi
  echo "$a_key" > $ST/tailscale
}

# ---------------------------------------------------------------- per-group Tailscale instances (exit node, subnet route)
# A group can send its internet out through a Tailscale exit node of its own. The Tailscale app holds one exit
# node for the whole phone, so SegAP runs a separate tailscaled per such group (the official static binary; a
# separate device in the tailnet), each in its own network namespace, joined to the phone by a veth pair (a kernel
# without them: see "main mode" below):
#   phone: sg<N> 198.18.<N>.1/30  <--->  198.18.<N>.2/30 sg<N>p  [namespace: tailscaled, tun "tailscale0"]
# Inside its namespace tailscaled installs its usual policy routing (rules 52xx, table 52) without touching
# Android's. The group's traffic enters through table TS_TABLE+N; the instance's own traffic (control, DERP,
# WireGuard) leaves through the phone's upstream. <N> is the group's slot, kept in $TSD/<group>/slot.
# A group can also be shared with the tailnet: its instance advertises the group's subnet as a subnet route, and
# tailnet devices reach the group's devices through it (NATed to the instance's end of the link).
# cfg/ts.conf: "<group> <exit node 100.x IP or -> <share subnet 0|1> <hostname>" per group with an instance.
TSD=$ST/ts
TS_LOCAL_PREF=10510   # ip rule: the phone's traffic to instance links -> local_network
TS_UP_PREF=21310      # ip rule: instance uplinks -> upstream table
EXIT_PREF=21450       # ip rule: groups using an exit node -> their instance (after TS_PREF, before PREF)
TS_TABLE=60000        # + slot: "default via the instance"
TS_HOLD=900000000     # + slot: the namespace holder runs "sleep <this>" (unique per slot, ~28 years)

# ---- main mode: instances without a namespace
# A kernel without network namespaces or veth (car head units) can't have the above. There the same tailscaled runs in
# the phone's own network, its tun named sg<N> - the name the link has in namespace mode, so every "sg+" rule keeps
# matching. ts_mode picks it: no /proc/self/ns/net, or a veth the kernel refused ($TSD/noveth, until the next reboot);
# MH_TSMODE=ns|main forces one (tests only). Everything a namespace kept apart is kept apart here by:
#   - the "ip" wrapper ($TSD/ipw/ip): TS_DEBUG_USE_IP_COMMAND makes tailscaled do its routing through "ip" from PATH;
#     the wrapper lets it set up its own tun (IPv4 address, link up) and swallows every rule, route and IPv6 address;
#   - the instances' own traffic (control, DERP, WireGuard) carries tailscaled's mark TS_OWN: rule TS_OWN_PREF sends it
#     to the upstream table, the next one makes it unreachable without an upstream - never into the Tailscale app's VPN.
#     One rule serves all instances, so each remembers the table it started on ($TSD/<group>/uptable);
#   - a group's exit: table TS_TABLE+N holds "default dev sg<N>" (once the tun has its address: ts_main_route) and a
#     black hole behind it. The tun goes away with its daemon; the black hole stays, so nothing leaks until the watchdog
#     decides (apply_instances);
#   - a shared group: connections the tailnet opened carry the connection mark TS_M_IN, what comes back from the device
#     gets it as packet mark, and rule TS_RET_PREF returns that to its instance. The device sees the gateway's address;
#   - the firewall (ts_fw_main): what the namespace's own chains and links did.
# Signs of life of an instance: uptable (from before its first start until ts_down) and "starting" (while it comes up).
# While one is there, or any sg<N> interface, nobody takes the firewall or the TS_OWN rules away (ts_idle).
TS_OWN_PREF=9900      # ip rule: the instances' own traffic -> upstream table; TS_OWN_PREF+1: unreachable
TS_IN_PREF=10490      # ip rule: out of an instance's tun -> local_network
TS_RET_PREF=10505     # ip rule: answers on connections the tailnet opened -> their instance
TS_OWN=0x80000/0xff0000       # tailscaled's mark (netd uses 0xc0000/0xd0000 there)
TS_M_IN=0x200000/0x200000     # connection and packet mark: opened from the tailnet
TS_M_EX=0x400000/0x400000     # connection mark: went out through an instance
TS_PRIVATE="0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3"
TS_CHAINS="filter:FORWARD:sg_FWD filter:INPUT:sg_IN filter:OUTPUT:sg_OUT nat:POSTROUTING:sg_NAT mangle:PREROUTING:sg_PRE mangle:FORWARD:sg_MF"
TS_GRACE=30           # s: how long a group's exit stays closed while its instance comes back (both modes)
NS_NET=/proc/self/ns/net

ts_main() {
  case "$MH_TSMODE" in main) return 0 ;; ns) return 1 ;; esac
  [ ! -e $NS_NET ] || [ -e $TSD/noveth ]
}
ts_mode() { if ts_main; then echo main; else echo ns; fi; }
# There may be something of main mode to remove: it is this phone's mode, or was (ts_idle takes the wrapper away last).
ts_main_used() { ts_main || [ -d $TSD/ipw ]; }

ts_uptime() { read -r ut_s ut_x < /proc/uptime; echo ${ut_s%%.*}; }
# ts_young <file> <seconds>: <file> holds an uptime less than <seconds> ago.
ts_young() {
  yo_s=$(cat $1 2>/dev/null); case "$yo_s" in ''|*[!0-9]*) return 1 ;; esac
  yo_a=$(($(ts_uptime) - yo_s)); [ $yo_a -ge 0 ] && [ $yo_a -lt $2 ]
}

# ts_started <group>: its tailscaled was (re)started while the group's internet went through it: from the first such
# restart on, the exit gets TS_GRACE seconds to come back (apply_instances) - however often it restarts meanwhile.
ts_started() {
  [ "$(cat $TSD/$1/route 2>/dev/null)" = active ] && [ ! -s $TSD/$1/started ] && ts_uptime > $TSD/$1/started
  return 0
}

ts_ipw() {
  iw_t='#!/system/bin/sh
# "ip" for the tailscaled in the phones own network (mh_engine.sh, main mode): its tun only. No rules, routes or IPv6.
v=""; for x in "$@"; do case "$x" in -6|*:*:*) v=6 ;; esac; done
o=""; for x in "$@"; do case "$x" in -*) ;; *) o=$x; break ;; esac; done
case "$o" in
  rule|route) case "$*" in *help*) ;; *) exit 0 ;; esac ;;
  addr|address) case "$v:$*" in 6:*add*|6:*del*) exit 0 ;; esac ;;
  link) case "$*" in *" up") for x in "$@"; do case "$x" in sg[0-9]*) echo 1 > /proc/sys/net/ipv6/conf/$x/disable_ipv6 ;; esac; done ;; esac ;;
esac
exec /system/bin/ip "$@"'
  mkdir -p $TSD/ipw; chmod 700 $TSD/ipw
  if [ "$(cat $TSD/ipw/ip 2>/dev/null)" != "$iw_t" ]; then
    printf '%s\n' "$iw_t" > $TSD/ipw/ip.new && mv $TSD/ipw/ip.new $TSD/ipw/ip
  fi
  chmod 700 $TSD/ipw/ip 2>/dev/null
  # Without it tailscaled would find the real "ip" and change the phone's routing.
  [ "$(cat $TSD/ipw/ip 2>/dev/null)" = "$iw_t" ]
}

# ts_addr_note <group> <slot>: the instance's tailnet address (kept while it is down, so its rule in sg_IN is there
# before the instance is).
ts_addr_note() {
  nt_a=$(ip -4 -o addr show dev sg$2 2>/dev/null | sed -n 's/.* inet \(100\.[0-9.]*\)[/ ].*/\1/p' | head -1)
  [ -z "$nt_a" ] && [ ! -s $TSD/$1/addr ] && nt_a=$(awk '$2 ~ /^[0-9.]+$/ {print $2} {exit}' $TSD/$1/self 2>/dev/null)
  [ -n "$nt_a" ] && [ "$nt_a" != "$(cat $TSD/$1/addr 2>/dev/null)" ] && echo "$nt_a" > $TSD/$1/addr
  return 0
}

# ts_fw_drop <suffix>: unhook and delete the instances' chains sg_*<suffix> ("_n": a half-built set).
ts_fw_drop() {
  while $IPT -D mh_FWD -j sg_FWD$1 2>/dev/null; do :; done
  for fw_h in $TS_CHAINS; do
    fw_t=${fw_h%%:*}; fw_c=${fw_h##*:}$1; fw_p=${fw_h#*:}; fw_p=${fw_p%:*}
    while $IPT -t $fw_t -D $fw_p -j $fw_c 2>/dev/null; do :; done
    $IPT -t $fw_t -F $fw_c 2>/dev/null; $IPT -t $fw_t -X $fw_c 2>/dev/null
  done
}

# fw_put <table> <chain> <rule...>: append a rule; FW_BAD names the table that refused one.
fw_put() {
  fw_t=$1; shift
  $IPT -t $fw_t -A "$@" 2>/dev/null && return 0
  [ -n "$FW_BAD" ] || { FW_BAD=$fw_t; log "Tailscale: the firewall refused ($fw_t) $*"; }
  return 1
}

# fw_swap <table> <parent> <chain>: <chain>_n, built completely, takes the place of <chain>: hooked before that one goes.
fw_swap() {
  $IPT -t $1 -I $2 $(hook_pos $1 $2) -j ${3}_n 2>/dev/null || { FW_BAD=$1; return 1; }
  if [ $3 = sg_FWD ] && $IPT -S mh_FWD >/dev/null 2>&1; then
    $IPT -I mh_FWD 1 -j sg_FWD_n
    while $IPT -D mh_FWD -j sg_FWD 2>/dev/null; do :; done
  fi
  while $IPT -t $1 -D $2 -j $3 2>/dev/null; do :; done
  $IPT -t $1 -F $3 2>/dev/null; $IPT -t $1 -X $3 2>/dev/null
  $IPT -t $1 -E ${3}_n $3 2>/dev/null || { FW_BAD=$1; return 1; }
}

ts_fw_in_ok() { $IPT -C INPUT -j sg_IN 2>/dev/null && $IPT -C sg_IN -i sg+ -j DROP 2>/dev/null; }
ts_fw_out_ok() { $IPT -C OUTPUT -j sg_OUT 2>/dev/null && $IPT -C sg_OUT -o sg+ -m mark --mark $TS_OWN -j DROP 2>/dev/null; }

# Built completely (fwkey is written last), for this access point, and every hook still there (netd may have flushed them).
ts_fw_main_ok() {
  [ "$(cat $TSD/fwkey 2>/dev/null)" = "$fw_ap main" ] && ts_fw_in_ok && ts_fw_out_ok \
    && $IPT -C FORWARD -j sg_FWD 2>/dev/null && $IPT -C sg_FWD -o sg+ -j DROP 2>/dev/null \
    && $IPT -t nat -C POSTROUTING -j sg_NAT 2>/dev/null && $IPT -t nat -C sg_NAT -o sg+ -j MASQUERADE 2>/dev/null \
    && $IPT -t mangle -C PREROUTING -j sg_PRE 2>/dev/null && $IPT -t mangle -C FORWARD -j sg_MF 2>/dev/null \
    && $IPT -t mangle -C sg_PRE -i sg+ -m state --state NEW -j CONNMARK --set-xmark $TS_M_IN 2>/dev/null
}

ts_fw_main_build() {
  rm -f "${TSD:?}/fwkey"
  ts_fw_drop _n
  $IPT -t mangle -N sg_PRE_n; $IPT -t mangle -N sg_MF_n; $IPT -t nat -N sg_NAT_n; $IPT -N sg_FWD_n
  # Marks: a connection the tailnet opened, and its answers from the devices; one that went out through an instance.
  fw_put mangle sg_PRE_n -i sg+ -m state --state NEW -j CONNMARK --set-xmark $TS_M_IN
  fw_put mangle sg_PRE_n -i $fw_ap -m connmark --mark $TS_M_IN -j MARK --set-xmark $TS_M_IN
  fw_put mangle sg_MF_n -i $fw_ap -o sg+ -m state --state NEW -j CONNMARK --set-xmark $TS_M_EX
  # The tunnel's MTU is 1280.
  fw_put mangle sg_MF_n -o sg+ -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1240
  fw_put mangle sg_MF_n -i sg+ -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1240
  # An exit node accepts only the instance's own address; the devices answer their gateway.
  fw_put nat sg_NAT_n -o sg+ -j MASQUERADE
  fw_put nat sg_NAT_n -o $fw_ap -m connmark --mark $TS_M_IN -j MASQUERADE
  # Answers to the tailnet go back into an instance and nowhere else.
  fw_put filter sg_FWD_n -i $fw_ap -o sg+ -m connmark --mark $TS_M_IN -m state --state ESTABLISHED,RELATED -j RETURN
  fw_put filter sg_FWD_n -i $fw_ap -m connmark --mark $TS_M_IN -j DROP
  # Into the hotspot: its own chain decides (fw_setup).
  fw_put filter sg_FWD_n -i sg+ -o $fw_ap -j RETURN
  # Out through an instance: public addresses only - not the tailnet, not the exit node's LAN or its subnet routes.
  for fw_d in $TS_PRIVATE; do fw_put filter sg_FWD_n -i $fw_ap -o sg+ -d $fw_d -j DROP; done
  # A connection opened the other way before the group switched between its exit and the upstream: reset it, so its
  # app reconnects at once. TCP only: a REJECT would keep a UDP flow's old NAT entry alive for ever, while the kernel
  # drops such an entry by itself when the flow leaves through another interface.
  fw_put filter sg_FWD_n -i $fw_ap -o sg+ -p tcp -m state --state ESTABLISHED,RELATED -m connmark --mark 0/0x400000 -j REJECT --reject-with tcp-reset
  fw_put filter sg_FWD_n -i $fw_ap ! -o sg+ -p tcp -m connmark --mark $TS_M_EX -j REJECT --reject-with tcp-reset
  fw_put filter sg_FWD_n -i $fw_ap -o sg+ -j RETURN
  fw_put filter sg_FWD_n -i sg+ -j DROP
  fw_put filter sg_FWD_n -o sg+ -j DROP
  # These two don't name the access point: once there, they stay as they are.
  if ! ts_fw_in_ok; then
    # Nothing from the tailnet reaches the phone itself. Its apps don't reach an instance's PeerAPI over lo either
    # (they would come with the instance's own address): one rule per instance, see ts_fw_self.
    $IPT -N sg_IN_n
    for fw_d in $(cat $TSD/*/addr 2>/dev/null | sort -u); do fw_put filter sg_IN_n -d $fw_d/32 -i lo -j DROP; done
    fw_put filter sg_IN_n -i sg+ -j DROP
  fi
  if ! ts_fw_out_ok; then
    # The instances offer all of the phone's addresses to their peers: a peer that answers through the Tailscale app's
    # subnet route would put one tunnel into the other (over lo). Nor does one instance's traffic enter another.
    $IPT -N sg_OUT_n
    fw_put filter sg_OUT_n -o lo -p udp -m mark --mark $TS_OWN -j DROP
    fw_put filter sg_OUT_n -o sg+ -m mark --mark $TS_OWN -j DROP
  fi
  if [ -z "$FW_BAD" ]; then
    for fw_h in INPUT:sg_IN OUTPUT:sg_OUT; do
      $IPT -S ${fw_h#*:}_n >/dev/null 2>&1 && fw_swap filter ${fw_h%:*} ${fw_h#*:}
    done
    fw_swap mangle PREROUTING sg_PRE; fw_swap mangle FORWARD sg_MF
    fw_swap nat POSTROUTING sg_NAT; fw_swap filter FORWARD sg_FWD
  fi
  [ -z "$FW_BAD" ] && { echo "$fw_ap main" > $TSD/fwkey; return 0; }
  ts_fw_drop _n
  return 1
}

# The hotspot's chain asks sg_FWD first: it lets its networks out "to anything but the access point", which here
# includes the tuns, and after an Apply it stands before sg_FWD in FORWARD. (sg_FWD stays hooked there for while
# the hotspot is off.)
ts_fw_first() {
  $IPT -S mh_FWD >/dev/null 2>&1 || return 0
  case "$($IPT -S mh_FWD 1 2>/dev/null)" in *"-j sg_FWD") return 0 ;; esac
  $IPT -I mh_FWD 1 -j sg_FWD 2>/dev/null || { FW_BAD=filter; return 1; }
}

# One "-i lo" rule in sg_IN per instance's tailnet address, following the addresses.
ts_fw_self() {
  fs_w=" $(cat $TSD/*/addr 2>/dev/null | sort -u | tr '\n' ' ')"
  fs_h=" $($IPT -S sg_IN 2>/dev/null | sed -n 's|^-A sg_IN -d \([0-9.]*\)/32 -i lo -j DROP$|\1|p' | tr '\n' ' ')"
  for fs_a in $fs_w; do
    case "$fs_h" in *" $fs_a "*) ;; *) $IPT -I sg_IN 1 -d $fs_a/32 -i lo -j DROP 2>/dev/null || { FW_BAD=filter; return 1; } ;; esac
  done
  for fs_a in $fs_h; do
    case "$fs_w" in *" $fs_a "*) ;; *) $IPT -D sg_IN -d $fs_a/32 -i lo -j DROP 2>/dev/null ;; esac
  done
  return 0
}

# The instances' firewall in main mode; fails when this phone's iptables can't do it (FW_BAD: the table). One at a time
# for all groups (the lock is ipw's: "ipw" is no group), also against ts_idle.
ts_fw_main() {
  fw_ap=$(ap_if); fw_ap=${fw_ap:-swlan0}; FW_BAD=""
  ts_lock ipw
  { ts_fw_main_ok || ts_fw_main_build; } && ts_fw_first && ts_fw_self
  fw_r=$?
  ts_unlock ipw
  return $fw_r
}

# ts_uplink in main mode: <group>. Returns 2 when the running instance started on another upstream table. (The same table
# with a new address - mobile data after the car slept - needs no restart: tailscaled sees the change itself.)
ts_uplink_main() {
  ul_t=$(upstream_table)
  ts_lock ipw
  for ul_v in -4 -6; do
    [ $ul_v = -6 ] && [ ! -d $PROCSYS/net/ipv6 ] && continue
    ip $ul_v rule 2>/dev/null | grep -q "^$((TS_OWN_PREF + 1)):.*fwmark $TS_OWN unreachable" \
      || ip $ul_v rule add pref $((TS_OWN_PREF + 1)) fwmark $TS_OWN unreachable
  done
  if [ -n "$ul_t" ]; then rule_set $TS_OWN_PREF fwmark $TS_OWN $ul_t; else rule_clear $TS_OWN_PREF fwmark $TS_OWN; fi
  ts_unlock ipw
  [ -n "$ul_t" ] && ts_daemon_ok $1 && [ "$ul_t" != "$(cat $TSD/$1/uptable 2>/dev/null)" ] && return 2
  return 0
}

# What must stand while a tun is up: nothing gets into the phone, and the instances' own traffic has its rules.
ts_main_guarded() {
  ts_fw_in_ok && $IPT -C FORWARD -j sg_FWD 2>/dev/null || return 1
  for gd_v in -4 -6; do
    [ $gd_v = -6 ] && [ ! -d $PROCSYS/net/ipv6 ] && continue
    ip $gd_v rule 2>/dev/null | grep -q "^$((TS_OWN_PREF + 1)):.*fwmark $TS_OWN unreachable" || return 1
  done
  [ -z "$ul_t" ] || ip rule | grep -qE "^$TS_OWN_PREF:.*fwmark $TS_OWN lookup $ul_t( |\$)"
}

# ts_main_foreign: tailscaled got past the wrapper -> what it left in the phone's routing or firewall (mf_l).
ts_main_foreign() {
  mf_l=$( { ip rule; ip -6 rule; } 2>/dev/null | grep -E '^(5210|5230|5250|5270):' | head -1)
  [ -z "$mf_l" ] && $IPT -S ts-input >/dev/null 2>&1 && mf_l="the chain ts-input"
  [ -n "$mf_l" ]
}
ts_main_foreign_del() {
  for mf_v in -4 -6; do
    for mf_p in 5210 5230 5250; do while ip $mf_v rule del pref $mf_p fwmark $TS_OWN 2>/dev/null; do :; done; done
    while ip $mf_v rule del pref 5270 lookup 52 2>/dev/null; do :; done
  done
  for mf_h in filter:INPUT:ts-input filter:FORWARD:ts-forward nat:POSTROUTING:ts-postrouting; do
    mf_t=${mf_h%%:*}; mf_c=${mf_h##*:}; mf_p=${mf_h#*:}
    while $IPT -t $mf_t -D ${mf_p%:*} -j $mf_c 2>/dev/null; do :; done
    $IPT -t $mf_t -F $mf_c 2>/dev/null; $IPT -t $mf_t -X $mf_c 2>/dev/null
  done
}

# ts_main_fail <group> <message>: no instance rather than one without its guards. The message stays in "err" for the
# app's status while it can't start, and is logged once.
ts_main_fail() {
  ts_daemon_kill $1
  ts_stray_kill $1
  rm -f "${TSD:?}/${1:?}/starting"
  [ "$2" = "$(cat $TSD/$1/err 2>/dev/null)" ] || log "$1: $2"
  echo "$2" > $TSD/$1/err
  echo "TSERR=$2"
  return 1
}

# ts_main_route <slot>: the exit's way into the tun, only while the tun has an address. It gets one when tailscaled is
# connected again, seconds after it is up: a device's packet sent into it before that would be NATed to another address
# of the phone's, and its connection would keep that one, hanging, for as long as the device goes on sending. Until then
# the black hole takes the packet, and no connection entry is made. Fails without an address (1; no error: a node that
# isn't signed in has none) and when the route is refused (2).
ts_main_route() {
  if ip -4 -o addr show dev sg$1 2>/dev/null | grep -q ' inet '; then
    ip route replace default dev sg$1 table $((TS_TABLE + $1)) 2>/dev/null || return 2
    return 0
  fi
  ip route del default dev sg$1 table $((TS_TABLE + $1)) 2>/dev/null
  return 1
}

# ts_main_routes <slot...>: the instances just started: their routes as soon as their addresses are there, for 8 s (after
# that the next pass does it).
ts_main_routes() {
  mr_w=0
  while [ $# -gt 0 ] && [ $mr_w -lt 16 ]; do
    sleep 0.5; mr_w=$((mr_w + 1)); mr_l=""
    for mr_n in "$@"; do ts_main_route $mr_n || mr_l="$mr_l $mr_n"; done
    set -- $mr_l
  done
  return 0
}

# ts_main_up <group> <slot>: ts_net_up's part in main mode. The order matters: the firewall and the rules stand before
# the tun exists, the exit's route comes last.
ts_main_up() {
  tm_g=$1; tm_d=$TSD/$1; tm_v=sg$2; tm_t=$((TS_TABLE + $2)); tm_new=0
  if [ "$(cat $tm_d/netready 2>/dev/null)" != main ]; then
    # The first start, one that didn't finish, or an instance in a namespace (a test's change of mode).
    ts_daemon_kill $tm_g
    ts_stray_kill $tm_g
    tm_h=$(ts_holder $tm_g $2); [ -n "$tm_h" ] && kill $tm_h 2>/dev/null
    ts_net_down $tm_g $2
    rm -f "${tm_d:?}/holder.pid" "${tm_d:?}/subnet"
  fi
  [ -e /dev/net/tun ] || { mkdir -p /dev/net; ln -s ../tun /dev/net/tun; }
  ts_uptime > $tm_d/starting; [ -e $tm_d/uptable ] || : > $tm_d/uptable
  # (Locked: a ts_idle that began before "starting" was there may be removing the wrapper right now, and without it
  # tailscaled would use the real "ip".)
  ts_lock ipw; ts_ipw; tm_r=$?; ts_unlock ipw
  [ $tm_r = 0 ] || { ts_main_fail $tm_g "Tailscale could not be prepared (no space on the phone?)"; return 1; }
  ts_addr_note $tm_g $2
  ts_fw_main || { ts_main_fail $tm_g "This phone's firewall lacks a function Tailscale needs ($FW_BAD)"; return 1; }
  ts_uplink_main $tm_g
  [ $? = 2 ] && { log "$tm_g: upstream changed - restarting its Tailscale"; ts_daemon_kill $tm_g; }
  ip route replace blackhole default metric 1000 table $tm_t
  rule_set $TS_IN_PREF iif $tm_v local_network
  [ "$(stat -c %s $tm_d/tailscaled.log 2>/dev/null || echo 0)" -gt 2000000 ] && : > $tm_d/tailscaled.log
  if ! ts_daemon_ok $tm_g; then
    tm_new=1
    # Never two of them with one login.
    ts_stray_kill $tm_g || { ts_main_fail $tm_g "This network's earlier Tailscale process can't be stopped"; return 1; }
    [ -d $SYS/class/net/$tm_v ] && ip link del $tm_v 2>/dev/null
    rm -f "${tm_d:?}/tailscaled.sock"
    echo "$ul_t" > $tm_d/uptable
    # setsid: a head unit stops its apps when it goes to sleep, and with them what their root shells started.
    HOME=$tm_d PATH=$TSD/ipw:/system/bin TS_DEBUG_USE_IP_COMMAND=1 TS_PORTLIST=false setsid $TSD/bin/tailscaled --tun=$tm_v \
      --statedir=$tm_d --socket=$tm_d/tailscaled.sock --port=0 --no-logs-no-support </dev/null >>$tm_d/tailscaled.log 2>&1 &
    echo $! > $tm_d/tailscaled.pid
    ts_started $tm_g
  fi
  # The tun exists before it is up, and takes no route until then.
  tm_w=0
  while [ $tm_w -lt 20 ] && ! if_up $tm_v; do
    [ $tm_w -ge 4 ] && ! ts_daemon_ok $tm_g && break
    sleep 0.5; tm_w=$((tm_w + 1))
  done
  if_up $tm_v || { ts_main_fail $tm_g "Tailscale could not create its network interface"; return 1; }
  if [ $tm_new = 1 ]; then
    # The way back to a tailnet address is found by mark (TS_RET_PREF), which a strict reverse path check doesn't see.
    echo 2 > $PROCSYS/net/ipv4/conf/$tm_v/rp_filter 2>/dev/null
    log "$tm_g: Tailscale runs on $tm_v, without a namespace (upstream ${ul_t:-none}, rp_filter all=$(cat $PROCSYS/net/ipv4/conf/all/rp_filter 2>/dev/null))"
    # Somebody may have taken the firewall or the rules away meanwhile (netd restarting).
    if ! ts_main_guarded; then
      ts_fw_main; ts_uplink_main $tm_g
      ts_main_guarded || { ts_main_fail $tm_g "This phone's firewall lacks a function Tailscale needs (${FW_BAD:-rules})"; return 1; }
    fi
    tm_w=0; while [ $tm_w -lt 20 ] && [ ! -S $tm_d/tailscaled.sock ]; do sleep 0.5; tm_w=$((tm_w + 1)); done
    sleep 1
  fi
  # On every pass: a login or a new setting may be what makes it write rules.
  if ts_main_foreign; then
    log "$tm_g: tailscaled changed the phone's routing: $mf_l"
    ts_main_fail $tm_g "This Tailscale version changes the phone's own routing - stopped it"
    ts_main_foreign_del
    return 1
  fi
  ts_main_route $2
  [ $? = 2 ] && { ts_main_fail $tm_g "Tailscale could not create its network interface"; return 1; }
  echo main > $tm_d/netready
  rm -f "${tm_d:?}/starting" "${tm_d:?}/err"
  return 0
}

# ts_ret_rule <subnet> <slot>: main mode: the group's answers to the tailnet go back into its instance.
ts_ret_rule() {
  ts_main && [ -n "$1" ] && [ -n "$2" ] || return 0
  rule_set $TS_RET_PREF from $1 fwmark $TS_M_IN iif $IF $((TS_TABLE + $2))
}

ts_bin_ok() { [ -x $TSD/bin/tailscaled ] && [ -x $TSD/bin/tailscale ]; }

# tsc <group> <tailscale args...>: the CLI of <group>'s instance (bounded: a wedged daemon must not hang us).
tsc() { c_g=$1; shift; timeout ${TSC_T:-20} $TSD/bin/tailscale --socket=$TSD/$c_g/tailscaled.sock "$@"; }

ts_slot() {
  [ -s $TSD/$1/slot ] && { cat $TSD/$1/slot; return 0; }
  sl_n=1
  while [ $sl_n -le 250 ] && cat $TSD/*/slot 2>/dev/null | grep -qx "$sl_n"; do sl_n=$((sl_n + 1)); done
  [ $sl_n -le 250 ] || return 1
  echo $sl_n > $TSD/$1/slot; echo $sl_n
}

# ts_holder <group> <slot>: pid of the group's namespace holder, if alive.
ts_holder() { ho_p=$(cat $TSD/$1/holder.pid 2>/dev/null); pid_ok "$ho_p" "sleep $((TS_HOLD + $2)) " && echo "$ho_p"; }

# ts_ready <group> <slot>: the namespace was set up completely (ts_net_up writes the holder's pid to "netready"
# only at the very end; an engine killed half-way leaves it missing) and its link still exists. In main mode: it runs
# and has its tun.
ts_ready() {
  if ts_main; then
    [ "$(cat $TSD/$1/netready 2>/dev/null)" = main ] && ts_daemon_ok $1 && [ -d $SYS/class/net/sg$2 ]; return
  fi
  rd_h=$(ts_holder $1 $2)
  [ -n "$rd_h" ] && [ "$(cat $TSD/$1/netready 2>/dev/null)" = "$rd_h" ] && [ -d $SYS/class/net/sg$2 ]
}

ts_daemon_ok() { pid_ok "$(cat $TSD/$1/tailscaled.pid 2>/dev/null)" "statedir=$TSD/$1 "; }

ts_daemon_kill() {
  dk_p=$(cat $TSD/$1/tailscaled.pid 2>/dev/null)
  ts_daemon_ok $1 || return 0
  kill $dk_p 2>/dev/null
  dk_w=0; while [ $dk_w -lt 10 ] && ts_daemon_ok $1; do sleep 0.3; dk_w=$((dk_w + 1)); done
  ts_daemon_ok $1 && kill -9 $dk_p 2>/dev/null
  rm -f $TSD/$1/tailscaled.pid $TSD/$1/tailscaled.sock
}

# ts_stray_kill <group>: main mode: stop a tailscaled of the group that ts_daemon_kill doesn't know: its pid file is gone
# (reset_stale, after a reboot with the hotspot running, also when the instance was started since) or was never written
# (Apply killed the watchdog right then). Without a namespace nothing else would stop it: two would share one login.
ts_stray_kill() {
  ts_main_used || return 0
  sk_w=0
  while pgrep -f "statedir=$TSD/$1 " >/dev/null 2>&1; do
    case $sk_w in
      0) log "$1: stopping a Tailscale process left over"; pkill -f "statedir=$TSD/$1 " 2>/dev/null ;;
      10) pkill -9 -f "statedir=$TSD/$1 " 2>/dev/null ;;
      15) return 1 ;;
    esac
    sleep 0.3; sk_w=$((sk_w + 1))
  done
  return 0
}

# The watchdog and the app (network editor) may both bring up or tear down the same instance: one at a time.
# (See lock_take. One whose holder is gone is broken at once, any other after 30 s - in main mode, where a start may take
# longer than that, after 90 s.) The group directory itself may vanish meanwhile (ts_logout): re-create it.
# ts_lock <group> <uptime>: gives up at that uptime instead (1).
ts_lock() {
  lk_w=0; lk_t=0; lk_o=-; lk_m=60; [ "$1" != ipw ] && ts_main && lk_m=180
  while ! { mkdir -p $TSD/$1 2>/dev/null; lock_take $TSD/$1/.lock; }; do
    lk_n=$(cat $TSD/$1/.lock 2>/dev/null); [ "$lk_n" = "$lk_o" ] || { lk_w=0; lk_o=$lk_n; }   # (another holder: anew)
    lk_w=$((lk_w + 1)); lk_t=$((lk_t + 1))
    lock_free $TSD/$1/.lock && continue
    if [ -n "$2" ]; then
      [ $(ts_uptime) -ge $2 ] && return 1
      sleep 0.5; continue
    fi
    [ $lk_t -ge $((lk_m * 5)) ] && break   # (it can't be written at all: no space)
    [ $lk_w -ge $lk_m ] && lock_force $TSD/$1/.lock "$lk_o" && continue
    sleep 0.5
  done
}
ts_unlock() { lock_drop "${TSD:?}/$1/.lock"; }

# Main-namespace firewall for the instances. Their own traffic (control, DERP, WireGuard) may go out to the
# upstream. Anything between an instance and the AP interface is left to the hotspot's chain (exit-node traffic,
# replies, shared subnets - after its anti-spoof check). Nothing from an instance may reach the phone itself:
# a shared subnet's gateway address is the phone. (Main mode: ts_fw_main.)
ts_fw() {
  if ts_main; then ts_fw_main; return; fi
  [ -e $TSD/fwkey ] && { ts_fw_drop _n; ts_fw_drop ""; rm -f "${TSD:?}/fwkey"; }   # left by main mode
  fw_ap=$(ap_if); fw_ap=${fw_ap:-swlan0}
  if $IPT -C FORWARD -j sg_FWD 2>/dev/null && $IPT -C sg_FWD -i sg+ -o $fw_ap -j RETURN 2>/dev/null \
    && $IPT -t nat -C POSTROUTING -j sg_NAT 2>/dev/null && $IPT -C INPUT -j sg_IN 2>/dev/null; then
    return 0
  fi
  $IPT -N sg_FWD 2>/dev/null; $IPT -F sg_FWD
  $IPT -A sg_FWD -i $fw_ap -o sg+ -j RETURN
  $IPT -A sg_FWD -i sg+ -o $fw_ap -j RETURN
  $IPT -A sg_FWD -o sg+ -d 198.18.0.0/16 -m state --state ESTABLISHED,RELATED -j ACCEPT
  $IPT -A sg_FWD -i sg+ -o sg+ -j DROP
  $IPT -A sg_FWD -i sg+ -s 198.18.0.0/16 -j ACCEPT
  $IPT -C FORWARD -j sg_FWD 2>/dev/null || $IPT -I FORWARD $(hook_pos filter FORWARD) -j sg_FWD
  $IPT -N sg_IN 2>/dev/null; $IPT -F sg_IN
  $IPT -A sg_IN -i sg+ -m state --state ESTABLISHED,RELATED -j ACCEPT
  $IPT -A sg_IN -i sg+ -j DROP
  $IPT -C INPUT -j sg_IN 2>/dev/null || $IPT -I INPUT $(hook_pos filter INPUT) -j sg_IN
  $IPT -t nat -N sg_NAT 2>/dev/null; $IPT -t nat -F sg_NAT
  $IPT -t nat -A sg_NAT -s 198.18.0.0/16 ! -o sg+ -j MASQUERADE
  $IPT -t nat -C POSTROUTING -j sg_NAT 2>/dev/null || $IPT -t nat -I POSTROUTING $(hook_pos nat POSTROUTING) -j sg_NAT
}

ts_fw_teardown() {
  if ts_main_used; then
    # Never while a tun is there: without sg_IN the tailnet would reach the phone itself.
    for fw_i in $SYS/class/net/sg[0-9]*; do [ -e "$fw_i" ] && return 1; done
    ts_fw_drop _n; ts_fw_drop ""; rm -f "${TSD:?}/fwkey"
    for fw_v in -4 -6; do
      for fw_p in $TS_OWN_PREF $((TS_OWN_PREF + 1)); do while ip $fw_v rule del pref $fw_p fwmark $TS_OWN 2>/dev/null; do :; done; done
    done
    return 0
  fi
  while $IPT -D FORWARD -j sg_FWD 2>/dev/null; do :; done
  while $IPT -D INPUT -j sg_IN 2>/dev/null; do :; done
  while $IPT -t nat -D POSTROUTING -j sg_NAT 2>/dev/null; do :; done
  for fw_c in sg_FWD sg_IN; do $IPT -F $fw_c 2>/dev/null; $IPT -X $fw_c 2>/dev/null; done
  $IPT -t nat -F sg_NAT 2>/dev/null; $IPT -t nat -X sg_NAT 2>/dev/null
}

# ts_uplink <slot> <group>: the instance's own traffic follows the phone's current upstream. Returns 2 when it moved
# from another upstream: the instance's connections are NATed to the old one and must be reopened.
ts_uplink() {
  if ts_main; then ts_uplink_main $2; return; fi
  ul_v=sg$1; ul_t=$(upstream_table)
  [ -n "$ul_t" ] && ip rule | grep -qE "^$TS_UP_PREF:.* iif $ul_v lookup $ul_t( |\$)" && return 0
  ul_old=$(ip rule | grep -E "^$TS_UP_PREF:.* iif $ul_v lookup " | head -1)
  while ip rule del pref $TS_UP_PREF iif $ul_v 2>/dev/null; do :; done
  [ -n "$ul_t" ] || return 0
  ip rule add pref $TS_UP_PREF iif $ul_v lookup $ul_t
  [ -n "$ul_old" ] && return 2
  return 0
}

# ts_net_down <group> <slot>: remove the group's link, routes and rules (the namespace dies with its holder).
ts_net_down() {
  ip link del sg$2 2>/dev/null
  while ip rule del pref $TS_LOCAL_PREF to 198.18.$2.0/30 2>/dev/null; do :; done
  while ip rule del pref $TS_UP_PREF iif sg$2 2>/dev/null; do :; done
  while ip rule del pref $EXIT_PREF lookup $((TS_TABLE + $2)) 2>/dev/null; do :; done
  if ts_main_used; then
    while ip rule del pref $TS_IN_PREF iif sg$2 2>/dev/null; do :; done
    while ip rule del pref $TS_RET_PREF lookup $((TS_TABLE + $2)) 2>/dev/null; do :; done
  fi
  ip route flush table $((TS_TABLE + $2)) 2>/dev/null
  rm -f $TSD/$1/netready
}

# ts_relink <slot>: drop every connection NATed onto the group's link (removing an address makes the kernel flush
# MASQUERADE entries of that interface), e.g. after the group fell back to the normal upstream: those flows
# would otherwise leave the upstream with a 198.18 source and hang. (Main mode: sg_FWD resets them.)
ts_relink() {
  ts_main && return 0
  ip addr del 198.18.$1.1/30 dev sg$1 2>/dev/null
  ip addr add 198.18.$1.1/30 dev sg$1
  ip route replace 198.18.$1.0/30 dev sg$1 table local_network
  ip route replace default via 198.18.$1.2 dev sg$1 table $((TS_TABLE + $1))
}

# ts_net_up <group>: make sure the group's instance runs: namespace (rebuilt if missing or half-built), link,
# firewall, uplink and tailscaled. Without namespaces: ts_main_up.
ts_net_up() {
  tu_g=$1
  ts_bin_ok || { echo "TSERR=Tailscale for SegAP is not installed"; return 1; }
  mkdir -p $TSD/$tu_g; chmod 700 $TSD $TSD/$tu_g
  tu_n=$(ts_slot $tu_g) || { echo "TSERR=Too many Tailscale instances"; return 1; }
  tu_v=sg$tu_n; tu_vn=sg${tu_n}p
  # Instances talk to the internet through the phone: forwarding must be on even while the hotspot is off.
  fwd_need
  if ts_main; then ts_main_up $tu_g $tu_n; return; fi
  if ! ts_ready $tu_g $tu_n; then
    ts_daemon_kill $tu_g
    tu_h=$(ts_holder $tu_g $tu_n); [ -n "$tu_h" ] && kill $tu_h 2>/dev/null
    ts_net_down $tu_g $tu_n
    rm -f $TSD/$tu_g/holder.pid $TSD/$tu_g/subnet
    [ -e /dev/net/tun ] || { mkdir -p /dev/net; ln -s ../tun /dev/net/tun; }
    # setsid, here and below: a TERM that ends the watchdog (Apply) goes to its whole process group.
    setsid unshare -n sleep $((TS_HOLD + tu_n)) </dev/null >/dev/null 2>&1 &
    echo $! > $TSD/$tu_g/holder.pid
    sleep 1
    tu_h=$(ts_holder $tu_g $tu_n)
    [ -n "$tu_h" ] || { echo "TSERR=Could not create a network namespace"; return 1; }
    if ! { tu_e=$(ip link add $tu_v type veth peer name $tu_vn 2>&1) && ip link set $tu_vn netns $tu_h; }; then
      kill $tu_h 2>/dev/null; ts_net_down $tu_g $tu_n
      # A kernel with namespaces but without veth.
      case "$tu_e" in
        *"not supported"*|*"nknown device type"*)
          log "this kernel has no veth: Tailscale runs without namespaces"
          : > $TSD/noveth
          if ts_main; then ts_main_up $tu_g $tu_n; return; fi ;;
      esac
      echo "TSERR=Could not create the link to the Tailscale instance"; return 1
    fi
    ip addr add 198.18.$tu_n.1/30 dev $tu_v
    ip link set $tu_v up
    ip route replace 198.18.$tu_n.0/30 dev $tu_v table local_network
    ip rule add pref $TS_LOCAL_PREF to 198.18.$tu_n.0/30 lookup local_network
    ip route replace default via 198.18.$tu_n.2 dev $tu_v table $((TS_TABLE + tu_n))
    # Inside, in order:
    # - default route back through the phone: tailscaled's own (marked) traffic uses it;
    # - replies to the phone's end of the link must not follow table 52 into the tunnel (rule 100);
    # - whatever comes out of the tunnel goes to the link (rule 120): replies of flows NATed for the normal upstream
    #   before the group switched to the exit node then reach the device (as the server's reset) instead of
    #   looping back into the tunnel, so its apps reconnect at once;
    # - forwarded traffic may only go to public addresses (not the tailnet, not the exit node's LAN or its
    #   subnet routes), is NATed to the node's tailnet address (exit nodes only accept that) and gets its TCP MSS
    #   clamped for the 1280-byte tunnel;
    # - nothing is forwarded from the tunnel into the link except replies, and for a shared subnet what
    #   ts_set_subnet puts into SG_RT.
    # toybox nsenter keeps parsing options after the command: "--" is required.
    tu_ok=$(nsenter -t $tu_h -n -- sh -c "
      set -e
      ip link set lo up
      ip addr add 198.18.$tu_n.2/30 dev $tu_vn; ip link set $tu_vn up
      ip route add default via 198.18.$tu_n.1
      ip rule add pref 100 to 198.18.$tu_n.0/30 lookup main
      ip rule add pref 120 iif tailscale0 lookup main
      echo 1 > /proc/sys/net/ipv4/ip_forward
      $IPT -N SG_RT; $IPT -I FORWARD 1 -j SG_RT
      $IPT -t nat -N SG_RTNAT; $IPT -t nat -I POSTROUTING 1 -j SG_RTNAT
      $IPT -t nat -A POSTROUTING -o tailscale0 -j MASQUERADE
      for d in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 198.18.0.0/15 224.0.0.0/3; do
        $IPT -A FORWARD -i $tu_vn -o tailscale0 -d \$d -j DROP
      done
      $IPT -A FORWARD -i $tu_vn -o tailscale0 -j ACCEPT
      $IPT -A FORWARD -i tailscale0 -o $tu_vn -m state --state ESTABLISHED,RELATED -j ACCEPT
      $IPT -P FORWARD DROP
      $IPT -t mangle -A FORWARD -o tailscale0 -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
      $IPT -t mangle -A FORWARD -i tailscale0 -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1240
      echo SETUP-OK" 2>&1 | tail -1)
    if [ "$tu_ok" != SETUP-OK ]; then
      kill $tu_h 2>/dev/null; ts_net_down $tu_g $tu_n
      echo "TSERR=Could not set up the Tailscale instance's network ($tu_ok)"; return 1
    fi
    echo $tu_h > $TSD/$tu_g/netready
  fi
  ts_fw
  ts_uplink $tu_n $tu_g
  [ $? = 2 ] && { log "$tu_g: upstream changed - restarting its Tailscale"; ts_daemon_kill $tu_g; }
  # Appending (">>"), so truncating a large log takes effect while the daemon runs.
  [ "$(stat -c %s $TSD/$tu_g/tailscaled.log 2>/dev/null || echo 0)" -gt 2000000 ] && : > $TSD/$tu_g/tailscaled.log
  if ! ts_daemon_ok $tu_g; then
    rm -f $TSD/$tu_g/tailscaled.sock
    HOME=$TSD/$tu_g setsid nsenter -t $(ts_holder $tu_g $tu_n) -n -- $TSD/bin/tailscaled --tun=tailscale0 --statedir=$TSD/$tu_g \
      --socket=$TSD/$tu_g/tailscaled.sock --port=0 --no-logs-no-support </dev/null >>$TSD/$tu_g/tailscaled.log 2>&1 &
    echo $! > $TSD/$tu_g/tailscaled.pid
    ts_started $tu_g
    tu_w=0; while [ $tu_w -lt 20 ] && [ ! -S $TSD/$tu_g/tailscaled.sock ]; do sleep 0.5; tu_w=$((tu_w + 1)); done
    sleep 1
  fi
  return 0
}

ts_backend() { tsc $1 status --json --peers=false 2>/dev/null | sed -n 's/.*"BackendState": "\([A-Za-z]*\)".*/\1/p' | head -1; }

# ts_session <group> <hostname> <BackendState>: keep the device name; when it isn't signed in, run "tailscale up",
# which prints the login URL (ts_info shows it) and waits for the login. "up --reset" drops the exit node and the
# advertised route: forget that they were set, so they're set again after the login.
ts_session() {
  # The name the management server gave the node with its key (ts_authkey) is kept for every later login.
  ss_host=$(cat $TSD/$1/name 2>/dev/null)
  [ -n "$ss_host" ] || ss_host=${2:-segap-$1}
  case "$3" in
    Running|Starting)
      if [ "$ss_host" != "$(cat $TSD/$1/host 2>/dev/null)" ]; then
        tsc $1 set --hostname="$ss_host" >/dev/null 2>&1 && echo "$ss_host" > $TSD/$1/host
      fi
      ;;
    NeedsLogin|Stopped|NoState)
      # NoState right after a start is normal for a signed-in node: only a node without state needs a login then.
      [ "$3" = NoState ] && [ -s $TSD/$1/tailscaled.state ] && return 0
      if ! pgrep -f "$TSD/$1/tailscaled[.]sock up" >/dev/null 2>&1; then
        rm -f $TSD/$1/subnet
        $TSD/bin/tailscale --socket=$TSD/$1/tailscaled.sock up --json --reset --hostname="$ss_host" \
          --accept-dns=false --accept-routes=false --netfilter-mode=off --timeout=600s </dev/null >$TSD/$1/up.json 2>&1 &
        echo "$ss_host" > $TSD/$1/host
      fi
      ;;
    # NeedsMachineAuth: signed in, waiting for an admin to approve the device - nothing to do here.
  esac
}

# ts_up <group> [hostname]: instance running plus, if needed, a login started (the app's editor uses this).
ts_up() {
  ts_net_up $1 || return 1
  ts_session $1 "$2" "$(ts_backend $1)"
  return 0
}

# ts_probe <group> [subnet]: "<BackendState|down> <exit node online 0|1> <subnet route approved 0|1> <exit node IP|->"
# from the instance itself (an approved, active route is listed in its PrimaryRoutes).
ts_probe() {
  tsc $1 status --json --peers=false 2>/dev/null | tee $TSD/$1/status.json | awk -v n="$2" '
    /"BackendState":/ { gsub(/[",]/, "", $2); b = $2 }
    /"ExitNodeStatus":/ { e = NR }
    e && NR <= e + 3 && /"Online": true/ { o = 1 }
    e && !ed && /"TailscaleIPs": \[/ { ti = 1; next }
    ti && /\]/ { ti = 0; ed = 1 }
    ti && x == "" { v = $0; gsub(/[ \t",]/, "", v); split(v, q, "/"); if (q[1] ~ /^[0-9]+\./) x = q[1] }
    /"PrimaryRoutes": \[/ { p = 1 }
    p && n != "" && index($0, "\"" n "\"") { a = 1 }
    p && /\]/ { p = 0 }
    END { print (b == "" ? "down" : b), o + 0, a + 0, (x == "" ? "-" : x) }'
}

# ts_set_exit <group> <100.x IP|->: point the instance at its exit node, or none.
ts_set_exit() {
  se_e=$2; [ "$se_e" = - ] && se_e=""
  tsc $1 set --exit-node="$se_e" --exit-node-allow-lan-access=false >/dev/null 2>&1 || return 1
  log "exit node for $1: ${se_e:-none}"
}

# ts_set_subnet <group> <slot> <subnet|->: share the group's subnet with the tailnet through its instance, or stop.
# Inside the namespace: traffic from the tailnet to the subnet is forwarded to the subnet only (never to the
# phone: the main namespace's sg_IN drops that) and NATed to this end of the link, so the devices' replies come
# back here instead of going to the Tailscale app's VPN. The tailnet still has to approve the route (admin
# console, or autoApprovers).
# Main mode has all that in its firewall (fw_setup). There the node of a group that isn't shared also refuses every
# connection from the tailnet itself (shields up; the file "shields" remembers it for a later change of mode).
ts_set_subnet() {
  [ "$(cat $TSD/$1/subnet 2>/dev/null)" = "$3" ] && return 0
  if ts_main; then
    sn_a=""; sn_up=true; [ "$3" != - ] && { sn_a=$3; sn_up=false; }
    tsc $1 set --advertise-routes="$sn_a" --shields-up=$sn_up >/dev/null 2>&1 || return 1
    echo $sn_up > $TSD/$1/shields; echo "$3" > $TSD/$1/subnet
    if [ -n "$sn_a" ]; then log "$1: subnet $sn_a advertised to the tailnet"; else log "$1: subnet not advertised"; fi
    return 0
  fi
  [ -e $TSD/$1/shields ] && tsc $1 set --shields-up=false >/dev/null 2>&1 && rm -f "${TSD:?}/${1:?}/shields"
  sn_h=$(ts_holder $1 $2); [ -n "$sn_h" ] || return 1
  sn_a=""; [ "$3" != - ] && sn_a=$3
  tsc $1 set --advertise-routes="$sn_a" >/dev/null 2>&1 || return 1
  nsenter -t $sn_h -n -- sh -c "
    $IPT -F SG_RT; $IPT -t nat -F SG_RTNAT
    if [ -n '$sn_a' ]; then
      $IPT -A SG_RT -i tailscale0 -o sg${2}p -d $sn_a -j ACCEPT
      $IPT -A SG_RT -i sg${2}p -o tailscale0 -s $sn_a -m state --state ESTABLISHED,RELATED -j ACCEPT
      $IPT -t nat -A SG_RTNAT -o sg${2}p -d $sn_a -j MASQUERADE
    fi"
  echo "$3" > $TSD/$1/subnet
  if [ -n "$sn_a" ]; then log "$1: subnet $sn_a advertised to the tailnet"; else log "$1: subnet not advertised"; fi
}

# ts_down <group>: stop the group's instance and remove its namespace (keeps its login).
ts_down() {
  td_n=$(cat $TSD/$1/slot 2>/dev/null); [ -n "$td_n" ] || return 0
  pkill -f "$TSD/$1/tailscaled[.]sock up" 2>/dev/null
  ts_daemon_kill $1
  ts_stray_kill $1
  td_h=$(ts_holder $1 $td_n); [ -n "$td_h" ] && kill $td_h 2>/dev/null
  ts_net_down $1 $td_n
  rm -f $TSD/$1/tailscaled.pid $TSD/$1/holder.pid $TSD/$1/route $TSD/$1/routeip $TSD/$1/bstate $TSD/$1/tailscaled.sock \
    $TSD/$1/subnet $TSD/$1/subnetok $TSD/$1/started
  # Last: main mode's signs of life.
  for td_f in addr err starting uptable; do rm -f "${TSD:?}/${1:?}/$td_f"; done
}

# Some group's instance (its namespace holder; in main mode: its signs of life) is alive.
ts_holders_alive() {
  for ti_d in $TSD/*/; do
    ti_g=$(basename "$ti_d"); ti_n=$(cat "$ti_d/slot" 2>/dev/null) || continue
    [ -n "$ti_n" ] && [ -n "$(ts_holder $ti_g $ti_n)" ] && return 0
    { [ -e "$ti_d/uptable" ] || ts_young "$ti_d/starting" 60; } && return 0
  done
  return 1
}

# No instance left: remove their firewall chains and give up their need for forwarding (the hotspot and the USB
# links may still need it: fwd_release decides).
ts_idle() {
  ts_holders_alive && return 0
  if ts_main_used; then
    # Another group's instance may be coming up right now: look again while nobody can build the firewall.
    ts_lock ipw
    if ts_holders_alive || ! ts_fw_teardown; then ts_unlock ipw; return 0; fi
    rm -f "${TSD:?}/ipw/ip" "${TSD:?}/ipw/ip.new"
    ts_unlock ipw
    rmdir $TSD/ipw 2>/dev/null   # (stays while somebody holds or waits for the lock)
  else
    ts_fw_teardown
  fi
  fwd_release ts
}

ts_down_all() {
  for ta_d in $TSD/*/; do
    [ -f "$ta_d/slot" ] || continue
    ta_g=$(basename "$ta_d"); ts_lock "$ta_g"; ts_down "$ta_g"; ts_unlock "$ta_g"
  done
  ts_idle
}

# Instances of groups that no longer have one.
ts_down_unused() {
  for tr_d in $TSD/*/; do
    tr_g=$(basename "$tr_d"); [ -f "$tr_d/slot" ] || continue
    awk -v g="$tr_g" '$1 == g {f = 1} END {exit !f}' $ST/cfg/ts.conf 2>/dev/null && continue
    ts_lock "$tr_g"; ts_down "$tr_g"; ts_unlock "$tr_g"
  done
}

# After a restart (Apply keeps the instances), route exit groups whose instance was active straight back into it,
# instead of leaving their devices on the normal upstream until the watchdog's next pass. Also when its tailscaled is
# down just now (the upstream changed, it died): the group stays closed - the namespace, or in main mode the black hole,
# lets nothing out - and the watchdog's first pass restarts it and counts its TS_GRACE seconds.
ts_resume_exits() {
  [ -s $ST/cfg/ts.conf ] || return 0
  [ "$WAKE_RUN" != 1 ] || exits_back
  while read -r x_g x_ip x_sn x_rest; do
    case "$x_g" in ''|\#*) continue ;; esac
    ts_ret_rule "$(group_field "$x_g" 4)" "$(cat $TSD/$x_g/slot 2>/dev/null)"
    # Only if the instance still points at the node this config wants (Apply may have changed it).
    [ "$x_ip" != - ] && [ "$(cat $TSD/$x_g/route 2>/dev/null)" = active ] && [ "$(cat $TSD/$x_g/routeip 2>/dev/null)" = "$x_ip" ] || continue
    x_n=$(cat $TSD/$x_g/slot 2>/dev/null); x_net=$(group_field "$x_g" 4)
    [ -n "$x_n" ] && [ -n "$x_net" ] || continue
    if ! ts_ready $x_g $x_n || ! ts_daemon_ok $x_g; then
      [ ! -s $TSD/$x_g/started ] || ts_young $TSD/$x_g/started $TS_GRACE || continue
      ts_main || ts_ready $x_g $x_n || continue
    fi
    ts_main && ip route replace blackhole default metric 1000 table $((TS_TABLE + x_n))
    ip rule add pref $EXIT_PREF from $x_net iif $IF lookup $((TS_TABLE + x_n))
  done < $ST/cfg/ts.conf
}

# Groups with an instance (ts.conf): keep it running and configured. With an exit node, route the group into it
# while that node is usable - online, still offered as an exit node, and selected - otherwise the group keeps
# the normal upstream (rule PREF). With a shared subnet, advertise it. An instance SegAP itself restarted (the upstream
# changed, it had died) gets TS_GRACE seconds to come back: until then its group stays routed into it - no internet
# for a moment, instead of a moment of the normal upstream at every change of network.
apply_instances() {
  IF=$(ap_if); x_new=""
  [ -s $ST/cfg/ts.conf ] || return 0
  while read -r x_g x_ip x_sn x_host x_rest; do
    case "$x_g" in ''|\#*) continue ;; esac
    x_net=$(group_field "$x_g" 4); [ -n "$x_net" ] || continue
    x_want=-; [ "$x_sn" = 1 ] && x_want=$x_net
    ts_lock "$x_g"; tm_new=0
    if ! ts_net_up "$x_g" >/dev/null 2>&1; then
      x_bs=down; x_on=0; x_ok=0; x_cur=-
    else
      set -- $(ts_probe $x_g $x_net); x_bs=$1; x_on=$2; x_ok=$3; x_cur=$4
      ts_session "$x_g" "$x_host" "$x_bs"
      if [ "$x_bs" = Running ]; then
        x_ch=0
        if [ "$x_cur" != "$x_ip" ]; then ts_set_exit "$x_g" "$x_ip" && x_ch=1; fi
        if [ "$(cat $TSD/$x_g/subnet 2>/dev/null)" != "$x_want" ]; then ts_set_subnet "$x_g" "$(cat $TSD/$x_g/slot)" "$x_want" && x_ch=1; fi
        if [ $x_ch = 1 ]; then sleep 2; set -- $(ts_probe $x_g $x_net); x_bs=$1; x_on=$2; x_ok=$3; x_cur=$4; fi
      fi
    fi
    x_n=$(cat $TSD/$x_g/slot 2>/dev/null)
    ts_ret_rule "$x_net" "$x_n"
    echo "$x_bs" > $TSD/$x_g/bstate
    echo "$x_ok" > $TSD/$x_g/subnetok
    echo "$x_on" > $TSD/$x_g/exiton
    # Who the node is in the tailnet, kept while it is down (the server matches its machine by it).
    case "$x_bs" in Running|NeedsMachineAuth) ts_self $x_g > $TSD/$x_g/self.new && [ -s $TSD/$x_g/self.new ] && mv $TSD/$x_g/self.new $TSD/$x_g/self ;; esac
    x_r=none
    if [ "$x_ip" != - ]; then
      x_r=fallback
      if [ "$x_bs" = Running ] && [ "$x_on" = 1 ] && [ "$x_cur" = "$x_ip" ]; then
        # Online alone isn't enough: the node may have stopped offering itself as an exit node (its 0/0 then goes
        # nowhere). It must still be listed.
        tsc $x_g exit-node list 2>/dev/null | grep -q " $x_ip " && x_r=active
      fi
    fi
    x_old=$(cat $TSD/$x_g/route 2>/dev/null)
    if [ $x_r = fallback ] && [ "$x_old" = active ] && [ "$(cat $TSD/$x_g/routeip 2>/dev/null)" = "$x_ip" ] \
      && ts_young $TSD/$x_g/started $TS_GRACE; then
      x_r=active
    else
      rm -f "${TSD:?}/${x_g:?}/started"
    fi
    # (Its address may have come since ts_net_up looked.)
    if [ "$x_bs" != down ] && ts_main && ! ts_main_route $x_n && [ $tm_new = 1 ]; then
      case "$x_bs" in NeedsLogin|NeedsMachineAuth|Stopped) ;; *) x_new="$x_new $x_n" ;; esac
    fi
    if [ $x_r = active ]; then
      echo "$x_ip" > $TSD/$x_g/routeip
      ip rule | grep -qE "^$EXIT_PREF:.*from $x_net iif $IF lookup $((TS_TABLE + x_n))( |\$)" \
        || ip rule add pref $EXIT_PREF from $x_net iif $IF lookup $((TS_TABLE + x_n))
    else
      while ip rule del pref $EXIT_PREF from $x_net iif $IF 2>/dev/null; do :; done
      # Flows NATed onto the link would now leave the upstream with a 198.18 source: drop them.
      [ "$x_old" = active ] && [ -n "$x_n" ] && [ -d /sys/class/net/sg$x_n ] && ts_relink $x_n
    fi
    ts_unlock "$x_g"
    if [ "$x_r" != "$x_old" ]; then
      echo $x_r > $TSD/$x_g/route
      [ $x_r != none ] && log "exit $x_g: $x_r (node $x_ip, tailscale ${x_bs:-down})"
    fi
  done < $ST/cfg/ts.conf
  # Last, so that no other group's instance waits for it.
  ts_main_routes $x_new
}

# ts_self_guard <group>: main mode: the address of a node that has just signed in is known: the phone's apps must not
# reach its PeerAPI (ts_fw_self), also while the hotspot is off and no watchdog comes by.
ts_self_guard() {
  ts_main || return 0
  ts_addr_note $1 $(cat $TSD/$1/slot 2>/dev/null)
  ts_fw_main || ts_main_fail $1 "This phone's firewall lacks a function Tailscale needs ($FW_BAD)" >/dev/null
}

# ts_info <group>: instance state for the app: TSSTATE, TSAUTH (login URL) and the full status JSON.
ts_info() {
  tn_n=$(cat $TSD/$1/slot 2>/dev/null)
  if [ -n "$tn_n" ] && ts_ready $1 $tn_n; then
    # (While the hotspot is off no watchdog repairs the firewall: netd restarting takes it away.)
    if ts_main; then ts_addr_note $1 $tn_n; ts_fw_main || ts_main_fail $1 "This phone's firewall lacks a function Tailscale needs ($FW_BAD)"; fi
    ts_uplink $tn_n $1
    [ $? = 2 ] && { log "$1: upstream changed - restarting its Tailscale"; ts_daemon_kill $1; }
  fi
  if ! ts_daemon_ok $1; then echo "TSSTATE=down"; return 0; fi
  tn_j=$TSD/$1/status.$$
  tsc $1 status --json > $tn_j 2>/dev/null
  tn_bs=$(sed -n 's/.*"BackendState": "\([A-Za-z]*\)".*/\1/p' $tn_j | head -1)
  # (Signed in since the look above.)
  case "$tn_bs" in Running|NeedsMachineAuth) [ -s $TSD/$1/addr ] || ts_self_guard $1 ;; esac
  echo "TSSTATE=${tn_bs:-starting}"
  tn_u=$(sed -n 's/.*"AuthURL": "\(https:[^"]*\)".*/\1/p' $tn_j | head -1)
  [ -z "$tn_u" ] && tn_u=$(sed -n 's/.*"AuthURL": "\(https:[^"]*\)".*/\1/p' $TSD/$1/up.json 2>/dev/null | head -1)
  # NeedsMachineAuth: the link was used already; an admin has to approve the device.
  [ "$tn_bs" = NeedsLogin ] && [ -n "$tn_u" ] && echo "TSAUTH=$tn_u"
  echo "JSON_BEGIN"; cat $tn_j; echo; echo "JSON_END"
  rm -f $tn_j
}

# ts_self <group>: "<node id> <tailnet IPv4|-> <host name|->" of the instance, from its last status (status.json);
# nothing without a node id.
ts_self() {
  awk '
    !ip && /"TailscaleIPs": \[/ { t = 1; next }
    t && /\]/ { t = 0 }
    t && !ip { v = $0; gsub(/[ \t",]/, "", v); if (v ~ /^[0-9]+\./) ip = v }
    /"Self": \{/ { s = 1; next }
    s && id == "" && /"ID": "/ { v = $0; sub(/.*"ID": "/, "", v); sub(/".*/, "", v); id = v }
    s && hn == "" && /"HostName": "/ { v = $0; sub(/.*"HostName": "/, "", v); sub(/".*/, "", v); hn = v }
    END { if (id != "") print id, (ip == "" ? "-" : ip), (hn == "" ? "-" : hn) }' $TSD/$1/status.json 2>/dev/null
}

# ts_self_now <group>: the instance's status read now, its id cached (self) and printed as TSID.
ts_self_now() {
  tsc $1 status --json --peers=false > $TSD/$1/status.json 2>/dev/null
  ts_self $1 > $TSD/$1/self.new && [ -s $TSD/$1/self.new ] && mv $TSD/$1/self.new $TSD/$1/self
  sn_id=$(awk '{print $1; exit}' $TSD/$1/self 2>/dev/null)
  [ -n "$sn_id" ] && echo "TSID=$sn_id"
  return 0
}

# What "tailscale up" said when a key login failed: its last lines, keys removed.
ts_up_failure() {
  uf_m=$(tail -n 3 $TSD/$1/up.json 2>/dev/null | sed 's/tskey-[A-Za-z0-9_-]*/tskey-.../g' | tr -s '\r\n\t' '   ' | cut -c 1-300)
  if [ -n "$uf_m" ]; then echo "Tailscale refused the login: $uf_m"; else echo "Tailscale did not sign the node in (it is ${2:-not answering})"; fi
}

# ts_authkey <group> <key file> [hostname]: sign the group's instance in with a one-off auth key (the management
# server's: pre-authorized, tagged) under [hostname], which is kept for the node's later logins ($TSD/<group>/name).
# The key comes in a file the app wrote, deleted at once: it is never on a command line, in a log or in an answer
# (tailscale reads it from a 0600 file of the instance's: --auth-key=file:). A login already waiting for its link is
# replaced; a node signed in already answers its state without using the key. Waits for the login:
#   TSSTATE=<BackendState> and TSID=<node id>, or TSFAIL=<invalid|unavailable|failed|timeout> <why>
# The answer comes within TS_KEY_WAIT s of the call (and a few more for the last look), whatever the time went into -
# another start holding the instance's lock (main mode: TS_KEY_LOCK s), this one, the login: the app waits for 58 s
# (TsKeyLogin.kt). After a timeout tailscaled itself may still finish the login; the server revokes the key 5 min later.
TS_KEY_WAIT=48
TS_KEY_LOCK=22
ts_authkey() {
  ak_g=$1; ak_t=$TSD/$1/authkey; ak_t0=$(ts_uptime); ak_till=$((ak_t0 + TS_KEY_WAIT)); TSC_T=5
  case "$ak_g" in ''|*[!a-z0-9]*) rm -f "$2"; echo "TSFAIL=invalid bad network id"; return 1 ;; esac
  mkdir -p $TSD/$ak_g; chmod 700 $TSD $TSD/$ak_g
  rm -f $ak_t; ( umask 077; cat "$2" > $ak_t ) 2>/dev/null; rm -f "$2"
  case "$(head -c 210 $ak_t 2>/dev/null)" in
    tskey-*) ;;
    *) rm -f $ak_t; echo "TSFAIL=invalid that is not a Tailscale auth key (tskey-...)"; return 1 ;;
  esac
  case "$3" in *[!a-z0-9-]*) rm -f $ak_t; echo "TSFAIL=invalid bad host name"; return 1 ;; esac
  [ -n "$3" ] && echo "$3" > $TSD/$ak_g/name
  ak_host=$(cat $TSD/$ak_g/name 2>/dev/null); ak_host=${ak_host:-segap-$ak_g}
  if ! ts_bin_ok; then rm -f $ak_t; echo "TSFAIL=unavailable SegAP's Tailscale isn't installed on this phone"; return 1; fi
  ak_l=""; ts_main && ak_l=$((ak_t0 + TS_KEY_LOCK))
  if ! ts_lock $ak_g $ak_l; then
    rm -f $ak_t; echo "TSFAIL=timeout this network's Tailscale node is busy starting - the key was not used"; return 1
  fi
  ts_net_up $ak_g >$TSD/$ak_g/up.err 2>&1; ak_r=$?
  ak_m=$(sed -n 's/^TSERR=//p' $TSD/$ak_g/up.err | head -1); rm -f "${TSD:?}/${ak_g:?}/up.err"
  if [ $ak_r != 0 ]; then
    ts_unlock $ak_g; rm -f $ak_t; echo "TSFAIL=unavailable this network's Tailscale node couldn't start${ak_m:+: $ak_m}"; return 1
  fi
  ak_bs=$(ts_backend $ak_g)
  case "$ak_bs" in
    Running|NeedsMachineAuth)
      # (A new name goes in at the watchdog's next pass: ts_session.)
      ts_unlock $ak_g; rm -f $ak_t
      echo "TSSTATE=$ak_bs"; ts_self_now $ak_g; ts_self_guard $ak_g; return 0 ;;
  esac
  ak_left=$((ak_till - $(ts_uptime)))
  if [ $ak_left -lt 5 ]; then
    ts_unlock $ak_g; rm -f $ak_t
    echo "TSFAIL=timeout this network's Tailscale node took too long to start - the key was not used"; return 1
  fi
  pkill -f "$TSD/$ak_g/tailscaled[.]sock up" 2>/dev/null
  rm -f $TSD/$ak_g/subnet $TSD/$ak_g/up.json
  ( $TSD/bin/tailscale --socket=$TSD/$ak_g/tailscaled.sock up --json --reset --hostname="$ak_host" \
      --accept-dns=false --accept-routes=false --netfilter-mode=off --auth-key=file:$ak_t --timeout=$((ak_left + 5))s \
      </dev/null >$TSD/$ak_g/up.json 2>&1; rm -f $ak_t ) &
  ak_p=$!
  echo "$ak_host" > $TSD/$ak_g/host
  ts_unlock $ak_g
  log "$ak_g: signing in with an auth key as $ak_host"
  ak_end=0
  while :; do
    sleep 1
    ak_bs=$(ts_backend $ak_g)
    case "$ak_bs" in
      Running|NeedsMachineAuth)
        rm -f $ak_t
        log "$ak_g: signed in with the auth key ($ak_bs)"
        echo "TSSTATE=$ak_bs"; ts_self_now $ak_g; ts_self_guard $ak_g; return 0 ;;
    esac
    if ! kill -0 $ak_p 2>/dev/null; then
      # "tailscale up" has ended: the state is looked at once more, a second later.
      ak_end=$((ak_end + 1))
      if [ $ak_end -gt 1 ]; then
        rm -f $ak_t
        ak_m=$(ts_up_failure $ak_g "$ak_bs")
        log "$ak_g: the key login failed: $ak_m"
        echo "TSFAIL=failed $ak_m"; return 1
      fi
    fi
    if [ $(ts_uptime) -ge $ak_till ]; then
      pkill -f "$TSD/$ak_g/tailscaled[.]sock up" 2>/dev/null
      rm -f $ak_t
      echo "TSFAIL=timeout the Tailscale login did not finish in time (the node is ${ak_bs:-not answering})"; return 1
    fi
  done
}

# wifi_mac: the phone's factory Wi-Fi MAC from each place it may be kept, "<source> <value>" per line, the most
# reliable first (the app picks the first that is a real, globally administered MAC): Samsung's EFS copy, the
# bootloader's property, Qualcomm's persist file, and wlan0 itself (randomized while connected to a network that
# uses a private MAC).
wifi_mac() {
  for wm_f in /efs/wifi/.mac.info /mnt/vendor/efs/wifi/.mac.info; do
    [ -r $wm_f ] && echo "efs $(head -c 64 $wm_f | tr -d '\r\n\t ')"
  done
  for wm_p in ro.boot.wifimacaddr persist.vendor.wifi.mac ro.vendor.wifimac; do
    wm_v=$(getprop $wm_p 2>/dev/null); [ -n "$wm_v" ] && echo "prop $wm_v"
  done
  for wm_f in /persist/wlan_mac.bin /mnt/vendor/persist/wlan_mac.bin; do
    [ -r $wm_f ] && sed -n 's/^Intf0MacAddress=/qcom /p' $wm_f | head -1
  done
  wm_v=$(cat $SYS/class/net/wlan0/address 2>/dev/null); [ -n "$wm_v" ] && ! usb_if wlan0 && echo "sys $wm_v"
  return 0
}

# ts_install <package.tgz> <sha256>: the official static linux/arm64 package -> $TSD/bin.
ts_install() {
  [ -f "$1" ] || { echo "ERROR: $1 not found"; return 1; }
  [ "$(sha256sum "$1" | cut -d' ' -f1)" = "$2" ] || { echo "ERROR: checksum mismatch"; return 1; }
  rm -rf $TSD/tmp; mkdir -p $TSD/tmp $TSD/bin; chmod 700 $TSD
  tar -xzf "$1" -C $TSD/tmp || { rm -rf $TSD/tmp; echo "ERROR: could not unpack the package"; return 1; }
  for in_b in tailscaled tailscale; do
    in_f=$(find $TSD/tmp -type f -name $in_b | head -1)
    [ -n "$in_f" ] || { rm -rf $TSD/tmp; echo "ERROR: $in_b is missing from the package"; return 1; }
    chown 0:0 "$in_f"; chmod 700 "$in_f"
    mv "$in_f" $TSD/bin/$in_b.new && mv $TSD/bin/$in_b.new $TSD/bin/$in_b
  done
  rm -rf $TSD/tmp
  in_v=$($TSD/bin/tailscaled --version 2>/dev/null | head -1)
  [ -n "$in_v" ] || { echo "ERROR: tailscaled does not run on this phone"; return 1; }
  echo "$in_v" > $TSD/bin/version
  echo "OK $in_v"
}

# ts_logout <group>: sign the instance out of the tailnet and forget it (its kept name too). TSID: the node's id, when
# it was known (the management server deletes the machine by it).
ts_logout() {
  lo_id=$(awk '{print $1; exit}' $TSD/$1/self 2>/dev/null)
  if [ -f $TSD/$1/slot ] && ts_bin_ok; then
    ts_daemon_ok $1 || ts_net_up $1 >/dev/null 2>&1
    tsc $1 logout >/dev/null 2>&1
  fi
  ts_down $1
  rm -rf $TSD/$1
  ts_idle
  [ -n "$lo_id" ] && echo "TSID=$lo_id"
  echo "OK"
}

# ts_gc <group ids the app knows, comma-separated>: instances nobody needs. The app runs this once when it
# starts: an editor that was open when the app died couldn't clean up. Instances of networks the app doesn't know
# (a new network that was never saved) are signed out of the tailnet; the others are stopped - while the hotspot
# runs, starts or is about to start again after a sleep only those of groups without an instance.
ts_gc() {
  if [ -n "$1" ]; then
    for gc_d in $TSD/*/; do
      gc_g=$(basename "$gc_d"); [ -f "$gc_d/slot" ] || continue
      case ",$1," in
        *",$gc_g,"*) ;;
        *) ts_lock "$gc_g"; ts_logout "$gc_g" >/dev/null; log "signed out the Tailscale device of unknown network $gc_g" ;;
      esac
    done
  fi
  gc_s=$(cat $ST/state 2>/dev/null); [ "$gc_s" != starting ] && wake_alive && gc_s=starting
  case "$gc_s" in running|starting) ts_down_unused; ts_idle ;; *) ts_down_all ;; esac
  echo "OK"
}

# ---------------------------------------------------------------- firewall

# hook_pos <table> <built-in chain>: where the hotspot's and the instances' hooks go - second when the USB links'
# hook (mu_*) is first, else first. The USB links' chain must stay in front: the hotspot's "! -o $IF" rules mean
# "the upstream" and would accept Wi-Fi traffic into an RC32 until the usb loop's next pass.
hook_pos() {
  case "$($IPT -t $1 -S $2 1 2>/dev/null)" in *"-j mu_"*) echo 2 ;; *) echo 1 ;; esac
}

fw_teardown() {
  while $IPT -D INPUT -j mh_IN 2>/dev/null; do :; done
  while $IPT -D FORWARD -j mh_FWD 2>/dev/null; do :; done
  while $IPT -t nat -D POSTROUTING -j mh_NAT 2>/dev/null; do :; done
  while $IPT -t mangle -D FORWARD -j mh_MSS 2>/dev/null; do :; done
  for c in mh_IN mh_FWD mh_SRC mh_XG; do $IPT -F $c 2>/dev/null; $IPT -X $c 2>/dev/null; done
  acl_drop ""; acl_drop _n
  $IPT -t nat -F mh_NAT 2>/dev/null; $IPT -t nat -X mh_NAT 2>/dev/null
  $IPT -t nat -F mh_ACLNAT 2>/dev/null; $IPT -t nat -X mh_ACLNAT 2>/dev/null
  $IPT -t mangle -F mh_MSS 2>/dev/null; $IPT -t mangle -X mh_MSS 2>/dev/null
  rm -f $ST/acl.result $ST/acl.ips
}

fw_setup() {
  IF=$1
  fw_teardown
  $IPT -N mh_IN; $IPT -N mh_FWD; $IPT -N mh_SRC; $IPT -N mh_XG
  $IPT -t nat -N mh_NAT; $IPT -t mangle -N mh_MSS
  # The access policy's chains (filled by acl_build, below): empty until then.
  $IPT -N mh_ACL; $IPT -N mh_ACLIN; $IPT -t nat -N mh_ACLNAT
  $IPT -t nat -A mh_NAT -j mh_ACLNAT

  # Traffic to the phone itself: DHCP always, ping from valid clients, nothing else.
  $IPT -A mh_IN -i $IF -p udp --dport 67 -j ACCEPT
  $IPT -A mh_IN -i $IF -j mh_SRC
  $IPT -A mh_IN -i $IF -j mh_ACLIN
  $IPT -A mh_IN -i $IF -p icmp -j ACCEPT
  $IPT -A mh_IN -i $IF -m state --state ESTABLISHED,RELATED -j ACCEPT
  $IPT -A mh_IN -i $IF -j DROP

  # Forwarding: anti-spoof first; then the access policy (both directions: also what comes towards the networks);
  # device-to-device traffic is decided entirely in mh_XG; then replies from outside (upstream/Tailscale); then
  # per-group policy.
  $IPT -A mh_FWD -i $IF -j mh_SRC
  $IPT -A mh_FWD -j mh_ACL
  $IPT -A mh_FWD -i $IF -o $IF -j mh_XG
  $IPT -A mh_FWD ! -i $IF -o $IF -m state --state ESTABLISHED,RELATED -j ACCEPT
  while read -r id gw pfx net mask inet iso ds de lt dns ts reach rest; do
    case "$id" in ''|\#*) continue ;; esac
    [ "$iso" = 0 ] && $IPT -A mh_XG -s $net -d $net -j ACCEPT
    # Access to other groups (one-way). Replies are allowed only for pairs allowed *now*, so removing access
    # also cuts connections that were already open.
    for f_t in $(echo "${reach:--}" | tr ',' ' '); do
      [ "$f_t" = "-" ] && continue
      f_tnet=$(group_field "$f_t" 4)
      if [ -n "$f_tnet" ] && [ "$f_tnet" != "$net" ]; then
        $IPT -A mh_XG -s $net -d $f_tnet -j ACCEPT
        $IPT -A mh_XG -s $f_tnet -d $net -m state --state ESTABLISHED,RELATED -j ACCEPT
      fi
    done
    # Tailscale (tun*): only groups that have it enabled, regardless of their internet setting.
    if [ "$ts" = 1 ]; then
      $IPT -A mh_FWD -i $IF -o tun+ -s $net -j ACCEPT
    else
      $IPT -A mh_FWD -i $IF -o tun+ -s $net -j DROP
    fi
    [ "$inet" = 1 ] && $IPT -A mh_FWD -i $IF ! -o $IF -s $net -j ACCEPT
    if [ "$inet" = 1 ] || [ "$ts" = 1 ]; then
      $IPT -t nat -A mh_NAT -s $net ! -o $IF -j MASQUERADE
    fi
  done < $ST/cfg/groups.conf
  # Groups shared with the tailnet: their instance (NATing the tailnet's connections to its end of the link) may
  # open connections to the group's devices; the devices' replies go back to it even without internet access.
  if [ -s $ST/cfg/ts.conf ]; then
    while read -r f_g f_ip f_sn f_rest; do
      case "$f_g" in ''|\#*) continue ;; esac
      [ "$f_sn" = 1 ] || continue
      f_net=$(group_field "$f_g" 4); [ -n "$f_net" ] || continue
      mkdir -p $TSD/$f_g; f_n=$(ts_slot "$f_g") || continue
      if ts_main; then
        # The tailnet's real addresses. Only connections it opened: never those of a network's own exit through sg<N>.
        $IPT -A mh_FWD -i sg$f_n -o $IF -d $f_net -m connmark --mark $TS_M_IN -j ACCEPT
        $IPT -A mh_FWD -i $IF -o sg$f_n -s $f_net -m connmark --mark $TS_M_IN -m state --state ESTABLISHED,RELATED -j ACCEPT
        continue
      fi
      $IPT -A mh_FWD -i sg$f_n -o $IF -s 198.18.$f_n.2 -d $f_net -j ACCEPT
      $IPT -A mh_FWD -i $IF -o sg$f_n -s $f_net -d 198.18.$f_n.2 -m state --state ESTABLISHED,RELATED -j ACCEPT
    done < $ST/cfg/ts.conf
  fi
  $IPT -A mh_FWD -i $IF -j DROP
  $IPT -A mh_FWD -o $IF -j DROP
  $IPT -A mh_XG -j DROP

  # Unknown MAC or address outside its group's subnet: drop. Per-client RETURN rules are inserted on connect.
  $IPT -A mh_SRC -j DROP

  # Upstream MTU is often < 1500 (mobile data): clamp TCP MSS.
  $IPT -t mangle -A mh_MSS -i $IF -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
  $IPT -t mangle -A mh_MSS -o $IF -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu

  # In main mode sg_FWD is asked before any rule of mh_FWD (ts_fw_first): in place before mh_FWD is.
  if ts_main && { [ -s $ST/cfg/ts.conf ] || ts_holders_alive; }; then
    ts_fw_main || log "the firewall lacks a function Tailscale needs ($FW_BAD)"
  fi

  $IPT -I INPUT $(hook_pos filter INPUT) -j mh_IN
  $IPT -I FORWARD $(hook_pos filter FORWARD) -j mh_FWD
  $IPT -t nat -I POSTROUTING $(hook_pos nat POSTROUTING) -j mh_NAT
  $IPT -t mangle -I FORWARD $(hook_pos mangle FORWARD) -j mh_MSS

  # The access policy, after everything it is checked before is in place.
  acl_build
}

fw_hooks_ok() {
  $IPT -C INPUT -j mh_IN 2>/dev/null && $IPT -C FORWARD -j mh_FWD 2>/dev/null \
    && $IPT -t nat -C POSTROUTING -j mh_NAT 2>/dev/null && acl_hooked
}

src_rule_del() {
  $IPT -S mh_SRC 2>/dev/null | grep -i -- "--mac-source $1 " | sed 's/^-A /-D /' | while read -r s_r; do
    $IPT $s_r
  done
}

# Allow <mac> to send only from <group>'s subnet.
src_rule() {
  src_rule_del "$1"
  s_net=$(group_field "$2" 4)
  [ -n "$s_net" ] && $IPT -I mh_SRC 1 -s "$s_net" -m mac --mac-source "$1" -j RETURN
}

# ---------------------------------------------------------------- access policy
# The phone's share of the management server's access policy (server/ACCESS-POLICY.md), in cfg/acl.conf as the app
# writes it (AclConf.kt):
#   REV <rev>
#   R <rule id> <allow|deny> <any|tcp|udp|icmp> <ports csv|-> <source> <destination>
# An end: group,<id>,<subnet> | client,<id>,<subnet>,<mac>,<fixed ip|-> | link,<id>,<subnet>+<subnet>... ("@<id>": an
# RC32-router link's leased subnet) | linknet,<id>,<cidr> | self | internet | tailnet,<cidr> | addr,<cidr>.
# The rules keep their order, ahead of the networks' own rules: the first that matches a new connection decides, and
# what none matches is left to the networks' settings.
#   mh_ACL    (from mh_FWD right after the anti-spoof check, in both directions) the hotspot's networks: between
#             them, to the internet, the tailnet and other addresses, and from the tailnet (a shared network's node)
#   mh_ACLIN  (from mh_IN after the anti-spoof check) the networks' connections to the phone itself
#   mh_ACLNAT (nat, first in mh_NAT) a network an allow lets out though its own settings keep it in
#   mu_ACL, mu_ACLIN (built with the USB links' chains: acl_usb_build) anything about a link, and addresses that
#             may be behind one
# An allow is an ACCEPT, and an ESTABLISHED,RELATED ACCEPT for its replies (as mh_XG does for "can reach"). A deny is
# a DROP of new connections only, as on the routers (fw4 accepts established and related traffic before any rule):
# a deny never drops the replies of a connection opened the other way, and a connection already open when a deny
# comes in keeps going until it ends. "The internet" is anything but a private, tailnet or SegAP address
# (mh_ACLIA/mh_ACLID: those RETURN, the rest is accepted/dropped). The chains are rebuilt as a whole into fresh ones
# (<name>_n), hooked where the old ones were, then the old ones go: never a moment without the policy. Never in
# mh_SRC: "status" counts its MAC rules as the clients' bytes, and a client leaving deletes all of them.
ACL_PRIVATE="10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 198.18.0.0/15"

# The watchdog, a client leaving and the app's "acl" may build at the same time: one after the other (see lock_take).
acl_lock() {
  al_w=0; al_t=0; al_o=-
  while ! lock_take $ST/acl.lock; do
    al_n=$(cat $ST/acl.lock 2>/dev/null); [ "$al_n" = "$al_o" ] || { al_w=0; al_o=$al_n; }
    al_w=$((al_w + 1)); al_t=$((al_t + 1))
    lock_free $ST/acl.lock && continue
    [ $al_t -ge 750 ] && break   # (as in ts_lock)
    [ $al_w -ge 150 ] && lock_force $ST/acl.lock "$al_o" && continue
    sleep 0.2
  done
}
acl_unlock() { lock_drop $ST/acl.lock; }

# acl_drop <suffix>: delete the hotspot's policy chains mh_ACL*<suffix> (their jumps must be gone).
acl_drop() {
  for dr_c in mh_ACL mh_ACLIN mh_ACLIA mh_ACLID; do $IPT -F $dr_c$1 2>/dev/null; done
  for dr_c in mh_ACL mh_ACLIN mh_ACLIA mh_ACLID; do $IPT -X $dr_c$1 2>/dev/null; done
}

# acl_pos <chain> <rule>: the number of the rule in <chain> that reads exactly <rule> (as "iptables -S" prints it).
acl_pos() {
  $IPT -S $1 2>/dev/null | awk -v r="$2" '$1 == "-A" { n++; if ($0 == r) { print n; exit } }'
}

# acl_hook <parent> <match> <chain>: the jump to <chain>_n takes the place of the jump to <chain> in <parent> (fw_setup
# put it right after the anti-spoof check), then that one goes. A firewall an older engine built has none: then
# right after the anti-spoof check.
acl_hook() {
  ah_n=$(acl_pos $1 "-A $1 $2-j $3")
  if [ -z "$ah_n" ]; then
    ah_n=$(acl_pos $1 "-A $1 -i $AIF -j mh_SRC")
    [ -n "$ah_n" ] && ah_n=$((ah_n + 1))
  fi
  [ -n "$ah_n" ] || return 1
  $IPT -I $1 $ah_n $2-j ${3}_n || return 1
  while $IPT -D $1 $2-j $3 2>/dev/null; do :; done
}

# The hotspot's forwarding chain jumps to the policy (also halfway through a rebuild).
acl_hooked() { $IPT -S mh_FWD 2>/dev/null | grep -qE -- '-j mh_ACL(_n)?$'; }

# acl_parse <end>: one end of a rule -> e_k (its kind), e_id (network or link id), e_net (its subnets, space-
# separated), e_mac, e_ip (a client's fixed IP, "-" = none). Fails for anything else.
acl_parse() {
  case "$1" in ''|*[!0-9a-z.,/:@+-]*) return 1 ;; esac
  ap_ifs=$IFS; IFS=,; set -- $1; IFS=$ap_ifs
  e_k=$1; e_id=""; e_net=""; e_mac=""; e_ip=-
  case "$e_k" in
    group) e_id=$2; e_net=$3 ;;
    client) e_id=$2; e_net=$3; e_mac=$4; e_ip=${5:--} ;;
    link) e_id=$2; ap_r=$3+; while [ -n "$ap_r" ]; do e_net="$e_net ${ap_r%%+*}"; ap_r=${ap_r#*+}; done ;;
    linknet) e_id=$2; e_net=$3 ;;
    tailnet|addr) e_net=$2 ;;
    self|internet) return 0 ;;
    *) return 1 ;;
  esac
  [ -n "$e_net" ]
}

# acl_ip <group> <mac> <subnet>: the address of a client connected to that network now (its lease in the subnet).
acl_ip() {
  [ -s $ST/connected ] && [ -s $ST/dnsmasq.leases ] || return 0
  awk -v m="$2" -v g="$1" -v cidr="$3" 'function n(a,  p) { split(a, p, "."); return ((p[1] * 256 + p[2]) * 256 + p[3]) * 256 + p[4] }
    BEGIN { split(cidr, c, "/"); d = 2 ^ (32 - c[2]) }
    FNR == NR { if ($1 == m && $2 == g) on = 1; next }
    on && tolower($2) == m && int(n($3) / d) == int(n(c[1]) / d) { print $3; exit }' $ST/connected $ST/dnsmasq.leases 2>/dev/null
}

# acl_client_ip <set> <group> <mac> <fixed ip|-> <subnet>: a client as a destination - its fixed IP, else its lease
# (the USB links' part takes the one the hotspot's last build used: acl.ips).
acl_client_ip() {
  case "$4" in ''|-) ;; *) echo "$4"; return 0 ;; esac
  if [ "$1" = mu ]; then awk -v m="$3" '$1 == m {print $2; exit}' $ST/acl.ips 2>/dev/null; return 0; fi
  acl_ip "$2" "$3" "$5"
}

# Every client the policy has as a destination, with the address it has now: "<mac> <ip>" lines.
acl_ips_now() {
  awk '$1 == "R" {print $7}' $ST/cfg/acl.conf 2>/dev/null | grep '^client,' | sort -u | while read -r ai_w; do
    acl_parse "$ai_w" || continue
    ai_ip=$(acl_client_ip mh "$e_id" "$e_mac" "$e_ip" "$e_net")
    [ -n "$ai_ip" ] && echo "$e_mac $ai_ip"
  done
}

# acl_link <id>: the link's interface while it is up -> e_x (from usb_fw_build: fb_up).
acl_link() {
  e_x=""
  [ -r $UST/link.$1 ] || return 1
  read -r al_st al_x al_rest < $UST/link.$1
  [ "$al_st" = up ] || return 1
  case "$fb_up" in *" $al_x "*) e_x=$al_x; return 0 ;; esac
  return 1
}

# acl_nets <subnets>: a link's subnets as addresses, one per line ("@<id>": its lease, while it has one).
acl_nets() {
  an_c=""
  for an_n in $1; do an_c="$an_c,$an_n"; done
  usb_reach "${an_c#,}"
}

acl_skip() { echo "SKIP $ar_id: $*" >> $AB_RES; }

acl_add() { $IPT -A "$@" 2>/dev/null || acl_skip "the firewall refused: $*"; }

# acl_rule <set> <id> <action> <proto> <ports> <source> <destination>: one acl.conf rule into a set of chains
# (<set>_ACL_n, <set>_ACLIN_n): "mh" the hotspot's networks, "mu" the USB links. AIF: the access point's interface
# (empty while the hotspot is off), AB_RES: where what couldn't be applied goes. Nothing for a pair that isn't the
# set's business.
acl_rule() {
  ar_set=$1; ar_id=$2; ar_act=$3; ar_pr=$4; ar_po=$5
  case "$ar_act:$ar_pr" in allow:any|allow:tcp|allow:udp|allow:icmp|deny:any|deny:tcp|deny:udp|deny:icmp) ;; *) return 0 ;; esac
  case "$ar_po" in ''|*[!0-9,-]*) return 0 ;; esac
  acl_parse "$6" || return 0
  xs_k=$e_k; xs_id=$e_id; xs_net=$e_net; xs_mac=$e_mac
  acl_parse "$7" || return 0
  xd_k=$e_k; xd_id=$e_id; xd_net=$e_net; xd_mac=$e_mac; xd_ip=$e_ip
  case "$ar_set:$xs_k:$xd_k" in
    mh:group:link*|mh:client:link*|mu:tailnet:*) return 0 ;;
    mh:group:*|mh:client:*|mh:tailnet:group|mh:tailnet:client|mh:addr:group|mh:addr:client) ;;
    mu:link*|mu:*:link*|mu:group:addr|mu:client:addr|mu:addr:group|mu:addr:client) ;;
    *) return 0 ;;
  esac

  # The source: where its connections come in (and their replies go out), its addresses.
  xs_mm=""; xs_cm=""
  case "$xs_k" in
    group|client)
      [ -n "$AIF" ] || return 0
      xs_if="-i $AIF"; xs_rif="-o $AIF"; xs_nets=$xs_net
      [ "$xs_k" = client ] && xs_mm="-m mac --mac-source $xs_mac" ;;
    tailnet)
      # From the tailnet the phone sees only the network's own node (its shared subnet), after it translated the
      # connection: the network's side of the rule, whoever in the tailnet opened it (the tailnet policy decides who).
      # Main mode sees the tailnet's own addresses: the rule's source counts ("the whole tailnet" includes what is
      # behind its subnet routers), on connections the tailnet opened.
      ar_n=""
      awk -v g="$xd_id" '$1 == g && $3 == 1 {f = 1} END {exit !f}' $ST/cfg/ts.conf 2>/dev/null && ar_n=$(cat $TSD/$xd_id/slot 2>/dev/null)
      case "$ar_n" in
        ''|*[!0-9]*) [ "$ar_act" = allow ] && acl_skip "network $xd_id isn't shared with the tailnet"; return 0 ;;
      esac
      xs_if="-i sg$ar_n"; xs_rif="-o sg$ar_n"; xs_nets=198.18.$ar_n.2
      if ts_main; then
        xs_nets=$xs_net; [ "$xs_net" = 100.64.0.0/10 ] && xs_nets=0.0.0.0/0
        xs_cm="-m connmark --mark $TS_M_IN"
      fi ;;
    addr) xs_if=""; xs_rif=""; xs_nets=$xs_net ;;
    link|linknet)
      acl_link "$xs_id" || return 0
      xs_if="-i $e_x"; xs_rif="-o $e_x"; xs_nets=$(acl_nets "$xs_net")
      [ -n "$xs_nets" ] || return 0 ;;
    *) return 0 ;;
  esac
  # The destination: where its connections go out (and the replies come in), its addresses.
  ar_ch=${ar_set}_ACL_n; xd_if=""; xd_rif=""; xd_nets=""
  case "$xd_k" in
    group) [ -n "$AIF" ] || return 0; xd_if="-o $AIF"; xd_rif="-i $AIF"; xd_nets=$xd_net ;;
    client)
      [ -n "$AIF" ] || return 0
      ar_ip=$(acl_client_ip $ar_set "$xd_id" "$xd_mac" "$xd_ip" "$xd_net")
      [ -n "$ar_ip" ] || { acl_skip "no fixed IP or lease for $xd_mac yet"; return 0; }
      xd_if="-o $AIF"; xd_rif="-i $AIF"; xd_nets=$ar_ip/32 ;;
    self) ar_ch=${ar_set}_ACLIN_n ;;
    internet) [ "$ar_set" = mh ] && xd_if="! -o $AIF" ;;
    tailnet) xd_if="-o tun+"; xd_rif="-i tun+"; xd_nets=$xd_net ;;
    addr) xd_nets=$xd_net ;;
    link|linknet)
      acl_link "$xd_id" || return 0
      xd_if="-o $e_x"; xd_rif="-i $e_x"; xd_nets=$(acl_nets "$xd_net")
      [ -n "$xd_nets" ] || return 0 ;;
    *) return 0 ;;
  esac
  if [ "$ar_act" = allow ]; then
    ar_j="-j ACCEPT"; [ "$xd_k" = internet ] && ar_j="-j ${ar_set}_ACLIA_n"
    # A network let out by the policy alone has no NAT of its own (only networks with internet or tailnet access do).
    if [ "$ar_set" = mh ]; then
      case "$xs_k:$xd_k" in group:internet|group:addr|client:internet|client:addr) echo "$xs_net" >> $ST/acl.nat.tmp ;; esac
    fi
  else
    ar_j="-m state --state NEW -j DROP"; [ "$xd_k" = internet ] && ar_j="-m state --state NEW -j ${ar_set}_ACLID_n"
  fi
  for ar_sn in $xs_nets; do
    for ar_dn in ${xd_nets:--}; do
      ar_dm=""; [ "$ar_dn" != - ] && ar_dm="-d $ar_dn"
      # One rule per port or range (no multiport: phones may lack it).
      ar_ps=$ar_po,
      while [ -n "$ar_ps" ]; do
        ar_p=${ar_ps%%,*}; ar_ps=${ar_ps#*,}
        case "$ar_pr:$ar_p" in
          any:*) ar_pm="" ;;
          icmp:*) ar_pm="-p icmp" ;;
          *:-) ar_pm="-p $ar_pr" ;;
          *:*-*) ar_pm="-p $ar_pr --dport ${ar_p%-*}:${ar_p#*-}" ;;
          *) ar_pm="-p $ar_pr --dport $ar_p" ;;
        esac
        acl_add $ar_ch $xs_if -s $ar_sn $xs_mm $xd_if $ar_dm $ar_pm $xs_cm $ar_j
      done
      # The replies of what this pair may open, whatever its ports (ICMP errors too): only while the pair is allowed.
      # The internet's replies come in through the hotspot's and the links' own rules; the phone's own aren't filtered.
      if [ "$ar_act" = allow ] && [ "$ar_dn" != - ]; then
        acl_add $ar_ch $xd_rif -s $ar_dn $xs_rif -d $ar_sn $xs_cm -m state --state ESTABLISHED,RELATED -j ACCEPT
      fi
    done
  done
}

# acl_build: the hotspot's policy chains from cfg/acl.conf, swapped in for the old ones. acl.result says what was
# applied ("REV <rev>", "SKIP <rule>: <why>", "ERR <why>"), acl.ips the clients' addresses it used. Nothing while the
# hotspot's firewall isn't up (fw_setup calls this once it is).
acl_build() {
  AIF=$(ap_if)
  acl_lock
  if [ -z "$AIF" ] || ! $IPT -S mh_FWD >/dev/null 2>&1; then
    rm -f $ST/acl.result $ST/acl.ips
    acl_unlock
    return 1
  fi
  acl_drop _n
  $IPT -N mh_ACL_n; $IPT -N mh_ACLIN_n; $IPT -N mh_ACLIA_n; $IPT -N mh_ACLID_n
  for ab_p in $ACL_PRIVATE; do $IPT -A mh_ACLIA_n -d $ab_p -j RETURN; $IPT -A mh_ACLID_n -d $ab_p -j RETURN; done
  $IPT -A mh_ACLIA_n -j ACCEPT
  $IPT -A mh_ACLID_n -j DROP
  AB_RES=$ST/acl.result.tmp; : > $AB_RES; : > $ST/acl.nat.tmp
  if [ -r $ST/cfg/acl.conf ]; then
    while read -r ab_w ab_id ab_act ab_pr ab_po ab_s ab_d ab_rest; do
      case "$ab_w" in
        REV) echo "REV $ab_id" >> $AB_RES ;;
        R) acl_rule mh "$ab_id" "$ab_act" "$ab_pr" "$ab_po" "$ab_s" "$ab_d" ;;
      esac
    done < $ST/cfg/acl.conf
  fi
  if acl_hook mh_FWD "" mh_ACL && acl_hook mh_IN "-i $AIF " mh_ACLIN; then
    acl_drop ""
    for ab_c in mh_ACL mh_ACLIN mh_ACLIA mh_ACLID; do $IPT -E ${ab_c}_n $ab_c; done
  else
    while $IPT -D mh_FWD -j mh_ACL_n 2>/dev/null; do :; done
    while $IPT -D mh_IN -i $AIF -j mh_ACLIN_n 2>/dev/null; do :; done
    acl_drop _n
    echo "ERR the hotspot's firewall has no place for the access policy: start the hotspot again" >> $AB_RES
    log "access policy: no place for it in the firewall"
  fi
  $IPT -t nat -F mh_ACLNAT 2>/dev/null || $IPT -t nat -N mh_ACLNAT
  $IPT -t nat -C mh_NAT -j mh_ACLNAT 2>/dev/null || $IPT -t nat -I mh_NAT 1 -j mh_ACLNAT
  for ab_n in $(sort -u $ST/acl.nat.tmp); do $IPT -t nat -A mh_ACLNAT -s $ab_n ! -o $AIF -j MASQUERADE; done
  rm -f $ST/acl.nat.tmp
  acl_ips_now > $ST/acl.ips.tmp; mv $ST/acl.ips.tmp $ST/acl.ips
  mv $AB_RES $ST/acl.result
  acl_unlock
}

# What the firewall runs now, as "status" and "acl" print it.
acl_report() { sed -n 's/^REV /ACL_REV=/p; s/^ERR /ACL_ERR=/p; s/^SKIP /ACL_SKIP /p' $ST/acl.result 2>/dev/null; }

# The watchdog's pass: a client the policy has as a destination got an address, or another one.
acl_refresh() {
  grep -q ' client,' $ST/cfg/acl.conf 2>/dev/null || return 0
  [ "$(acl_ips_now)" = "$(cat $ST/acl.ips 2>/dev/null)" ] && return 0
  log "access policy: a client's address changed"
  acl_build
}

# The USB links' part (from usb_fw_build, with its fb_*): every rule about a link, or about an address that may be
# behind one, in mu_ACL - called for traffic into or out of an up link, after the anti-spoof checks and before any
# link's own rules - and mu_ACLIN for the phone itself (from mu_IN). acl.result in $UST says what it left out.
acl_usb_build() {
  $IPT -N mu_ACL_n; $IPT -N mu_ACLIN_n; $IPT -N mu_ACLIA_n; $IPT -N mu_ACLID_n
  for au_p in $ACL_PRIVATE; do $IPT -A mu_ACLIA_n -d $au_p -j RETURN; $IPT -A mu_ACLID_n -d $au_p -j RETURN; done
  $IPT -A mu_ACLIA_n -j ACCEPT
  $IPT -A mu_ACLID_n -j DROP
  AIF=$fb_hif; AB_RES=$UST/acl.result.tmp; : > $AB_RES
  if [ -r $ST/cfg/acl.conf ]; then
    while read -r ab_w ab_id ab_act ab_pr ab_po ab_s ab_d ab_rest; do
      [ "$ab_w" = R ] && acl_rule mu "$ab_id" "$ab_act" "$ab_pr" "$ab_po" "$ab_s" "$ab_d"
    done < $ST/cfg/acl.conf
  fi
  mv $AB_RES $UST/acl.result
  for au_x in $fb_up; do
    $IPT -A mu_FWD_n -i $au_x -j mu_ACL_n
    $IPT -A mu_FWD_n -o $au_x -j mu_ACL_n
    $IPT -A mu_IN_n -i $au_x -j mu_ACLIN_n
  done
}

# acl <cfgdir>: <cfgdir>/acl.conf (none: no share) becomes the engine's; a running hotspot's firewall takes it now,
# the USB links' loop on its next pass. Never a restart.
acl_cmd() {
  [ -n "$1" ] || { echo "ERROR: bad config dir"; exit 1; }
  mkdir -p $ST/cfg; chmod 700 $ST
  if [ -f "$1/acl.conf" ]; then
    cp "$1/acl.conf" $ST/acl.conf.tmp && mv $ST/acl.conf.tmp $ST/cfg/acl.conf || { echo "ERROR: can't copy acl.conf"; exit 1; }
  else
    rm -f $ST/cfg/acl.conf
  fi
  case "$(cat $ST/state 2>/dev/null)" in
    running|starting) acl_build && acl_report ;;
  esac
  echo "OK"
}

# ---------------------------------------------------------------- ARP pinning
# Clients can't spoof IPv4 sources (mh_SRC), but ARP isn't filtered: a guest could claim a home device's IP
# in an ARP request and the phone would then send that device's traffic to the guest. Pin a permanent
# neighbour entry for every connected client's current lease; permanent entries ignore ARP updates.

pin_leases() {
  IF=$(ap_if)
  : > $ST/pins.new
  while read -r p_mac p_grp p_since; do
    [ -z "$p_mac" ] && continue
    p_net=$(group_field "$p_grp" 4)
    for p_ip in $(awk -v m="$p_mac" 'tolower($2)==m {print $3}' $ST/dnsmasq.leases 2>/dev/null); do
      in_cidr "$p_ip" "$p_net" || continue
      echo "$p_mac $p_ip" >> $ST/pins.new
      ip neigh replace "$p_ip" lladdr "$p_mac" dev $IF nud permanent 2>/dev/null
      break
    done
  done < $ST/connected
  if [ -f $ST/pins ]; then
    while read -r o_mac o_ip; do
      grep -q "^$o_mac $o_ip\$" $ST/pins.new || ip neigh del "$o_ip" dev $IF 2>/dev/null
    done < $ST/pins
  fi
  mv $ST/pins.new $ST/pins
}

unpin_mac() {
  [ -f $ST/pins ] || return
  grep "^$1 " $ST/pins | while read -r u_mac u_ip; do ip neigh del "$u_ip" dev $(ap_if) 2>/dev/null; done
  grep -v "^$1 " $ST/pins > $ST/pins.tmp; mv $ST/pins.tmp $ST/pins
}

# ---------------------------------------------------------------- dhcp

gen_dnsmasq() {
  IF=$1
  {
    echo "port=0"
    echo "interface=$IF"
    echo "bind-interfaces"
    echo "dhcp-authoritative"
    echo "dhcp-leasefile=$ST/dnsmasq.leases"
    echo "dhcp-hostsfile=$ST/hosts.dhcp"
    echo "dhcp-ignore=#known"
    echo "pid-file=$ST/dnsmasq.pid"
    echo "user=root"
    # Name every column: in sh the last variable takes the rest of the line, which would leak into "dns".
    while read -r id gw pfx net mask inet iso ds de lt dns ts reach rest; do
      case "$id" in ''|\#*) continue ;; esac
      echo "dhcp-range=net:$id,$ds,$de,$mask,$lt"
      echo "dhcp-option=net:$id,3,$gw"
      # Only well-formed IPv4 addresses: clients drop DHCP replies with a malformed DNS option.
      d_dns=$(echo "$dns" | awk -F, '{ o = ""; for (i = 1; i <= NF; i++) if ($i ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) o = o (o == "" ? "" : ",") $i; print o }')
      [ -n "$d_dns" ] && echo "dhcp-option=net:$id,6,$d_dns"
    done < $ST/cfg/groups.conf
  } > $ST/dnsmasq.conf
}

# hosts.dhcp: every connected client gets its group's tag (plus a fixed IP if configured).
# Unknown MACs get no DHCP at all (dhcp-ignore=#known).
gen_hosts() {
  : > $ST/hosts.tmp
  while read -r h_mac h_grp; do
    [ -z "$h_mac" ] && continue
    h_ip=$(awk -v m="$h_mac" -v g="$h_grp" 'tolower($1)==m && $2==g {print $3; exit}' $ST/cfg/static.conf 2>/dev/null)
    if [ -n "$h_ip" ] && [ "$h_ip" != "-" ]; then
      echo "$h_mac,net:$h_grp,$h_ip" >> $ST/hosts.tmp
    else
      echo "$h_mac,net:$h_grp" >> $ST/hosts.tmp
    fi
  done < $ST/map
  mv $ST/hosts.tmp $ST/hosts.dhcp
  h_p=$(dnsmasq_pid)
  [ -n "$h_p" ] && kill -HUP "$h_p"
}

start_dnsmasq() {
  # dnsmasq daemonizes; never capture its output with $(...) or the shell waits on the pipe forever.
  $DNSMASQ -C $ST/dnsmasq.conf </dev/null >$ST/dnsmasq.out 2>&1
  sleep 1
  if [ -z "$(dnsmasq_pid)" ]; then
    log "dnsmasq failed: $(head -c 300 $ST/dnsmasq.out)"
    return 1
  fi
}

# ---------------------------------------------------------------- events

on_connect() {
  mac=""; kid=""; next=0
  for w in $1; do
    [ $next = 1 ] && { mac=$w; next=0; }
    [ "$w" = AP-STA-CONNECTED ] && next=1
    case "$w" in keyid=*) kid=${w#keyid=} ;; esac
  done
  is_mac "$mac" || return
  mac=$(echo "$mac" | tr 'A-F' 'a-f')
  case "$kid" in *[!a-z0-9_]*) kid="" ;; esac
  group_exists "$kid" && grp=$kid || grp=$(cfg DEFAULT_GROUP)

  grep -v "^$mac " $ST/map > $ST/map.tmp 2>/dev/null; echo "$mac $grp" >> $ST/map.tmp; mv $ST/map.tmp $ST/map
  grep -v "^$mac " $ST/connected > $ST/conn.tmp 2>/dev/null; echo "$mac $grp $(date +%s)" >> $ST/conn.tmp; mv $ST/conn.tmp $ST/connected
  unpin_mac "$mac"
  src_rule "$mac" "$grp"
  gen_hosts
  log "connect $mac group=$grp"
}

# Forget everything about a client when it leaves, so a device cloning its MAC can't inherit its group.
on_disconnect() {
  mac=""; next=0
  for w in $1; do
    [ $next = 1 ] && { mac=$w; next=0; }
    [ "$w" = AP-STA-DISCONNECTED ] && next=1
  done
  is_mac "$mac" || return
  mac=$(echo "$mac" | tr 'A-F' 'a-f')
  grep -v "^$mac " $ST/connected > $ST/conn.tmp 2>/dev/null; mv $ST/conn.tmp $ST/connected
  grep -v "^$mac " $ST/map > $ST/map.tmp 2>/dev/null; mv $ST/map.tmp $ST/map
  src_rule_del "$mac"
  unpin_mac "$mac"
  gen_hosts
  log "disconnect $mac"
  # The access policy names it as a destination: its address is no longer its own.
  grep -q ",$mac," $ST/cfg/acl.conf 2>/dev/null && acl_build
}

# A driver that isn't the S10's may restart the access point by itself, on another channel too (the car's does when
# mobile data disturbs it). The kernel drops the interface's routes meanwhile: put them back.
on_ap_event() {
  case "$1" in
    *ACS-COMPLETED*) e_c=$(echo "$1" | sed -n 's/.* channel=\([0-9][0-9]*\).*/\1/p'); [ -n "$e_c" ] && echo "$e_c" > $ST/channel ;;
  esac
  [ "$(cat $ST/state 2>/dev/null)" = running ] || return 0
  case "$1" in
    *AP-DISABLED*) log "the driver stopped the access point" ;;
    *AP-ENABLED*)
      log "the driver started the access point again"
      while read -r id gw pfx net rest; do
        case "$id" in ''|\#*) continue ;; esac
        ip addr add $gw/$pfx dev $IF 2>/dev/null
        ip route replace $net dev $IF table local_network src $gw
      done < $ST/cfg/groups.conf ;;
    *ACS-COMPLETED*) log "the driver moved the access point to channel $e_c" ;;
  esac
}

# hostapd says that its interface was closed, and goes on: a USB adapter's driver does that when it gives the adapter up.
# (Not when SegAP does it: this process is gone by then. The hotspot is ended by the watchdog, see radio_lost.)
on_if_closed() {
  [ -e $SYS/class/net/$IF/flags ] && ! if_up "$IF" || return 0   # (unplugged: the watchdog says so; or up again)
  if [ "$(radio_type)" = usb ]; then
    oi_k=$(usb_why)
    # (While it starts, hostapd itself may close it for a moment.)
    if [ -n "$oi_k" ]; then log "the driver has given the USB Wi-Fi adapter up and closed its interface $IF - kernel: $oi_k"
    elif [ "$(cat $ST/state 2>/dev/null)" = running ]; then log "the USB Wi-Fi adapter's interface $IF was closed (no reason in the kernel log)"; fi
  elif [ "$(cat $ST/state 2>/dev/null)" = running ]; then log "the interface $IF was closed"; fi
}

# Undo every network change. "soft": leave the interface itself alone (another hostapd may own it now).
net_teardown() {
  t_if=$(ap_if)
  t_p=$(dnsmasq_pid); [ -n "$t_p" ] && kill "$t_p" 2>/dev/null
  pkill -f "dnsmasq -C $ST/dnsmasq[.]conf" 2>/dev/null
  rm -f $ST/dnsmasq.pid

  fw_teardown
  while ip rule del pref $PREF 2>/dev/null; do :; done
  while ip rule del pref $TS_PREF 2>/dev/null; do :; done
  while ip rule del pref $EXIT_PREF 2>/dev/null; do :; done
  ts_main_used && while ip rule del pref $TS_RET_PREF fwmark $TS_M_IN 2>/dev/null; do :; done
  while ip rule del pref $LOCAL_PREF 2>/dev/null; do :; done
  : > $ST/tailscale 2>/dev/null
  # (Route state files stay: a restart re-routes exit groups whose instance is still active, see ts_resume_exits.)

  if [ -n "$t_if" ] && [ -f $ST/cfg/groups.conf ]; then
    while read -r id gw pfx net rest; do
      case "$id" in ''|\#*) continue ;; esac
      ip route del $net dev $t_if table local_network 2>/dev/null
      ip addr del $gw/$pfx dev $t_if 2>/dev/null
    done < $ST/cfg/groups.conf
    ip neigh flush dev $t_if nud permanent 2>/dev/null
    rm -f $ST/pins
    if [ -d /proc/sys/net/ipv4/conf/$t_if ]; then   # (an unplugged adapter's is gone)
      echo 0 > /proc/sys/net/ipv4/conf/$t_if/proxy_arp 2>/dev/null
      echo 0 > /proc/sys/net/ipv4/conf/$t_if/proxy_arp_pvlan 2>/dev/null
      [ -f $ST/disable_ipv6.orig ] && cat $ST/disable_ipv6.orig > /proc/sys/net/ipv6/conf/$t_if/disable_ipv6 2>/dev/null
    fi
    rm -f $ST/disable_ipv6.orig
    if [ "$1" != soft ]; then
      ip addr flush dev $t_if 2>/dev/null
      ip link set $t_if down 2>/dev/null
      rm -f $CTRL_DIR/$t_if
    fi
  fi

  # Forwarding goes back to its old value unless the Tailscale instances, the USB links or another tethering
  # still need it.
  fwd_release hotspot
  [ -f $ST/send_redirects.orig ] && cat $ST/send_redirects.orig > /proc/sys/net/ipv4/conf/all/send_redirects && rm -f $ST/send_redirects.orig
  : > $ST/connected 2>/dev/null; : > $ST/map 2>/dev/null; : > $ST/upstream 2>/dev/null
}

# $ST/wifi_was_on: SegAP turned Wi-Fi off. "own" in it: to take the phone's only Wi-Fi interface.
restore_wifi() {
  [ -f $ST/wifi_was_on ] || return 0
  if [ "$(cat $ST/wifi_was_on)" = own ] && system_hotspot_running; then
    # Wi-Fi would end Android's hotspot, which has that interface now: once it is off (a start or stop ends the wait).
    log "Wi-Fi comes back on when Android's hotspot is off"
    setsid sh $ST/mh_engine.sh wifi-back </dev/null >/dev/null 2>&1 &
    return 0
  fi
  wifi_set enabled
  rm -f $ST/wifi_was_on   # last: a stop that kills this half-way does it again
}
wifi_back() {
  while [ -f $ST/wifi_was_on ] && system_hotspot_running; do sleep 10; done
  restore_wifi
}

watchdog() {
  IF=$(ap_if); w_run=0
  radio_held && { wake_note; W_GOOD=$W_SLEPT; }
  while true; do
    sleep 5
    [ "$(cat $ST/state 2>/dev/null)" = running ] || continue
    radio_held && wake_note
    radio_lost "$IF"
    if [ -n "$RL_WHY" ] || [ -z "$(hostapd_pid)" ]; then
      if [ -n "$RL_WHY" ]; then
        w_reason=$RL_WHY
      elif [ "$(radio_type)" = usb ] && [ -n "$(usb_why)" ]; then
        w_reason=$(usb_dead_why "$IF")
      elif [ "$(radio_type)" != usb ] && system_hotspot_recent; then
        w_reason="The phone's built-in hotspot (or a Samsung feature using it, e.g. Quick Share / Smart View) took over the Wi-Fi radio. Turn it off, then start again."
      else
        w_reason="The access point stopped unexpectedly (driver or radio reset). Start again; see Log for details."
      fi
      if [ -n "$RL_WHY" ]; then log "the radio is gone - cleaning up: $w_reason"; else log "hostapd died - cleaning up: $w_reason"; fi
      if [ "$(radio_type)" = usb ]; then usb_log_why; fi
      w_wait=0; if wake_again; then exits_keep; wake_spawn; elif wake_may_sleep; then exits_keep; w_wait=1; fi
      drv_leave
      # Clean up once (firewall, DHCP, routes, Wi-Fi-off) and leave the radio to whoever has it now.
      w_soft=""; radio_held || w_soft=soft
      radio_held && hostapd_end
      w_taken=0; radio_taken && { w_taken=1; w_soft=soft; }
      net_teardown $w_soft
      [ $w_taken = 1 ] || restore_sta_role "$IF"
      own_release
      usb_drv_unload
      restore_wifi
      reset_txpower
      # The interface may be the phone's own again: nothing of ours touches it until the next start.
      { radio_held || [ "$IF" = wlan0 ]; } && echo - > $ST/iface
      echo failed > $ST/state
      echo "$w_reason" > $ST/reason
      ts_down_all
      # (-9: Android's sh, ended by a TERM, passes it on to its whole process group - and this is in the daemon's.)
      w_p=$(cat $ST/daemon.pid 2>/dev/null); pid_ok "$w_p" "mh_engine[.]sh daemon" && kill -9 "$w_p" 2>/dev/null
      pkill -f "logcat -T 1 -b main -s hostap[d]" 2>/dev/null
      rm -f $ST/daemon.pid $ST/watchdog.pid
      [ $w_wait = 0 ] || wake_wait
      exit 0
    fi
    [ "${RL_DOWN:-0}" = 0 ] && W_GOOD=$W_SLEPT
    if [ -z "$(dnsmasq_pid)" ]; then
      log "dnsmasq died - restarting"
      start_dnsmasq
    fi
    apply_upstream
    apply_tailscale
    apply_instances
    [ "$(cat /proc/sys/net/ipv4/ip_forward)" = 1 ] || { echo 1 > /proc/sys/net/ipv4/ip_forward; log "ip_forward re-enabled"; }
    if ! fw_hooks_ok; then
      log "firewall hooks missing - rebuilding"
      fw_setup "$IF"
      while read -r w_m w_g w_s; do [ -n "$w_m" ] && src_rule "$w_m" "$w_g"; done < $ST/connected
    fi
    pin_leases
    acl_refresh
    keep_txpower "$IF"
    # A minute without a crash: the USB adapter's driver can be trusted (see usb_drv_load).
    w_run=$((w_run + 1)); [ $w_run = 12 ] && drv_trust "$IF"
  done
}

daemon() {
  IF=$(ap_if)
  echo $$ > $ST/daemon.pid
  watchdog &
  echo $! > $ST/watchdog.pid
  while true; do
    logcat -T 1 -b main -s hostapd:I 2>/dev/null | while read -r line; do
      [ -f $ST/daemon.pid ] || break   # (cleaned up meanwhile: what is still in the pipe is about nothing any more)
      case "$line" in
        *"$IF: AP-STA-CONNECTED "*) on_connect "$line" ;;
        *"$IF: AP-STA-DISCONNECTED "*) on_disconnect "$line" ;;
        *"$IF: AP-ENABLED"*|*"$IF: AP-DISABLED"*|*"$IF: ACS-COMPLETED "*) radio_generic && on_ap_event "$line" ;;
        *"$IF: INTERFACE-DISABLED"*) radio_generic && on_if_closed ;;
      esac
    done
    sleep 1
  done
}

# hostapd on wlan0 (the phone's own Wi-Fi interface) leaves the driver's wlan0 in access-point role when it
# exits - this vendor hostapd doesn't switch it back - and the phone's Wi-Fi then can't connect to any network
# ("wpaie set error (-7)" = not a station) until a reboot. nl80211 already reports "station", so setting
# that alone changes nothing: flip to AP and back so the driver re-applies the client role.
restore_sta_role() {
  [ "$1" = wlan0 ] || return 0
  # Not a USB adapter, nor an interface that goes away with its driver right after this.
  [ "$(radio_type)" = usb ] || [ -f $ST/wifi_module ] && return 0
  rs_n=0; while [ -n "$(hostapd_pid)" ] && [ $rs_n -lt 10 ]; do sleep 0.3; rs_n=$((rs_n+1)); done
  rs_w=$(wl_helper)
  [ -x "$rs_w" ] || { log "can't put wlan0 back in client mode: no radio helper"; return 0; }
  ip link set wlan0 up 2>/dev/null
  "$rs_w" -t wlan0 ap >/dev/null 2>&1
  if "$rs_w" -t wlan0 station >/dev/null 2>&1; then log "wlan0 back in client mode"; else log "couldn't put wlan0 back in client mode"; fi
}

# ---------------------------------------------------------------- back after a sleep
# A car's head unit sleeps while the car is off. When it wakes up, Android takes the only Wi-Fi radio back (Wi-Fi on, or
# only its scanning), or a USB adapter comes up as a new device: the hotspot ends, although nobody asked for that. So a
# hotspot that ran before the sleep and is lost within WAKE_WINDOW seconds after it is started again, with the same
# config: the watchdog cleans up as always, and a process of its own ("wake-start") then runs the normal start, up to
# WAKE_TRIES times per wake. Any stop or start from outside ends that (kill_engine_procs). Only for a radio SegAP holds
# alone (radio_held). $ST/wake: "<uptime at the last wake> <starts tried since>", only while the hotspot is wanted.
# The unit falls asleep in steps (many sleeps of a second or two, then the long one), and the driver may give the access
# point up at the first of them: WAKE_SHORT seconds asleep in all since it was last seen fine (W_GOOD: slept_s then), or
# soon after it was lost, count like a long sleep - when it ended by itself.
WAKE_WINDOW=120; WAKE_TRIES=3; WAKE_SHORT=3

up_s() { read -r us_u us_x < $UPTIME; echo ${us_u%%.*}; }

# slept_s: the seconds this device has slept since it booted: its uptime counts them, the kernel's monotonic clock ("now
# at <ns>" in timer_list) stops meanwhile. Nothing when the kernel doesn't tell.
slept_s() {
  sl_m=$(grep -m1 '^now at [0-9]' $TIMERS 2>/dev/null); sl_m=${sl_m#now at }; sl_m=${sl_m%% *}
  sl_m=${sl_m%?????????}   # (cut as text: the shell's numbers have 32 bits)
  [ -n "$sl_m" ] && echo $(($(up_s) - sl_m))
}

# wake_note: on every pass; a sleep since the last one (10 s: not the short ones on the way to it) opens the window.
wake_note() {
  wn_s=$(slept_s); [ -n "$wn_s" ] || return 0
  [ -n "$W_SLEPT" ] && [ $((wn_s - W_SLEPT)) -ge 10 ] && echo "$(up_s) 0" > $ST/wake
  W_SLEPT=$wn_s
}

# lost_by_itself: nobody turned anything on: the driver gave the access point up, hostapd ended. A USB adapter that went
# away counts too: on the way to sleep it loses its power, or comes up as a new device. If it was pulled out, wake_start
# doesn't find it, and says so.
lost_by_itself() {
  [ "$(radio_type)" = usb ] || [ "${RL_DOWN:-0}" -gt 0 ] || [ -z "$RL_WHY" ] || ! wifi_is_on
}

# wake_again: whether the hotspot that was just lost has to come back by itself.
wake_again() {
  radio_held || return 1
  wake_note
  wa_t=""; [ -r $ST/wake ] && read -r wa_t wa_n < $ST/wake
  if [ -z "$wa_t" ] || [ $(($(up_s) - wa_t)) -gt $WAKE_WINDOW ]; then
    wa_n=0
    [ -n "$W_GOOD" ] && [ $((W_SLEPT - W_GOOD)) -ge $WAKE_SHORT ] && lost_by_itself || return 1
    wa_t=$(up_s); echo "$wa_t 0" > $ST/wake
  fi
  wa_s=$(($(up_s) - wa_t))
  [ $wa_s -le $WAKE_WINDOW ] || return 1
  [ $wa_n -lt $WAKE_TRIES ] || { log "lost again ${wa_s}s after the device woke up: already started again $wa_n times, not once more"; return 1; }
  if [ "$(radio_type)" != usb ]; then
    system_hotspot_recent && return 1
    # Android turned Wi-Fi on at the wake; once the hotspot was back after that, it is somebody's wish.
    [ $wa_n -gt 0 ] && wifi_is_on && { log "Wi-Fi was turned on again after the hotspot was back: it stays on"; return 1; }
  fi
  log "the device woke up ${wa_s}s ago: the hotspot will be started again (Wi-Fi setting: $(settings get global wifi_on 2>/dev/null), Wi-Fi scanning: $(settings get global wifi_scan_always_enabled 2>/dev/null))"
}

# wake_may_sleep: it was lost while the device was awake, but maybe on its way to sleep. wake_wait, after the cleanup:
# whether it does sleep in the next two minutes (awake time). A stop or start ends this process like any watchdog.
wake_may_sleep() {
  radio_held && [ -n "$W_SLEPT" ] && [ "${wa_n:-0}" -lt $WAKE_TRIES ] && lost_by_itself || return 1
  [ "$(radio_type)" = usb ] || { ! wifi_is_on && ! system_hotspot_recent; }
}
wake_wait() {
  wl_s=$W_SLEPT; wl_off=0; [ "$(radio_type)" = usb ] || wifi_is_on || wl_off=1
  wl_n=0
  while [ $wl_n -lt $((WAKE_WINDOW / 5)) ]; do
    sleep 5; wl_n=$((wl_n + 1))
    [ "$(cat $ST/state 2>/dev/null)" = failed ] || return 0
    wl_t=$(slept_s); [ -n "$wl_t" ] || return 0
    if [ $((wl_t - wl_s)) -ge $WAKE_SHORT ]; then
      echo "$(up_s) 0" > $ST/wake
      log "the device went to sleep right after the hotspot was lost: it will be started again"
      wake_spawn
      return 0
    fi
    [ $wl_off = 1 ] && wifi_is_on && return 0   # by hand: the radio is Android's now
  done
}

# The networks whose internet went through their exit node when the hotspot was lost ($ST/wake_exits: "<group> <node>"):
# the restart is SegAP's own doing, so their devices wait for the node like after any other (TS_GRACE), instead of using
# the normal upstream meanwhile. The cleanup has taken their instances down completely: "netready" says so to ts_main_up,
# which would open the exit with a cleanup of its own. Main mode only: without its namespace there is nothing that
# could hold the packets back in the other.
exits_keep() {
  for ek_d in $TSD/*/; do
    [ "$(cat "$ek_d/route" 2>/dev/null)" = active ] && [ -s "$ek_d/routeip" ] && echo "$(basename "$ek_d") $(cat "$ek_d/routeip")"
  done > $ST/wake_exits
}
exits_back() {
  ts_main && [ -s $ST/wake_exits ] || return 0
  while read -r eb_g eb_ip; do
    [ -s $TSD/$eb_g/slot ] || continue
    echo "$eb_ip" > $TSD/$eb_g/routeip; ts_uptime > $TSD/$eb_g/started
    echo main > $TSD/$eb_g/netready; echo active > $TSD/$eb_g/route
  done < $ST/wake_exits
}

wake_alive() { pid_ok "$(cat $ST/wake.pid 2>/dev/null)" "mh_engine[.]sh wake-start"; }

# Before the cleanup, so that "status" never shows an error in between; it waits for the end of the watchdog.
wake_spawn() {
  setsid sh $ST/mh_engine.sh wake-start </dev/null >/dev/null 2>&1 &
  ws_n=0; while [ $ws_n -lt 20 ] && ! wake_alive; do sleep 0.2; ws_n=$((ws_n + 1)); done
}

# ...and everything it started: it leads its own process group.
wake_kill() {
  we_p=$(cat $ST/wake.pid 2>/dev/null); pid_ok "$we_p" "mh_engine[.]sh wake-start" && kill -TERM -$we_p 2>/dev/null
  pkill -f "mh_engine[.]sh wake-star[t]" 2>/dev/null
  we_n=0; while [ $we_n -lt 10 ] && [ -n "$(pgrep -f "mh_engine[.]sh wake-star[t]")" ]; do sleep 0.2; we_n=$((we_n + 1)); done
  [ $we_n -lt 10 ] || pkill -9 -f "mh_engine[.]sh wake-star[t]" 2>/dev/null
  rm -f $ST/wake.pid
}

# A head unit also ends every app when it goes to sleep, SegAP's too: its notification (with "Stop") and its management
# agent come back with the hotspot. Without them nobody would see, or could end, what happens here.
wake_app() {
  timeout 20 am start-foreground-service -n com.oshri.multihotspot/.service.HotspotService -a com.oshri.multihotspot.WAKE </dev/null >/dev/null 2>&1 &
}

usb_there() { [ -n "$(usb_wifi_ifs; usb_wifi_driverless)" ]; }

# wake_settle: until the device has been awake, and Android's Wi-Fi and the Wi-Fi interfaces have stayed as they are, for
# 8 s (a USB adapter: until it is there), 60 s at most since the last sleep.
wake_settle() {
  wt_n=0; wt_same=0; wt_old=""; wt_s=$W_SLEPT
  while [ $wt_n -lt 30 ] && [ $wt_same -lt 4 ]; do
    sleep 2; wt_n=$((wt_n + 1))
    wake_note
    # (2: the difference of two clocks in whole seconds goes up and down by one)
    [ -n "$W_SLEPT" ] && [ $((W_SLEPT - ${wt_s:-0})) -ge 2 ] && { wt_s=$W_SLEPT; wt_n=0; wt_old=""; }
    wt_new=$(settings get global wifi_on 2>/dev/null; for wt_i in $SYS/class/net/*; do
      is_wifi_if ${wt_i##*/} && echo "$wt_i $(cat $wt_i/ifindex $wt_i/flags 2>/dev/null)"; done)
    if [ "$wt_new" = "$wt_old" ]; then wt_same=$((wt_same + 1)); else wt_same=0; fi
    wt_old=$wt_new
    [ "$(radio_type)" != usb ] || usb_there || wt_same=0
  done
}

wake_start() {
  echo $$ > $ST/wake.pid
  WAKE_RUN=1; W_SLEPT=""; wr_off=0
  wake_app
  wr_n=0; while pid_ok "$(cat $ST/watchdog.pid 2>/dev/null)" "mh_engine[.]sh daemon" && [ $wr_n -lt 90 ]; do sleep 1; wr_n=$((wr_n + 1)); done
  # (start() keeps the log this time.)
  tail -n 400 $ST/engine.log > $ST/engine.log.tmp 2>/dev/null && cat $ST/engine.log.tmp > $ST/engine.log; rm -f $ST/engine.log.tmp
  while true; do
    wake_settle
    wr_t=""; [ -r $ST/wake ] && read -r wr_t wr_n < $ST/wake
    [ -n "$wr_t" ] || { rm -f $ST/wake.pid $ST/wake_exits; exit 0; }   # stopped
    if [ "$(radio_type)" = usb ] && ! usb_there; then
      wr_why=$USB_GONE
      # (Given up before that: it doesn't even show up any more without its driver, although it is still in its socket.)
      case "$(head -n 1 $ST/reason 2>/dev/null)" in "$USB_AGAIN"|"$USB_DEAD") wr_why=$USB_DEAD ;; esac
      break
    fi
    # Off after the last try and on now, without a sleep in between (it sets the count to 0): somebody wants it on. (A
    # USB adapter doesn't mind.)
    [ $wr_n -gt 0 ] && [ $wr_off = 1 ] && wifi_is_on && { wr_why=$RL_WIFI; break; }
    wr_n=$((wr_n + 1)); echo "$wr_t $wr_n" > $ST/wake
    log "starting the hotspot again after the sleep (try $wr_n of $WAKE_TRIES)"
    ( start $ST/cfg ) >/dev/null 2>&1; wr_e=$?
    wake_note   # (the device may have slept again meanwhile)
    [ "$(cat $ST/state 2>/dev/null)" = running ] && { log "the hotspot is back after the sleep"; rm -f $ST/wake.pid $ST/wake_exits; exit 0; }
    [ -r $ST/wake ] && read -r wr_t wr_n < $ST/wake
    wr_why=$(head -n 1 $ST/reason 2>/dev/null)
    [ $wr_e = 2 ] && break   # (no try could be of any use)
    [ $wr_n -gt 0 ] && [ "$wr_why" = "$RL_WIFI" ] && break
    [ $wr_n -lt $WAKE_TRIES ] || { wr_why="The hotspot could not start again after the device woke up ($WAKE_TRIES tries). $wr_why"; break; }
    wr_off=0; [ "$(radio_type)" = usb ] || wifi_is_on || [ -f $ST/wifi_was_on ] || wr_off=1
  done
  log "$wr_why"
  echo failed > $ST/state; echo "$wr_why" > $ST/reason
  rm -f $ST/wake $ST/wake.pid $ST/wake_exits
}

kill_engine_procs() {
  # A start that still runs beside this one (its app was ended meanwhile: the app makes one call at a time) would turn the
  # hotspot on after all. (-9: Android's sh, ended by a TERM, passes it on to its whole process group. "^": not the
  # "su -c ..." around this one.)
  [ "$WAKE_RUN" = 1 ] || for k_p in $(pgrep -f "^[^ ]*sh [^ ]*mh_engine[.]sh start "); do [ "$k_p" = $$ ] || kill -9 "$k_p" 2>/dev/null; done
  for f in watchdog daemon; do
    k_p=$(cat $ST/$f.pid 2>/dev/null); pid_ok "$k_p" "mh_engine[.]sh daemon" && kill "$k_p" 2>/dev/null
    rm -f $ST/$f.pid
  done
  pkill -f "mh_engine[.]sh daemon" 2>/dev/null
  # A start or stop from outside ends the restart after a sleep, and what that may just have started.
  [ "$WAKE_RUN" = 1 ] || { rm -f $ST/wake $ST/wake_exits; wake_kill; pkill -f "mh_engine[.]sh daemon" 2>/dev/null; }
  pkill -f "mh_engine[.]sh wifi-bac[k]" 2>/dev/null
  pkill -f "logcat -T 1 -b main -s hostap[d]" 2>/dev/null
  pkill -f "hostapd $HD/hostapd[.]conf" 2>/dev/null
  # A killed watchdog may have held instance locks; nobody else holds them now (the app's calls are serialized).
  # (A restart after a sleep isn't one of the app's calls: they may be at work. A lock that the watchdog killed above
  # held is broken by whoever needs it next: lock_free.)
  [ "$WAKE_RUN" = 1 ] && return 0
  rm -rf $TSD/*/.lock $TSD/*/.lock.old 2>/dev/null
  rm -rf $ST/acl.lock $ST/acl.lock.old 2>/dev/null
}

# ---------------------------------------------------------------- the radio
# The config's IFACE is a choice (see the top of this file); start() turns it into a real interface:
#   - the S10 has two built-in interfaces: swlan0 works next to the phone's own Wi-Fi (wlan0).
#   - with wlan0 alone (the car's head unit) the hotspot takes the phone's own Wi-Fi interface, so that Wi-Fi is off
#     meanwhile. Android may also unload the driver when it turns Wi-Fi off, and the interface goes with it: SegAP
#     then loads the driver itself, and unloads it again before Android's Wi-Fi comes back (Android loads it anew).
#   - a USB adapter is found by the USB device it belongs to, never by name: its name is the next free wlan<N>, even
#     wlan0 when it is plugged in while the built-in driver isn't loaded.
# While it runs: $ST/iface the interface ("-" = none), $ST/ifindex its number (a replugged adapter gets a new one),
# $ST/radio "<builtin|usb> <broadcom|generic> <own|->" (own = the phone's only Wi-Fi interface, taken from Android),
# $ST/wifi_module "<module> <file>" the driver SegAP loaded ($ST/wifi_ko: kept for next time), $ST/channel the channel the driver moved to by itself.

radio_type() {  # builtin | usb
  rt_t=""; [ -r $ST/radio ] && read -r rt_t rt_x < $ST/radio
  [ -n "$rt_t" ] || case "$(cfg IFACE)" in usb|usb:*) rt_t=usb ;; *) rt_t=builtin ;; esac
  echo "$rt_t"
}
# Not Broadcom's driver: the helper's nl80211 functions instead of the firmware's variables.
radio_generic() { rg_t=""; rg_k=""; [ -r $ST/radio ] && read -r rg_t rg_k rg_x < $ST/radio; [ "$rg_k" = generic ]; }
# The interface is SegAP's alone while the hotspot runs: a USB adapter, or the phone's only one, taken from Android.
radio_held() { rh_a=""; rh_o=""; [ -r $ST/radio ] && read -r rh_a rh_k rh_o < $ST/radio; [ "$rh_a" = usb ] || [ "$rh_o" = own ]; }
# ...but Android's own hotspot has started on that one meanwhile: hands off the interface.
radio_taken() { radio_held && [ "$rh_a" != usb ] && system_hotspot_running; }

is_wifi_if() {
  case "$1" in p2p*|aware*|wifi-aware*|nan*) return 1 ;; esac
  [ -e $SYS/class/net/$1/phy80211 ] || [ -d $SYS/class/net/$1/wireless ] || grep -qx 'DEVTYPE=wlan' $SYS/class/net/$1/uevent 2>/dev/null
}

# usb_if <iface>: it belongs to a USB device.
usb_if() {
  for ui_d in $SYS/bus/usb/devices/*/net/$1; do [ -e "$ui_d" ] && return 0; done
  return 1
}

if_driver() { sed -n 's/^DRIVER=//p' $SYS/class/net/$1/device/uevent 2>/dev/null | head -1; }

# perm_mac <iface>: the radio's permanent address, whatever the interface uses now. A driver may not name one: then the
# interface's own, which start() notes before it sets the hotspot's ($ST/usb_macs: "<boot> <ifindex> <mac>").
perm_mac() {
  pm_m=""; [ -r $SYS/class/net/$1/phy80211/macaddress ] && read -r pm_m < $SYS/class/net/$1/phy80211/macaddress
  case "$pm_m" in ''|00:00:00:00:00:00)
    if [ "$(cat $SYS/class/net/$1/addr_assign_type 2>/dev/null)" = 0 ]; then pm_m=$(cat $SYS/class/net/$1/address 2>/dev/null)
    else pm_m=$(grep "^$(this_boot) $(cat $SYS/class/net/$1/ifindex 2>/dev/null) " $ST/usb_macs 2>/dev/null | tail -n 1 | cut -d' ' -f3); fi ;;
  esac
  is_mac "$pm_m" && echo "$pm_m" | tr 'A-F' 'a-f'
}
this_boot() { tb_b=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null); echo "${tb_b:--}"; }
note_usb_mac() {
  [ "$(cat $SYS/class/net/$1/addr_assign_type 2>/dev/null)" = 0 ] || return 0
  { grep "^$(this_boot) " $ST/usb_macs 2>/dev/null; echo "$(this_boot) $(cat $SYS/class/net/$1/ifindex) $(cat $SYS/class/net/$1/address)"; } > $ST/usb_macs.new
  mv $ST/usb_macs.new $ST/usb_macs
}

# usb_dev_id <USB device's sysfs dir> -> ud_id "vid:pid", ud_name (may be empty).
usb_dev_id() {
  [ -r "$1/idVendor" ] && [ -r "$1/idProduct" ] || return 1
  ud_v=""; ud_p=""; ud_m=""; ud_name=""
  read -r ud_v < "$1/idVendor"; read -r ud_p < "$1/idProduct"
  ud_id=$ud_v:$ud_p
  [ -r "$1/manufacturer" ] && read -r ud_m < "$1/manufacturer"
  [ -r "$1/product" ] && read -r ud_name < "$1/product"
  case "$ud_name" in "$ud_m"*) ;; *) ud_name="$ud_m${ud_name:+ $ud_name}" ;; esac
  return 0
}

# usb_wifi_ifs: the plugged-in USB Wi-Fi adapters that have a driver: "<iface> <mac|-> <driver|-> <vid:pid> <name>".
usb_wifi_ifs() {
  for uw_i in $SYS/bus/usb/devices/*/net/*; do
    [ -e "$uw_i" ] || continue
    uw_n=${uw_i##*/}
    is_wifi_if "$uw_n" || continue
    # The interface sits under the USB interface (1-1:1.0) or, with some drivers, under the device itself (1-1).
    uw_d=${uw_i%/net/*}; uw_b=${uw_d##*/}
    usb_dev_id "${uw_d%/*}/${uw_b%%:*}" || continue
    uw_m=$(perm_mac "$uw_n"); uw_r=$(if_driver "$uw_n")
    printf '%s\n' "$uw_n ${uw_m:--} ${uw_r:--} $ud_id $ud_name"
  done
}

# usb_wifi_known <vid:pid> <name>: a Wi-Fi adapter, going by its USB ids. The makers' other products (Ethernet and
# Bluetooth adapters, card readers, hubs) share the vendor ids, so most entries name products. The "disk" ids are
# adapters that first show up as a drive with their Windows driver.
usb_wifi_known() {
  case "$1" in
    303a:*|2001:3c05) return 1 ;;                                            # Espressif boards; D-Link DUB-E100 (Ethernet)
    0bda:0179|0bda:018a|0bda:0811|0bda:082[13]|0bda:1a2b|0bda:172[45]|0bda:317f) return 0 ;;        # Realtek
    0bda:81[789][0-9a-f]|0bda:871[23]|0bda:881[1-3abc]|0bda:882[12]|0bda:885[0-9a-c]|0bda:8912) return 0 ;;
    0bda:a8[58][0-9a-f]|0bda:b7[1-3][0-9a-f]|0bda:b8[1-5][0-9a-f]|0bda:c8[1-5][0-9a-f]|0bda:d723|0bda:f179|0bda:35b[2c]) return 0 ;;
    148f:*) return 0 ;;                                                      # Ralink
    0e8d:76[0-9a-f][0-9a-f]|0e8d:7902|0e8d:792[125]|0e8d:7961|0e8d:2870) return 0 ;;                   # MediaTek
    0cf3:100[26]|0cf3:1010|0cf3:701[05]|0cf3:9170|0cf3:9271|0cf3:937[45]|0cf3:20ff|0cf3:b00[0-9]) return 0 ;;  # Atheros
    a69c:*|368b:*) return 0 ;;                                               # AIC
    2357:01[0-9a-f][0-9a-f]|35bc:01[0-9a-f][0-9a-f]|2c4e:01[0-9a-f][0-9a-f]) return 0 ;;                 # TP-Link, Mercusys
    2001:33[0-9a-f][0-9a-f]|2001:3c[0-9a-f][0-9a-f]|2001:3d0[0-9a-f]) return 0 ;;                       # D-Link
    0846:9[0-9a-f][0-9a-f][0-9a-f]|2604:00[0-9a-f][0-9a-f]|7392:[67ab][0-9a-f][0-9a-f][0-9a-f]) return 0 ;; # Netgear, Tenda, Edimax
    0b05:17[abde][0-9a-f]|0b05:184[01c]|0b05:185[23]|0b05:187[04]|0b05:18f[01]|0b05:1997|0b05:19aa|0b05:1a62) return 0 ;;    # ASUS
  esac
  case "$2" in *802.11*|*WLAN*) return 0 ;; esac
  return 1
}

# usb_wifi_driverless: "<vid:pid> <name>" of each plugged-in USB Wi-Fi adapter this device has no driver for.
usb_wifi_driverless() {
  for dl_d in $SYS/bus/usb/devices/*; do
    dl_b=${dl_d##*/}
    case "$dl_b" in *:*) continue ;; esac
    usb_dev_id "$dl_d" && { usb_wifi_known "$ud_id" "$ud_name" || [ -n "$(usb_driver_for "$ud_id")" ]; } || continue
    dl_net=0
    for dl_n in "$dl_d"/net/* "$dl_d":*/net/*; do [ -e "$dl_n" ] && dl_net=1; done
    # Bluetooth alone (a combined chip has other parts too): not a Wi-Fi adapter.
    dl_bt=0; dl_o=0
    for dl_c in "$dl_d":*/bInterfaceClass; do
      [ -r "$dl_c" ] || continue
      read -r dl_v < "$dl_c"; if [ "$dl_v" = e0 ]; then dl_bt=1; else dl_o=1; fi
    done
    [ $dl_net = 1 ] || { [ $dl_bt = 1 ] && [ $dl_o = 0 ]; } || printf '%s\n' "$ud_id $ud_name"
  done
}

# own_wifi_if: the interface of the phone's own Wi-Fi - wlan0, unless a USB adapter had the name first.
own_wifi_if() {
  [ -e $SYS/class/net/wlan0 ] && ! usb_if wlan0 && { echo wlan0; return 0; }
  for ow_i in $SYS/class/net/wlan*; do
    ow_n=${ow_i##*/}
    [ -e "$ow_i" ] && is_wifi_if "$ow_n" && ! usb_if "$ow_n" && { echo "$ow_n"; return 0; }
  done
  return 1
}
has_swlan0() { [ -d $SYS/class/net/swlan0 ] && ! usb_if swlan0; }

# The names the built-in Wi-Fi needs: an adapter that took one gets another.
usb_free_names() {
  for un_i in wlan0 swlan0; do
    usb_if $un_i || continue
    un_n=0; while [ -e $SYS/class/net/wusb$un_n ]; do un_n=$((un_n + 1)); done
    ip link set $un_i down
    if ip link set $un_i name wusb$un_n; then log "USB Wi-Fi adapter $un_i is now called wusb$un_n"; else log "couldn't rename the USB Wi-Fi adapter $un_i"; fi
  done
}

# ap_mode <iface>: 1 = it can run an access point, 0 = it can't, "-" = not known.
ap_mode() {
  am_w=$(wl_helper); am_v=""
  [ -n "$am_w" ] && am_v=$("$am_w" -a "$1" 2>/dev/null | sed -n 's/^AP \([01]\) .*/\1/p')
  echo "${am_v:--}"
}

# radio_pick: the config's IFACE -> RADIO (builtin|usb), IF, and ALONE=1 when the hotspot takes the phone's only Wi-Fi
# interface (IF comes from own_claim then, once Wi-Fi is off). Fails with the reason in R_WHY.
radio_pick() {
  RADIO=builtin; ALONE=0; IF=""; R_WHY=""
  rp_c=$(cfg IFACE)
  case "$rp_c" in
    usb|usb:*) RADIO=usb; usb_free_names; usb_pick; return ;;
    swlan0) if has_swlan0; then IF=swlan0; return 0; fi ;;
    wlan0) if has_swlan0 && [ -d $SYS/class/net/wlan0 ] && ! usb_if wlan0; then IF=wlan0; return 0; fi ;;
    *) IF=$rp_c; [ -n "$IF" ] && [ -d $SYS/class/net/$IF ] && return 0; R_WHY="interface $IF not found"; return 1 ;;
  esac
  ALONE=1
}

# usb_look: a USB adapter with an interface that fits the config -> IF. Else up_no names one without an access point
# mode, and up_other=1 says that there is one with another address than the chosen.
usb_look() {
  usb_wifi_ifs > $ST/adapters
  while read -r up_i up_a up_d up_id up_n; do
    [ -z "$up_m" ] || [ "$up_a" = "$up_m" ] || { up_other=1; continue; }
    if [ "$(ap_mode "$up_i")" = 0 ]; then up_no=${up_n:-$up_id}; continue; fi
    IF=$up_i
    log "USB Wi-Fi adapter: $up_i ($up_a, ${up_n:-$up_id}, driver $up_d)"
    break
  done < $ST/adapters
  rm -f $ST/adapters
  [ -n "$IF" ]
}

usb_pick() {
  up_c=$(cfg IFACE); up_m=${up_c#usb}; up_m=${up_m#:}
  up_no=""; up_other=0
  usb_look && return 0
  [ -n "$DRV_ERR" ] && log "the app could not install its USB Wi-Fi drivers: $DRV_ERR"
  # An adapter without a driver: SegAP may have one. (A driver kept from the last run is of no use now; it isn't tried
  # again if it did bring an interface, only not the right one - unless an adapter that came later is without one: with a
  # driver that needs firmware, only those that were there at its start get any.)
  kp_done=" "
  if [ -s $ST/usb_modules ]; then
    [ -n "$up_no" ] || [ $up_other = 1 ] && kp_done=" $(tr '\n' ' ' < $ST/usb_modules)"
    for kp_x in $(usb_wifi_driverless | cut -d' ' -f1); do
      kp_x=$(usb_driver_for "$kp_x" | awk 'NF > 7 { print $2 }')
      case "$kp_done" in *" $kp_x "*) kp_done=" " ;; esac
    done
    usb_drv_unload
  fi
  kp_none=""; kp_why=""; kp_t=$(date +%s)
  # Some adapters start anew when their driver is unloaded (at the last stop, say), and are away for 2 or 3 seconds.
  # Others that are plugged in say nothing about it.
  kp_n=0
  while [ -r $DRV/index ] && ! usb_drv_waits && [ $kp_n -lt 4 ]; do
    sleep 1; kp_n=$((kp_n + 1))
    usb_free_names; usb_look && return 0
  done
  usb_wifi_driverless > $ST/driverless
  while read -r kp_id kp_n <&3; do
    kp_l=$(usb_driver_for "$kp_id")
    [ -n "$kp_l" ] || { [ -n "$kp_none" ] || kp_none="${kp_n:+$kp_n, }$kp_id"; continue; }
    kp_x=$(echo "$kp_l" | cut -d' ' -f2)
    case "$kp_done" in *" $kp_x "*) continue ;; esac
    [ $(($(date +%s) - kp_t)) -lt $DRV_TIME ] || { log "no time left to try the driver $kp_x"; break; }
    kp_done="$kp_done$kp_x "
    usb_drv_load $kp_l; kp_r=$?
    [ $kp_r = 0 ] && { rm -f $ST/driverless; return 0; }
    [ -n "$kp_why" ] || kp_why=$R_WHY
    [ $kp_r = 2 ] && { rm -f $ST/driverless; return 1; }
  done 3< $ST/driverless
  rm -f $ST/driverless
  if [ -n "$up_no" ]; then
    R_WHY="The USB Wi-Fi adapter ($up_no) can't run a hotspot: its driver has no access point mode."
  elif [ -n "$kp_why" ]; then
    R_WHY=$kp_why
  elif [ -n "$kp_none" ]; then
    kp_own="has none for its system ($(kernel_release))"
    [ -n "$DRV_ERR" ] && kp_own="could not install its own drivers: $DRV_ERR"
    R_WHY="This device has no driver for the USB Wi-Fi adapter that is plugged in ($kp_none), and SegAP $kp_own."
  elif [ $up_other = 1 ]; then
    R_WHY="The chosen USB Wi-Fi adapter ($up_m) is not plugged in. Another one is: choose it, or \"any adapter\"."
  else
    R_WHY="No USB Wi-Fi adapter is plugged in."
  fi
  return 1
}

# ---- drivers for USB adapters
# The app puts the driver files (kernel modules) that fit this device's kernel in $DRV, with $DRV/index
# (<module>: the name inside the file, as in /proc/modules):
#   <kernel release> <module> <file> <sha256> <modules it needs, csv|-> <usb ids vid:pid, csv|-> <chip> [<firmware>]
# <firmware>: the files the kernel reads for this module, csv of <path below $DRV/fw>=<sha256> (see "firmware" below).
# No such folder: SegAP has none for this device. They are loaded only by a start that needs one, and unloaded when the
# hotspot ends. $ST/usb_modules: what SegAP loaded, in load order.
# A bad driver can crash the kernel, and the device restarts then. $ST/drv_try has a line "<boot id> <module>" for a
# driver from before it is loaded until it has run for a minute or is unloaded: found after a restart, a start that wants
# this driver fails instead, once - and a restart after a sleep fails every time: only a person tries it again. "<boot
# id> <module> crashed": insmod was killed or hangs. Nothing touches that driver until the device restarts. A driver that
# is trusted gets its line back while the hotspot ends (drv_leave): it may crash when its adapter goes down, too.

# drv_noted <module>: its line.
drv_noted() { awk -v m="$1" '$2 == m { print; exit }' $ST/drv_try 2>/dev/null; }
drv_crashed() { [ "$(drv_noted "$1")" = "$(this_boot) $1 crashed" ]; }

# drv_note <module> [crashed]: write its line, in place of an older one. The caller syncs.
drv_note() {
  { awk -v m="$1" '$2 != m' $ST/drv_try 2>/dev/null; echo "$(this_boot) $1${2:+ $2}"; } > $ST/drv_try.new
  [ -s $ST/drv_try.new ] && mv $ST/drv_try.new $ST/drv_try
}

# drv_forget <module>...: remove the lines of these, from the disk too: the power may go right after a stop.
drv_forget() {
  [ $# -gt 0 ] && [ -f $ST/drv_try ] || return 0
  awk -v l=" $* " '!index(l, " " $2 " ")' $ST/drv_try > $ST/drv_try.new || { rm -f $ST/drv_try.new; return 0; }   # (disk full: keep all)
  if [ -s $ST/drv_try.new ]; then mv $ST/drv_try.new $ST/drv_try; else rm -f $ST/drv_try $ST/drv_try.new; fi
  sync
}

# drv_unloaded: forget the drivers of this boot that aren't loaded any more.
drv_unloaded() {
  [ -f $ST/drv_try ] || return 0
  du_l=""
  while read -r du_b du_m du_x; do
    [ "$du_b" = "$(this_boot)" ] && [ -z "$du_x" ] && ! mod_loaded "$du_m" && du_l="$du_l $du_m"
  done < $ST/drv_try
  drv_forget $du_l
}

# drv_trust <iface>: the hotspot has run on it for a minute. A "crashed" driver that runs it was only slow.
drv_trust() {
  [ -f $ST/drv_try ] || return 0
  dt_l=""
  while read -r dt_b dt_m dt_x; do
    [ "$dt_b" = "$(this_boot)" ] || continue
    [ -z "$dt_x" ] || drv_runs "$dt_m" "$1" || continue
    dt_l="$dt_l $dt_m"
  done < $ST/drv_try
  drv_forget $dt_l
}

# drv_leave: before the adapter's interface goes down and its driver is unloaded. (The last one in the list is the
# adapter's driver, the others are what that one needs. One that crashed isn't touched.) dv_new: the line is from here,
# see usb_drv_unload.
drv_leave() {
  [ -s $ST/usb_modules ] || return 0
  dv_m=""
  while read -r dv_x; do mod_loaded "$dv_x" && dv_m=$dv_x; done < $ST/usb_modules
  [ -n "$dv_m" ] && [ -z "$(drv_noted "$dv_m")" ] || return 0
  dv_new=$dv_m
  drv_note "$dv_m"; sync
}

# drv_runs <module> <iface>: the interface's driver is in that module.
drv_runs() { [ -e "$SYS/module/$1/drivers/usb:$(if_driver "$2")" ]; }

kernel_release() { kr_r=$(cat $PROCSYS/kernel/osrelease 2>/dev/null); echo "${kr_r:-$(uname -r)}"; }

# Firmware: some adapters get their program from a file, which the kernel reads when their driver starts them. It looks
# in /vendor/firmware, then in the folder that $FWP names. That is SegAP's only from right before such a driver is loaded
# until the adapter has its interface, or the start gives up. $ST/fw_path holds "<boot id> <pid>" and the value from
# before (a "." behind it) until that is back: whoever finds it after a killed start puts it back. The start itself
# knows the value (fs_set, fs_old), even if a stop or status has removed the note meanwhile.
# The drivers keep the firmware in memory for "interface up" and the end of a sleep. Only an adapter that is plugged in
# again (or had no power during the sleep) needs the file again, and it doesn't get it: it has no interface then, the
# hotspot ends as for any unplugged adapter, and the next start loads the driver anew.
FWP=$SYS/module/firmware_class/parameters/path
fs_set=""
NL='
'

# fw_path_now: the kernel's value -> fp_v. (The kernel adds one line end; any other is part of the value.)
fw_path_now() { { fp_v=$(cat $FWP; echo .); } 2>/dev/null; fp_v=${fp_v%.}; fp_v=${fp_v%"$NL"}; }
fw_path_ours() { [ "$fp_v" = "$DRV/fw" ] || [ "$fp_v" = "$ST/fw" ]; }
# fw_path_write <value>: writing nothing at all would change nothing, so "empty" is one zero byte.
fw_path_write() { { if [ -n "$1" ]; then printf '%s' "$1" > $FWP; else printf '\0' > $FWP; fi; } 2>/dev/null; }

# fw_path_set <firmware>: the kernel finds these files from now on. If the device has another folder there, ours is
# $ST/fw, with links to both. (Only root can follow them: the kernel opens a firmware with the rights of the process that
# caused the request, and $ST is closed to others. So the value goes back as early as possible: see usb_drv_try.)
fw_path_set() {
  fw_path_back || return 1
  fw_path_now; fs_old=$fp_v; fs_d=$DRV/fw
  fw_path_ours && fs_old=""   # (left behind without a note)
  [ -z "$fs_old" ] || log "this device's own firmware folder: $fs_old"
  case "$fs_old" in
    ""|/vendor/firmware|/vendor/firmware/) ;;   # (searched first anyway)
    *)
      fs_d=$ST/fw; fs_l=.
      rm -rf $ST/fw; mkdir $ST/fw || return 1
      for fs_f in $(echo "$1" | tr ',' ' '); do
        fs_f=${fs_f%=*}
        case "$fs_f" in */*) mkdir -p "$ST/fw/${fs_f%/*}"; fs_l="$fs_l ${fs_f%/*}" ;; esac
        ln -s "$DRV/fw/$fs_f" "$ST/fw/$fs_f"
      done
      for fs_f in $fs_l; do ln -s "$fs_old/$fs_f"/* "$ST/fw/$fs_f/" 2>/dev/null; done ;;   # (not over ours)
  esac
  # (Moved into place: a status may look at any time, and would take an empty note for an old one.)
  printf '%s\n' "$(this_boot) $$" "$fs_old." > $ST/fw_path.new || { rm -rf $ST/fw_path.new $ST/fw; return 1; }
  fs_set=1
  trap 'fw_path_back; exit 1' HUP INT TERM
  mv $ST/fw_path.new $ST/fw_path
  fw_path_write "$fs_d"; fw_path_now
  [ "$fp_v" = "$fs_d" ] && return 0
  fw_path_back
  return 1
}

# fw_path_back: the value from before, unless someone else has changed it since.
fw_path_back() {
  if [ -n "$fs_set" ]; then fo_b=$(this_boot); fo_v=$fs_old
  else
    [ -f $ST/fw_path ] || return 0
    read -r fo_b fo_p < $ST/fw_path
    fo_v=$(sed 1d $ST/fw_path); fo_v=${fo_v%.}
  fi
  if [ "$fo_b" = "$(this_boot)" ]; then   # (a restart of the device resets it)
    fw_path_now
    if fw_path_ours; then
      fw_path_write "$fo_v"; fw_path_now
      [ "$fp_v" = "$fo_v" ] || { log "couldn't put the kernel's firmware folder back (${fo_v:-none})"; return 1; }
    fi
  fi
  rm -rf $ST/fw_path $ST/fw_path.new $ST/fw
  fs_set=""
  trap - HUP INT TERM
}

# fw_path_left: ...only if the start that set it is gone.
fw_path_left() {
  [ -f $ST/fw_path ] || return 0
  read -r fl_b fl_p < $ST/fw_path
  pid_ok "$fl_p" "mh_engine[.]sh start " || pid_ok "$fl_p" "mh_engine[.]sh wake-start " || fw_path_back
}

# usb_driver_for <vid:pid>: the index line of its driver for this device's kernel, or nothing.
usb_driver_for() {
  [ -r $DRV/index ] || return 0
  awk -v k="$(kernel_release)" -v u="$1" '{ sub(/\r$/, ""); $1 = $1 }
    $1 == k { n = split($6, a, ","); for (i = 1; i <= n; i++) if (a[i] == u) { print; exit } }' $DRV/index
}

# usb_drv_waits [<module>]: an adapter without an interface is plugged in, for which SegAP has a driver (this one).
usb_drv_waits() {
  for uw_x in $(usb_wifi_driverless | cut -d' ' -f1); do
    uw_m=$(usb_driver_for "$uw_x" | cut -d' ' -f2)
    [ -n "$uw_m" ] && [ "$uw_m" = "${1:-$uw_m}" ] && return 0
  done
  return 1
}

# usb_drv_files <module>: "<module> <file> <sha256> [<firmware>]" of what it needs and then itself, in load order ("-" =
# no such line).
usb_drv_files() {
  awk -v k="$(kernel_release)" -v m="$1" '
    function add(x,  a, n, i) {
      if (x in seen) return
      seen[x] = 1; n = split(needs[x], a, ",")
      for (i = 1; i <= n; i++) if (a[i] != "" && a[i] != "-") add(a[i])
      print x, (x in file) ? file[x] : "- -"
    }
    { sub(/\r$/, "") }
    $1 == k && !($2 in file) { file[$2] = $3 " " $4 (NF > 7 ? " " $8 : ""); needs[$2] = $5 }
    END { add(m) }' $DRV/index
}

# usb_drv_load <index line>: load that driver and wait for the adapter's interface -> IF. Else everything is unloaded
# again: 1 = R_WHY, or none if an interface came that doesn't fit (see usb_look); 2 = no other driver may be tried now.
usb_drv_load() {
  kmsg_mark
  usb_drv_try "$@"; kl_e=$?
  fw_path_back
  [ $kl_e != 0 ] || DRV_NEW=1   # (for the rest of this start)
  return $kl_e
}
usb_drv_try() {
  kl_m=$2; kl_c=$7; kl_k=$(mod_of "$2"); R_WHY=""   # (kl_k: as /proc/modules spells it)
  drv_crashed "$kl_k" && { drv_dead "$kl_m"; return 2; }
  kl_b=$(drv_noted "$kl_k"); kl_b=${kl_b%% *}
  if [ -n "$kl_b" ] && [ "$kl_b" != "$(this_boot)" ]; then
    if [ "$WAKE_RUN" = 1 ]; then
      log "the device restarted while $kl_m was in use: not loaded without a person"
      R_WHY="The device restarted while SegAP used the driver for this adapter ($kl_c), so the hotspot did not start again by itself."
      NO_TRY=1
      return 2
    fi
    drv_forget "$kl_k"
    log "the device restarted while $kl_m was in use: not loaded this time"
    R_WHY="The device restarted while SegAP used the driver for this adapter ($kl_c). Start again to try it once more."
    return 2
  fi
  kl_had=$(usb_wifi_ifs | cut -d' ' -f1); kl_new=0; kl_r=0; kl_fw=0
  usb_drv_files "$kl_m" > $ST/drv_files
  while read -r kl_x kl_f kl_s kl_w <&4; do
    usb_drv_insmod "$kl_x" "$kl_f" "$kl_s" "$kl_w"; kl_r=$?
    [ $kl_r = 0 ] || break
  done 4< $ST/drv_files
  rm -f $ST/drv_files
  [ $kl_r = 0 ] || { usb_drv_unload; return $kl_r; }
  # Some adapters restart with their firmware first. (Someone else's driver had its chance before.)
  kl_n=0; kl_g=0; kl_p=0; kl_max=20; [ $kl_new = 1 ] || kl_max=3
  while [ $kl_n -lt $kl_max ] || { [ $kl_g -gt 0 ] && [ $kl_n -lt $((kl_max + 5)) ]; }; do
    sleep 1; kl_n=$((kl_n + 1))
    # An adapter that is there has been given its firmware by now, or never gets it: only one that is away still needs the
    # folder, when it comes back. If the device has a folder of its own, that one goes back now.
    if [ -n "$fs_set" ] && [ "$fs_d" = $ST/fw ]; then
      if usb_drv_waits "$kl_m"; then kl_p=$((kl_p + 1)); else kl_p=0; fi
      [ $kl_p != 2 ] || fw_path_back
    fi
    kl_i=$(usb_wifi_ifs | cut -d' ' -f1)
    [ -n "$kl_i" ] && [ "$kl_i" != "$kl_had" ] || { kl_g=0; continue; }
    kl_g=$((kl_g + 1)); [ $kl_g -ge 2 ] || continue
    usb_free_names
    usb_look && { log "the driver $kl_m is ready after ${kl_n}s: $IF"; return 0; }
    [ $kl_g -ge 5 ] && break   # (a second adapter with the same driver may come a moment later)
  done
  if [ $kl_g = 0 ]; then
    log "no interface ${kl_n}s after loading $kl_m"
    R_WHY="SegAP loaded the driver for the USB Wi-Fi adapter ($kl_c), but the adapter did not start with it. Unplug it, plug it in again, then start again."
    kl_i=""; [ $kl_fw = 0 ] || kl_i=$(fw_trouble)
    if [ -n "$kl_i" ]; then
      log "kernel: $kl_i"
      R_WHY="The USB Wi-Fi adapter ($kl_c) did not start: this device's system could not read the firmware that SegAP has for it. See Log for details."
    fi
  else
    log "$kl_m: not the adapter to use"
  fi
  usb_drv_unload
  return 1
}

drv_dead() {
  log "$1 crashed or hangs since it was loaded: left alone until the device restarts"
  R_WHY="The driver for the USB Wi-Fi adapter ($kl_c) crashed or hangs. Restart the device before you use this adapter again."
  NO_TRY=1
}

# fw_trouble: what the kernel said about a firmware that it couldn't read, since $kl_d: the last line of its log before
# the driver was loaded.
fw_trouble() {
  dmesg 2>/dev/null | L="$kl_d" awk 'f && /no firmware found|[Ff]ailed to read firmware|loading .*\/fw\/.* failed/ { l = $0 }
    $0 == ENVIRON["L"] { f = 1; l = "" }
    END { print substr(l, 1, 200) }'
}

# drv_file_ok <file below $DRV> <sha256>
drv_file_ok() { [ -f "$DRV/$1" ] && [ "$(sha256sum < "$DRV/$1" | cut -d' ' -f1)" = "$2" ]; }

# usb_drv_insmod <module> <file> <sha256> [<firmware>]: load one file (kl_* from usb_drv_load). A module that is there
# already isn't SegAP's: used as it is, and never unloaded.
usb_drv_insmod() {
  set -- "$(mod_of "$1")" "$2" "$3" "$4"   # (as /proc/modules spells it)
  drv_crashed "$1" && { drv_dead "$1"; return 2; }
  mod_loaded "$1" && { log "$1 is loaded already"; return 0; }
  # (mac80211 needs it only where the kernel has no AES-CCM of its own.)
  [ "$1" = ccm ] && grep -q ': ccm(aes)$' $CRYPTO 2>/dev/null && { log "$1 is not needed"; return 0; }
  ki_f=""; drv_file_ok "$2" "$3" || ki_f=$2
  for ki_w in $(echo "$4" | tr ',' ' '); do drv_file_ok "fw/${ki_w%=*}" "${ki_w##*=}" || ki_f=fw/${ki_w%=*}; done
  if [ -n "$ki_f" ]; then
    log "driver file of $1 missing or changed ($ki_f)"
    R_WHY="SegAP's driver for the USB Wi-Fi adapter ($kl_c) is missing or damaged on this device${DRV_ERR:+ and could not be installed again: $DRV_ERR}. Update or reinstall the app."
    return 1
  fi
  if [ -n "$4" ]; then
    kl_fw=1; kl_d=$(dmesg 2>/dev/null | tail -n 1)
    fw_path_set "$4" || {
      log "the kernel does not take a firmware folder ($FWP)"
      R_WHY="The driver for the USB Wi-Fi adapter ($kl_c) needs a firmware file, and this device's system doesn't let SegAP say where it is."
      return 1
    }
  fi
  [ $kl_new = 1 ] || { kl_new=1; drv_note "$kl_k"; }
  echo "$1" >> $ST/usb_modules
  sync
  log "loading $1 ($2)"
  rm -f $ST/drv.rc
  { insmod "$DRV/$2" 2> $ST/drv.out; echo $? > $ST/drv.rc; } </dev/null >/dev/null 2>&1 &
  # (An adapter that doesn't answer can keep it for 17 s.)
  ki_n=0; while [ ! -s $ST/drv.rc ] && [ $ki_n -lt 90 ]; do sleep 0.5; ki_n=$((ki_n + 1)); done
  ki_r=$(cat $ST/drv.rc 2>/dev/null); ki_o=$(head -n 1 $ST/drv.out 2>/dev/null | cut -c 1-120)
  rm -f $ST/drv.rc $ST/drv.out
  if [ "$ki_r" = 0 ]; then
    mod_loaded "$1" || log "warning: $2 is not called $1: it can't be unloaded"
    return 0
  fi
  log "insmod $1: ${ki_r:-no answer} $ki_o"
  if [ -z "$ki_r" ] || [ "$ki_r" -ge 128 ]; then   # (killed: the kernel crashed in it, and may restart in seconds)
    drv_note "$kl_k" crashed; [ "$1" = "$kl_k" ] || drv_note "$1" crashed
    sync; drv_dead "$1"
    return 2
  fi
  # Refused: nothing to unload.
  sed '$d' $ST/usb_modules > $ST/usb_modules.new; mv $ST/usb_modules.new $ST/usb_modules
  mod_loaded "$1" && return 0   # (loaded by someone else meanwhile)
  R_WHY="This device's system refused the driver for the USB Wi-Fi adapter ($kl_c): ${ki_o:-error $ki_r}"
  return 1
}

# usb_drv_unload: unload what SegAP loaded, the last one first, never under hostapd. What stays loaded stays noted. A
# driver that crashed isn't touched, nor what was loaded before it (it may need that).
usb_drv_unload() {
  [ -f $ST/usb_modules ] || return 0
  drv_leave
  hostapd_end
  ku_l=""; while read -r ku_m; do ku_l="$ku_m $ku_l"; done < $ST/usb_modules
  ku_left=""; ku_max=10; ku_dead=""
  for ku_m in $ku_l; do
    mod_loaded "$ku_m" || continue
    drv_crashed "$ku_m" && ku_dead=$ku_m
    [ -z "$ku_dead" ] || { log "driver $ku_m not unloaded: $ku_dead crashed or hangs"; ku_left="$ku_m $ku_left"; continue; }
    for ku_i in $(usb_wifi_ifs | cut -d' ' -f1); do
      drv_runs "$ku_m" "$ku_i" && ip link set $ku_i down 2>/dev/null
    done
    # (Still in its insmod, whose start was ended: that has to be over first.)
    ku_n=0; while mod_loading "$ku_m" && [ $ku_n -lt 50 ]; do sleep 0.5; ku_n=$((ku_n + 1)); done
    ku_n=0
    while mod_loaded "$ku_m" && [ $ku_n -lt $ku_max ] && [ -z "$(hostapd_pid)" ]; do
      rmmod "$ku_m" 2>/dev/null
      mod_loaded "$ku_m" || break
      sleep 0.5; ku_n=$((ku_n + 1))
    done
    if mod_loaded "$ku_m"; then log "couldn't unload the driver $ku_m"; ku_left="$ku_m $ku_left"; ku_max=1
    else log "driver $ku_m unloaded"; fi
  done
  if [ -n "$ku_left" ]; then for ku_m in $ku_left; do echo "$ku_m"; done > $ST/usb_modules
  else rm -f $ST/usb_modules; fi
  drv_unloaded
  # Still loaded, and nothing happened: trusted as before.
  [ -z "$dv_new" ] || drv_crashed "$dv_new" || drv_forget "$dv_new"
  dv_new=""
}

# A restart whose new config ($CFG) runs on a USB adapter too: the driver stays loaded.
usb_drv_keep() { case "$(sed -n 's/^IFACE=//p' "$CFG/engine.conf" 2>/dev/null | head -1)" in usb|usb:*) return 0 ;; esac; return 1; }

# ---- the phone's only Wi-Fi interface: taken from Android, given back as Android expects it

mod_loaded() { grep -q "^$1 " $MODULES 2>/dev/null; }
mod_loading() { grep -q "^$1 .* Loading " $MODULES 2>/dev/null; }
mod_of() { mo_b=${1##*/}; echo "${mo_b%.ko}" | tr - _; }

# hal_kos: the driver files Android's Wi-Fi code loads and unloads (their paths are strings in it).
hal_kos() {
  for hk_l in $WIFI_HAL; do
    [ -r "$hk_l" ] && tr -c 'A-Za-z0-9_./-' '\n' < "$hk_l" | grep '^/.*[.]ko$'
  done
}

# wifi_ko: the file of the Wi-Fi driver Android unloaded: the one its own code names, best one whose module went away
# (OM_BEFORE = the modules from before Wi-Fi went off); else that module's file, wherever this device keeps it.
wifi_ko() {
  wk_gone=" "; for wk_m in $OM_BEFORE; do mod_loaded "$wk_m" || wk_gone="$wk_gone$wk_m "; done
  wk_f=""
  for wk_p in $(hal_kos); do
    [ -r "$wk_p" ] || continue
    case "$wk_gone" in *" $(mod_of "$wk_p") "*) echo "$wk_p"; return 0 ;; esac
    [ -n "$wk_f" ] || wk_f=$wk_p
  done
  [ -n "$wk_f" ] || wk_f=$(cat $ST/wifi_ko 2>/dev/null)   # the one that worked last time
  [ -n "$wk_f" ] && [ -r "$wk_f" ] && { echo "$wk_f"; return 0; }
  for wk_m in $wk_gone; do
    wk_p=$(timeout 5 find $KO_DIRS -name "$(echo "$wk_m" | tr _ '?').ko" 2>/dev/null | head -1)
    [ -n "$wk_p" ] && { echo "$wk_p"; return 0; }
  done
  return 1
}

if_up() { [ -n "$1" ] && [ $(( $(cat $SYS/class/net/$1/flags 2>/dev/null || echo 0) & 1 )) = 1 ]; }

# own_claim <1 = Wi-Fi was turned off just now>: Android let go of its Wi-Fi interface -> IF. Fails with R_WHY.
own_claim() {
  oc_n=0; while [ $oc_n -lt 3 ] && system_hotspot_running; do sleep 1; oc_n=$((oc_n + 1)); done
  if system_hotspot_running; then
    R_WHY="Android's own hotspot is on and uses the Wi-Fi radio. Turn it off, then start again."; return 1
  fi
  if wifi_is_on && wifi_enabled_now; then
    R_WHY="Wi-Fi could not be turned off, and the hotspot needs its radio."; return 1
  fi
  # Android unloads the driver a few seconds after it says that Wi-Fi is off.
  oc_m=""; for oc_p in $(hal_kos); do oc_x=$(mod_of "$oc_p"); case " $OM_BEFORE " in *" $oc_x "*) oc_m=$oc_x ;; esac; done
  if [ -n "$oc_m" ]; then
    oc_l=2; [ "$1" = 1 ] && oc_l=12
    oc_n=0; while [ $oc_n -lt $oc_l ] && mod_loaded "$oc_m"; do sleep 1; oc_n=$((oc_n + 1)); done
    mod_loaded "$oc_m" || sleep 1
  fi
  usb_free_names
  oc_s=$(settings get global wifi_scan_always_enabled 2>/dev/null)
  # With "Wi-Fi scanning" on, Android may unload the driver and load it again at once, to scan with.
  oc_n=0; while [ "$oc_s" = 1 ] && [ $oc_n -lt 6 ] && ! if_up "$(own_wifi_if)"; do sleep 1; oc_n=$((oc_n + 1)); done
  if IF=$(own_wifi_if) && [ "$oc_s" = 1 ] && if_up "$IF"; then
    # Android gives the interface up once it goes down, and unloads the driver: that has to be over before hostapd uses
    # it. (A driver that is part of the kernel keeps its interface: go on with it.)
    log "\"Wi-Fi scanning\" (Android's Location settings) keeps $IF in use although Wi-Fi is off: turning it down"
    SCAN_ON=1
    ip link set $IF down
    oc_n=0; while [ $oc_n -lt 12 ] && own_wifi_if >/dev/null; do sleep 1; oc_n=$((oc_n + 1)); done
    if IF=$(own_wifi_if); then log "$IF is still there"; else SCAN_ON=0; sleep 1; fi
  fi
  [ -n "$IF" ] || own_load
}

# own_load: load the Wi-Fi driver Android unloaded -> IF. The driver says "loaded" even when it found no radio: only the
# interface counts. A cold radio may take 30 s to start.
own_load() {
  ol_f=$(wifi_ko) || { R_WHY="The Wi-Fi interface went away with Wi-Fi, and SegAP found no driver file to bring it back. Turn Wi-Fi on, then start again."; return 1; }
  ol_m=$(mod_of "$ol_f"); ol_t=0; ol_try=1
  log "loading the Wi-Fi driver ($ol_f)"
  while true; do
    mod_loaded "$ol_m" && rmmod "$ol_m" 2>/dev/null   # (loaded, but without its interface)
    rm -f $ST/insmod.rc
    echo "$ol_m $ol_f" > $ST/wifi_module              # before it is: a start killed half-way still unloads it
    { insmod "$ol_f" 2> $ST/insmod.out; echo $? > $ST/insmod.rc; } </dev/null >/dev/null 2>&1 &
    ol_g=0
    while [ $ol_t -lt 40 ]; do
      sleep 1; ol_t=$((ol_t + 1))
      [ -f $ST/insmod.rc ] && ol_g=$((ol_g + 1))
      IF=$(own_wifi_if) && [ $ol_g -ge 1 ] && break 2
      [ $ol_g -ge 3 ] && break
    done
    [ -n "$IF" ] && break
    [ $ol_try = 1 ] && [ $ol_g -ge 3 ] || break
    ol_try=2; log "the Wi-Fi driver brought no interface ($(head -c 200 $ST/insmod.out 2>/dev/null)) - trying again"
  done
  if [ -z "$IF" ]; then
    log "no Wi-Fi interface after ${ol_t}s: $(head -c 200 $ST/insmod.out 2>/dev/null)"
    R_WHY="The Wi-Fi driver did not start again after Wi-Fi was turned off."; return 1
  fi
  # insmod refused, yet the interface is there: Android loaded the driver itself meanwhile, so it isn't ours to unload.
  [ "$(cat $ST/insmod.rc 2>/dev/null || echo 0)" = 0 ] || rm -f $ST/wifi_module
  rm -f $ST/insmod.rc $ST/insmod.out
  echo "$ol_f" > $ST/wifi_ko
  log "Wi-Fi driver loaded after ${ol_t}s: $IF"
}

hostapd_end() {
  pkill -f "hostapd $HD/hostapd[.]conf" 2>/dev/null
  he_n=0; while [ -n "$(hostapd_pid)" ] && [ $he_n -lt 10 ]; do sleep 0.5; he_n=$((he_n + 1)); done
  [ -z "$(hostapd_pid)" ] || { pkill -9 -f "hostapd $HD/hostapd[.]conf" 2>/dev/null; sleep 1; }
}

# own_release: Android gets its Wi-Fi interface back - before restore_wifi, and after hostapd has ended. A driver that
# own_load loaded is unloaded (never under hostapd): Android then loads it itself, as after any "Wi-Fi off".
own_release() {
  wu_m=""; [ -s $ST/wifi_module ] && read -r wu_m wu_f < $ST/wifi_module
  [ -n "$wu_m" ] || { radio_held && [ "$(radio_type)" != usb ] && [ -n "$(ap_if)" ]; } || return 0
  hostapd_end
  if system_hotspot_running; then
    log "Android's hotspot uses the Wi-Fi radio now: left as it is"
    rm -f $ST/wifi_module; return 0
  fi
  if wifi_is_on; then
    # Turned on while the hotspot ran: Android took over the interface as it was. Off, and on again by restore_wifi.
    echo own > $ST/wifi_was_on
    wifi_set disabled
    sleep 3
    wu_n=0; while [ -n "$wu_m" ] && [ $wu_n -lt 10 ] && mod_loaded "$wu_m"; do sleep 1; wu_n=$((wu_n + 1)); done
  fi
  [ -n "$wu_m" ] || return 0
  wu_i=$(own_wifi_if) && ip link set $wu_i down 2>/dev/null
  wu_n=0
  while mod_loaded "$wu_m" && [ $wu_n -lt 10 ] && [ -z "$(hostapd_pid)" ]; do
    rmmod "$wu_m" 2>/dev/null
    mod_loaded "$wu_m" || break
    sleep 0.5; wu_n=$((wu_n + 1))
  done
  if mod_loaded "$wu_m"; then log "couldn't unload the Wi-Fi driver ($wu_m)"; else log "Wi-Fi driver unloaded"; fi
  rm -f $ST/wifi_module
}

# ---- while it runs

# ap_up <iface>: the access point is on the air. Some drivers (the car's) raise the link only once a device joins: there
# the interface having a network name (nl80211) says so.
# (A USB adapter's link is up before hostapd starts, see link_ready: there it is never the link that says so.)
ap_up() {
  au_w=$(wl_helper)
  [ -n "$au_w" ] && [ "$(radio_type)" = usb ] || [ "$(cat $SYS/class/net/$1/operstate 2>/dev/null)" != up ] || return 0
  radio_generic && ! usb_dead "$1" || return 1
  [ -n "$au_w" ] && [ "$("$au_w" -u "$1" 2>/dev/null)" = up ]
}

# usb_dead <iface> [sure]: a USB adapter that does nothing any more, while hostapd runs on it. Its driver closes the interface
# when it gives the adapter up ("up" is refused from then on; hostapd only says INTERFACE-DISABLED and goes on), or the
# link is off. (carrier can't be read while the interface is closed. Not for the built-in one: see ap_up.) SegAP itself only
# closes the interface when its hostapd has ended, and the watchdog looks at nothing while a hotspot starts. But hostapd
# may close it for a moment when it starts: whoever asks looks more than once.
# SegAP's driver for the AR9271 (ath9k_htc) closes nothing: it says in target_dead that the adapter's firmware has crashed.
# "sure": only if the driver has given it up. A link that is off can also be a good adapter after a short sleep: the kernel
# ended its access point, and hostapd doesn't know.
usb_dead() {
  [ "$(radio_type)" = usb ] && [ -e $SYS/class/net/$1/flags ] && [ -n "$(hostapd_pid)" ] || return 1
  if_up "$1" || return 0
  [ "$(cat $SYS/module/ath9k_htc/parameters/target_dead 2>/dev/null)" = 1 ] && drv_runs ath9k_htc "$1" && return 0
  [ "$2" != sure ] && [ "$(cat $SYS/class/net/$1/carrier 2>/dev/null)" = 0 ]
}
USB_DEAD="The USB Wi-Fi adapter does not work any more. Unplug it, plug it in again, then start again."
USB_AGAIN="The USB Wi-Fi adapter stopped working. Start again: SegAP then loads its driver anew. If that does not help, unplug the adapter, plug it in again, then start again."
USB_GONE="The USB Wi-Fi adapter was unplugged. Plug it in, then start again."

# usb_drv_ours <iface>: its driver is one that SegAP loaded, and may load again.
usb_drv_ours() {
  [ -s $ST/usb_modules ] || return 1
  while read -r uo_m; do drv_runs "$uo_m" "$1" && ! drv_crashed "$uo_m" && return 0; done < $ST/usb_modules
  return 1
}
# usb_dead_why <iface>: what the user can do about a dead adapter. Only a new start of its driver brings it back: the next
# start does that if the driver is SegAP's, unless this start has just done it.
usb_dead_why() { if [ -z "$DRV_NEW" ] && usb_drv_ours "$1"; then echo "$USB_AGAIN"; else echo "$USB_DEAD"; fi; }

# kmsg_mark: what the kernel says from now on is about the adapter as it is now ($ST/kmsg: the last line of its log).
kmsg_mark() { dmesg 2>/dev/null | tail -n 1 > $ST/kmsg; }
# usb_why: why the driver has given the adapter up since then, in the kernel's log; nothing if it hasn't. (Some name the
# USB error in a line of its own before that.)
usb_why() {
  dmesg 2>/dev/null | L="$(cat $ST/kmsg 2>/dev/null)" awk '
    ENVIRON["L"] != "" && $0 == ENVIRON["L"] { v = r = ""; next }
    v != "" { next }
    /USB (receive|transmit) error|USB .* does not work any more/ { r = $0 }
    /adapter given up/ { v = $0 }
    /(load|reload) the module/ { v = r != "" ? r : $0 }
    END { print substr(v, 1, 200) }'
}
# usb_log_why: into the log, once.
usb_log_why() {
  ul_k=$(usb_why)
  [ -z "$ul_k" ] || grep -qF -- "$ul_k" $ST/engine.log 2>/dev/null || log "kernel: $ul_k"
}

# radio_lost <iface>: why the hotspot can't go on, in RL_WHY (empty: it can) - for a radio SegAP holds alone.
RL_WIFI="Android's Wi-Fi was turned on. This device has one Wi-Fi radio, so the hotspot stopped."
radio_lost() {
  RL_WHY=""
  radio_held || return 0
  if [ "$(cat $SYS/class/net/$1/ifindex 2>/dev/null)" != "$(cat $ST/ifindex 2>/dev/null)" ]; then
    if [ "$(radio_type)" = usb ]; then RL_WHY=$USB_GONE
    elif wifi_is_on; then RL_WHY=$RL_WIFI
    else RL_WHY="Android took the Wi-Fi radio back. Start again."; fi
    return 0
  fi
  if [ "$(radio_type)" != usb ]; then
    if system_hotspot_running; then
      RL_WHY="Android's own hotspot was turned on and took over the Wi-Fi radio. Turn it off, then start again."
    elif wifi_is_on; then
      RL_WHY=$RL_WIFI
    fi
    [ -n "$RL_WHY" ] && return 0
  fi
  # hostapd may live on while its driver has given the access point up (about 30 s).
  rl_w=$(wl_helper); rl_d=0
  if usb_dead "$1"; then rl_d=1
  elif [ -n "$rl_w" ] && radio_generic && [ "$("$rl_w" -u "$1" 2>/dev/null)" = down ]; then rl_d=2; fi
  if [ $rl_d != 0 ]; then
    RL_DOWN=$((${RL_DOWN:-0} + 1))
    if [ $RL_DOWN -ge 6 ]; then
      RL_WHY="The access point stopped (the Wi-Fi driver turned it off). Start again; see Log for details."
      [ $rl_d = 1 ] && RL_WHY=$(usb_dead_why "$1")
      [ "$(radio_type)" != usb ] && wifi_is_on && RL_WHY=$RL_WIFI   # (since the look above)
    fi
  else
    RL_DOWN=0
  fi
  return 0
}

# ---- hostapd.conf's running copy (cfg/ stays as the app wrote it: its fingerprint is the app's config)

conf_edit() {  # <sed expression>...  (in place: the file keeps its owner and SELinux label)
  sed "$@" $HD/hostapd.conf > $ST/hostapd.new && cat $ST/hostapd.new > $HD/hostapd.conf
  rm -f $ST/hostapd.new
}
conf_iface() { grep -qx "interface=$1" $HD/hostapd.conf || conf_edit -e "s/^interface=.*/interface=$1/"; }

# conf_ht <iface>: hostapd refuses to start with 40 MHz or short guard intervals the radio doesn't have: leave those out.
conf_ht() {
  ch_w=$(wl_helper); [ -n "$ch_w" ] && grep -q '^ht_capab=' $HD/hostapd.conf || return 0
  ch_c=$("$ch_w" -a "$1" 2>/dev/null | sed -n 's/^AP . HT \(0x[0-9a-f]*\)$/\1/p')
  [ -n "$ch_c" ] || return 0
  [ $((ch_c & 0x20)) != 0 ] || conf_edit -e 's/\[SHORT-GI-20\]//'
  [ $((ch_c & 0x40)) != 0 ] || conf_edit -e 's/\[SHORT-GI-40\]//'
  [ $((ch_c & 0x02)) != 0 ] || ! grep -q '^ht_capab=.*HT40' $HD/hostapd.conf || { conf_edit -e 's/\[HT40[+-]\]//' -e 's/\[SHORT-GI-40\]//'; log "this Wi-Fi adapter has no 40 MHz channels: using 20 MHz"; }
  conf_edit -e '/^ht_capab=$/d'
}

# wifi-ifaces: the Wi-Fi adapters the hotspot can run on. Changes nothing; works while it runs or not.
#   BUILTIN <iface> <0|1>    what "built-in" means here; 1 = next to the phone's own Wi-Fi, 0 = that is off meanwhile
#   WIFIIF <iface> <builtin|usb> <permanent mac|-> <access point mode 1|0|-> <driver|-> <vid:pid|-> <name, may be empty>
#   WIFIDRV <vid:pid> <module> <chip> <name, may be empty>  a plugged-in USB Wi-Fi adapter whose driver start will load
#   WIFIUSB <vid:pid> <name>  one that neither this device nor SegAP has a driver for
wifi_ifaces() {
  if has_swlan0; then echo "BUILTIN swlan0 1"; else wi_n=$(own_wifi_if); echo "BUILTIN ${wi_n:-wlan0} 0"; fi
  for wi_i in $SYS/class/net/*; do
    wi_n=${wi_i##*/}
    is_wifi_if "$wi_n" && ! usb_if "$wi_n" || continue
    wi_m=$(perm_mac "$wi_n"); wi_d=$(if_driver "$wi_n")
    echo "WIFIIF $wi_n builtin ${wi_m:--} $(ap_mode "$wi_n") ${wi_d:--} -"
  done
  usb_wifi_ifs | while read -r wi_n wi_m wi_d wi_id wi_t; do
    printf '%s\n' "WIFIIF $wi_n usb $wi_m $(ap_mode "$wi_n") $wi_d $wi_id${wi_t:+ $wi_t}"
  done
  usb_wifi_driverless | while read -r wi_id wi_t; do
    wi_l=$(usb_driver_for "$wi_id")
    if [ -n "$wi_l" ]; then printf '%s\n' "WIFIDRV $wi_id $(echo "$wi_l" | cut -d' ' -f2,7)${wi_t:+ $wi_t}"
    else printf '%s\n' "WIFIUSB $wi_id $wi_t"; fi
  done
}

# ---------------------------------------------------------------- automatic channel (channel=0 in hostapd.conf)

# The 2.4 GHz channel of the phone's own Wi-Fi connection (the radio is shared: the same channel is best), or nothing.
sta_channel() {
  { [ "$SDK" -ge 30 ] && cmd wifi status 2>/dev/null; timeout 10 dumpsys wifi 2>/dev/null | grep -m1 mWifiInfo; } |
    sed -n 's/.*Frequency: *\([0-9][0-9]*\) *MHz.*/\1/p' | head -1 | awk '$1>=2412 && $1<=2472 {print ($1-2407)/5}'
}

# The quietest of 1, 6 and 11 from "cmd wifi list-scan-results" on stdin (BSSID, frequency, signal...): each network
# weighs by its signal and by how much it overlaps the channel. Nothing without 2.4 GHz networks in the list.
quiet_channel() {
  awk '$2>=2412 && $2<=2472 {
      n++; ch=($2-2407)/5; w=$3+95; if (w<1) w=1
      for (c=1; c<=11; c+=5) { d=ch-c; if (d<0) d=-d; if (d<5) s[c]+=w*(5-d)/5 }
    }
    END { if (!n) exit; b=1; for (c=6; c<=11; c+=5) if (s[c]+0<s[b]+0) b=c; print b }'
}

# Android 10's "cmd wifi" has no scan results: what its Wi-Fi services remember, in the same columns.
scan_results() {
  if [ "$SDK" -ge 30 ]; then cmd wifi list-scan-results 2>/dev/null; return; fi
  for sr_s in wifiscanner wifi; do
    sr_o=$(timeout 5 dumpsys $sr_s 2>/dev/null | grep -E '^ *([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2} +2[0-9]{3} +-[0-9]')
    [ -n "$sr_o" ] && { echo "$sr_o"; return; }
  done
}

# pick_channel [quiet]: "quiet" when the hotspot doesn't share its radio with the phone's own Wi-Fi connection.
pick_channel() {
  pc=""; [ "$1" = quiet ] || pc=$(sta_channel)
  [ -n "$pc" ] && { echo "$pc"; return; }
  pc=$(scan_results | quiet_channel)
  if [ -z "$pc" ] && [ "$SDK" -ge 30 ] && wifi_is_on; then
    cmd wifi start-scan >/dev/null 2>&1; sleep 4
    pc=$(scan_results | quiet_channel)
  fi
  echo "${pc:-6}"
}

# Puts the channel in the running copy of hostapd.conf (cfg/ keeps channel=0: its fingerprint is the app's config).
set_auto_channel() {
  grep -q '^channel=0$' $HD/hostapd.conf || return 0
  ac=$1; side=+; [ "$ac" -gt 7 ] && side=-
  conf_edit -e "s/^channel=0\$/channel=$ac/" -e "s/\[HT40[+-]\]/[HT40$side]/"
  log "automatic channel: $ac"
}

# ---------------------------------------------------------------- start / stop

# start_failed <reason>: undo what start() did so far (Wi-Fi comes back on if it was). It ends with 2 if another try would
# fail as well (NO_TRY: see wake_start).
start_failed() {
  stop >/dev/null 2>&1
  echo - > $ST/iface   # (the state is "failed", not "stopped": see ap_if)
  fail "$*"
  exit $((1 + ${NO_TRY:-0}))
}

# own_why <reason>: why the start failed on the phone's only Wi-Fi interface. start() saw Wi-Fi off: when it is on now,
# somebody turned it on meanwhile.
own_why() { if [ $ALONE = 1 ] && [ $w_gone = 1 ] && wifi_is_on; then echo "$RL_WIFI"; else echo "$1"; fi; }

# link_ready: $IF closed and with the hotspot's address, for hostapd. A USB adapter's is opened again, and that before
# every start of hostapd: the access point of a hostapd that was killed, or ended while it started, goes on in the kernel
# until its interface has been closed, and the next one fails ("Could not set channel for kernel driver"). It fails if the
# adapter refuses (lu_e): its driver has given it up. (That may take 5 s.)
link_ready() {
  ip link set $IF down
  # (A killed hostapd may have left the interface in access point mode: it takes a new address only as a client.)
  [ $w_kind = generic ] && [ -n "$w_h" ] && [ "$("$w_h" -t $IF 2>/dev/null)" = ap ] && "$w_h" -t $IF station >/dev/null 2>&1
  [ $RADIO = usb ] || save_hw_mac $IF
  MAC=$(cfg MAC)
  if [ "$MAC" = hw ]; then
    MAC=""; [ $RADIO = usb ] || MAC=$(hw_mac $IF)
    [ -z "$MAC" ] && [ "$RADIO $w_own" != "builtin -" ] && MAC=$(perm_mac $IF)
    if [ -n "$MAC" ]; then log "using the interface's hardware MAC"; else log "hardware MAC not known yet (restart the phone once) - keeping the interface's address"; fi
  fi
  [ $RADIO = usb ] && note_usb_mac $IF
  [ -n "$MAC" ] && ip link set $IF address $MAC
  if [ $w_kind = generic ] && [ -n "$MAC" ]; then
    w_m=$(cat $SYS/class/net/$IF/address 2>/dev/null)
    [ "$w_m" = "$(echo "$MAC" | tr 'A-F' 'a-f')" ] || log "the Wi-Fi driver keeps its own address ($w_m)"
  fi
  [ $RADIO != usb ] || link_up $IF
}
link_up() {
  lu_e=$(ip link set $1 up 2>&1) && return 0
  case "$lu_e" in *RF-kill*) return 0 ;; esac   # (switched off, not broken: hostapd's to say)
  return 1
}

# usb_ready: link_ready for a USB adapter. One that was given up comes back when its driver is loaded again, if that is
# SegAP's: once, unless this start has just loaded it. IF may be another one then. Fails with R_WHY.
usb_ready() {
  link_ready && { kmsg_mark; return 0; }
  R_WHY=$USB_GONE; [ -d $SYS/class/net/$IF ] || return 1
  R_WHY=$USB_DEAD
  log "the USB Wi-Fi adapter does not work any more: $IF can't be turned on ($lu_e)"
  usb_log_why
  [ -z "$DRV_NEW" ] && usb_drv_ours "$IF" || return 1
  log "loading its driver again"
  usb_drv_unload
  [ ! -s $ST/usb_modules ] || ! usb_drv_ours "$IF" || return 1
  radio_pick || { usb_not_back; return 1; }
  link_ready && { kmsg_mark; return 0; }
  log "...and it still can't be turned on ($lu_e)"
  usb_log_why
  R_WHY=$USB_DEAD
  return 1
}

# usb_not_back: no adapter to use after a dead one's driver was unloaded: it is still in its socket, but doesn't even show
# up any more.
usb_not_back() {
  case "$R_WHY" in "No USB Wi-Fi adapter is plugged in."|"The chosen USB Wi-Fi adapter "*) R_WHY=$USB_DEAD ;; esac
}

start() {
  CFG=$1
  [ -f "$CFG/engine.conf" ] && [ -f "$CFG/hostapd.conf" ] && [ -f "$CFG/groups.conf" ] || { echo "ERROR: bad config dir"; exit 1; }
  # Restart: undo the previous run but don't toggle Wi-Fi back on (handled below).
  stop keepwifi >/dev/null 2>&1

  mkdir -p $ST $HD; chmod 700 $ST
  # (A restart after a sleep runs the config that is there, with any access policy that came since.)
  [ "$CFG" = $ST/cfg ] || { rm -rf $ST/cfg; mkdir $ST/cfg; cp "$CFG"/* $ST/cfg/; }
  [ "$(readlink -f "$0")" != "$ST/mh_engine.sh" ] && cp "$0" $ST/mh_engine.sh
  [ "$WAKE_RUN" = 1 ] || : > $ST/engine.log
  [ "$sp_dead" != 3 ] || log "the USB Wi-Fi adapter had stopped working${sp_why:+ - kernel: $sp_why}"
  : > $ST/map; : > $ST/connected; : > $ST/hosts.dhcp; : > $ST/upstream
  touch $ST/cfg/static.conf
  cat /proc/sys/kernel/random/boot_id > $ST/boot_id
  rm -f $ST/radio $ST/ifindex $ST/channel; echo - > $ST/iface
  echo starting > $ST/state; rm -f $ST/reason

  WM=$(cfg WIFI_MODE); SCAN_ON=0; DRV_NEW=""
  radio_pick || { [ "$sp_dead" != 3 ] || usb_not_back; start_failed "$R_WHY"; }
  [ $ALONE = 1 ] && WM=off
  if [ $ALONE = 1 ]; then log "start on the phone's own Wi-Fi interface (the only built-in one) wifi_mode=off"
  else log "start iface=$IF wifi_mode=$WM"; fi

  cp $ST/cfg/hostapd.conf $HD/hostapd.conf
  cp $ST/cfg/psk.txt $HD/psk.txt
  if [ -f $ST/cfg/deny.txt ]; then cp $ST/cfg/deny.txt $HD/deny.txt; else rm -f $HD/deny.txt; fi
  chown -R wifi:wifi $HD; chmod 770 $HD; chmod 660 $HD/*; restorecon -R $HD

  # Before Wi-Fi may be turned off below: the scan results go with it.
  pc_how=""; if [ $RADIO = usb ] || [ $ALONE = 1 ]; then pc_how=quiet; fi
  grep -q '^channel=0$' $HD/hostapd.conf && set_auto_channel "$(pick_channel $pc_how)"

  [ "$SDK" -ge 30 ] && cmd wifi stop-softap >/dev/null 2>&1
  OM_BEFORE=$(cut -d' ' -f1 $MODULES 2>/dev/null | tr '\n' ' '); w_off=0
  if [ "$WM" = off ]; then
    if { [ $ALONE = 1 ] || [ ! -f $ST/wifi_was_on ]; } && wifi_is_on; then w_off=1; touch $ST/wifi_was_on; fi
    [ $ALONE = 1 ] && [ -f $ST/wifi_was_on ] && echo own > $ST/wifi_was_on
    if [ $w_off = 1 ]; then
      wifi_set disabled
      n=0; while [ $n -lt 8 ] && wifi_enabled_now; do sleep 1; n=$((n+1)); done
      sleep 1
    fi
  elif [ -f $ST/wifi_was_on ]; then
    restore_wifi
  fi
  w_own=-; w_gone=1; wifi_is_on && w_gone=0
  if [ $ALONE = 1 ]; then own_claim $w_off || start_failed "$(own_why "$R_WHY")"; w_own=own; fi
  # From here on the real interface: the state files, then hostapd's copy of the config.
  w_kind=broadcom; w_h=$(wl_helper)
  if [ $RADIO = usb ]; then w_kind=generic
  elif [ -n "$w_h" ]; then case "$("$w_h" -k $IF 2>/dev/null)" in generic*) w_kind=generic ;; esac; fi
  # (Before anything is made for the interface: it may become another one.)
  [ $RADIO != usb ] || usb_ready || start_failed "$R_WHY"
  echo "$RADIO $w_kind $w_own" > $ST/radio
  cat $SYS/class/net/$IF/ifindex > $ST/ifindex 2>/dev/null
  echo "$IF" > $ST/iface
  conf_iface $IF
  if [ $w_kind = generic ]; then
    log "Wi-Fi driver of $IF: $(if_driver $IF)"
    conf_ht $IF
    # Files outside SegAP that change the car's access point behind its back.
    for w_f in /data/vendor/wifi/softap.ini /data/local/tmp/suding/bt_addr.conf; do
      [ -f $w_f ] && log "warning: $w_f exists - the Wi-Fi software of this device may replace hotspot settings with it"
    done
  fi

  # Firewall and event loop must be in place before the AP accepts its first client.
  fw_setup $IF
  setsid sh $ST/mh_engine.sh daemon </dev/null >/dev/null 2>&1 &

  [ $RADIO = usb ] || link_ready
  rm -f $CTRL_DIR/$IF
  setsid $HOSTAPD $HD/hostapd.conf </dev/null >/dev/null 2>&1 &

  n=0; up=0; w_max=15; [ $w_kind = generic ] && w_max=25
  while [ $n -lt $w_max ]; do
    sleep 1; n=$((n+1))
    [ -n "$(hostapd_pid)" ] || break
    ap_up $IF && { up=1; break; }
  done
  if [ $up != 1 ]; then
    w_why="access point did not start (the Wi-Fi driver refused the settings - see the radio log)"
    if [ $RADIO = usb ] && [ ! -d $SYS/class/net/$IF ]; then w_why=$USB_GONE
    elif [ $RADIO = usb ] && { usb_dead $IF || [ -n "$(usb_why)" ] || { [ -z "$(hostapd_pid)" ] && ! link_up $IF; }; }; then
      # Given up while hostapd started: hostapd goes on without it, or could not open the interface.
      usb_log_why; w_why=$(usb_dead_why $IF)
    elif [ $SCAN_ON = 1 ]; then w_why="$w_why. Android's \"Wi-Fi scanning\" (Settings, Location) still uses the radio: turn it off and try again"; fi
    start_failed "$(own_why "$w_why")"
  fi
  log "AP up after ${n}s"

  # IPv4 only: the firewall is iptables (not ip6tables), so don't let clients reach the phone over IPv6 link-local.
  cat /proc/sys/net/ipv6/conf/$IF/disable_ipv6 > $ST/disable_ipv6.orig 2>/dev/null
  echo 1 > /proc/sys/net/ipv6/conf/$IF/disable_ipv6

  ip addr flush dev $IF
  while read -r id gw pfx net rest; do
    case "$id" in ''|\#*) continue ;; esac
    ip addr add $gw/$pfx dev $IF
    ip route replace $net dev $IF table local_network src $gw
    # Sockets of apps bound to a network (e.g. Tailscale's, pinned to Wi-Fi/mobile) would otherwise send
    # traffic for hotspot clients out to the upstream router. This lets Tailscale on the phone talk to
    # Tailscale on hotspot clients directly instead of through a DERP relay (~150 ms -> a few ms).
    ip rule add pref $LOCAL_PREF to $net lookup local_network
  done < $ST/cfg/groups.conf
  ip link set $IF up
  # Proxy ARP makes the phone answer for every address on the interface so same-group devices can be
  # routed through it (ap_isolate blocks direct traffic). Only needed if some group allows device-to-device.
  if awk '$1 !~ /^#/ && $7 == "0" {f=1} END {exit !f}' $ST/cfg/groups.conf; then
    echo 1 > /proc/sys/net/ipv4/conf/$IF/proxy_arp
    echo 1 > /proc/sys/net/ipv4/conf/$IF/proxy_arp_pvlan
  fi
  echo 0 > /proc/sys/net/ipv4/conf/$IF/send_redirects
  # (Saved only now: a stop from outside may have run beside this start, and has forgotten what was saved before it.)
  [ -s $ST/send_redirects.orig ] || cat /proc/sys/net/ipv4/conf/all/send_redirects > $ST/send_redirects.orig
  echo 0 > /proc/sys/net/ipv4/conf/all/send_redirects
  fwd_need   # (saves the value from before SegAP once: see fwd_release)

  # Exit groups whose instance survived the restart (Apply) go straight back into it, before any device can use
  # the normal upstream rule set up next.
  ts_resume_exits
  apply_upstream || log "no upstream yet - will retry"
  apply_tailscale
  # Tailscale instances: drop the ones no group uses any more; the watchdog starts the others and routes their
  # groups into them once their exit node is reachable (until then those groups use the normal upstream).
  ts_down_unused
  [ -s $ST/cfg/ts.conf ] && ts_fw

  gen_dnsmasq $IF
  start_dnsmasq || start_failed "DHCP server failed to start"

  # Last: the driver resets the power limit while the access point finishes coming up.
  set_txpower $IF
  echo running > $ST/state
  log "running"
  echo "OK"
}

# The hardware address the Wi-Fi driver gives the AP interface (empty if unknown). Not the phone's factory
# (client) MAC: putting that on the AP interface left the S10's driver unable to connect to Wi-Fi until a
# reboot. The driver's own address is saved the first time it's seen untouched (addr_assign_type 0, i.e.
# not set by us since boot) and stays the same across boots.
save_hw_mac() {
  [ "$(cat $SYS/class/net/$1/addr_assign_type 2>/dev/null)" = 0 ] || return 0
  sh_m=$(cat $SYS/class/net/$1/address 2>/dev/null)
  is_mac "$sh_m" && echo "$sh_m" > $ST/hwmac.$1
}
hw_mac() {
  hm_m=$(cat $ST/hwmac.$1 2>/dev/null)
  is_mac "$hm_m" && echo "$hm_m"
}

# tx_limit <helper> <iface> <dBm|0>: limit the transmit power (0 = no limit).
tx_limit() {
  if radio_generic; then
    if [ "$3" = 0 ]; then "$1" -p $2 auto; else "$1" -p $2 $3; fi
  elif [ "$3" = 0 ]; then "$1" -s $2 qtxpower 127
  else "$1" -s $2 qtxpower $(($3 * 4)); fi >/dev/null 2>&1
}

# Transmit power limit (TXPOWER dBm, via the firmware's "qtxpower" in quarter dBm; nl80211 on other drivers). It is a
# limit, never above the regulatory maximum, and applies to the whole radio (the phone's own Wi-Fi too) - so it's undone on stop.
set_txpower() {
  tp_w=$(wl_helper); tp_p=$(cfg TXPOWER)
  [ -n "$tp_w" ] && [ -x "$tp_w" ] || { [ -n "$tp_p" ] && log "transmit power: no radio helper on this phone"; return 0; }
  if [ -n "$tp_p" ] && [ "$tp_p" != 0 ]; then
    if tx_limit "$tp_w" $1 $tp_p; then
      echo "$1" > $ST/txpower_set; log "transmit power limited to ${tp_p} dBm"
    else
      log "transmit power: the driver refused the limit"
    fi
  else
    reset_txpower
  fi
}

# The driver may drop the limit (radio reset, channel change): put it back.
keep_txpower() {
  [ -f $ST/txpower_set ] || return 0
  kt_p=$(cfg TXPOWER); kt_w=$(wl_helper)
  if radio_generic; then
    kt_v=$("$kt_w" -p $1 2>/dev/null | sed -n 's/^TXPOWER \([0-9][0-9]*\)$/\1/p')
    [ -n "$kt_v" ] && [ -n "$kt_p" ] && [ "$kt_v" -gt "$kt_p" ] && tx_limit "$kt_w" $1 $kt_p && log "transmit power limit (${kt_p} dBm) re-applied"
    return 0
  fi
  kt_v=$("$kt_w" -g $1 qtxpower 2>/dev/null | awk '{print $2}')
  [ -n "$kt_v" ] && [ -n "$kt_p" ] || return 0
  if [ $(( kt_v & 0x7fffffff )) != $(( kt_p * 4 )) ] && "$kt_w" -s $1 qtxpower $(( kt_p * 4 )) >/dev/null 2>&1; then
    log "transmit power limit (${kt_p} dBm) re-applied"
  fi
}

# Back to no limit (127 = maximum) if SegAP set one.
reset_txpower() {
  [ -f $ST/txpower_set ] || return 0
  rt_w=$(wl_helper); read -r rt_a rt_b < $ST/txpower_set; rt_if=${rt_b:-$rt_a}   # older files: "<helper> <iface>"
  rt_all="$rt_if wlan0"; radio_generic && rt_all=$rt_if
  for rt_i in $rt_all; do
    [ -d $SYS/class/net/$rt_i ] && [ -x "$rt_w" ] && tx_limit "$rt_w" $rt_i 0 && { log "transmit power limit removed"; break; }
  done
  rm -f $ST/txpower_set
}

# stop [keepwifi]
stop() {
  reset_stale "$1" >/dev/null
  # A restart on an adapter that its driver has given up (the watchdog takes its time): that has to be loaded again. Seen
  # while hostapd still runs, and not only for a moment.
  sp_dead=0
  if [ "$1" = keepwifi ] && [ "$(cat $ST/state 2>/dev/null)" = running ]; then
    while [ $sp_dead -lt 3 ] && usb_dead "$(ap_if)" sure; do sp_dead=$((sp_dead + 1)); [ $sp_dead = 3 ] || sleep 1; done
    [ $sp_dead != 3 ] || sp_why=$(usb_why)   # (for start's log, which is emptied first)
  fi
  drv_leave
  # First, while the interface is still up (the driver refuses it once it's down). A restart sets it again.
  reset_txpower
  kill_engine_procs
  radio_held && hostapd_end
  if radio_taken; then net_teardown soft; else restore_sta_role "$(ap_if)"; net_teardown; fi
  own_release
  fw_path_back   # (after a start that was killed while it loaded a driver)
  [ "$1" = keepwifi ] && [ $sp_dead != 3 ] && usb_drv_keep || usb_drv_unload
  [ "$1" = keepwifi ] || restore_wifi
  [ -f $ST/usb_modules ] || rm -f $ST/boot_id   # (that list means nothing after a reboot)
  echo stopped > $ST/state; rm -f $ST/reason $ST/iface $ST/radio $ST/ifindex $ST/channel
  # A restart (start runs "stop keepwifi") keeps the exit-node instances: the new run reuses them.
  [ "$1" = keepwifi ] || ts_down_all
  log "stopped"
  echo "OK"
}

status() {
  reset_stale >/dev/null
  fw_path_left
  s_state=$(cat $ST/state 2>/dev/null || echo stopped)
  s_hp=0; [ -n "$(hostapd_pid)" ] && s_hp=1
  s_dp=0; [ -n "$(dnsmasq_pid)" ] && s_dp=1
  s_da=0; daemon_alive && s_da=1
  s_reason=$(head -n 1 $ST/reason 2>/dev/null)
  if [ "$s_state" = running ] && { [ $s_hp = 0 ] || [ $s_da = 0 ]; }; then
    s_state=failed
    [ -n "$s_reason" ] || s_reason="The hotspot processes are no longer running."
  fi
  # Whatever the start and stop inside a restart after a sleep leave in the state file meanwhile.
  if [ "$s_state" != running ] && wake_alive; then
    s_state=starting; s_da=1
    s_reason="The device slept, and Android took the Wi-Fi radio when it woke up. The hotspot starts again by itself."
    [ "$(radio_type)" = usb ] && s_reason="The device slept, and the USB Wi-Fi adapter was lost. The hotspot starts again by itself."
  fi
  echo "STATE=$s_state"
  [ -n "$s_reason" ] && echo "REASON=$s_reason"
  s_if=$(ap_if); [ -n "$s_if" ] || s_if=$(cfg IFACE)
  echo "IFACE=$s_if"
  echo "RADIO=$(radio_type)"
  echo "UPSTREAM=$(cat $ST/upstream 2>/dev/null)"
  echo "TAILSCALE=$(cut -d' ' -f1 $ST/tailscale 2>/dev/null)"
  echo "TSBIN=$(cat $TSD/bin/version 2>/dev/null)"
  echo "TSMODE=$(ts_mode)"
  # Fingerprint of the config the engine runs (files in name order), so the app can tell which settings are live.
  [ "$s_state" = running ] && echo "CFGSUM=$(cat $ST/cfg/* 2>/dev/null | md5sum | cut -d' ' -f1)"
  # As of the watchdog's last pass:
  #   EXIT <group> <active|fallback> <tailscale state|-> <exit node ip>
  #   SUBNET <group> <subnet> <route approved 0|1> <tailscale state|->
  if [ "$s_state" = running ] && [ -s $ST/cfg/ts.conf ]; then
    while read -r x_g x_ip x_sn x_rest; do
      case "$x_g" in ''|\#*) continue ;; esac
      x_bs=$(cat $TSD/$x_g/bstate 2>/dev/null || echo -)
      [ "$x_ip" != - ] && echo "EXIT $x_g $(cat $TSD/$x_g/route 2>/dev/null || echo fallback) $x_bs $x_ip"
      [ "$x_sn" = 1 ] && echo "SUBNET $x_g $(group_field "$x_g" 4) $(cat $TSD/$x_g/subnetok 2>/dev/null || echo 0) $x_bs"
    done < $ST/cfg/ts.conf
  fi
  # Per group with an instance (ts.conf):
  #   TSNODE <group> <state|down> <node id|-> <tailnet ip|-> <host name|-> <exit node online 0|1|->
  #   TSNODEURL <group> <login URL>   (while it waits for a login)
  #   TSNODEERR <group> <why it can't start>
  # Its id, address and name as of its last sign-in seen: kept while the node is down.
  if [ -s $ST/cfg/ts.conf ]; then
    while read -r y_g y_ip y_sn y_rest; do
      case "$y_g" in ''|\#*) continue ;; esac
      y_bs=down; [ "$s_state" = running ] && y_bs=$(cat $TSD/$y_g/bstate 2>/dev/null || echo down)
      y_id=-; y_a=-; y_h=-
      [ -r $TSD/$y_g/self ] && read -r y_id y_a y_h y_x < $TSD/$y_g/self
      y_on=-; [ "$y_ip" != - ] && [ "$s_state" = running ] && y_on=$(cat $TSD/$y_g/exiton 2>/dev/null || echo -)
      echo "TSNODE $y_g $y_bs ${y_id:--} ${y_a:--} ${y_h:--} ${y_on:--}"
      if [ "$y_bs" = NeedsLogin ]; then
        y_u=$(sed -n 's/.*"AuthURL": "\(https:[^"]*\)".*/\1/p' $TSD/$y_g/status.json $TSD/$y_g/up.json 2>/dev/null | head -1)
        [ -n "$y_u" ] && echo "TSNODEURL $y_g $y_u"
      fi
      if [ "$s_state" = running ] && [ -s $TSD/$y_g/err ]; then echo "TSNODEERR $y_g $(head -n 1 $TSD/$y_g/err)"; fi
    done < $ST/cfg/ts.conf
  fi
  # The access policy the firewall runs (ACL_REV, ACL_ERR) and what it and the USB links' part left out (ACL_SKIP).
  if [ "$s_state" = running ]; then
    acl_report
    usb_loop_alive && sed -n 's/^SKIP /ACL_SKIP /p' $UST/acl.result 2>/dev/null
  fi
  echo "HOSTAPD=$s_hp"
  echo "DHCP=$s_dp"
  echo "DAEMON=$s_da"
  # Per-call temp files: a manual "status" may run while the app polls.
  s_bt=$ST/bytes.$$; s_st=$ST/sta.$$
  # Bytes sent by each client (counter of its anti-spoof rule).
  # iptables prints the match as "MACaa:bb:..." (some builds: "MAC aa:bb:...").
  $IPT -L mh_SRC -v -x -n 2>/dev/null | awk '$3=="RETURN" {for(i=1;i<=NF;i++) if($i ~ /^MAC/) {m=substr($i,4); if(m=="") m=$(i+1); print tolower(m), $2}}' > $s_bt
  # Radio stats (RSSI, byte counters, link rates) from the driver via the native helper, if present.
  s_wl=${1:-$(wl_helper)}   # the app passes the current path (it moves when the app is updated)
  : > $s_st
  # The channel in use: the one hostapd was started with, or the driver's own word below.
  s_ch=$(sed -n 's/^channel=//p' $HD/hostapd.conf 2>/dev/null)
  # Channel width actually in use (chanspec bandwidth bits) and the transmit power limit (quarter dBm, 127 = none).
  if [ "$s_state" = running ] && [ -n "$s_wl" ] && [ -x "$s_wl" ]; then
    if radio_generic; then
      # CHAN <MHz|-> <width|->; a driver that doesn't say: the channel hostapd reported, else the one it started with.
      [ -s $ST/channel ] && s_ch=$(cat $ST/channel)
      set -- $("$s_wl" -c "$s_if" 2>/dev/null)
      case "$1 $3" in "CHAN 20"|"CHAN 40"|"CHAN 80") echo "CHANBW=$3" ;; esac
      case "$1 $2" in "CHAN 24"[0-9][0-9]) s_ch=$((($2 - 2407) / 5)) ;; esac
      s_tp=0; [ -f $ST/txpower_set ] && s_tp=$(cfg TXPOWER)
      echo "TXPWR=${s_tp:-0}"
    else
      s_cs=$("$s_wl" -g "$s_if" chanspec 2>/dev/null | awk '{print $2}')
      case "$(( ${s_cs:-0} & 0x3800 ))" in 4096) echo "CHANBW=20" ;; 6144) echo "CHANBW=40" ;; 8192) echo "CHANBW=80" ;; esac
      # A 20 MHz chanspec's low byte is the channel (a wider one's is the middle of its channels).
      [ "$(( ${s_cs:-0} & 0x3800 ))" = 4096 ] && s_ch=$(( s_cs & 0xff ))
      s_tp=$("$s_wl" -g "$s_if" qtxpower 2>/dev/null | awk '{print $2}')
      [ -n "$s_tp" ] && echo "TXPWR=$(( (s_tp & 0x7fffffff) >= 127 ? 0 : (s_tp & 0x7fffffff) / 4 ))"
    fi
  fi
  [ "$s_state" = running ] && [ "${s_ch:-0}" -ge 1 ] && [ "$s_ch" -le 13 ] && echo "FREQ=$((2407 + 5 * s_ch))"
  if [ -n "$s_wl" ] && [ -x "$s_wl" ] && [ -s $ST/connected ]; then
    "$s_wl" "$s_if" $(awk '{print $1}' $ST/connected) > $s_st 2>/dev/null
  fi
  while read -r c_mac c_grp c_since; do
    [ -z "$c_mac" ] && continue
    c_net=$(group_field "$c_grp" 4)
    c_ip=""; c_host=""
    # The lease file can still hold an old lease from another group: take the one inside this group's subnet.
    while read -r l_exp l_mac l_ip l_host l_rest; do
      [ "$(echo "$l_mac" | tr 'A-F' 'a-f')" = "$c_mac" ] || continue
      in_cidr "$l_ip" "$c_net" || continue
      c_ip=$l_ip; c_host=$l_host; break
    done < $ST/dnsmasq.leases 2>/dev/null
    # STA <mac> <rssi> <tx_bytes=device download> <rx_bytes=device upload> <tx_kbps> <rx_kbps> <idle>
    c_sta=$(grep "^STA $c_mac " $s_st 2>/dev/null | head -1)
    if [ -n "$c_sta" ]; then
      set -- $c_sta
      c_rssi=$3; c_down=$4; c_up=$5; c_txr=$6; c_rxr=$7
    else
      c_rssi=-; c_down=-; c_txr=-; c_rxr=-
      c_up=$(awk -v m="$c_mac" '$1==m {print $2; exit}' $s_bt)
    fi
    # CLIENT <mac> <group> <ip> <host> <since> <up_bytes> <down_bytes> <rssi_dbm> <tx_kbps> <rx_kbps>
    echo "CLIENT $c_mac $c_grp ${c_ip:--} ${c_host:--} $c_since ${c_up:-0} $c_down $c_rssi $c_txr $c_rxr"
  done < $ST/connected
  rm -f $s_bt $s_st
  echo "LOG_BEGIN"
  tail -n 15 $ST/engine.log 2>/dev/null
  echo "LOG_END"
}

# ---------------------------------------------------------------- USB links (RC32 boards)
# HaLowRouter RC32 boards plugged into the phone's USB port: a CDC-NCM network interface plus a CDC-ACM console.
# Each configured board is a "link". Links don't depend on the hotspot: they work while it is off, and plugging,
# unplugging or editing one never restarts hostapd.
#   phone (PHONE_ROUTER): the phone is the RC32's router. Our address on the link, the RC32 at a static address
#         SegAP writes into it over the console, NAT to the phone's upstream. No DHCP server: dnsmasq binds its DHCP
#         socket to 0.0.0.0:67 with SO_REUSEPORT and no SO_BINDTODEVICE, so a second instance would steal the
#         hotspot's unicast renewals.
#   rc32  (RC32_ROUTER): the RC32 is the router; the phone is a DHCP client on its USB LAN (busybox udhcpc). The
#         RC32 can be the hotspot's internet source (internet only, never its private networks).
# A small board that runs SegAP itself (Raspberry Pi, MangoPi; usb_linux below) is a link like an RC32: rc32 when its
# USB port is LAN, phone when it is WAN. It goes back to its old role by itself when the new one isn't used for 90 s; the
# loop follows both, a change of role is a new interface.
# A background loop ("usb loop", every 2 s) owns every RC32 interface. It finds them by sysfs - never by name: the
# names (usbN, ethN) move between boards on replug - sets each link up or tears it down, and keeps the mu_*
# firewall chains in front of the hotspot's.
# cfg/usb.conf (ConfigWriter.usbConf; "-" = none):
#   APP <SegAP's uid>
#   NETS <every hotspot network, csv>
#   LINK <id> <phone|rc32> <serial> <gw> <prefix> <net> <peer> <internet 0|1> <tailscale 0|1> <inetsrc 0|1>
#        <other apps 0|1> <remote csv> <reach out csv> <reach in csv>
#   Reach lists hold CIDRs, or "@<id>" for an rc32 link's subnet (known only once it has a lease).
# State in $UST: link.<id> "state iface ifindex ip peer prefix inet table reason" (what "usb status" reports),
# lease.<id> "ip prefix net router dns", applied.<id> "mode iface ifindex since address prefix" (what was set up,
# so it can be undone after the config changed), routes.<id> (networks routed in local_network), slot.<id>,
# probe.<id> "ok|fail <epoch>", inet "<table> <iface> <id>" (working internet sources, in usb.conf order).
USB_LOCAL_PREF=10520  # ip rule: to a link's subnet / the networks behind an RC32 -> local_network (after LOCAL_PREF)
USB_OIF_PREF=10530    # ip rule: oif <rc32 link> -> its table (the phone's own probes through the RC32)
USB_TS_PREF=21410     # ip rule: phone link -> the Tailscale app's tailnet (after TS_PREF)
USB_UP_PREF=21520     # ip rule: iif <phone link> -> the phone's default network (after PREF)
USB_TABLE=61000       # + slot (0..3): an rc32 link's table, "default via the RC32"
# Never forwarded into an RC32 used as internet source: its LANs, its admin page, its own upstream's LAN.
USB_PRIVATE="10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8 224.0.0.0/3"
USB_RESCUE=10.55.0.0/28   # a SegAP board whose USB port is Off: only for managing it, never a link

# The loop runs for days, so its log lives apart from engine.log (which every hotspot start empties) and stays
# small. Transitions only - never a line per pass.
usb_log() {
  echo "$(date '+%m-%d %H:%M:%S') $*" >> $UST/usb.log
  if [ "$(stat -c %s $UST/usb.log 2>/dev/null || echo 0)" -gt 131072 ]; then
    tail -n 500 $UST/usb.log > $UST/usb.log.tmp && mv $UST/usb.log.tmp $UST/usb.log
  fi
}

usb_loop_alive() { pid_ok "$(cat $UST/loop.pid 2>/dev/null)" "mh_engine[.]sh usb loop"; }

is_ipv4() {
  awk -v a="$1" 'BEGIN { if (split(a, p, ".") != 4) exit 1
    for (i = 1; i <= 4; i++) if (p[i] !~ /^[0-9]+$/ || p[i] + 0 > 255) exit 1 }'
}

# cidr_overlap <a/p> <b/q>: the two IPv4 prefixes share an address (one contains the other; no /q = a host).
cidr_overlap() {
  awk -v a="$1" -v b="$2" 'function n(x,  p) { split(x, p, "."); return ((p[1] * 256 + p[2]) * 256 + p[3]) * 256 + p[4] }
    BEGIN { split(a, A, "/"); split(b, B, "/"); if (A[2] == "") A[2] = 32; if (B[2] == "") B[2] = 32
      m = A[2] + 0 < B[2] + 0 ? A[2] + 0 : B[2] + 0; d = 2 ^ (32 - m); exit !(int(n(A[1]) / d) == int(n(B[1]) / d)) }'
}

# net_of <ip> <prefix>: the network, as a CIDR.
net_of() {
  awk -v ip="$1" -v l="$2" 'BEGIN { split(ip, p, "."); v = ((p[1] * 256 + p[2]) * 256 + p[3]) * 256 + p[4]
    d = 2 ^ (32 - l); v = int(v / d) * d
    printf "%d.%d.%d.%d/%d\n", int(v / 16777216), int(v / 65536) % 256, int(v / 256) % 256, v % 256, l }'
}

# mask_len <a.b.c.d>: a netmask as a prefix length (nothing if it isn't a netmask).
mask_len() {
  awk -v m="$1" 'BEGIN { split(m, p, "."); l = 0; z = 0
    for (i = 1; i <= 4; i++) for (b = 128; b >= 1; b /= 2) { if (int(p[i] / b) % 2) { if (z) exit 1; l++ } else z = 1 }
    print l }'
}

# Policy rules of the USB links. "ip rule add" accepts duplicates, and rules match interfaces by name (a stale
# "iif usb0" rule would apply to the next board that gets the name): replace or delete every copy, never add blindly.
# rule_set <pref> <selector...> <table>: exactly this rule at <pref> for <selector>. Selectors in the order "ip rule"
# prints them (from, to, iif, oif). An existing identical rule is left alone: no gap in routing on every pass.
rule_set() {
  rs_p=$1; shift
  rs_sel=""
  while [ $# -gt 1 ]; do rs_sel="$rs_sel $1 $2"; shift 2; done
  rs_t=$1
  ip rule 2>/dev/null | grep -qE "^$rs_p:.*${rs_sel# }( \[detached\])? lookup $rs_t( |\$)" && return 0
  while ip rule del pref $rs_p $rs_sel 2>/dev/null; do :; done
  ip rule add pref $rs_p $rs_sel lookup $rs_t
}

# rule_clear <pref> <selector...>: no rule at <pref> for <selector>, whatever its table.
rule_clear() {
  rc_p=$1; shift
  [ $# -ge 2 ] && [ -n "$2" ] || return 0
  while ip rule del pref $rc_p "$@" 2>/dev/null; do :; done
}

# Android has no DHCP client of its own (it lives inside the NetworkStack app): use the root manager's busybox.
usb_busybox() {
  for bb_p in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox $(command -v busybox 2>/dev/null); do
    [ -x "$bb_p" ] && "$bb_p" --list 2>/dev/null | grep -qx udhcpc && { echo "$bb_p"; return 0; }
  done
  return 1
}

# usb_linux <sysfs device>: a 1d6b:0104 device is a board that runs SegAP. That id is the generic one of Linux gadgets,
# so the manufacturer has to be exactly "SegAP": anything else is never opened. Nor is the rescue link of the first test
# boards, which has the same maker, but a login prompt on its console.
usb_linux() {
  lx_m=""; [ -r "$1/manufacturer" ] && IFS= read -r lx_m < "$1/manufacturer"
  lx_n=""; [ -r "$1/product" ] && IFS= read -r lx_n < "$1/product"
  [ "$lx_m" = SegAP ] && [ "$lx_n" != "Board rescue link" ]
}

# usb_is_linux <serial>: the board plugged in with this serial is one of those (as of the last scan; sets d_*).
usb_is_linux() { usb_dev "$1" $UST/devs && [ "$d_pid" = 0104 ]; }

# usb_scan: one line per RC32 on USB, and per board that runs SegAP (0104, with one field more: <plug> is a new one each
# time it is plugged in):
#   <serial> <iface|-> <ifindex|-> <host mac|-> <firmware|-> <4071|1001|0104> <tty|-> [<plug>]
# 303a:4071 is HaLowRouter with USB networking; 303a:1001 is the ESP32-S3's own USB-Serial/JTAG (USB networking off,
# or a maintenance/safe-mode boot) - no network, but the same console. The serial (the board's factory MAC; the
# JTAG device writes it with colons) is the key: it stays the same in every USB mode, unlike the host-side MAC.
# A board's network interface is the one under its USB device (/sys/class/net/X/device/.. is that device). Shell
# builtins on the common path: the loop runs this every 2 s.
usb_scan() {
  for sc_d in $SYS/bus/usb/devices/*; do
    [ -r "$sc_d/idVendor" ] && [ -r "$sc_d/idProduct" ] || continue
    read -r sc_v < "$sc_d/idVendor"; case "$sc_v" in 303a|1d6b) ;; *) continue ;; esac
    read -r sc_p < "$sc_d/idProduct"
    case "$sc_v:$sc_p" in 303a:4071|303a:1001) ;; 1d6b:0104) usb_linux "$sc_d" || continue ;; *) continue ;; esac
    sc_s=""; [ -r "$sc_d/serial" ] && read -r sc_s < "$sc_d/serial"
    sc_s=$(echo "$sc_s" | tr -d ':' | tr 'a-f' 'A-F')
    case "$sc_s" in [0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F][0-9A-F]) ;; *) continue ;; esac
    sc_n=${sc_d##*/}
    sc_tty=-
    for sc_t in "$sc_d/$sc_n:1.0/tty/"*; do [ -e "$sc_t" ] && sc_tty=${sc_t##*/}; break; done
    sc_if=-; sc_ix=-; sc_mac=-; sc_fw=-; sc_pl=""
    if [ "$sc_p" != 1001 ]; then
      for sc_i in "$sc_d/$sc_n":1.*/net/*; do
        [ -r "$sc_i/ifindex" ] || continue
        sc_if=${sc_i##*/}; read -r sc_ix < "$sc_i/ifindex"
        [ -r "$sc_i/address" ] && read -r sc_mac < "$sc_i/address"
        break
      done
    fi
    if [ "$sc_p" = 0104 ]; then
      sc_b=0; [ -r "$sc_d/devnum" ] && read -r sc_b < "$sc_d/devnum"
      sc_pl=" $sc_n.$sc_b"
    elif [ "$sc_p" = 4071 ]; then
      # bcdDevice is the firmware version in BCD: 0150 = 1.5.0.
      sc_b=""; [ -r "$sc_d/bcdDevice" ] && read -r sc_b < "$sc_d/bcdDevice"
      case "$sc_b" in
        [0-9][0-9][0-9][0-9]) sc_ma=${sc_b%??}; sc_ma=${sc_ma#0}; sc_mi=${sc_b#??}; sc_fw="${sc_ma:-0}.${sc_mi%?}.${sc_mi#?}" ;;
      esac
    fi
    echo "$sc_s $sc_if $sc_ix ${sc_mac:--} $sc_fw $sc_p $sc_tty$sc_pl"
  done
}

# usb_dev <serial> <devs file>: that board's line -> d_if d_ix d_pid (fails if it isn't plugged in). A board that
# shows up twice mid-switch counts with its network interface.
usb_dev() {
  d_pid=""; d_if=-; d_ix=-
  while read -r dv_s dv_if dv_ix dv_mac dv_fw dv_pid dv_rest; do
    [ "$dv_s" = "$1" ] || continue
    d_if=$dv_if; d_ix=$dv_ix; d_pid=$dv_pid
    [ "$dv_if" != - ] && return 0
  done < $2
  [ -n "$d_pid" ]
}

# usb_link_load <id>: the link's usb.conf record -> ln_* (fails if there is none).
usb_link_load() {
  while read -r ln_t ln_id ln_mode ln_ser ln_gw ln_pfx ln_net ln_peer ln_inet ln_ts ln_src ln_oth ln_rem ln_out ln_in ln_rest; do
    [ "$ln_t" = LINK ] && [ "$ln_id" = "$1" ] && return 0
  done < $UST/cfg/usb.conf
  return 1
}

# usb_state <id> <state> <iface> <ifindex> <ip> <peer> <prefix> <inet> <table> <reason>: $UST/link.<id>, rewritten
# (and logged) only on a change.
usb_state() {
  st_id=$1; shift
  st_new="$*"; st_old=""
  [ -r $UST/link.$st_id ] && read -r st_old < $UST/link.$st_id
  [ "$st_new" = "$st_old" ] && return 0
  echo "$st_new" > $UST/link.$st_id.tmp && mv $UST/link.$st_id.tmp $UST/link.$st_id
  # Log the state and reason, not every field change (the inet flag and peer are logged where they change).
  set -- $st_old; st_o="$1 $9"
  set -- $st_new
  [ "$1 $9" = "$st_o" ] && return 0
  st_r=""; [ "$9" != - ] && st_r=" ($9)"
  st_on=""; [ "$2" != - ] && st_on=" on $2"
  usb_log "$st_id: $1$st_r$st_on"
}

# Networks the phone already uses, for subnet_conflict - "<cidr> <owner>" lines in <file>: the addresses on every
# interface that isn't an RC32's, the running hotspot's or a Tailscale instance link; the hotspot's networks
# (NETS); the phone links' subnets and every link's remote networks; the rc32 links' leases. Also sets U_ADDRS
# (" iface=addr/prefix ..." for every interface).
usb_nets_now() {
  nn_ex=" $(awk '$2 != "-" {printf "%s ", $2}' $UST/devs 2>/dev/null)"
  [ "$(cat $ST/state 2>/dev/null)" = running ] && nn_ex="$nn_ex$(ap_if) "
  U_ADDRS=" $(ip -4 -o addr show 2>/dev/null | awk '{ i = $2; sub(/@.*/, "", i); printf "%s=%s ", i, $4 }')"
  {
    for nn_a in $U_ADDRS; do
      nn_i=${nn_a%%=*}
      case "$nn_ex" in *" $nn_i "*) continue ;; esac
      case "$nn_i" in sg[0-9]*) continue ;; esac
      echo "${nn_a#*=} if:$nn_i"
    done
    awk '$1 == "NETS" { n = split($2, a, ","); for (i = 1; i <= n; i++) if (a[i] != "-") print a[i], "hotspot" }
      $1 == "LINK" { r++; print "rank", $2, r; if ($3 == "phone" && $7 != "-") print $7, "net:" $2
        n = split($13, a, ","); for (i = 1; i <= n; i++) if (a[i] != "-") print a[i], "remote:" $2 }' $UST/cfg/usb.conf 2>/dev/null
    for nn_f in $UST/lease.*; do
      [ -r "$nn_f" ] || continue
      read -r nn_ip nn_p nn_net nn_rest < "$nn_f"; [ -n "$nn_net" ] && echo "$nn_net lease:${nn_f##*/lease.}"
    done
  } > $1
}

# usb_conflict <cidr> <link id> <link mode>: <cidr> overlaps a network the phone already uses (U_NETSF, see
# usb_nets_now) - prints the first one. Rule 10520 comes before every netd rule (VPNs included): routing such a
# subnet to an RC32 would capture the phone's own traffic to its Wi-Fi LAN or its carrier's DNS. An rc32 link's
# leased subnet gives way to the configured networks and to the boards listed before it in usb.conf.
usb_conflict() {
  awk -v c="$1" -v me="$2" -v mode="$3" '
    function n(x,  p) { split(x, p, "."); return ((p[1] * 256 + p[2]) * 256 + p[3]) * 256 + p[4] }
    function ov(a, b,  A, B, m, d) { split(a, A, "/"); split(b, B, "/"); if (A[2] == "") A[2] = 32; if (B[2] == "") B[2] = 32
      m = A[2] + 0 < B[2] + 0 ? A[2] + 0 : B[2] + 0; d = 2 ^ (32 - m); return int(n(A[1]) / d) == int(n(B[1]) / d) }
    $1 == "rank" { rank[$2] = $3; next }
    { k++; net[k] = $1; who[k] = $2 }
    END {
      for (i = 1; i <= k; i++) {
        split(who[i], w, ":"); if (w[2] == me) continue
        if (w[1] == "lease" && (mode != "rc32" || rank[w[2]] + 0 >= rank[me] + 0)) continue
        if (ov(c, net[i])) { print net[i] " (" who[i] ")"; exit 0 }
      }
      exit 1 }' "$U_NETSF" 2>/dev/null
}

# usb_routes <id> <iface> <our address> <subnet> <router> <remote csv> <table|->: the link's subnet and the
# networks behind the RC32 (via <router>), for the phone's apps and for forwarded traffic (table local_network,
# rule 10520), and for rc32 links the link's own table (subnet, "default via the RC32", rule 10530 for "oif", and
# for "from <our address>" while the subnet is routed - see below).
# A network that overlaps one the phone uses is left out (usb_conflict), and so is a remote network inside the
# link's own subnet (it would replace the connected route the link depends on). Re-checked every pass (Wi-Fi
# networks change) but re-applied only when the result changes. Sets r_conf (the subnet's clash, if any) and
# r_bad (remote networks left out).
usb_routes() {
  r_id=$1; r_x=$2; r_a=$3; r_net=$4; r_via=$5; r_rem=$6; r_t=$7
  r_conf=$(usb_conflict $r_net $r_id $ln_mode)
  r_ok=""; r_bad=""
  for r_s in $(echo "$r_rem" | tr ',' ' '); do
    case "$r_s" in -|*[!0-9./]*) continue ;; esac
    if cidr_overlap $r_s $r_net || usb_conflict $r_s $r_id $ln_mode >/dev/null; then r_bad="$r_bad $r_s"; else r_ok="$r_ok $r_s"; fi
  done
  r_key="$r_x $r_a $r_net $r_via $r_t${r_conf:+ conflict}$r_ok"   # (no space at its end: "read" would drop it)
  r_old=""; [ -r $UST/rkey.$r_id ] && read -r r_old < $UST/rkey.$r_id
  [ "$r_key" = "$r_old" ] && usb_routed && return 0
  # What was routed before and isn't wanted now (another subnet, a remote network removed or now clashing).
  r_want=" $r_ok "; [ -z "$r_conf" ] && r_want=" $r_net$r_want"
  for r_o in $(cat $UST/routes.$r_id 2>/dev/null); do
    case "$r_want" in *" $r_o "*) continue ;; esac
    rule_clear $USB_LOCAL_PREF to $r_o
    ip route del $r_o table local_network 2>/dev/null
  done
  : > $UST/routes.$r_id.tmp
  if [ -z "$r_conf" ]; then
    ip route replace $r_net dev $r_x table local_network src $r_a
    rule_set $USB_LOCAL_PREF to $r_net local_network
    echo $r_net >> $UST/routes.$r_id.tmp
  else
    usb_log "$r_id: $r_net overlaps $r_conf - not routed"
  fi
  if [ "$r_t" != - ]; then
    ip route flush table $r_t 2>/dev/null
    ip route replace $r_net dev $r_x src $r_a table $r_t
    ip route replace default via $r_via dev $r_x table $r_t
    rule_set $USB_OIF_PREF oif $r_x $r_t
    # The internet probe's replies (usb_health) arrive on the link for our address. The reverse-path check looks
    # up the way back without an oif - "from <our address>" - and with rp_filter on, a lookup that finds nothing
    # drops them: it does whenever Android has no default network (Wi-Fi and mobile data off - exactly when the
    # RC32 is the only internet). This rule makes it find the link. Not while the subnet clashes (another board may
    # have the same address; the link isn't used then).
    r_of=""; r_ot=""; [ -r $UST/rfrom.$r_id ] && read -r r_of r_ot < $UST/rfrom.$r_id
    r_nf=""; [ -z "$r_conf" ] && r_nf="$r_a $r_t"
    [ -n "$r_of" ] && [ "$r_of $r_ot" != "$r_nf" ] && rule_clear $USB_OIF_PREF from $r_of lookup $r_ot
    if [ -n "$r_nf" ]; then rule_set $USB_OIF_PREF from $r_a $r_t; echo "$r_nf" > $UST/rfrom.$r_id; else rm -f $UST/rfrom.$r_id; fi
  fi
  for r_s in $r_ok; do
    ip route replace $r_s via $r_via dev $r_x table local_network
    rule_set $USB_LOCAL_PREF to $r_s local_network
    [ "$r_t" != - ] && ip route replace $r_s via $r_via dev $r_x table $r_t
    echo $r_s >> $UST/routes.$r_id.tmp
  done
  [ -n "$r_bad" ] && usb_log "$r_id: not routed (overlap the link or a network the phone uses):$r_bad"
  mv $UST/routes.$r_id.tmp $UST/routes.$r_id
  echo "$r_key" > $UST/rkey.$r_id
}

# usb_routed: what usb_routes set up before is still there (r_* are its). An interface that goes down takes all its
# routes with it, a restart of netd all rules: the first one of each says it for all.
usb_routed() {
  if [ -z "$r_conf" ]; then
    ip rule 2>/dev/null | grep -q "^$USB_LOCAL_PREF:.* to $r_net " &&
      [ -n "$(ip route show table local_network $r_net dev $r_x 2>/dev/null)" ]
  else
    [ "$r_t" = - ] || [ -n "$(ip route show table $r_t $r_net dev $r_x 2>/dev/null)" ]
  fi
}

# usb_unroute <id> <iface> [table]: remove what usb_routes set up.
usb_unroute() {
  for ur_n in $(cat $UST/routes.$1 2>/dev/null); do
    rule_clear $USB_LOCAL_PREF to $ur_n
    ip route del $ur_n table local_network 2>/dev/null
  done
  rm -f $UST/routes.$1 $UST/rkey.$1
  rule_clear $USB_OIF_PREF oif $2
  ur_f=""; ur_t=""; [ -r $UST/rfrom.$1 ] && read -r ur_f ur_t < $UST/rfrom.$1
  [ -n "$ur_f" ] && rule_clear $USB_OIF_PREF from $ur_f lookup $ur_t
  rm -f $UST/rfrom.$1
  [ -n "$3" ] && ip route flush table $3 2>/dev/null
}

# usb_inet_drop <id>: the link is no internet source any more - at once (the hotspot reads $UST/inet).
usb_inet_drop() {
  [ -s $UST/inet ] || return 0
  awk -v i="$1" '$3 != i' $UST/inet > $UST/inet.tmp && mv $UST/inet.tmp $UST/inet
}

# The hotspot's upstream through an RC32 (upstream_table): the first working internet source - only while the
# loop that checks it runs (this boot), its table still routes and its firewall chain is in place. A stale file
# (loop killed, phone rebooted, board gone) must never black-hole the hotspot's internet. The chain is hooked as
# mu_FWD_n for a moment during every rebuild (usb_fw_build: new hook, old one gone, then the rename): that counts
# too (one listing, not two checks a rename could fall between), or the hotspot would leave the RC32 and come back.
usb_inet_table() {
  [ -s $UST/inet ] || return 1
  [ "$(cat $UST/boot_id 2>/dev/null)" = "$(cat $PROCSYS/kernel/random/boot_id 2>/dev/null)" ] || return 1
  usb_loop_alive || return 1
  ui_t=""; read -r ui_t ui_x ui_rest < $UST/inet
  case "$ui_t" in 610[0-9][0-9]) ;; *) return 1 ;; esac
  [ -n "$(ip route show table $ui_t default 2>/dev/null)" ] || return 1
  $IPT -S FORWARD 2>/dev/null | grep -qE '^-A FORWARD -j mu_FWD(_n)?$' || return 1
  echo "$ui_t"
}

# usb_slot <id>: the link's table slot, 0..3 (kept while the loop runs).
usb_slot() {
  [ -s $UST/slot.$1 ] && { cat $UST/slot.$1; return 0; }
  so_k=0
  while [ $so_k -le 3 ]; do
    cat $UST/slot.* 2>/dev/null | grep -qx "$so_k" || { echo $so_k > $UST/slot.$1; echo $so_k; return 0; }
    so_k=$((so_k + 1))
  done
  return 1
}

# A new RC32 interface. IPv6 goes off before the link goes up: there is no ip6tables here, and an up interface
# gets a link-local address (and takes router advertisements) that no firewall rule covers. Reverse-path filter
# loose: replies to the internet probe through an RC32 arrive on it while the phone's own route to the internet
# points elsewhere, and strict mode (the effective value is the higher of "all" and the interface) drops them.
usb_if_prepare() {   # <id> <iface> <ifindex>
  pp_ra=$(cat $PROCSYS/net/ipv4/conf/all/rp_filter 2>/dev/null)
  pp_rp=$(cat $PROCSYS/net/ipv4/conf/$2/rp_filter 2>/dev/null)
  pp_v6=$(cat $PROCSYS/net/ipv6/conf/$2/disable_ipv6 2>/dev/null)
  echo "$2 $3 ${pp_rp:--} ${pp_v6:--}" > $UST/sysctl.$1
  [ -n "$U_RPLOGGED" ] || { usb_log "rp_filter was all=${pp_ra:-?} $2=${pp_rp:-?}, disable_ipv6 ${pp_v6:-?} (now loose, off)"; U_RPLOGGED=1; }
  echo 1 > $PROCSYS/net/ipv6/conf/$2/disable_ipv6
  echo 2 > $PROCSYS/net/ipv4/conf/$2/rp_filter
  ip link set $2 up
}

usb_dhcp_kill() {
  dk_p=$(cat $UST/udhcpc.$1.pid 2>/dev/null)
  pid_ok "$dk_p" "udhcpc[.]$1[.]sh" && kill "$dk_p" 2>/dev/null
  rm -f $UST/udhcpc.$1.pid
}

# usb_link_down <id> [down|stop]: undo everything set up for a link. "down": its interface stays but isn't ours to
# use any more - take it down (the engine owns RC32 interfaces); "stop" (usb stop): also put its sysctls back.
usb_link_down() {
  ld_id=$1
  usb_dhcp_kill $ld_id
  usb_inet_drop $ld_id
  ld_m=""; ld_x=""; ld_ix=""; ld_a=-; ld_p=-
  [ -r $UST/applied.$ld_id ] && read -r ld_m ld_x ld_ix ld_since ld_a ld_p ld_rest < $UST/applied.$ld_id
  [ -n "$ld_x" ] || { [ -r $UST/link.$ld_id ] && read -r ld_st ld_x ld_ix ld_rest < $UST/link.$ld_id; }
  [ "$ld_x" = - ] && ld_x=""
  ld_t=""; [ -s $UST/slot.$ld_id ] && ld_t=$((USB_TABLE + $(cat $UST/slot.$ld_id)))
  if [ -n "$ld_x" ]; then
    usb_unroute $ld_id $ld_x $ld_t
    rule_clear $USB_UP_PREF iif $ld_x
    rule_clear $USB_TS_PREF iif $ld_x
    # Those rules match the interface's name, and another link may have it now (boards re-enumerated in another
    # order) and have just set up its own under it: it applies them again (its caches say they are in place).
    for ld_f in $UST/applied.*; do
      [ -r "$ld_f" ] || continue
      ld_o=${ld_f##*/applied.}
      case "$ld_o" in "$ld_id"|*.*) continue ;; esac
      ld_ox=""; read -r ld_om ld_ox ld_orest < "$ld_f"
      [ "$ld_ox" = "$ld_x" ] && rm -f $UST/up.$ld_o $UST/ts.$ld_o $UST/rkey.$ld_o
    done
    [ "$ld_a" != - ] && ip addr del $ld_a/$ld_p dev $ld_x 2>/dev/null
    if [ -r $UST/lease.$ld_id ]; then
      read -r ld_lip ld_lp ld_rest < $UST/lease.$ld_id
      [ -n "$ld_lip" ] && ip addr del $ld_lip/$ld_lp dev $ld_x 2>/dev/null
    fi
    # Only if the name still belongs to the same board (another one may have it now).
    ld_cix=$(cat $SYS/class/net/$ld_x/ifindex 2>/dev/null)
    if [ -n "$2" ] && [ -n "$ld_cix" ] && [ "$ld_cix" = "$ld_ix" ]; then
      ip link set $ld_x down 2>/dev/null
      if [ "$2" = stop ] && [ -r $UST/sysctl.$ld_id ]; then
        read -r ls_x ls_ix ls_rp ls_v6 < $UST/sysctl.$ld_id
        if [ "$ls_x $ls_ix" = "$ld_x $ld_ix" ]; then
          [ "$ls_rp" != - ] && echo "$ls_rp" > $PROCSYS/net/ipv4/conf/$ld_x/rp_filter
          [ "$ls_v6" != - ] && echo "$ls_v6" > $PROCSYS/net/ipv6/conf/$ld_x/disable_ipv6
        fi
      fi
    fi
  else
    [ -n "$ld_t" ] && ip route flush table $ld_t 2>/dev/null
  fi
  rm -f $UST/lease.$ld_id $UST/link.$ld_id $UST/probe.$ld_id $UST/applied.$ld_id $UST/health.$ld_id \
    $UST/probet.$ld_id $UST/peer.$ld_id $UST/pping.$ld_id $UST/nopeer.$ld_id $UST/nolease.$ld_id $UST/up.$ld_id \
    $UST/ts.$ld_id $UST/sysctl.$ld_id
}

# ---- one link per pass (ln_* = its usb.conf record, U_* = this pass's shared facts)

usb_link_pass() {
  lp_id=$ln_id
  if ! usb_dev "$ln_ser" $UST/devs || [ "$d_if" = - ]; then
    # Unplugged (or without USB networking): undo it all at once - rules match interface names, and the next
    # board to get this name must not inherit them.
    { [ -r $UST/applied.$lp_id ] || [ -r $UST/udhcpc.$lp_id.pid ] || [ -r $UST/lease.$lp_id ]; } && usb_link_down $lp_id
    usb_state $lp_id absent - - - - - - - -
    return 0
  fi
  lp_x=$d_if; lp_ix=$d_ix
  lp_am=""; lp_ax=""; lp_aix=""; lp_since=$U_NOW
  [ -r $UST/applied.$lp_id ] && read -r lp_am lp_ax lp_aix lp_since lp_aa lp_ap lp_arest < $UST/applied.$lp_id
  # Another interface (replugged, re-enumerated, another board took the name) or another direction: start over.
  if [ "$lp_am $lp_ax $lp_aix" != "$ln_mode $lp_x $lp_ix" ]; then
    [ -n "$lp_am" ] && usb_link_down $lp_id
    usb_if_prepare $lp_id $lp_x $lp_ix
    lp_since=$U_NOW
    echo "$ln_mode $lp_x $lp_ix $lp_since - -" > $UST/applied.$lp_id
    if [ "$d_pid" = 0104 ] && [ "$ln_mode" = rc32 ]; then
      # Such an interface goes down once more in this pass (usb_pass, U_AGAIN), which would take the routes of a lease
      # with it: the DHCP client starts in the next one.
      case "$lp_x" in eth*) U_AGAIN="$U_AGAIN $lp_x"; usb_state $lp_id starting $lp_x $lp_ix - - - - - -; return 0 ;; esac
    fi
  fi
  if [ "$ln_mode" = phone ]; then usb_phone_pass; else usb_rc32_pass; fi
}

# PHONE_ROUTER: our gateway address on the link, the RC32 at its static address (peer).
usb_phone_pass() {
  # (usb.conf comes from the app's validated config; still, nothing but addresses goes into a command line.)
  case "$ln_gw:$ln_pfx:$ln_net:$ln_peer" in
    *[!0-9./:]*|*::*|:*|*:) usb_state $lp_id error $lp_x $lp_ix - - - - - -; return 0 ;;
  esac
  read -r pp_m pp_x pp_ix pp_since pp_a pp_p pp_rest < $UST/applied.$lp_id
  if [ "$pp_a/$pp_p" != "$ln_gw/$ln_pfx" ]; then
    # New addressing (edited link): the old address and everything routed with it go first.
    [ "$pp_a" != - ] && { usb_unroute $lp_id $lp_x; ip addr del $pp_a/$pp_p dev $lp_x 2>/dev/null; }
    echo "$ln_mode $lp_x $lp_ix $pp_since $ln_gw $ln_pfx" > $UST/applied.$lp_id
  fi
  case "$U_ADDRS" in
    *" $lp_x=$ln_gw/$ln_pfx "*) ;;
    *) ip addr replace $ln_gw/$ln_pfx dev $lp_x; rm -f $UST/rkey.$lp_id ;;
  esac
  usb_routes $lp_id $lp_x $ln_gw $ln_net $ln_peer "$ln_rem" -
  # The RC32 answers at its address: a neighbour entry that isn't stale-dead, or a ping (in the background, at
  # most every 10 s: the loop never waits for a ping).
  pp_last=0; [ -r $UST/peer.$lp_id ] && read -r pp_last < $UST/peer.$lp_id
  case "$(ip neigh show $ln_peer dev $lp_x 2>/dev/null)" in
    *REACHABLE*|*STALE*|*DELAY*) pp_last=$U_NOW; echo $U_NOW > $UST/peer.$lp_id ;;
    *)
      pp_pt=0; [ -r $UST/pping.$lp_id ] && read -r pp_pt < $UST/pping.$lp_id
      if [ $((U_NOW - pp_pt)) -ge 10 ]; then
        echo $U_NOW > $UST/pping.$lp_id
        ( ping -c 1 -W 1 -I $lp_x $ln_peer >/dev/null 2>&1 && date +%s > $UST/peer.$lp_id ) </dev/null >/dev/null 2>&1 &
      fi
      ;;
  esac
  pp_reason=-
  if [ $((U_NOW - pp_last)) -gt 15 ]; then
    # Since when: the interface appeared, or the RC32 last answered.
    pp_from=$pp_since; [ "$pp_last" -gt "$pp_from" ] && pp_from=$pp_last
    if [ $((U_NOW - pp_from)) -lt 20 ]; then pp_reason=no_peer_yet; else pp_reason=no_peer_wrong_mode; fi
  fi
  # Internet: Android's default network only - never an RC32 (a phone link behind an rc32 link's HaLow mesh
  # could route into itself).
  pp_up=-
  if [ "$ln_inet" = 1 ]; then
    [ -n "$U_UPT" ] || U_UPT="$(netd_default_table) "
    [ "$U_UPT" != " " ] && pp_up="${U_UPT% } $(cat $SYS/class/net/${U_UPT% }/ifindex 2>/dev/null)"
  fi
  pp_old=""; [ -r $UST/up.$lp_id ] && read -r pp_old < $UST/up.$lp_id
  if [ "$lp_x $pp_up" != "$pp_old" ]; then
    if [ "$pp_up" = - ]; then rule_clear $USB_UP_PREF iif $lp_x; else rule_set $USB_UP_PREF iif $lp_x ${pp_up% *}; fi
    echo "$lp_x $pp_up" > $UST/up.$lp_id
    if [ "$pp_up" != - ]; then usb_log "$lp_id: internet -> ${pp_up%% *}"; elif [ "$ln_inet" = 1 ]; then usb_log "$lp_id: no upstream"; fi
  fi
  # The tailnet (the Tailscale app's VPN, table named after its tun). v1: no exit node or shared subnet for links.
  pp_ts=-
  if [ "$ln_ts" = 1 ]; then
    [ -n "$U_TS" ] || U_TS="$(tailscale_iface) "
    [ "$U_TS" != " " ] && pp_ts="${U_TS% } $(cat $SYS/class/net/${U_TS% }/ifindex 2>/dev/null)"
  fi
  pp_old=""; [ -r $UST/ts.$lp_id ] && read -r pp_old < $UST/ts.$lp_id
  if [ "$lp_x $ln_net $pp_ts" != "$pp_old" ]; then
    rule_clear $USB_TS_PREF iif $lp_x
    [ "$pp_ts" != - ] && rule_set $USB_TS_PREF from $ln_net to 100.64.0.0/10 iif $lp_x ${pp_ts% *}
    echo "$lp_x $ln_net $pp_ts" > $UST/ts.$lp_id
  fi
  if [ -n "$r_conf" ]; then
    usb_state $lp_id error $lp_x $lp_ix $ln_gw $ln_peer $ln_pfx - - subnet_conflict
  else
    [ "$pp_reason" = - ] && [ -n "$r_bad" ] && pp_reason=remote_conflict
    usb_state $lp_id up $lp_x $lp_ix $ln_gw $ln_peer $ln_pfx - - $pp_reason
  fi
}

# RC32_ROUTER: busybox udhcpc on the link; usb_dhcp_event applies its leases.
usb_rc32_pass() {
  rp_k=$(usb_slot $lp_id) || { usb_state $lp_id error $lp_x $lp_ix - - - - - -; return 0; }
  rp_t=$((USB_TABLE + rp_k))
  rp_inet=-; [ "$ln_src" = 1 ] && rp_inet=0
  rp_p=$(cat $UST/udhcpc.$lp_id.pid 2>/dev/null)
  if ! pid_ok "$rp_p" "udhcpc[.]$lp_id[.]sh"; then
    [ -n "$U_BB" ] || U_BB="$(usb_busybox) "
    if [ "$U_BB" = " " ]; then
      U_BB=""
      usb_state $lp_id error $lp_x $lp_ix - - - $rp_inet $rp_t no_dhcp_client
      return 0
    fi
    # udhcpc execs its -s script directly, with the event as its only argument (the interface is in the
    # environment): one small script per link that hands the event to the engine with the link's id. dhcp-event
    # checks the interface and ifindex against link.<id>, so that is written first.
    printf '#!/system/bin/sh\nexec sh %s/mh_engine.sh usb dhcp-event %s "$1"\n' "$ST" "$lp_id" > $UST/udhcpc.$lp_id.sh
    chmod 700 $UST/udhcpc.$lp_id.sh
    rp_s=""; rp_lx=""; rp_lix=""; [ -r $UST/link.$lp_id ] && read -r rp_s rp_lx rp_lix rp_rest < $UST/link.$lp_id
    [ "$rp_lx $rp_lix" = "$lp_x $lp_ix" ] || usb_state $lp_id starting $lp_x $lp_ix - - - $rp_inet $rp_t -
    ${U_BB% } udhcpc -i $lp_x -s $UST/udhcpc.$lp_id.sh -p $UST/udhcpc.$lp_id.pid -b -t 5 -T 3 -A 10 -x hostname:segap </dev/null >/dev/null 2>&1 &
  fi
  rp_ip=""; [ -r $UST/lease.$lp_id ] && read -r rp_ip rp_pfx rp_net rp_r rp_dns rp_rest < $UST/lease.$lp_id
  if [ -n "$rp_ip" ]; then
    rm -f $UST/nolease.$lp_id
    case "$U_ADDRS" in
      *" $lp_x=$rp_ip/$rp_pfx "*) ;;
      *) ip addr replace $rp_ip/$rp_pfx dev $lp_x; rm -f $UST/rkey.$lp_id ;;
    esac
    usb_routes $lp_id $lp_x $rp_ip $rp_net $rp_r "$ln_rem" $rp_t
    if [ -n "$r_conf" ]; then
      usb_state $lp_id error $lp_x $lp_ix $rp_ip $rp_r $rp_pfx $rp_inet $rp_t subnet_conflict
      return 0
    fi
    [ "$ln_src" = 1 ] && usb_health $lp_id $lp_x && rp_inet=1
    rp_reason=-; [ -n "$r_bad" ] && rp_reason=remote_conflict
    usb_state $lp_id up $lp_x $lp_ix $rp_ip $rp_r $rp_pfx $rp_inet $rp_t $rp_reason
    return 0
  fi
  # No lease. Anything a lease had set up that is still around (the lease vanished in the middle of a pass) goes.
  [ -r $UST/routes.$lp_id ] && usb_unroute $lp_id $lp_x $rp_t
  rm -f $UST/health.$lp_id $UST/probe.$lp_id
  rp_nl=""; [ -r $UST/nolease.$lp_id ] && read -r rp_nl rp_had < $UST/nolease.$lp_id
  if [ -z "$rp_nl" ]; then
    rp_had=0; case "$(cat $UST/link.$lp_id 2>/dev/null)" in up*|error*) rp_had=1 ;; esac
    rp_nl=$U_NOW; echo "$rp_nl $rp_had" > $UST/nolease.$lp_id
  fi
  # No lease 20 s after the board appeared (or lost it): it is probably not in LAN mode.
  if [ $((U_NOW - rp_nl)) -ge 20 ]; then usb_state $lp_id noaddr $lp_x $lp_ix - - - $rp_inet $rp_t no_lease_wrong_mode
  elif [ "$rp_had" = 1 ]; then usb_state $lp_id noaddr $lp_x $lp_ix - - - $rp_inet $rp_t no_lease
  else usb_state $lp_id starting $lp_x $lp_ix - - - $rp_inet $rp_t -
  fi
}

# usb_health <id> <iface>: the RC32 reaches the internet (succeeds while healthy). A background ping every 10 s
# writes probe.<id>; one success makes the link healthy, two failures in a row unhealthy.
usb_health() {
  hl_ok=0; hl_f=0; hl_seen=0
  [ -r $UST/health.$1 ] && read -r hl_ok hl_f hl_seen < $UST/health.$1
  hl_r=""; hl_e=""; [ -r $UST/probe.$1 ] && read -r hl_r hl_e < $UST/probe.$1
  if [ -n "$hl_e" ] && [ "$hl_e" != "$hl_seen" ]; then
    hl_was=$hl_ok
    if [ "$hl_r" = ok ]; then hl_ok=1; hl_f=0; else hl_f=$((hl_f + 1)); [ $hl_f -ge 2 ] && hl_ok=0; fi
    echo "$hl_ok $hl_f $hl_e" > $UST/health.$1
    hl_w=RC32; [ "$d_pid" = 0104 ] && hl_w=board   # (usb_link_pass has just looked at it)
    [ "$hl_ok" != "$hl_was" ] && { if [ $hl_ok = 1 ]; then usb_log "$1: the $hl_w has internet"; else usb_log "$1: the $hl_w has no internet"; fi; }
  fi
  hl_pt=0; [ -r $UST/probet.$1 ] && read -r hl_pt < $UST/probet.$1
  if [ $((U_NOW - hl_pt)) -ge 10 ]; then
    echo $U_NOW > $UST/probet.$1
    ( if ping -c 1 -W 2 -I $2 1.1.1.1 >/dev/null 2>&1 || ping -c 1 -W 2 -I $2 8.8.8.8 >/dev/null 2>&1; then hl_res=ok; else hl_res=fail; fi
      echo "$hl_res $(date +%s)" > $UST/probe.$1.tmp && mv $UST/probe.$1.tmp $UST/probe.$1 ) </dev/null >/dev/null 2>&1 &
  fi
  [ "$hl_ok" = 1 ]
}

# ---- udhcpc events

# usb dhcp-event <id> <deconfig|bound|renew|leasefail|nak>, from udhcpc's per-link script. Its environment:
# interface, ip, mask (prefix length), subnet, router, dns, serverid. Nothing in it is trusted: every value is checked, and
# the lease file is read as data (never sourced).
usb_dhcp_event() {
  de_id=$1
  case "$de_id" in ''|*[!a-z0-9]*) return 0 ;; esac
  [ -r $UST/link.$de_id ] || return 0
  read -r de_st de_x de_ix de_rest < $UST/link.$de_id
  # udhcpc follows its interface by name, and names move between boards on replug: act only for the interface
  # (and ifindex) the loop started this client on.
  [ -n "$interface" ] && [ "$interface" = "$de_x" ] || return 0
  [ "$(cat $SYS/class/net/$de_x/ifindex 2>/dev/null)" = "$de_ix" ] || return 0
  usb_link_load $de_id && [ "$ln_mode" = rc32 ] || return 0
  de_k=$(cat $UST/slot.$de_id 2>/dev/null); [ -n "$de_k" ] || return 0
  de_t=$((USB_TABLE + de_k))
  case "$2" in
    bound|renew)
      de_ip=$ip; de_r=${router%% *}
      if usb_is_linux "$ln_ser"; then
        # In LAN it may offer no gateway: it is still the router of its link.
        [ -n "$de_r" ] || de_r=$serverid
        if is_ipv4 "$de_ip" && in_cidr "$de_ip" $USB_RESCUE; then
          [ "$2" = bound ] && usb_log "$de_id: the board's USB port is Off: its address is only for managing it, and not used"
          return 0
        fi
      fi
      is_ipv4 "$de_ip" && is_ipv4 "$de_r" || { usb_log "$de_id: lease with a bad address ignored"; return 0; }
      de_p=$mask
      case "$de_p" in ''|*[!0-9]*) de_p=""; is_ipv4 "$subnet" && de_p=$(mask_len "$subnet") ;; esac
      # Routes to the subnet come before every netd rule: nothing wider than a /16.
      [ -n "$de_p" ] && [ "$de_p" -ge 16 ] && [ "$de_p" -le 30 ] || { usb_log "$de_id: lease $de_ip/${de_p:-?} ignored (prefix not /16../30)"; return 0; }
      de_net=$(net_of $de_ip $de_p)
      de_dns=""; for de_d in $dns; do is_ipv4 "$de_d" && de_dns="$de_dns${de_dns:+,}$de_d"; done
      de_old=""; [ -r $UST/lease.$de_id ] && read -r de_old de_op de_rest < $UST/lease.$de_id
      if [ -n "$de_old" ] && [ "$de_old/$de_op" != "$de_ip/$de_p" ]; then
        # A new address: the old one and its routes go first ("ip addr replace" would keep both).
        usb_lease_clear $de_id $de_x $de_t
      fi
      ip addr replace $de_ip/$de_p dev $de_x
      echo "$de_ip $de_p $de_net $de_r ${de_dns:--}" > $UST/lease.$de_id.tmp && mv $UST/lease.$de_id.tmp $UST/lease.$de_id
      [ "$de_old/$de_op" != "$de_ip/$de_p" ] && usb_log "$de_id: lease $de_ip/$de_p from $de_r"
      U_NETSF=$UST/nets.$$; usb_nets_now $U_NETSF
      rm -f $UST/rkey.$de_id
      usb_routes $de_id $de_x $de_ip $de_net $de_r "$ln_rem" $de_t
      rm -f $U_NETSF
      ;;
    deconfig|leasefail|nak)
      [ -r $UST/lease.$de_id ] && usb_log "$de_id: lease lost ($2)"
      usb_lease_clear $de_id $de_x $de_t
      ;;
  esac
  return 0
}

# usb_lease_clear <id> <iface> <table>: the lease is gone - its address, routes, and at once its use as the
# hotspot's internet source.
usb_lease_clear() {
  lc_ip=""; [ -r $UST/lease.$1 ] && read -r lc_ip lc_p lc_rest < $UST/lease.$1
  rm -f $UST/lease.$1
  usb_inet_drop $1
  [ -n "$lc_ip" ] && ip addr del $lc_ip/$lc_p dev $2 2>/dev/null
  usb_unroute $1 $2 $3
}

# ---- internet sources

# The hotspot's internet sources: the rc32 links with "inetsrc" that are up and have internet, in usb.conf order
# (U_INET, built by the pass). The file changes in two steps around the firewall rebuild (see usb_pass), so the
# hotspot only ever routes into an RC32 whose rules are in place. Links that leave (U_GONE) get their flows reset
# (usb_relink) - only once the hotspot left them and their new rules are in place, so nothing NATs a new flow onto
# them in between.
usb_inet_removals() {
  U_GONE=""
  [ -s $UST/inet ] || return 0
  ir_keep=""; ir_gone=""
  while read -r ir_t ir_x ir_id ir_rest; do
    case "$U_INET" in
      *"$ir_t $ir_x $ir_id"*) ir_keep="$ir_keep$ir_t $ir_x $ir_id
" ;;
      *) ir_gone="$ir_gone $ir_id" ;;
    esac
  done < $UST/inet
  [ -z "$ir_gone" ] && return 0
  printf '%s' "$ir_keep" > $UST/inet.tmp && mv $UST/inet.tmp $UST/inet
  U_GONE=$ir_gone
  # The hotspot leaves them now, not at its watchdog's next pass (as in usb_stop).
  [ "$(cat $ST/state 2>/dev/null)" = running ] && apply_upstream >/dev/null 2>&1
  return 0
}

# usb_relink <id>: drop every connection NATed onto the link (removing an address makes the kernel flush the
# MASQUERADE entries of that interface). Once the hotspot's upstream moved back to Wi-Fi/mobile, those flows would
# leave with the RC32 LAN address and hang - long-lived UDP (WireGuard, QUIC) for as long as the client sends.
usb_relink() {
  [ -r $UST/lease.$1 ] && [ -r $UST/link.$1 ] || { usb_log "usb: $1 internet lost"; return 0; }
  read -r rl_ip rl_p rl_net rl_r rl_rest < $UST/lease.$1
  read -r rl_st rl_x rl_rest < $UST/link.$1
  [ -d $SYS/class/net/$rl_x ] || return 0
  ip addr del $rl_ip/$rl_p dev $rl_x 2>/dev/null
  ip addr add $rl_ip/$rl_p dev $rl_x
  # Deleting the address took its routes along (local_network, the link's table): put them back.
  rm -f $UST/rkey.$1
  usb_link_load $1 && [ -s $UST/slot.$1 ] && usb_routes $1 $rl_x $rl_ip $rl_net $rl_r "$ln_rem" $((USB_TABLE + $(cat $UST/slot.$1)))
  usb_log "usb: $1 internet lost - flows reset"
}

# ---- forwarding

usb_forwarding() {
  if [ "$U_ANY" = 1 ]; then
    if [ ! -f $UST/forwarding ]; then
      : > $UST/forwarding
      fwd_need
      # netd turns forwarding off when its own last user goes away: register as one.
      timeout 5 ndc ipfwd enable segap_usb >/dev/null 2>&1
      usb_log "forwarding on"
    elif [ "$(cat $PROCSYS/net/ipv4/ip_forward 2>/dev/null)" != 1 ]; then
      echo 1 > $PROCSYS/net/ipv4/ip_forward
      timeout 5 ndc ipfwd enable segap_usb >/dev/null 2>&1
      usb_log "ip_forward re-enabled"
    fi
  elif [ -f $UST/forwarding ]; then
    rm -f $UST/forwarding
    timeout 5 ndc ipfwd disable segap_usb >/dev/null 2>&1
    fwd_release usb
    usb_log "forwarding released"
  fi
}

# ---- firewall
# Chains: mu_FWD (FORWARD) with mu_SPF (anti-spoof, called from mu_FWD), mu_IN (INPUT), mu_OUT (OUTPUT), mu_NAT
# (nat POSTROUTING), mu_MSS (mangle FORWARD); the access policy's mu_ACL (from mu_FWD) and mu_ACLIN (from mu_IN). Hooked first in each built-in chain, ahead of the hotspot's mh_* and
# the instances' sg_*: their "! -o $IF" rules mean "the upstream" and would otherwise let Wi-Fi networks into any
# RC32. Every filter rule names an RC32 interface (-i/-o), so nothing else is affected.
# Rebuilt as a whole into fresh chains (<name>_n): the new chain is hooked first, then the old hook and chain go,
# then the new chain takes the name - there is never a moment without the USB policy (or with half of it).

USB_FW_HOOKS="filter:FORWARD:mu_FWD filter:INPUT:mu_IN filter:OUTPUT:mu_OUT nat:POSTROUTING:mu_NAT mangle:FORWARD:mu_MSS"

# usb_fw_drop <suffix>: unhook and delete the chains mu_*<suffix> ("" = the live ones, "_n" = a half-built set).
usb_fw_drop() {
  for fd_h in $USB_FW_HOOKS; do
    fd_tb=${fd_h%%:*}; fd_c=${fd_h#*:}; fd_b=${fd_c%%:*}; fd_c=${fd_c#*:}$1
    while $IPT -t $fd_tb -D $fd_b -j $fd_c 2>/dev/null; do :; done
    $IPT -t $fd_tb -F $fd_c 2>/dev/null; $IPT -t $fd_tb -X $fd_c 2>/dev/null
  done
  # mu_SPF is called from mu_FWD only: it can go once mu_FWD is gone. So are the access policy's (mu_ACLIN from mu_IN).
  $IPT -F mu_SPF$1 2>/dev/null; $IPT -X mu_SPF$1 2>/dev/null
  for fd_c in mu_ACL mu_ACLIN mu_ACLIA mu_ACLID; do $IPT -F $fd_c$1 2>/dev/null; done
  for fd_c in mu_ACL mu_ACLIN mu_ACLIA mu_ACLID; do $IPT -X $fd_c$1 2>/dev/null; done
}

# The hooks are in place and first. On some pass the backstop finds another chain in front (something inserted
# at 1 without hook_pos): the rebuild then puts a new hook at 1 before it removes the old one (by its chain's
# name, never by a rule number another writer could shift).
usb_fw_first() {
  for ff_h in filter:FORWARD:mu_FWD filter:INPUT:mu_IN filter:OUTPUT:mu_OUT nat:POSTROUTING:mu_NAT; do
    ff_tb=${ff_h%%:*}; ff_c=${ff_h#*:}; ff_b=${ff_c%%:*}; ff_c=${ff_c#*:}
    case "$($IPT -t $ff_tb -S $ff_b 1 2>/dev/null)" in *"-j $ff_c") ;; *) return 1 ;; esac
  done
  return 0
}

# usb_reach <csv>: the CIDRs of a list; "@<id>" is that rc32 link's subnet while it has a lease.
usb_reach() {
  for re_t in $(echo "$1" | tr ',' ' '); do
    case "$re_t" in
      @*) re_l=""; [ -r $UST/lease.${re_t#@} ] && read -r re_ip re_p re_l re_rest < $UST/lease.${re_t#@}; [ -n "$re_l" ] && echo "$re_l" ;;
      -|*[!0-9./]*) ;;
      */*) echo "$re_t" ;;
    esac
  done
}

# usb_reach_home <csv>: a reach list as "<cidr>=<iface>": each network with the interface it is served on now
# (fb_homes, see usb_fw_build). One that isn't served now (the hotspot off, a link not up) is left out.
usb_reach_home() {
  for rh_t in $(echo "$1" | tr ',' ' '); do
    case "$rh_t" in ''|-|*[!0-9a-z./@]*) continue ;; esac
    case "$fb_homes" in *" $rh_t="*) rh_v=${fb_homes#*" $rh_t="}; echo "${rh_v%% *}" ;; esac
  done
}

usb_fw_build() {
  usb_fw_drop _n
  $IPT -N mu_FWD_n; $IPT -N mu_SPF_n; $IPT -N mu_IN_n; $IPT -N mu_OUT_n
  $IPT -t nat -N mu_NAT_n; $IPT -t mangle -N mu_MSS_n
  fb_hif=""; [ "$(cat $ST/state 2>/dev/null)" = running ] && fb_hif=$(ap_if)
  fb_nets=$(usb_reach "$(awk '$1 == "NETS" {print $2; exit}' $UST/cfg/usb.conf)")
  fb_app=$(awk '$1 == "APP" {print $2; exit}' $UST/cfg/usb.conf); case "$fb_app" in ''|*[!0-9]*) fb_app="" ;; esac
  fb_all=$(awk '$2 != "-" {printf "%s ", $2}' $UST/devs 2>/dev/null)
  fb_up=" "; fb_oth=""

  # First every link's state: the up links (fb_up: up, with a subnet) and where each network the hotspot and
  # the links serve really is (fb_homes: " <cidr or @id>=<cidr>=<iface>" - the hotspot's groups on the hotspot
  # while it runs, a link's subnet and the networks behind its RC32 on that link while it is up). The reach rules
  # name that interface, never just the address: a packet from the Wi-Fi network upstream, or from another
  # board, with the source address of a network allowed in would otherwise get in (and its replies out).
  fb_src=0; [ -n "$fb_hif" ] && $IPT -S mh_SRC >/dev/null 2>&1 && fb_src=1
  fb_homes=" "
  [ -n "$fb_hif" ] && for fl_n in $fb_nets; do fb_homes="$fb_homes$fl_n=$fl_n=$fb_hif "; done
  while read -r fl_t fl_id fl_mode fl_ser fl_gw fl_pfx fl_net fl_peer fl_inet fl_ts fl_src fl_oth fl_rem fl_out fl_in fl_rest <&3; do
    [ "$fl_t" = LINK ] && [ -r $UST/link.$fl_id ] || continue
    read -r fl_st fl_x fl_rest < $UST/link.$fl_id
    [ "$fl_x" != - ] || continue
    fb_oth="$fb_oth $fl_x:$fl_st:$fl_mode"
    [ "$fl_st" = up ] || continue
    if [ "$fl_mode" = phone ]; then fl_lnet=$fl_net; else fl_lnet=$(awk '{print $3; exit}' $UST/lease.$fl_id 2>/dev/null); fi
    fl_lnet=$(usb_reach "$fl_lnet")
    case "$fl_lnet" in */*) ;; *) continue ;; esac
    fb_up="$fb_up$fl_x "
    fb_homes="$fb_homes$fl_lnet=$fl_lnet=$fl_x @$fl_id=$fl_lnet=$fl_x "
    for fl_n in $(usb_reach "$fl_rem"); do fb_homes="$fb_homes$fl_n=$fl_n=$fl_x "; done
  done 3< $UST/cfg/usb.conf

  # Anti-spoof first, ahead of every link's rules: forwarded Wi-Fi traffic into a link passes the hotspot's
  # per-client MAC/subnet check (mh_SRC: RETURNs valid clients, DROPs the rest), and what comes from a board
  # passes that link's own check (mu_SPF). While mu_FWD calls mh_SRC, the hotspot's fw_teardown can't delete that
  # chain ("-X" fails while it is referenced): harmless - it is still flushed, and fw_setup appends its DROP again.
  for fb_x in $fb_up; do
    if [ -n "$fb_hif" ]; then
      if [ $fb_src = 1 ]; then $IPT -A mu_FWD_n -i $fb_hif -o $fb_x -j mh_SRC; else $IPT -A mu_FWD_n -i $fb_hif -o $fb_x -j DROP; fi
    fi
    $IPT -A mu_FWD_n -i $fb_x -j mu_SPF_n
  done
  # The access policy's rules about links, after the anti-spoof checks and before every link's own rules.
  acl_usb_build
  # RC32 interfaces that are not an up link (not configured, disabled, error, no lease yet, going away): nothing
  # in or through them - except DHCP replies for an rc32 link still waiting for its lease.
  for fb_x in $fb_all; do
    case "$fb_up" in *" $fb_x "*) continue ;; esac
    $IPT -A mu_FWD_n -i $fb_x -j DROP
    $IPT -A mu_FWD_n -o $fb_x -j DROP
    case "$fb_oth " in *" $fb_x:starting:rc32 "*|*" $fb_x:noaddr:rc32 "*) $IPT -A mu_IN_n -i $fb_x -p udp --sport 67 --dport 68 -j ACCEPT ;; esac
    $IPT -A mu_IN_n -i $fb_x -j DROP
    case "$fb_oth " in *" $fb_x:"*) ;; *) usb_fw_out $fb_x ;; esac
  done

  while read -r fl_t fl_id fl_mode fl_ser fl_gw fl_pfx fl_net fl_peer fl_inet fl_ts fl_src fl_oth fl_rem fl_out fl_in fl_rest <&3; do
    [ "$fl_t" = LINK ] && [ -r $UST/link.$fl_id ] || continue
    read -r fl_st fl_x fl_ix fl_ip fl_peer2 fl_p fl_inet2 fl_rest < $UST/link.$fl_id
    [ "$fl_x" != - ] || continue
    fl_isup=0; case "$fb_up" in *" $fl_x "*) [ "$fl_st" = up ] && fl_isup=1 ;; esac
    # Other apps on the phone may not open the RC32's pages (its admin): only root and SegAP itself (its
    # WebView's network stack runs in SegAP's uid) - unless the link allows them.
    if [ "$fl_oth" != 1 ] || [ $fl_isup = 0 ]; then usb_fw_out $fl_x; fi
    [ $fl_isup = 1 ] || continue
    if [ "$fl_mode" = phone ]; then fl_lnet=$fl_net; else fl_lnet=$(awk '{print $3; exit}' $UST/lease.$fl_id 2>/dev/null); fi
    fl_lnet=$(usb_reach "$fl_lnet")
    fl_rems=$(usb_reach "$fl_rem"); fl_outs=$(usb_reach_home "$fl_out"); fl_ins=$(usb_reach_home "$fl_in")
    fl_isrc=0; [ "$fl_mode" = rc32 ] && [ "$fl_src" = 1 ] && [ "$fl_inet2" = 1 ] && fl_isrc=1
    # Other apps may reach a board that runs SegAP and what is behind it, never the internet through it: Android would
    # find that this network works and could move the phone's own connection from Wi-Fi or mobile data to it.
    if [ "$fl_oth" = 1 ] && usb_is_linux "$fl_ser"; then
      for fl_s in $fl_lnet $fl_rems; do $IPT -A mu_OUT_n -o $fl_x -d $fl_s -j RETURN; done
      usb_fw_out $fl_x
    fi
    usb_fw_link
  done 3< $UST/cfg/usb.conf
  $IPT -A mu_FWD_n -j RETURN
  $IPT -A mu_SPF_n -j RETURN
  $IPT -A mu_IN_n -j RETURN
  $IPT -A mu_OUT_n -j RETURN

  # NAT, in this order: into rc32 links always (the RC32 has no route back to anything behind the phone); into
  # phone links never - the RC32 routes replies back through its gateway, the phone, and its admin page admits
  # only the phone's own address (the hotspot's mh_NAT would otherwise MASQUERADE a Wi-Fi network with internet
  # to that address). Then phone links' own traffic to the upstream or the tailnet: not towards the hotspot's
  # networks or the instances (their own rules decide).
  while read -r fl_t fl_id fl_mode fl_ser fl_gw fl_pfx fl_net fl_peer fl_inet fl_ts fl_src fl_oth fl_rem fl_out fl_in fl_rest <&3; do
    [ "$fl_t" = LINK ] && [ "$fl_mode" = rc32 ] && [ -r $UST/link.$fl_id ] || continue
    read -r fl_st fl_x fl_rest < $UST/link.$fl_id
    [ "$fl_st" = up ] && $IPT -t nat -A mu_NAT_n -o $fl_x -j MASQUERADE
  done 3< $UST/cfg/usb.conf
  while read -r fl_t fl_id fl_mode fl_ser fl_gw fl_pfx fl_net fl_peer fl_inet fl_ts fl_src fl_oth fl_rem fl_out fl_in fl_rest <&3; do
    [ "$fl_t" = LINK ] && [ "$fl_mode" = phone ] && [ -r $UST/link.$fl_id ] || continue
    read -r fl_st fl_x fl_rest < $UST/link.$fl_id
    [ "$fl_st" = up ] && $IPT -t nat -A mu_NAT_n -o $fl_x -j ACCEPT
  done 3< $UST/cfg/usb.conf
  while read -r fl_t fl_id fl_mode fl_ser fl_gw fl_pfx fl_net fl_peer fl_inet fl_ts fl_src fl_oth fl_rem fl_out fl_in fl_rest <&3; do
    [ "$fl_t" = LINK ] && [ "$fl_mode" = phone ] && [ -r $UST/link.$fl_id ] || continue
    read -r fl_st fl_x fl_rest < $UST/link.$fl_id
    [ "$fl_st" = up ] && { [ "$fl_inet" = 1 ] || [ "$fl_ts" = 1 ]; } || continue
    for fl_s in $fl_net $(usb_reach "$fl_rem"); do
      for fl_n in $fb_nets; do $IPT -t nat -A mu_NAT_n -s $fl_s -d $fl_n -j RETURN; done
      $IPT -t nat -A mu_NAT_n -s $fl_s -o sg+ -j RETURN
      $IPT -t nat -A mu_NAT_n -s $fl_s -j MASQUERADE
    done
  done 3< $UST/cfg/usb.conf
  $IPT -t nat -A mu_NAT_n -j RETURN

  # Upstream MTUs are often below 1500 (mobile data), and the RC32's HaLow side is too.
  for fb_x in $fb_up; do
    $IPT -t mangle -A mu_MSS_n -i $fb_x -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
    $IPT -t mangle -A mu_MSS_n -o $fb_x -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --clamp-mss-to-pmtu
  done

  # Swap: new hooks first, then the old hooks and chains go, then the new chains take the names.
  $IPT -I FORWARD 1 -j mu_FWD_n
  $IPT -I INPUT 1 -j mu_IN_n
  $IPT -I OUTPUT 1 -j mu_OUT_n
  $IPT -t nat -I POSTROUTING 1 -j mu_NAT_n
  $IPT -t mangle -I FORWARD 1 -j mu_MSS_n
  usb_fw_drop ""
  for fb_c in mu_FWD mu_SPF mu_IN mu_OUT mu_ACL mu_ACLIN mu_ACLIA mu_ACLID; do $IPT -E ${fb_c}_n $fb_c; done
  $IPT -t nat -E mu_NAT_n mu_NAT
  $IPT -t mangle -E mu_MSS_n mu_MSS
}

# usb_fw_out <iface>: only root and SegAP may open TCP connections to the RC32 side.
usb_fw_out() {
  $IPT -A mu_OUT_n -o $1 -m owner --uid-owner 0 -j RETURN
  [ -n "$fb_app" ] && $IPT -A mu_OUT_n -o $1 -m owner --uid-owner $fb_app -j RETURN
  $IPT -A mu_OUT_n -o $1 -p tcp --syn -j REJECT --reject-with tcp-reset
}

# usb_fw_link: one up link's rules (fl_* from usb_fw_build). Order matters: anti-spoof, then what this link's
# side may open and what may open into it, each with its replies - allowed only for pairs allowed *now*, so
# removing access also cuts connections that were already open - then everything else towards a served network
# dropped, then the internet.
usb_fw_link() {
  # Anti-spoof: what comes from the RC32 side has a source on the link or behind the RC32. The phone's own
  # address never comes from there. An internet source's replies come from anywhere public, as replies only.
  [ "$fl_mode" = phone ] && $IPT -A mu_SPF_n -i $fl_x -s $fl_gw -j DROP
  for fl_s in $fl_lnet $fl_rems; do $IPT -A mu_SPF_n -i $fl_x -s $fl_s -j RETURN; done
  if [ $fl_isrc = 1 ]; then
    for fl_n in $USB_PRIVATE; do $IPT -A mu_SPF_n -i $fl_x -s $fl_n -j DROP; done
    $IPT -A mu_SPF_n -i $fl_x -m state --state ESTABLISHED,RELATED -j RETURN
  fi
  $IPT -A mu_SPF_n -i $fl_x -j DROP
  # (mu_FWD jumps to mu_SPF for every up link before any link's rules: see usb_fw_build.)
  # Reach out: the networks this link's side may open connections to, and their replies - each where it is served
  # (usb_reach_home), so neither direction leaves through or comes from anywhere else.
  for fl_p in $fl_outs; do
    fl_n=${fl_p%=*}; fl_h=${fl_p##*=}
    [ "$fl_h" = "$fl_x" ] && continue
    $IPT -A mu_FWD_n -i $fl_x -o $fl_h -d $fl_n -j ACCEPT
    $IPT -A mu_FWD_n -o $fl_x -i $fl_h -s $fl_n -m state --state ESTABLISHED,RELATED -j ACCEPT
  done
  # Reach in: the networks that may open connections into this link, and their replies.
  for fl_p in $fl_ins; do
    fl_n=${fl_p%=*}; fl_h=${fl_p##*=}
    [ "$fl_h" = "$fl_x" ] && continue
    $IPT -A mu_FWD_n -o $fl_x -i $fl_h -s $fl_n -j ACCEPT
    $IPT -A mu_FWD_n -i $fl_x -o $fl_h -d $fl_n -m state --state ESTABLISHED,RELATED -j ACCEPT
  done
  # ICMP errors about any allowed flow.
  $IPT -A mu_FWD_n -i $fl_x -p icmp -m state --state RELATED -j ACCEPT
  $IPT -A mu_FWD_n -o $fl_x -p icmp -m state --state RELATED -j ACCEPT
  if [ $fl_isrc = 1 ]; then
    # The internet's replies to the hotspot's devices and the instances (public sources only: anything from the
    # link's own networks that got here was not allowed above).
    for fl_s in $fl_lnet $fl_rems; do $IPT -A mu_FWD_n -i $fl_x -s $fl_s -j DROP; done
    [ -n "$fb_hif" ] && $IPT -A mu_FWD_n -i $fl_x -o $fb_hif -m state --state ESTABLISHED,RELATED -j ACCEPT
    $IPT -A mu_FWD_n -i $fl_x -o sg+ -m state --state ESTABLISHED,RELATED -j ACCEPT
  fi
  # Never into a served network except as allowed above: the hotspot's networks (by address, whether or not the
  # hotspot runs now), the instances, the other boards.
  for fl_n in $fb_nets; do $IPT -A mu_FWD_n -i $fl_x -d $fl_n -j DROP; done
  $IPT -A mu_FWD_n -i $fl_x -o sg+ -j DROP
  for fl_y in $fb_all; do [ "$fl_y" = "$fl_x" ] || $IPT -A mu_FWD_n -i $fl_x -o $fl_y -j DROP; done
  [ -n "$fb_hif" ] && $IPT -A mu_FWD_n -i $fl_x -o $fb_hif -j DROP
  if [ "$fl_mode" = phone ]; then
    # The Tailscale app's tailnet.
    if [ "$fl_ts" = 1 ]; then
      $IPT -A mu_FWD_n -i $fl_x -o tun+ -j ACCEPT
      $IPT -A mu_FWD_n -o $fl_x -i tun+ -m state --state ESTABLISHED,RELATED -j ACCEPT
    else
      $IPT -A mu_FWD_n -i $fl_x -o tun+ -j DROP
    fi
    # The internet (every served destination was dropped above).
    [ "$fl_inet" = 1 ] && $IPT -A mu_FWD_n -i $fl_x -j ACCEPT
    $IPT -A mu_FWD_n -i $fl_x -j DROP
    # Into the link: replies to its internet connections - never from a served network (those got their own
    # replies rule above, for pairs allowed now).
    if [ "$fl_inet" = 1 ]; then
      for fl_n in $fb_nets; do $IPT -A mu_FWD_n -o $fl_x -s $fl_n -j DROP; done
      $IPT -A mu_FWD_n -o $fl_x -i sg+ -j DROP
      for fl_y in $fb_all; do [ "$fl_y" = "$fl_x" ] || $IPT -A mu_FWD_n -o $fl_x -i $fl_y -j DROP; done
      [ -n "$fb_hif" ] && $IPT -A mu_FWD_n -o $fl_x -i $fb_hif -j DROP
      $IPT -A mu_FWD_n -o $fl_x -m state --state ESTABLISHED,RELATED -j ACCEPT
    fi
    $IPT -A mu_FWD_n -o $fl_x -j DROP
  else
    # Nothing unsolicited from the RC32 side.
    $IPT -A mu_FWD_n -i $fl_x -j DROP
    if [ $fl_isrc = 1 ]; then
      # Internet source: the internet only - never the RC32's own networks, its admin page or its upstream's
      # LAN. The hotspot's mh_FWD and the instances' sg_FWD then decide per network, as for any upstream.
      for fl_n in $USB_PRIVATE; do $IPT -A mu_FWD_n -o $fl_x -d $fl_n -j DROP; done
      [ -n "$fb_hif" ] && $IPT -A mu_FWD_n -o $fl_x -i $fb_hif -j RETURN
      $IPT -A mu_FWD_n -o $fl_x -i sg+ -j RETURN
    fi
    $IPT -A mu_FWD_n -o $fl_x -j DROP
  fi
  # The phone itself: replies, ping, and DHCP replies on an rc32 link.
  $IPT -A mu_IN_n -i $fl_x -m state --state ESTABLISHED,RELATED -j ACCEPT
  $IPT -A mu_IN_n -i $fl_x -p icmp -j ACCEPT
  [ "$fl_mode" = rc32 ] && $IPT -A mu_IN_n -i $fl_x -p udp --sport 67 --dport 68 -j ACCEPT
  $IPT -A mu_IN_n -i $fl_x -j DROP
}

# ---- the loop

# usb_devs_changed: a board appeared, left, re-enumerated or switched its USB mode - log it (rate-limited: a
# board in a crash loop re-enumerates every few seconds), and turn IPv6 off on every new RC32 interface at once,
# configured or not (no ip6tables: an up interface with IPv6 would be unfiltered).
usb_devs_changed() {
  { sed 's/^/O /' $UST/devs.prev 2>/dev/null; sed 's/^/N /' $UST/devs; } |
  awk '$1 == "O" { o[$2] = $7 " " $3 " " $4; next }
    { n[$2] = $7 " " $3 " " $4
      if (!($2 in o)) print "plug", $2, $7, $3; else if (o[$2] != n[$2]) print "change", $2, $7, $3
      if ($3 != "-") print "v6", $2, $7, $3 }
    END { for (s in o) if (!(s in n)) print "unplug", s, substr(o[s], 1, 4), "-" }' |
  while read -r dc_e dc_s dc_p dc_if; do
    dc_w=RC32; [ "$dc_p" = 0104 ] && dc_w="SegAP board"
    case "$dc_e $dc_p" in
      "v6 "*) echo 1 > $PROCSYS/net/ipv6/conf/$dc_if/disable_ipv6 2>/dev/null ;;
      "plug 4071"|"plug 0104") usb_plug_event $dc_s "plugged in ($dc_if)" "$dc_w" ;;
      "plug 1001") usb_plug_event $dc_s "plugged in with USB networking off (or in flashing/safe mode)" ;;
      "change 4071"|"change 0104") usb_plug_event $dc_s "re-enumerated ($dc_if)" "$dc_w" ;;
      "change 1001") usb_plug_event $dc_s "restarted with USB networking off (or in flashing/safe mode)" ;;
      unplug*) usb_plug_event $dc_s "unplugged" "$dc_w" ;;
    esac
  done
  cp $UST/devs $UST/devs.prev
}

# usb_plug_event <serial> <text> [<what it is>]: at most one line per board per minute, plus a count of what was left out.
usb_plug_event() {
  pe_n=0; pe_t=0; [ -r $UST/plug.$1 ] && read -r pe_n pe_t pe_x < $UST/plug.$1
  pe_w=${3:-RC32}
  if [ $((U_NOW - pe_t)) -ge 60 ]; then
    [ "$pe_n" -gt 0 ] && usb_log "$pe_w $1: $pe_n re-enumerations in the last minute"
    usb_log "$pe_w $1 $2"
    echo "0 $U_NOW $pe_w" > $UST/plug.$1
  else
    echo "$((pe_n + 1)) $pe_t $pe_w" > $UST/plug.$1
  fi
}

usb_plug_flush() {
  for pf_f in $UST/plug.*; do
    [ -r "$pf_f" ] || continue
    read -r pf_n pf_t pf_w < "$pf_f"
    [ "$pf_n" -gt 0 ] && [ $((U_NOW - pf_t)) -ge 60 ] || continue
    usb_log "${pf_w:-RC32} ${pf_f##*/plug.}: $pf_n re-enumerations in the last minute"
    echo "0 $U_NOW $pf_w" > "$pf_f"
  done
}

usb_pass() {
  U_NOW=$(date +%s)
  usb_scan > $UST/devs.tmp; mv $UST/devs.tmp $UST/devs
  U_DEVS=$(cat $UST/devs)
  [ "$U_DEVS" != "$U_DEVS_OLD" ] && { usb_devs_changed; U_DEVS_OLD=$U_DEVS; }
  usb_plug_flush
  U_NETSF=$UST/nets.now; usb_nets_now $U_NETSF
  U_UPT=""; U_TS=""; U_INET=""; U_ANY=0; U_IDS=" "; U_KEY=""; U_AGAIN=""
  while read -r ln_t ln_id ln_mode ln_ser ln_gw ln_pfx ln_net ln_peer ln_inet ln_ts ln_src ln_oth ln_rem ln_out ln_in ln_rest <&3; do
    [ "$ln_t" = LINK ] || continue
    case "$ln_id" in ''|*[!a-z0-9]*) continue ;; esac
    case "$ln_ser" in ''|*[!0-9A-F]*) continue ;; esac
    U_IDS="$U_IDS$ln_id "
    usb_link_pass
    ps_st=""; ps_inet=""
    [ -r $UST/link.$ln_id ] && read -r ps_st ps_x ps_ix ps_ip ps_peer ps_p ps_inet ps_t ps_rest < $UST/link.$ln_id
    [ "$ps_st" = up ] && U_ANY=1
    [ "$ps_inet" = 1 ] && U_INET="$U_INET$ps_t $ps_x $ln_id
"
    ps_net=$ln_net; [ "$ln_mode" = rc32 ] && ps_net=$(awk '{print $3; exit}' $UST/lease.$ln_id 2>/dev/null)
    U_KEY="$U_KEY|$ln_id $ps_st $ps_x $ps_ix $ps_ip $ps_peer $ps_p $ps_net $ps_inet"
  done 3< $UST/cfg/usb.conf
  # Links no longer in usb.conf (removed or disabled): undo, and leave their interface down.
  for pr_f in $UST/applied.* $UST/link.*; do
    [ -e "$pr_f" ] || continue
    pr_id=${pr_f##*/}; pr_id=${pr_id#*.}
    case "$pr_id" in *.*) continue ;; esac
    case "$U_IDS" in *" $pr_id "*) continue ;; esac
    usb_link_down $pr_id down
    rm -f $UST/slot.$pr_id $UST/udhcpc.$pr_id.sh
    usb_log "$pr_id: removed"
  done
  usb_forwarding
  # Internet sources leave before the firewall changes, and join after it (the hotspot only ever routes into
  # an RC32 whose rules are in place).
  usb_inet_removals
  U_KEY="$U_KEY|$(cat $UST/cfg/usb.conf $ST/cfg/groups.conf $ST/cfg/acl.conf $ST/acl.ips 2>/dev/null | md5sum)|$(awk '{printf "%s:%s ", $2, $3}' $UST/devs)"
  U_KEY="$U_KEY|$(cat $ST/state 2>/dev/null) $(ap_if)|$U_INET"
  if [ "$U_KEY" != "$U_FWKEY" ] || ! usb_fw_first; then
    usb_fw_build
    U_FWKEY=$U_KEY
  fi
  # A SegAP board in LAN is an Ethernet network with internet to Android too, which may have made it the phone's own
  # connection, in the place of Wi-Fi or mobile data, before the firewall knew the interface. It looks at it anew now, and
  # finds no internet there (usb_fw_out).
  for ps_a in $U_AGAIN; do ip link set $ps_a down; ip link set $ps_a up; done
  for ps_id in $U_GONE; do usb_relink $ps_id; done
  ps_old=$(cat $UST/inet 2>/dev/null)
  if [ "$U_INET" != "$ps_old
" ] && [ "$U_INET" != "$ps_old" ]; then
    printf '%s' "$U_INET" > $UST/inet.tmp && mv $UST/inet.tmp $UST/inet
    [ -n "$U_INET" ] && usb_log "internet source for the hotspot:$(printf '%s' "$U_INET" | awk '{printf " %s (%s)", $3, $2}')"
  fi
}

# After a reboot nothing of the old state is real (processes, addresses, rules and chains are gone).
usb_boot() {
  ub_now=$(cat $PROCSYS/kernel/random/boot_id 2>/dev/null)
  [ "$(cat $UST/boot_id 2>/dev/null)" = "$ub_now" ] && return 0
  rm -f $UST/*.pid $UST/link.* $UST/lease.* $UST/probe.* $UST/probet.* $UST/applied.* $UST/routes.* $UST/rkey.* $UST/rfrom.* \
    $UST/health.* $UST/peer.* $UST/pping.* $UST/nopeer.* $UST/nolease.* $UST/up.* $UST/ts.* $UST/sysctl.* \
    $UST/inet $UST/forwarding $UST/devs.prev $UST/plug.* $UST/asked.*
  echo "$ub_now" > $UST/boot_id
}

usb_loop() {
  trap '' PIPE
  mkdir -p $UST
  usb_boot
  echo $$ > $UST/loop.pid
  usb_log "started"
  U_DEVS_OLD="-"; U_FWKEY=""; U_RPLOGGED=""
  # The policy for what is set up right now (nothing after a boot: every RC32 interface dropped) goes in first,
  # before the first pass configures anything.
  usb_scan > $UST/devs; usb_fw_build
  while true; do
    # Replaced (usb start with a new script) or stopped: only one loop may own the links.
    [ "$(cat $UST/loop.pid 2>/dev/null)" = $$ ] || exit 0
    usb_pass
    sleep 2
  done
}

usb_loop_kill() {
  lk_p=$(cat $UST/loop.pid 2>/dev/null)
  pid_ok "$lk_p" "mh_engine[.]sh usb loop" && kill "$lk_p" 2>/dev/null
  # ...and its background probes (forks of the loop: the same command line).
  pkill -f "mh_engine[.]sh usb loop" 2>/dev/null
  rm -f $UST/loop.pid
}

# ---- verbs

# usb start <cfgdir>: the loop picks up a new usb.conf on its next pass. A loop running other code (the app was
# updated) is replaced: two versions of the state handling must never run side by side (udhcpc already calls
# the new script).
usb_start() {
  [ -f "$1/usb.conf" ] || { echo "ERROR: bad config dir"; exit 1; }
  mkdir -p $UST/cfg; chmod 700 $ST $UST
  cp "$1/usb.conf" $UST/cfg/usb.conf.tmp && mv $UST/cfg/usb.conf.tmp $UST/cfg/usb.conf
  # A new file, not an overwrite: the hotspot's processes may be running the old one.
  if [ "$(readlink -f "$0")" != "$ST/mh_engine.sh" ]; then
    cp "$0" $ST/mh_engine.sh.tmp && mv $ST/mh_engine.sh.tmp $ST/mh_engine.sh
  fi
  us_sum=$(md5sum $ST/mh_engine.sh | cut -d' ' -f1)
  if usb_loop_alive && [ "$us_sum" = "$(cat $UST/loop.sum 2>/dev/null)" ]; then
    echo "OK"
    return 0
  fi
  usb_loop_kill
  echo "$us_sum" > $UST/loop.sum
  # Detached from the app's root shell: nothing in the background may write into later commands' output.
  # The loop writes its own pid (loop.pid); wait for it, so a status right after this shows it running.
  setsid sh $ST/mh_engine.sh usb loop </dev/null >/dev/null 2>&1 &
  us_w=0; while [ $us_w -lt 10 ] && ! usb_loop_alive; do sleep 0.2; us_w=$((us_w + 1)); done
  echo "OK"
}

usb_stop() {
  mkdir -p $UST
  # The hotspot leaves the RC32 tables now, not at its watchdog's next pass.
  rm -f $UST/inet
  [ "$(cat $ST/state 2>/dev/null)" = running ] && apply_upstream >/dev/null 2>&1
  usb_loop_kill
  for us_f in $UST/applied.* $UST/link.* $UST/lease.* $UST/udhcpc.*.pid; do
    [ -e "$us_f" ] || continue
    us_id=${us_f##*/}; us_id=${us_id#*.}; us_id=${us_id%.pid}
    case "$us_id" in *.*) continue ;; esac
    usb_link_down $us_id stop
  done
  usb_fw_drop _n
  usb_fw_drop ""
  for us_k in 0 1 2 3; do ip route flush table $((USB_TABLE + us_k)) 2>/dev/null; done
  if [ -f $UST/forwarding ]; then
    rm -f $UST/forwarding
    timeout 5 ndc ipfwd disable segap_usb >/dev/null 2>&1
    fwd_release usb
  fi
  rm -f $UST/cfg/usb.conf $UST/slot.* $UST/udhcpc.*.sh $UST/devs.prev $UST/nets.* $UST/loop.sum $UST/acl.result
  usb_log "stopped"
  echo "OK"
}

# usb status:
#   USB=1|0                                   the loop runs
#   USBDEV <serial> <iface|-> <host mac|-> <firmware|-> <4071|1001|0104> <tty|-> [<plug>]   (0104, <plug>: usb_scan)
#   USBLINK <id> <state> <iface|-> <ip|-> <peer|-> <prefix|-> <inet 1|0|-> <table|-> <reason|-> <routed|->
#   USBLOG <line>                             the last 10 lines of usb.log
# Devices come from sysfs directly: they are listed whether or not the loop runs. <routed>: the subnets usb_routes
# installed for the link (its own subnet and the networks behind the RC32 that don't clash), comma-separated: what
# the management agent may relay calls into (node.http), never the configured list.
usb_status() {
  us_on=0; usb_loop_alive && us_on=1
  echo "USB=$us_on"
  usb_scan | while read -r us_s us_if us_ix us_mac us_fw us_pid us_tty us_rest; do
    echo "USBDEV $us_s $us_if $us_mac $us_fw $us_pid $us_tty${us_rest:+ $us_rest}"
  done
  if [ -r $UST/cfg/usb.conf ]; then
    while read -r ls_t ls_id ls_mode ls_ser ls_gw ls_pfx ls_net ls_peer ls_inet ls_ts ls_src ls_oth ls_rem ls_out ls_in ls_rest; do
      [ "$ls_t" = LINK ] || continue
      ls_st=""
      [ $us_on = 1 ] && [ -r $UST/link.$ls_id ] && read -r ls_st ls_x ls_ix ls_ip ls_pr ls_p ls_in2 ls_tb ls_r ls_rest < $UST/link.$ls_id
      if [ -n "$ls_st" ]; then
        ls_rt=$(awk 'NF { printf "%s%s", s, $1; s = "," }' $UST/routes.$ls_id 2>/dev/null)
        echo "USBLINK $ls_id $ls_st $ls_x $ls_ip $ls_pr $ls_p $ls_in2 $ls_tb ${ls_r:--} ${ls_rt:--}"
      elif [ $us_on = 1 ]; then
        echo "USBLINK $ls_id starting - - - - - - -"
      else
        echo "USBLINK $ls_id stopped - - - - - - -"
      fi
    done < $UST/cfg/usb.conf
  fi
  tail -n 10 $UST/usb.log 2>/dev/null | sed 's/^/USBLOG /'
}

# usb console <serial> <line>: one line to the board's serial console (CDC-ACM; works in every USB mode, also
# as 303a:1001), and what it printed in the next few seconds - the reply among the firmware's log lines.
# 115200 raw: opening the port at 1200 baud reboots the ESP32-S3 into its bootloader, so never that speed, and
# never RTS alone.
usb_console() {
  co_s=$(echo "$1" | tr -d ':' | tr 'a-f' 'A-F')
  co_t=$(usb_scan | awk -v s="$co_s" '$1 == s && $7 != "-" {print $7, $8; exit}')
  co_p=${co_t#* }; co_t=${co_t%% *}   # (<plug>: only a board that runs SegAP has one)
  if [ -z "$co_t" ] || [ ! -c /dev/$co_t ]; then echo "ERROR: no console for $1"; exit 1; fi
  if [ -n "$co_p" ]; then
    # Before it is opened to stay open: until then the port echoes, and a login prompt would get its own words typed.
    stty -F /dev/$co_t 115200 raw -echo 2>/dev/null
    # Only ever opened to read by its name: if the board has just left, writing (or "<>") would make a plain file of that
    # name, and the board's console could not come back.
    usb_linux_console "$co_s" "$co_t" "$co_p" "$2" 3</dev/$co_t 4>/proc/self/fd/3 || exit 1
    return 0
  fi
  co_tty=/dev/$co_t
  mkdir -p $UST
  # A reader left over from an interrupted call would swallow this reply.
  pkill -f "cat $co_tty" 2>/dev/null
  stty -F $co_tty 115200 raw -echo 2>/dev/null
  co_out=$UST/console.$$
  timeout 4 cat $co_tty > $co_out 2>/dev/null &
  co_r=$!
  # The leading newline ends any partial line an interrupted write left in the firmware's buffer (it ignores
  # empty lines). printf, not echo: JSON may hold backslashes.
  # (-c: a board that has just left must not leave a plain file of that name.)
  timeout 2 sh -c '[ -c "$2" ] && printf "\n%s\n" "$1" > "$2"' _ "$2" "$co_tty"
  wait $co_r
  echo "CONSOLE_BEGIN"
  cat $co_out 2>/dev/null
  echo "CONSOLE_END"
  rm -f $co_out
}

# ---- the console of a board that runs SegAP
# It says nothing until it is asked, and answers a line with a line: OK..., ERR... or a JSON object. So a call ends with
# the answer. If SegAP's console service on the board doesn't run, a login prompt is there instead, and every question is
# a failed login: after 3 of those nothing is typed any more until the board is plugged in again, whoever asks.
# asked.<serial>: "<boot id> <plug> <how often something else answered>".
USB_LINUX_TRIES=3

# usb_linux_tries <serial> <plug>: that number, since the board was plugged in.
usb_linux_tries() {
  tr_b=""; tr_p=""; tr_n=0
  [ -r $UST/asked.$1 ] && read -r tr_b tr_p tr_n < $UST/asked.$1
  [ "$tr_b $tr_p" = "$(this_boot) $2" ] || tr_n=0
  echo "${tr_n:-0}"
}

# usb_linux_answer <file> <line>: the file has a whole answer to that line.
usb_linux_answer() {
  while IFS= read -r an_l; do
    case "$2" in
      "config set "*) case "$an_l" in OK|OK[!A-Za-z0-9]*|ERR|ERR[!A-Za-z0-9]*) return 0 ;; esac ;;
      *) case "$an_l" in "{"*"}"|"{"*"}"?|"ERR "*) return 0 ;; esac ;;
    esac
  done < $1
  return 1
}

# usb_linux_console <serial> <tty> <plug> <line>, with the console open as 3 (to read) and 4 (to write).
usb_linux_console() {
  mkdir -p $UST
  lc_n=$(usb_linux_tries $1 $3)
  if [ "$lc_n" -ge $USB_LINUX_TRIES ]; then
    echo "ERROR: The board's USB console shows a login prompt, SegAP doesn't answer there. Unplug the board and plug it in again"
    return 1
  fi
  # Is it still that board's? Names move between devices, but what is open now stays the same device.
  usb_scan | grep -q "^$1 .* 0104 $2 $3\$" || { echo "ERROR: no console for $1"; return 1; }
  # A reader left over from an interrupted call would swallow this answer.
  lc_o=$(cat $UST/console.pid 2>/dev/null)
  [ -n "$lc_o" ] && case "$(readlink /proc/$lc_o/fd/0 2>/dev/null)" in /dev/ttyACM*) kill $lc_o 2>/dev/null ;; esac
  stty 115200 raw -echo <&3 2>/dev/null
  lc_f=$UST/console.$$
  : > $lc_f
  cat <&3 >> $lc_f 2>/dev/null &
  lc_r=$!
  echo $lc_r > $UST/console.pid
  sleep 0.1; : > $lc_f   # (what was there before the question)
  timeout 2 sh -c 'printf "\n%s\n" "$1"' _ "$4" >&4
  lc_w=0; while [ $lc_w -lt 20 ] && ! usb_linux_answer $lc_f "$4"; do sleep 0.2; lc_w=$((lc_w + 1)); done
  kill $lc_r 2>/dev/null; wait $lc_r 2>/dev/null
  if usb_linux_answer $lc_f "$4"; then
    rm -f $UST/asked.$1
  elif [ "$lc_n" -gt 0 ] || grep -q '[^[:space:]]' $lc_f; then
    echo "$(this_boot) $3 $((lc_n + 1))" > $UST/asked.$1
  fi
  echo "CONSOLE_BEGIN"
  cat $lc_f
  echo "CONSOLE_END"
  rm -f $lc_f $UST/console.pid
}

usb_cmd() {
  case "$1" in
    start)      usb_start "$2" ;;
    stop)       usb_stop ;;
    status)     usb_status ;;
    console)    usb_console "$2" "$3" ;;
    dhcp-event) usb_dhcp_event "$2" "$3" ;;
    loop)       usb_loop ;;
    *) echo "usage: $0 usb start <cfgdir>|stop|status|console <serial> <line>"; exit 2 ;;
  esac
}

case "$1" in
  start)  start "$2" ;;
  stop)   stop ;;
  status) status "$2" ;;
  ts-install) ts_install "$2" "$3" ;;
  ts-up)      ts_lock "$2"; ts_up "$2" "$3"; ts_info "$2"; ts_unlock "$2" ;;
  ts-status)  ts_lock "$2"; ts_info "$2"; ts_unlock "$2" ;;
  ts-down)    ts_lock "$2"; ts_down "$2"; ts_unlock "$2"; ts_idle; echo "OK" ;;
  ts-logout)  ts_lock "$2"; ts_logout "$2" ;;
  ts-gc)      ts_gc "$2" ;;
  ts-authkey) ts_authkey "$2" "$3" "$4" ;;
  wifi-mac)   wifi_mac ;;
  wifi-ifaces) wifi_ifaces ;;
  daemon) daemon ;;
  wifi-back) wifi_back ;;
  wake-start) wake_start ;;
  usb)    shift; usb_cmd "$@" ;;
  acl)    acl_cmd "$2" ;;
  *) echo "usage: $0 start <cfgdir>|stop|status|ts-install|ts-up|ts-status|ts-down|ts-logout|ts-gc|wifi-mac|wifi-ifaces|usb|acl"; exit 2 ;;
esac
