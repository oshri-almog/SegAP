#!/bin/bash
# Builds and runs every test in this folder on a PC (Linux or WSL, gcc). Usage: test/run.sh [name ...], e.g. "test/run.sh net web".
# The tests stand in test/suites/<package>.sh, one function t_<name> each; they use plain() and the variables below.
# The sources are copied to $OUT first: compiling from /mnt/c takes minutes. Needs one app that was configured once
# (managed_components: LittleFS) and ESP-IDF's sources.
set -u
cd "$(dirname "$0")/.."
IDF=${IDF:-/mnt/c/esp/v5.5.5/esp-idf}
OUT=${OUT:-/tmp/segap_tests$(pwd | tr / _)}      # of its own for every working copy
J=$IDF/components/json/cJSON
M=
for a in segap rtl433 hwtest dev_core dev_net dev_usb dev_web dev_agent; do
    [ -z "$M" ] && [ -d "apps/$a/managed_components/joltwallet__littlefs" ] && M=apps/$a/managed_components
done
[ -f "$J/cJSON.c" ] || { echo "cJSON not found in $J: set IDF"; exit 1; }
[ -n "$M" ] || { echo "no app with managed_components: configure apps/segap once"; exit 1; }
F="-g -std=gnu11 -D_GNU_SOURCE -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra"
C=components

# plain <test> <options> <files and folders to copy>: compiles all .c files that were copied, with test_<test>.c
plain() {
    local t=$1 o=$2 d=$OUT/$1; shift 2
    rm -rf "$d"; mkdir -p "$d"
    cp -r "$@" "test/test_$t.c" "$J"/cJSON.[ch] "$d/" || return 1
    (cd "$d" && gcc $F $o -I . ./*.c -lm -o t && timeout 300 ./t)
}

for f in test/suites/*.sh; do . "$f"; done
all=$(declare -F | sed -n 's/^declare -f t_//p' | tr '\n' ' ')
[ $# -gt 0 ] || set -- $all
mkdir -p "$OUT"
bad=
for t in "$@"; do
    declare -F "t_$t" >/dev/null || { echo "no test $t; there are: $all"; exit 1; }
    s=$SECONDS
    if "t_$t" >"$OUT/$t.log" 2>&1; then r=ok; else r=FAILED; bad="$bad $t"; fi
    grep -E "warning:" "$OUT/$t.log" | head -5
    printf '%-13s %-6s %3d s  %s\n' "$t" $r $((SECONDS - s)) "$(tail -1 "$OUT/$t.log" | cut -c1-90)"
    [ $r = ok ] || tail -25 "$OUT/$t.log"
done
[ -z "$bad" ] && echo "all passed" || { echo "FAILED:$bad"; exit 1; }
