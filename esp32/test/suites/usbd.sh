# The USB library and the devices
t_ncm() { plain ncm "" $C/segap_usb/src/{ncm,usb_desc}.[ch]; }
t_ecm() { plain ecm "" $C/segap_usb/src/{ecm,usb_desc,channels,port_cycle}.[ch]; }       # with the rules for channels and new starts
t_usb_dev() {       # the real library and ESP-IDF's real HAL on a model of the controllers; usb_dev.c is included by the test itself
    local d=$OUT/usb_dev S=$C/segap_usb/src c=$IDF/components
    rm -rf "$d"; mkdir -p "$d"/{src,lib,idf/hal,idf/soc}
    cp -r test/fake_usb $C/usb/include $C/usb/private_include "$d/" || return 1
    cp $C/usb/src/*.c $c/hal/usb_dwc_hal.c "$d/lib/" || return 1
    cp $c/hal/include/hal/{usb_dwc_hal,usb_dwc_types}.h $c/hal/esp32p4/include/hal/usb_dwc_ll.h $c/hal/platform_port/include/hal/misc.h "$d/idf/hal/" || return 1
    cp $c/soc/esp32p4/include/soc/usb_dwc_struct.h $c/soc/include/soc/{usb_dwc_periph,usb_periph}.h "$d/idf/soc/" || return 1
    cp $c/esp_common/include/{esp_bit_defs,esp_idf_version}.h "$d/idf/" || return 1
    cp $S/*.h $S/{usb_dev,usb_desc,ncm,ecm,channels,port_cycle,board_rules,console_parse}.c "$J"/cJSON.[ch] test/test_usb_dev.c "$d/src/" || return 1
    (cd "$d" && mkdir o && I="-I fake_usb -I fake_usb/freertos -I idf -I include -I private_include -I src -I ." &&
        # the library and ESP-IDF's headers are foreign code made for 32 bits: no warnings, and 1 << 31 is meant
        { for f in lib/*.c fake_usb/*.c; do echo $f -w -fno-sanitize=shift -Werror=implicit-function-declaration; done; for f in src/{test_usb_dev,usb_desc,ncm,ecm,channels,port_cycle,board_rules,console_parse,cJSON}.c; do echo $f; done; } |
        xargs -P 6 -L 1 sh -c 'f=$1; shift; gcc '"$F"' -O1 -Wno-unused-parameter '"$I"' "$@" -c "$f" -o o/$(basename "$f" .c).o' x &&
        gcc $F o/*.o -lm -o t && timeout 900 ./t)
}
