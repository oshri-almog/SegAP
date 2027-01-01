#!/bin/bash
# Builds and runs every test in this folder on a PC (Linux or WSL, gcc). Usage: test/run.sh [name ...], e.g. "test/run.sh net web".
# The sources are copied to $OUT first: compiling from /mnt/c takes minutes. Needs one app that was configured once
# (managed_components: LittleFS and the USB library's headers) and ESP-IDF's sources.
set -u
cd "$(dirname "$0")/.."
IDF=${IDF:-/mnt/c/esp/v5.5.5/esp-idf}
OUT=${OUT:-/tmp/segap_tests}
J=$IDF/components/json/cJSON
M=
for a in segap hwtest dev_core dev_net dev_usb dev_web dev_agent; do
    [ -z "$M" ] && [ -d "apps/$a/managed_components/joltwallet__littlefs" ] && [ -d "apps/$a/managed_components/espressif__usb" ] && M=apps/$a/managed_components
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

t_config() { plain config "" $C/segap/src/{config_rules,config_store,text}.[ch]; }
t_config_power() {
    plain config_power "-DLFS_NO_DEBUG -DLFS_NO_WARN -DLFS_NO_ERROR" $C/segap/src/{config_rules,config_store,text}.[ch] "$M"/joltwallet__littlefs/src/littlefs/{lfs,lfs_util}.[ch]
}
t_core() { plain core "" $C/segap/src/{text,log_ring,line,fw_image,console_rules}.[ch]; }
t_bootguard() { plain bootguard "-O1" $C/segap/src/{guard_rules,text}.[ch]; }
t_update() { plain update "" $C/segap/src/{guard_rules,text}.[ch]; }
t_reset() {         # flash.c is included by the test itself
    local d=$OUT/reset S=$C/segap/src
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_nvs test/agent/shim $C/segap/include "$d/"
    cp $S/{flash,text}.c $S/{core_int,guard_rules,text}.h "$J"/cJSON.[ch] test/test_reset.c "$d/src/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -include fake_nvs/fake_nvs.h -I fake_nvs -I shim -I include -I src src/{test_reset,text,cJSON}.c -lm -o t && timeout 60 ./t)
}
t_fw_slots() {      # with ESP-IDF's own functions, cut out of its sources
    local d=$OUT/fw_slots A=$IDF/components/app_update/esp_ota_ops.c B=$IDF/components/bootloader_support/src f
    rm -rf "$d"; mkdir -p "$d"
    cp test/test_fw_slots.c test/fake_ota/*.h $C/segap/src/fw_slots.[ch] "$d/" || return 1
    cut_out() { sed -n "/^[a-z].*[ *]$2(.*)\$/,/^}/p" "$1"; }
    { for f in crc invalid valid; do cut_out $B/bootloader_common_loader.c bootloader_common_ota_select_$f; done
      cut_out $B/bootloader_common_loader.c bootloader_common_select_otadata; cut_out $B/bootloader_common_loader.c bootloader_common_get_active_otadata
      for f in read_otadata is_ota_partition rewrite_ota_seq set_new_state_otadata esp_rewrite_ota_data esp_ota_set_boot_partition esp_ota_get_boot_partition \
          esp_ota_check_rollback_is_possible esp_ota_current_ota_is_workable esp_ota_mark_app_valid_cancel_rollback erase_last_boot_app_partition \
          esp_ota_get_state_partition; do cut_out $A $f; done; } >"$d/idf_ota.inc"
    cut_out $B/bootloader_utility.c bootloader_utility_get_selected_boot_partition >"$d/idf_boot.inc"
    (cd "$d" && gcc $F -Wno-sign-compare -Wno-pointer-arith -Wno-enum-compare -I . test_fw_slots.c fw_slots.c -o t && timeout 60 ./t)
}
t_net() { plain net "" $C/segap_net/src/net_rules.[ch]; }
t_hosted_fix() { plain hosted_fix "-DCONFIG_ESP_HOSTED_SDIO_TX_Q_SIZE=20" test/fake_hosted/*.h $C/segap_net/src/hosted_fix.c; }
t_ncm() { plain ncm "" $C/segap_usb/src/ncm.[ch]; }
t_console() { plain console "" $C/segap_usb/src/{console_parse,board_rules,port_cycle}.[ch]; }
t_usb_dev() {       # usb_dev.c is included by the test itself
    local d=$OUT/usb_dev S=$C/segap_usb/src
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_usb "$M/espressif__usb/include" "$d/"
    cp $S/*.h $S/{usb_dev,ncm,port_cycle,board_rules,console_parse}.c "$J"/cJSON.[ch] test/test_usb_dev.c "$d/src/" || return 1
    (cd "$d" && gcc $F -O1 -Wno-unused-parameter -I fake_usb -I include -I src src/{test_usb_dev,ncm,port_cycle,board_rules,console_parse,cJSON}.c -lm -o t && timeout 300 ./t)
}
t_usb_boards() {    # usb_boards.c is included by the test itself
    local d=$OUT/usb_boards S=$C/segap_usb/src
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_boards test/agent/shim $C/segap/include "$d/"
    cp $S/{usb_int,board_rules,console_parse}.h $S/{usb_boards,board_rules,console_parse}.c "$J"/cJSON.[ch] test/test_usb_boards.c "$d/src/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -I fake_boards -I shim -I include -I src src/{test_usb_boards,board_rules,console_parse,cJSON}.c -lm -o t && timeout 300 ./t)
}
t_web() { plain web "" $C/segap_web/src/{web_rules,web_doc}.[ch]; }
t_web_server() { IDF=$IDF/components sh test/test_web_server.sh; }
t_agent() { bash test/agent/build.sh run "$J"; }
t_lwip() { IDF=$IDF bash $C/segap_net/test_lwip/run.sh; }

all="config config_power core bootguard update reset fw_slots net hosted_fix ncm console usb_dev usb_boards web web_server agent lwip"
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
