# HaLow boards
BRD=$C/segap_usb/src
BRD_F="$F -Wno-unused-parameter -Wno-missing-field-initializers -I fake_boards -I shim -I include -I src -I ."
t_console() { plain console "" $BRD/{console_parse,board_rules,port_cycle}.[ch]; }
t_board_plan() {
    local d=$OUT/board_plan
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_boards test/agent/shim $C/segap/include "$d/"
    cp $BRD/{board_plan,halow_plan,board_rules,console_parse}.[ch] "$J"/cJSON.[ch] test/test_board_plan.c "$d/src/" || return 1
    (cd "$d" && gcc $BRD_F src/*.c -lm -o t && timeout 300 ./t) || return 1
    # HLR=<a copy of HaLowRouter's repository>: also against the firmware's own rules
    [ -z "${HLR:-}" ] || ! command -v node >/dev/null || (cd "$d" && node fake_boards/against.mjs "$HLR" ./t)
}
t_usb_boards() {    # all of the boards' code, against pretended boards
    local d=$OUT/usb_boards
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_boards test/agent/shim $C/segap/include "$d/"
    cp $BRD/*.h $BRD/{usb_boards,board_rules,console_parse,board_plan,halow_plan,board_poll,board_change,board_http}.c "$J"/cJSON.[ch] test/test_usb_boards.c "$d/src/" || return 1
    # usb_boards.c is included by the test itself
    (cd "$d" && gcc $BRD_F -O1 src/{test_usb_boards,board_rules,console_parse,board_plan,halow_plan,board_poll,board_change,board_http,cJSON}.c -lm -o t && timeout 300 ./t)
}
