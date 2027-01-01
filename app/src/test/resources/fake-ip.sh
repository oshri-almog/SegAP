# A small "ip" for the engine's tests (TsMainEngineTest), sourced into the engine's shell like fake-iptables.sh: policy
# rules, routes and links kept as files under $FAKE_IP. What it knows of the real one: rules print their selectors in
# iproute2's order (from, to, fwmark, iif) and "[detached]" after an interface that isn't there; "rule del" takes the
# first rule that has every selector given; a route needs its interface up and goes away with it. Links are $SYS/class/net/<name> (flags,
# ip4: its address). $FAKE_IP/up: the default network's table ("": none). $FAKE_IP/noveth: a kernel without veth.
# Every call that changes something is appended to $FAKE_IPT/log, so its place among iptables' calls shows.
# Bash builtins only where it is called often, every name with fi_.

# fi_parse <words...>: pref -> fi_p, the rest in print order -> fi_sel (array of "key value"), the action -> fi_act
fi_parse() {
  local fi_from="" fi_to="" fi_mark="" fi_iif=""
  fi_p=""; fi_act=""
  while [ $# -gt 0 ]; do
    case "$1" in
      pref) fi_p=$2; shift ;;
      from) fi_from="from $2"; shift ;;
      to) fi_to="to $2"; shift ;;
      fwmark) fi_mark="fwmark $2"; shift ;;
      iif) fi_iif="iif $2"; shift ;;
      lookup|table) fi_act="lookup $2"; shift ;;
      unreachable) fi_act=unreachable ;;
      suppress_prefixlength) fi_act="$fi_act suppress_prefixlength $2"; shift ;;
      *) echo "fake ip rule: $1?" >&2; return 1 ;;
    esac
    shift
  done
  fi_sel=(); local fi_x
  for fi_x in "$fi_from" "$fi_to" "$fi_mark" "$fi_iif"; do [ -n "$fi_x" ] && fi_sel+=("$fi_x"); done
  return 0
}

fi_rule() {
  local fi_f=$1 fi_op=$2 fi_l=() fi_out=() fi_r fi_s fi_ok fi_done=0; shift 2
  [ -e "$fi_f" ] || : > "$fi_f"
  mapfile -t fi_l < "$fi_f"
  case "$fi_op" in
    add)
      fi_parse "$@" || return 1
      case "${fi_sel[0]}" in from*) ;; *) fi_sel=("from all" "${fi_sel[@]}") ;; esac
      echo "$fi_p: ${fi_sel[*]} $fi_act" >> "$fi_f" ;;
    del)
      fi_parse "$@" || return 1
      for fi_r in "${fi_l[@]}"; do
        fi_ok=1
        [[ $fi_r == "$fi_p: "* ]] || fi_ok=0
        for fi_s in "${fi_sel[@]}" ${fi_act:+"$fi_act"}; do [[ "$fi_r " == *" $fi_s "* ]] || fi_ok=0; done
        if [ $fi_done = 0 ] && [ $fi_ok = 1 ]; then fi_done=1; else fi_out+=("$fi_r"); fi
      done
      [ $fi_done = 1 ] || return 2
      if [ ${#fi_out[@]} -gt 0 ]; then printf '%s\n' "${fi_out[@]}" > "$fi_f"; else : > "$fi_f"; fi ;;
    *)
      for fi_r in "${fi_l[@]}"; do
        if [[ $fi_r =~ iif\ (sg[0-9]+)\  ]] && [ ! -d "$SYS/class/net/${BASH_REMATCH[1]}" ]; then
          fi_r=${fi_r/iif ${BASH_REMATCH[1]} /iif ${BASH_REMATCH[1]} [detached] }
        fi
        printf '%s\n' "${fi_r/: /:	}"
      done ;;
  esac
  return 0
}

# fi_routes_drop <pattern>: forget the routes ("<table> <route>") that match.
fi_routes_drop() {
  local fi_l=() fi_r; mapfile -t fi_l < "$FAKE_IP/routes"; : > "$FAKE_IP/routes"
  for fi_r in "${fi_l[@]}"; do [[ "$fi_r " == $1 ]] || echo "$fi_r" >> "$FAKE_IP/routes"; done
}

ip() {
  local fi_v=4 fi_d fi_t fi_flags
  [ -e "$FAKE_IP/routes" ] || : > "$FAKE_IP/routes"
  while :; do case "$1" in -4) ;; -6) fi_v=6 ;; -o) ;; *) break ;; esac; shift; done
  case "$1 $2" in
    "rule add"|"rule del"|"route replace"|"route del"|"route flush"|"link "*) echo "ip$fi_v $*" >> "$FAKE_IPT/log" ;;
  esac
  case "$1 $2" in
    "rule add"|"rule del") fi_d=$2; shift 2; fi_rule "$FAKE_IP/rules$fi_v" $fi_d "$@" ;;
    "rule "*) fi_rule "$FAKE_IP/rules$fi_v" list ;;
    "route get")
      [ -s "$FAKE_IP/up" ] && echo "8.8.8.8 via 10.0.0.1 dev x table $(<"$FAKE_IP/up") src 10.0.0.2 uid 0" ;;
    "route replace")
      shift 2; fi_t=main; fi_d=""; fi_r="$*"
      while [ $# -gt 0 ]; do case "$1" in table) fi_t=$2; shift ;; dev) fi_d=$2; shift ;; esac; shift; done
      if [ -n "$fi_d" ] && [[ $fi_d == sg* ]]; then
        fi_flags=$(cat "$SYS/class/net/$fi_d/flags" 2>/dev/null); [ $(( ${fi_flags:-0} & 1 )) = 1 ] || { echo "RTNETLINK answers: Network is down" >&2; return 2; }
      fi
      fi_r=${fi_r% table $fi_t}
      fi_routes_drop "$fi_t $fi_r "; echo "$fi_t $fi_r" >> "$FAKE_IP/routes" ;;
    "route del") fi_t=${*: -1}; shift 2; fi_r="$*"; fi_r=${fi_r% table $fi_t}   # (always with "table <n>" at the end)
      grep -qxF "$fi_t $fi_r" "$FAKE_IP/routes" || { echo "RTNETLINK answers: No such process" >&2; return 2; }
      fi_routes_drop "$fi_t $fi_r " ;;
    "route flush") fi_routes_drop "$4 *" ;;
    "addr show")
      for fi_d in "$SYS"/class/net/*/ip4; do
        [ -s "$fi_d" ] || continue
        fi_t=${fi_d%/ip4}; fi_t=${fi_t##*/}
        [ -z "$4" ] || [ "$4" = "$fi_t" ] || continue
        echo "$(cat "${fi_d%/ip4}/ifindex" 2>/dev/null || echo 9): $fi_t    inet $(<"$fi_d")/32 scope global $fi_t"
      done ;;
    "link add") [ -e "$FAKE_IP/noveth" ] && { echo "RTNETLINK answers: Operation not supported" >&2; return 2; }
      mkdir -p "$SYS/class/net/$3"; echo 0x1003 > "$SYS/class/net/$3/flags" ;;
    "link del") [ -d "$SYS/class/net/$3" ] || return 1; fi_link_gone "$3" ;;
  esac
}

# fi_link_gone <name>: the interface goes, and its routes with it.
fi_link_gone() { rm -f "${SYS:?}/class/net/${1:?}/"*; rmdir "$SYS/class/net/$1"; fi_routes_drop "*dev $1 *"; }
