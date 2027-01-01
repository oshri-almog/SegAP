# The main USB port: its job, and the network adapter with the real TinyUSB over a played controller
port_test() {       # <test> <more sources of segap_usbport>
    local d=$OUT/$1 t=$1; shift
    rm -rf "$d"; mkdir -p "$d/test/t"
    cp -r test/fake_port "$d/" && cp -r $C/segap/include "$d/" && cp -r $C/segap_usbport/src $C/segap_usbport/tinyusb "$d/" && cp "$J/cJSON.h" "$d/fake_port/" &&
        cp "test/test_$t.c" "$d/test/t/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-sign-compare -I fake_port -I include -I src -I tinyusb/src "test/t/test_$t.c" "$@" -lm -o t && timeout 300 ./t)
}
t_usbport() { port_test usbport src/port_rules.c; }
t_usbnet() {
    local t=tinyusb/src
    port_test usbnet -DCFG_TUSB_MCU=OPT_MCU_NONE -DCFG_TUSB_OS=OPT_OS_NONE -DTUP_DCD_ENDPOINT_MAX=16 src/port_rules.c src/port_desc.c \
        $t/tusb.c $t/common/tusb_fifo.c $t/device/usbd.c $t/class/cdc/cdc_device.c $t/class/net/ncm_device.c
}
t_touch() { python3 -B test/test_touch.py $C/segap_usbport/touch.py 2>/dev/null; }
