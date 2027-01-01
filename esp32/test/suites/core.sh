# Start, safety, log, console
t_core() { plain core "" $C/segap/src/{text,log_ring,line,fw_image,console_rules}.[ch]; }
t_bootguard() { plain bootguard "-O1" $C/segap/src/{guard_rules,text}.[ch]; }
t_pins() { plain pins "" $C/segap/src/{pin_rules.c,pin_rules.h,boards.c} $C/segap/include/segap; }
t_status() {        # status.c is included by the test itself
    local d=$OUT/status S=$C/segap/src
    rm -rf "$d"; mkdir -p "$d"
    cp -r test/agent/shim test/fake_status $C/segap/include "$d/"
    cp $S/{status,console_look,boards}.c $S/{core_int,guard_rules,pin_rules}.h "$J"/cJSON.[ch] test/test_status.c "$d/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -I fake_status -I shim -I include -I . test_status.c console_look.c boards.c cJSON.c -lm -o t && timeout 60 ./t)
}
t_reset() {         # flash.c is included by the test itself
    local d=$OUT/reset S=$C/segap/src
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_nvs test/agent/shim $C/segap/include "$d/"
    cp $S/{flash,text}.c $S/{core_int,guard_rules,text}.h "$J"/cJSON.[ch] test/test_reset.c "$d/src/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -include fake_nvs/fake_nvs.h -I fake_nvs -I shim -I include -I src src/{test_reset,text,cJSON}.c -lm -o t && timeout 60 ./t)
}
t_update() { plain update "" $C/segap/src/{guard_rules,text}.[ch]; }
t_fw_slots() {      # with ESP-IDF's own functions, cut out of its sources
    local d=$OUT/fw_slots A=$IDF/components/app_update/esp_ota_ops.c B=$IDF/components/bootloader_support/src f
    rm -rf "$d"; mkdir -p "$d"
    cp test/test_fw_slots.c test/fake_ota/*.h $C/segap/src/fw_slots.[ch] "$d/" || return 1
    cut_out() { sed -n "/^[a-z].*[ *]$2(.*)\$/,/^}/p" "$1"; }
    { for f in crc invalid valid; do cut_out $B/bootloader_common_loader.c bootloader_common_ota_select_$f; done
      cut_out $B/bootloader_common_loader.c bootloader_common_select_otadata; cut_out $B/bootloader_common_loader.c bootloader_common_get_active_otadata
      for f in read_otadata is_ota_partition rewrite_ota_seq set_new_state_otadata esp_rewrite_ota_data esp_ota_set_boot_partition esp_ota_get_boot_partition \
          esp_ota_check_rollback_is_possible esp_ota_current_ota_is_workable esp_ota_mark_app_valid_cancel_rollback esp_ota_mark_app_invalid_rollback erase_last_boot_app_partition \
          esp_ota_get_state_partition; do cut_out $A $f; done; } >"$d/idf_ota.inc"
    cut_out $B/bootloader_utility.c bootloader_utility_get_selected_boot_partition >"$d/idf_boot.inc"
    (cd "$d" && gcc $F -Wno-sign-compare -Wno-pointer-arith -Wno-enum-compare -I . test_fw_slots.c fw_slots.c -o t && timeout 60 ./t)
}
