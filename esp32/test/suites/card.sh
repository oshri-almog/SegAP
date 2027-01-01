# The SD card: store.c with ESP-IDF's FatFs on a pretended card (the test itself includes store.c and store_fs.c)
t_store() {
    local d=$OUT/store S=$C/segap_store/src F_=$IDF/components/fatfs
    rm -rf "$d"; mkdir -p "$d/src" "$d/fat"
    cp -r test/fake_store test/agent/shim $C/segap/include "$d/"
    cp $F_/src/{ff.c,ff.h,ffconf.h,diskio.h,ffunicode.c} $F_/port/linux/ffsystem.c "$d/fat/" || return 1
    cp $S/{store,store_fs,store_rules}.c $S/*.h "$J"/cJSON.[ch] test/test_store.c "$d/src/" || return 1
    (cd "$d" && gcc $F -O1 -w -I fake_store -c fat/*.c && gcc $F -O1 -Wno-unused-parameter -I fake_store -I shim -I include -I fat -I src \
        src/{test_store,store_rules,cJSON}.c ./*.o -lm -lpthread -o t && timeout 300 ./t)
}
