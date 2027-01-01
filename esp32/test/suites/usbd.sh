# The USB library and the devices
t_ncm() { plain ncm "" $C/segap_usb/src/{ncm,usb_desc}.[ch]; }
t_usb_dev() {       # usb_dev.c is included by the test itself
    local d=$OUT/usb_dev S=$C/segap_usb/src
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_usb $C/usb/include "$d/"
    cp $S/*.h $S/{usb_dev,usb_desc,ncm,port_cycle,board_rules,console_parse}.c "$J"/cJSON.[ch] test/test_usb_dev.c "$d/src/" || return 1
    (cd "$d" && gcc $F -O1 -Wno-unused-parameter -I fake_usb -I include -I src src/{test_usb_dev,usb_desc,ncm,port_cycle,board_rules,console_parse,cJSON}.c -lm -o t && timeout 300 ./t)
}
