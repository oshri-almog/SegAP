#!/bin/bash
# Builds and runs every test in this folder on a PC (Linux or WSL, gcc). Usage: test/run.sh [name ...], e.g. "test/run.sh net web".
# The tests stand in test/suites/<package>.sh, one function t_<name> each; they use plain() and the variables below.
# A project of your own (USING.md): EXTRA_SUITES=<its folder of suites> runs its <folder>/*.sh too; their files are found by $PROJECT, the
# project's root (EXTRA_ROOT, else the folder above the suites). Its managed_components count like an app's.
# The sources are copied to $OUT first: compiling from /mnt/c takes minutes. Needs one app that was configured once
# (managed_components: LittleFS) and ESP-IDF's sources.
set -u
EXTRA_SUITES=${EXTRA_SUITES:-}
PROJECT=
if [ -n "$EXTRA_SUITES" ]; then         # before the cd: they count from where this was called
    [ -d "$EXTRA_SUITES" ] || { echo "EXTRA_SUITES: there is no folder $EXTRA_SUITES"; exit 1; }
    EXTRA_SUITES=$(cd "$EXTRA_SUITES" && pwd)
    PROJECT=$(cd "${EXTRA_ROOT:-$EXTRA_SUITES/..}" && pwd) || exit 1
fi
cd "$(dirname "$0")/.."
IDF=${IDF:-/mnt/c/esp/v5.5.5/esp-idf}
OUT=${OUT:-/tmp/segap_tests$(pwd | tr / _)}      # of its own for every working copy
J=$IDF/components/json/cJSON
M=
for a in ${PROJECT:+"$PROJECT"} apps/segap apps/hwtest apps/dev_core apps/dev_net apps/dev_usb apps/dev_web apps/dev_agent; do
    [ -z "$M" ] && [ -d "$a/managed_components/joltwallet__littlefs" ] && M=$a/managed_components
done
[ -f "$J/cJSON.c" ] || { echo "cJSON not found in $J: set IDF"; exit 1; }
[ -n "$M" ] || { echo "no app with managed_components: configure apps/segap (or your project) once"; exit 1; }
F="-g -std=gnu11 -D_GNU_SOURCE -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra"
C=components

# plain <test> <options> <files and folders to copy>: compiles all .c files that were copied, with test_<test>.c (of test/, else of EXTRA_SUITES)
plain() {
    local t=$1 o=$2 d=$OUT/$1 src=test/test_$1.c; shift 2
    [ -f "$src" ] || [ -z "$EXTRA_SUITES" ] || src=$EXTRA_SUITES/test_$t.c
    rm -rf "$d"; mkdir -p "$d"
    cp -r "$@" "$src" "$J"/cJSON.[ch] "$d/" || return 1
    (cd "$d" && gcc $F $o -I . ./*.c -lm -o t && timeout 300 ./t)
}

for f in test/suites/*.sh ${EXTRA_SUITES:+"$EXTRA_SUITES"/*.sh}; do . "$f"; done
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
