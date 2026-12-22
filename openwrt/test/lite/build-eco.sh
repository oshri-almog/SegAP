#!/bin/sh
# build-eco.sh: builds lua-eco as the GL-AR300M has it (the 2023-12-17 snapshot, commit b70fd625, Lua 5.3) for
# x86-64 musl, into the Docker volume segap-lite-eco, so the OpenWrt 22.03 x86-64 container can run segap-lite.
# OpenWrt 22.03's feeds have no lua-eco. The build runs in alpine:3.17 (musl 1.2.3, as OpenWrt 22.03); the volume
# gets /eco/root (the files installed under /usr/local, as on the router) and /eco/lib (eco's own libev, Lua 5.3 and
# OpenSSL libraries, used through LD_LIBRARY_PATH so the container's own libraries stay untouched).
# Only the modules the router has are installed: no websocket, termios or hash modules (segap-lite has its own).
set -eu
export MSYS_NO_PATHCONV=1
VOL=${ECO_VOLUME:-segap-lite-eco}
COMMIT=${ECO_COMMIT:-b70fd62510dc2994b6dcefa3d97a0f84e40fa5d5}
if [ "${1:-}" != "--force" ] && docker run --rm -v "$VOL:/eco" alpine:3.17 test -x /eco/root/usr/local/bin/eco 2>/dev/null; then
	echo "lua-eco is already built in the volume $VOL (--force rebuilds it)"
	exit 0
fi
docker run --rm -v "$VOL:/eco" alpine:3.17 sh -euc '
	apk update -q >/dev/null 2>&1 || true; apk add -q build-base cmake git libev-dev lua5.3-dev openssl-dev linux-headers >/dev/null
	git clone -q https://github.com/zhaojh329/lua-eco.git /src
	cd /src
	git checkout -q '"$COMMIT"'
	git submodule -q update --init
	mkdir build && cd build
	cmake .. -DCMAKE_INSTALL_PREFIX=/usr/local -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS="-Wno-error" \
		-DLUA53_INCLUDE_DIRS=/usr/include/lua5.3 -DLUA53_LIBRARIES=/usr/lib/lua5.3/liblua.so \
		-DECO_UBUS_SUPPORT=OFF -DECO_MQTT_SUPPORT=OFF -DECO_SSH_SUPPORT=OFF -DUSE_OPENSSL=ON >/dev/null
	make -j4 >/dev/null
	rm -rf /eco/root /eco/lib
	make install DESTDIR=/eco/root >/dev/null
	# as on the router: no websocket, termios or hash modules (termios kept aside in /eco/extra for the console test)
	mkdir -p /eco/extra && cp /eco/root/usr/local/lib/lua/5.3/eco/termios.so /eco/extra/
	rm -rf /eco/root/usr/local/lib/lua/5.3/eco/websocket.lua /eco/root/usr/local/lib/lua/5.3/eco/termios.so \
		/eco/root/usr/local/lib/lua/5.3/eco/hash
	mkdir -p /eco/lib
	for l in /usr/lib/libev.so.4 /usr/lib/liblua-5.3.so.0 /lib/libssl.so.3 /lib/libcrypto.so.3; do cp -L "$l" /eco/lib/; done
	cp -L /usr/local/lib/libeco.so /eco/lib/ 2>/dev/null || cp -L /eco/root/usr/local/lib/libeco.so /eco/lib/
	ln -sf /lib/libc.so /eco/lib/libc.musl-x86_64.so.1
	/eco/root/usr/local/bin/eco -v 2>&1 || true
	find /eco/root -type f | sort
'
