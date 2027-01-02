# The list of sensors and switches (things.c is included by the test itself)
t_things() {
    local d=$OUT/things S=$C/segap_things/src
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_now/p4 test/agent/shim $C/segap/include "$d/" && rm -r "$d/shim/freertos"
    cp $S/things_list.[ch] $S/things.c "$J"/cJSON.[ch] test/test_things.c "$d/src/" || return 1
    (cd "$d" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -I p4 -I shim -I include -I src src/{test_things,things_list,cJSON}.c -lm -o t && timeout 120 ./t)
}
