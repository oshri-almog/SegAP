#!/bin/sh
# Takes the manual's pictures of the page (docs/screenshots/linux-*.png) from the pretend Pi, so that nothing in them is real.
# In the repository's folder:
#
#   docker run --rm -v "$PWD:/src" node:22-alpine sh /src/server/pi-web/mock/pictures.sh
set -eu
SRC=$(cd "$(dirname "$0")/../../.." && pwd)
T=$(mktemp -d)
apk add --no-cache chromium font-noto pngquant >/dev/null
mkdir "$T/server" "$T/out" "$T/browser"
(cd "$SRC/server" && tar -cf - --exclude=node_modules --exclude=dist --exclude='*.tsbuildinfo' .) | tar -xf - -C "$T/server"
cd "$T/server"
npm ci --no-audit --no-fund --silent
npm run build -w shared >/dev/null
npm run build -w pi-web >/dev/null
(cd "$T/browser" && npm init -y >/dev/null && PUPPETEER_SKIP_DOWNLOAD=1 npm i --no-audit --no-fund --silent puppeteer-core@24)
cp pi-web/mock/pictures.mjs "$T/browser/"
(cd pi-web && exec npx vite preview --mode mock --host 127.0.0.1) >"$T/log" 2>&1 &
n=0
until wget -q -O /dev/null http://127.0.0.1:5611/mock; do
	n=$((n + 1))
	[ $n -lt 60 ] || { cat "$T/log"; exit 1; }
	sleep 1
done
(cd "$T/browser" && node pictures.mjs http://127.0.0.1:5611 "$T/out" "$(head -n 1 "$SRC/openwrt/package/VERSION")") || { cat "$T/log"; exit 1; }
for f in "$T"/out/*.png; do pngquant --quality=70-95 --force --output "$SRC/docs/screenshots/${f##*/}" "$f"; done
ls -l "$SRC"/docs/screenshots/linux-*.png
