# GPS and location
t_gps() { plain gps "-I shim -I include -Wno-missing-field-initializers" test/agent/shim $C/segap/include test/nmea/*.nmea $C/segap_gps/src/{nmea,gps_filter,gps_find,gps_play,location_rules}.[ch]; }
t_gps_task() {      # gps.c is included by the test itself
    local d=$OUT/gps_task S=$C/segap_gps/src
    rm -rf "$d"; mkdir -p "$d/src"
    cp -r test/fake_gps test/agent/shim $C/segap/include "$d/"
    cp $S/*.h $S/{gps,nmea,gps_filter,gps_find,gps_play,location_rules}.c "$J"/cJSON.[ch] test/test_gps_task.c test/nmea/*.nmea "$d/src/" || return 1
    (cd "$d/src" && gcc $F -Wno-unused-parameter -Wno-missing-field-initializers -I ../fake_gps -I ../shim -I ../include -I . test_gps_task.c nmea.c gps_filter.c gps_find.c gps_play.c location_rules.c cJSON.c -lm -o t && timeout 300 ./t)
}
