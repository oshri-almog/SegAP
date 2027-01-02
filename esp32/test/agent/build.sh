#!/bin/bash
# In WSL: builds test/test_agent.c as $OUT/test_agent and test/agent/run.c (the whole agent) as $OUT/test_agent_run (OUT: /tmp by default), with `run` also
# runs both. Usage: build.sh [run] [folder of cJSON]. The sources are copied first: compiling from /mnt/c is many times slower.
set -e
cd "$(dirname "$0")/../.."
RUN=; [ "$1" = run ] && { RUN=1; shift; }
J=${1:-/mnt/c/esp/v5.5.5/esp-idf/components/json/cJSON}; A=components/segap_agent/src; O=${OUT:-/tmp}; T=$O/test_agent_src
rm -rf "$T"; mkdir -p "$T"
cp -r test/agent/shim components/segap/include "$T/"
cp test/agent/fake_0[34].h radio/lane_wire.h $A/{text,ws,http,enroll,proto,relay,session,ops,arms,blob,boards,telbuf,release,get,card,ops_esp32}.[ch] $A/{tel,agent,ops_things}.c $A/{link,updater}.h components/segap_ts/src/ts_rules.[ch] "$J"/cJSON.[ch] test/test_agent.c test/agent/run.c "$T/"
cd "$T"
F="-g -std=gnu11 -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Wno-unused-parameter -Wno-missing-field-initializers -I . -I shim -I include"
printf '%s\n' *.c | xargs -P 5 -I{} gcc -D_GNU_SOURCE $F -c {} -o {}.o
P=$(ls *.o | grep -v -E '^(run|agent|test_agent)\.c\.o$')
gcc $F $P test_agent.c.o -lm -lpthread -o "$O/test_agent"
gcc $F $P run.c.o agent.c.o -lm -lpthread -o "$O/test_agent_run"
[ -z "$RUN" ] || { "$O/test_agent"; timeout 240 "$O/test_agent_run"; }
