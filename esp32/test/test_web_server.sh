#!/bin/sh
# Builds and runs test_web_server.c. Everything is copied to $OUT first: compiling over /mnt/c takes minutes. mbedTLS (for the
# password's hash) is built only once.
set -e
cd "$(dirname "$0")/.."
IDF=${IDF:-/mnt/c/esp/v5.5.5/esp-idf/components}
OUT=${OUT:-/tmp/segap_web_test}
mkdir -p "$OUT/mbedtls"
if [ ! -f "$OUT/libmbedcrypto.a" ] || [ ! -d "$OUT/mbedtls/include" ]; then
    cp -r "$IDF/mbedtls/mbedtls/include" "$IDF/mbedtls/mbedtls/library" "$OUT/mbedtls/"
    (cd "$OUT/mbedtls" && printf '%s\n' library/*.c | xargs -P 4 -n 4 gcc -O2 -w -I include -I library -c && ar rcs ../libmbedcrypto.a ./*.o)
fi
rm -rf "$OUT/src" "$OUT/include" "$OUT/web_stub"
cp -r components/segap_web/src components/segap/include test/web_stub test/test_web_server.c "$IDF/json/cJSON/cJSON.c" "$IDF/json/cJSON/cJSON.h" "$OUT/"
python3 components/segap_web/pack.py components/segap_web/page/index.html "$OUT/src/page_data.c"
cd "$OUT"
gcc -g -std=gnu11 -fsanitize=address,undefined -Wall -Wextra -Wno-unused-parameter -I web_stub -I src -I include -I . -I mbedtls/include \
    test_web_server.c src/*.c cJSON.c libmbedcrypto.a -lpthread -o test_web_server
./test_web_server
