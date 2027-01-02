# Start, safety, log, console
t_core() { plain core "" $C/segap/src/{text,log_ring,line,fw_image,console_rules}.[ch]; }
t_bootguard() { plain bootguard "-O1" $C/segap/src/{guard_rules,text}.[ch]; }
t_pins() { plain pins "" $C/segap/src/{pin_rules.c,pin_rules.h,boards.c} $C/segap/include/segap; }
t_status() {        # status.c is included by the test itself
    local d=$OUT/status S=$C/segap/src
    rm -rf "$d"; mkdir -p "$d"
    cp -r test/agent/shim test/fake_status $C/segap/include "$d/"
    cp $S/{status,console_look,boards}.c $S/{core_int,guard_rules,pin_rules}.h radio/lane_wire.h "$J"/cJSON.[ch] test/test_status.c "$d/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -I fake_status -I shim -I include -I . test_status.c console_look.c boards.c cJSON.c -lm -o t && timeout 60 ./t)
}
t_reset() {         # flash.c is included by the test itself
    local d=$OUT/reset S=$C/segap/src
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_nvs test/agent/shim $C/segap/include "$d/"
    cp $S/{flash,text}.c $S/{core_int,guard_rules,text}.h "$J"/cJSON.[ch] test/test_reset.c "$d/src/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -include fake_nvs/fake_nvs.h -I fake_nvs -I shim -I include -I src src/{test_reset,text,cJSON}.c -lm -o t && timeout 60 ./t)
}
