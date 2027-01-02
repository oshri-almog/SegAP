# Updates: writing them, the trial, the two slots, where they come from
t_update() {        # update.c is included by the test itself
    local d=$OUT/update S=$C/segap/src
    rm -rf "$d"; mkdir -p "$d"
    cp -r test/fake_ota test/agent/shim $C/segap/include "$d/"
    rm -r "$d/shim/freertos" "$d/shim/pc.h"
    cp $S/{update,fw_image,fw_slots,guard_rules,text}.c $S/{fw_image,fw_slots,guard_rules,text,core_int}.h radio/radio_image.h "$J"/cJSON.h test/test_update.c "$d/" || return 1
    cp $C/segap_agent/src/text.c "$d/ag_text.c"; cp $C/segap_agent/src/text.h "$d/ag_text.h"; sed -i 's/"text.h"/"ag_text.h"/' "$d/ag_text.c"
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -I . -I fake_ota/esp -I fake_ota -I shim -I include \
        test_update.c fw_image.c fw_slots.c guard_rules.c text.c ag_text.c "$J/cJSON.c" -lm -o t && timeout 120 ./t)
}
t_updater() {       # updater.c is included by the test itself
    local d=$OUT/updater A=$C/segap_agent/src
    rm -rf "$d"; mkdir -p "$d"
    cp -r test/agent/shim $C/segap/include "$d/"
    cp $A/{updater,updater_rules,release,blob,proto,text}.[ch] $A/get.h "$J"/cJSON.[ch] test/test_updater.c "$d/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -I . -I shim -I include \
        test_updater.c updater_rules.c release.c blob.c proto.c text.c cJSON.c -lm -lpthread -o t && timeout 120 ./t)
}
t_fw_slots() {      # with ESP-IDF's own functions, cut out of its sources
    local d=$OUT/fw_slots A=$IDF/components/app_update/esp_ota_ops.c B=$IDF/components/bootloader_support/src f
    rm -rf "$d"; mkdir -p "$d"
    cp test/test_fw_slots.c test/fake_ota/*.h $C/segap/src/fw_slots.[ch] radio/radio_image.h "$d/" || return 1
    cut_out() { sed -n "/^[a-z].*[ *]$2(.*)\$/,/^}/p" "$1"; }
    { for f in crc invalid valid; do cut_out $B/bootloader_common_loader.c bootloader_common_ota_select_$f; done
      cut_out $B/bootloader_common_loader.c bootloader_common_select_otadata; cut_out $B/bootloader_common_loader.c bootloader_common_get_active_otadata
      for f in read_otadata is_ota_partition rewrite_ota_seq set_new_state_otadata esp_rewrite_ota_data esp_ota_set_boot_partition esp_ota_get_boot_partition \
          esp_ota_check_rollback_is_possible esp_ota_current_ota_is_workable esp_ota_mark_app_valid_cancel_rollback esp_ota_mark_app_invalid_rollback erase_last_boot_app_partition \
          esp_ota_get_state_partition; do cut_out $A $f; done; } >"$d/idf_ota.inc"
    cut_out $B/bootloader_utility.c bootloader_utility_get_selected_boot_partition >"$d/idf_boot.inc"
    (cd "$d" && gcc $F -Wno-sign-compare -Wno-pointer-arith -Wno-enum-compare -I . test_fw_slots.c fw_slots.c -o t && timeout 60 ./t)
}
