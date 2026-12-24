# A small iptables for the engine's tests (AclEngineTest), sourced into the engine's shell: "iptables" becomes this
# function, so the engine's $IPT calls it. Every chain is a file of rules under $FAKE_IPT/<table>/, one rule per line,
# its words as the engine passed them after "-A <chain>". Enough of iptables for the engine's firewall code: -N -X
# -F -A -I -D -C -E -S (anything else answers nothing), with its refusals (a chain that exists or doesn't, one still
# referenced or not empty, a jump to a chain that doesn't exist). Every call is appended to $FAKE_IPT/log.
# Bash builtins only (no forks: they are slow on Windows), every name with fk_ (the engine's variables are global).
fk_builtin() { case "$1" in INPUT|FORWARD|OUTPUT|POSTROUTING|PREROUTING) return 0 ;; esac; return 1; }

# fk_read <file>: its lines -> fk_l
fk_read() { fk_l=(); [ -s "$1" ] && mapfile -t fk_l < "$1"; return 0; }

fk_write() { local f=$1; shift; if [ $# -gt 0 ]; then printf '%s\n' "$@" > "$f"; else : > "$f"; fi; }

# fk_target <rule>: the chain it jumps to exists (targets that aren't chains aside).
fk_target() {
  [[ " $1 " =~ \ -[jg]\ ([^ ]+)\  ]] || return 0
  case "${BASH_REMATCH[1]}" in ACCEPT|DROP|RETURN|REJECT|MASQUERADE|TCPMSS|LOG|MARK|CONNMARK) return 0 ;; esac
  [ -e "$fk_d/${BASH_REMATCH[1]}" ] || { echo "iptables: Couldn't load target \`${BASH_REMATCH[1]}'" >&2; return 1; }
}

# fk_referenced <chain>: another chain jumps to it.
fk_referenced() {
  local f r
  for f in "$fk_d"/*; do
    [ "${f##*/}" = "$1" ] && continue
    fk_read "$f"
    for r in "${fk_l[@]}"; do [[ " $r " == *" -j $1 "* || " $r " == *" -g $1 "* ]] && return 0; done
  done
  return 1
}

iptables() {
  local fk_t=filter fk_a=() fk_op fk_c fk_rule fk_n fk_i fk_f fk_r fk_out fk_done
  while [ $# -gt 0 ]; do
    case "$1" in
      -w) ;;
      -t) fk_t=$2; shift ;;
      *) fk_a+=("$1") ;;
    esac
    shift
  done
  echo "-t $fk_t ${fk_a[*]}" >> "$FAKE_IPT/log"
  fk_d=$FAKE_IPT/$fk_t
  [ -d "$fk_d" ] || mkdir -p "$fk_d"
  for fk_f in INPUT FORWARD OUTPUT POSTROUTING PREROUTING; do [ -e "$fk_d/$fk_f" ] || : > "$fk_d/$fk_f"; done
  fk_op=${fk_a[0]}; fk_c=${fk_a[1]}; fk_rule="${fk_a[*]:2}"
  local fk_p=$fk_d/$fk_c
  case "$fk_op" in
    -N) [ -e "$fk_p" ] && { echo "iptables: Chain already exists." >&2; return 1; }; : > "$fk_p" ;;
    -X)
      { [ -e "$fk_p" ] && ! fk_builtin "$fk_c"; } || { echo "iptables: No chain/target/match by that name." >&2; return 1; }
      [ -s "$fk_p" ] && { echo "iptables: Directory not empty." >&2; return 1; }
      fk_referenced "$fk_c" && { echo "iptables: Too many links." >&2; return 1; }
      rm "$fk_p" ;;
    -F) [ -e "$fk_p" ] || return 1; : > "$fk_p" ;;
    -A) [ -e "$fk_p" ] || return 1; fk_target "$fk_rule" || return 2; echo "$fk_rule" >> "$fk_p" ;;
    -I)
      [ -e "$fk_p" ] || return 1
      fk_n=1
      if [[ "${fk_a[2]}" =~ ^[0-9]+$ ]]; then fk_n=${fk_a[2]}; fk_rule="${fk_a[*]:3}"; fi
      fk_target "$fk_rule" || return 2
      fk_read "$fk_p"
      fk_out=("${fk_l[@]:0:fk_n-1}" "$fk_rule" "${fk_l[@]:fk_n-1}")
      fk_write "$fk_p" "${fk_out[@]}" ;;
    -D)
      [ -e "$fk_p" ] || return 1
      fk_read "$fk_p"; fk_out=(); fk_done=0
      for fk_r in "${fk_l[@]}"; do
        if [ $fk_done = 0 ] && [ "$fk_r" = "$fk_rule" ]; then fk_done=1; else fk_out+=("$fk_r"); fi
      done
      [ $fk_done = 1 ] || return 1
      fk_write "$fk_p" "${fk_out[@]}" ;;
    -C)
      [ -e "$fk_p" ] || return 1
      fk_read "$fk_p"
      for fk_r in "${fk_l[@]}"; do [ "$fk_r" = "$fk_rule" ] && return 0; done
      return 1 ;;
    -E)
      fk_n=${fk_a[2]}
      { [ -e "$fk_p" ] && [ ! -e "$fk_d/$fk_n" ]; } || return 1
      mv "$fk_p" "$fk_d/$fk_n"
      for fk_f in "$fk_d"/*; do
        fk_read "$fk_f"; fk_out=()
        for fk_r in "${fk_l[@]}"; do
          fk_r=" $fk_r "; fk_r=${fk_r// -j $fk_c / -j $fk_n }; fk_r=${fk_r// -g $fk_c / -g $fk_n }
          fk_r=${fk_r# }; fk_out+=("${fk_r% }")
        done
        fk_write "$fk_f" "${fk_out[@]}"
      done ;;
    -S)
      [ -e "$fk_p" ] || return 1
      fk_read "$fk_p"
      if fk_builtin "$fk_c"; then fk_out=("-P $fk_c ACCEPT"); else fk_out=("-N $fk_c"); fi
      for fk_r in "${fk_l[@]}"; do fk_out+=("-A $fk_c $fk_r"); done
      if [ -n "${fk_a[2]}" ]; then
        [ "${fk_a[2]}" -lt "${#fk_out[@]}" ] && printf '%s\n' "${fk_out[${fk_a[2]}]}"
      else
        printf '%s\n' "${fk_out[@]}"
      fi ;;
  esac
  return 0
}
