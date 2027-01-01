# HaLow boards
t_console() { plain console "" $C/segap_usb/src/{console_parse,board_rules,port_cycle}.[ch]; }
t_usb_boards() {    # usb_boards.c is included by the test itself
    local d=$OUT/usb_boards S=$C/segap_usb/src
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_boards test/agent/shim $C/segap/include "$d/"
    cp $S/{usb_int,board_rules,console_parse}.h $S/{usb_boards,board_rules,console_parse}.c "$J"/cJSON.[ch] test/test_usb_boards.c "$d/src/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -I fake_boards -I shim -I include -I src src/{test_usb_boards,board_rules,console_parse,cJSON}.c -lm -o t && timeout 300 ./t)
}
