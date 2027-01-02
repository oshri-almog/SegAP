#!/bin/sh
# PC test (in WSL) of the two parts that are plain C: the listener's frame printer and the value printer. test/run.sh
cd "$(dirname "$0")"; t=$(mktemp -d)
sed -n '/^typedef struct { int8_t rssi/p;/^static const char \*address/,/^static void task/p' ../main/sniff.c | sed '$d' > $t/print.inc
sed -n '/^void zb_value/,/^}/p' ../main/zb.c > $t/value.inc
cc -std=gnu17 -Wall -fsanitize=address,undefined -I$t test.c -o $t/t && $t/t; r=$?; rm -r $t; exit $r
