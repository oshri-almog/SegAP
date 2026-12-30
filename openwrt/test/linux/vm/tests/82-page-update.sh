#!/bin/bash
# An update by the web page, in a real browser: found, installed, and the page goes on by itself.
# limit: 700
. /lab/guest/lib.sh
SSID="Garden Six"
first=$(head -c 9 /dev/urandom | base64 | tr -d '/+=')x
page_start
yes_ "a network runs" setup "$(config '{}' "$(network 1 "$first")")" "$PLATFORM"
page_login
page open "$URL/#/system"
yes_ "the system page" page see "Version and updates" 40

echo "== an update"
eval "$(sed -n '/^# github:/,$p' /lab/package/lib.sh)"
A=$(segapd version); B=$(for f in /lab/release/segap_*.deb; do dpkg-deb -f "$f" Version; done | sort -V | tail -n 1)
github
release "$A" /lab/segap.deb; release "$B" "/lab/release/segap_${B}_amd64.deb"
mkdir -p /tmp/hub/api
jq -nc --arg a "$A" --arg b "$B" '[$b, $a] | map({tag_name: ("linux-v" + .), draft: false, prerelease: false, published_at: "2026-12-01T00:00:00Z", assets: []})' > /tmp/hub/api/page1
cp /lab/segap.deb "/var/cache/segap-root/segap_${A}_amd64.deb"
settled
page click "Look for updates"
yes_ "it finds $B" page see "$B" 40
shots 14-update
page click "Install"; page see "Install SegAP $B?"; page click "Install"
yes_ "it says that it is updating" page see "Updating to $B"
shots 15-updating
yes_ "and that it is done" page see "SegAP $B is installed" 240
shots 16-updated
is "it is" "$(dpkg-query -W -f '${Version}' segap)" "$B"
page click "Load the page again"
yes_ "the page goes on without a new login" page see "Installed" 40
yes_ "the Wi-Fi is back" until_ 60 sh -c 'iw dev | grep -q "ssid Garden Six"'
yes_ "a device joins" join c1 "$first" "Garden Six"
is "the browser complains about nothing else" "$(page complaints | grep -vE 'status of 4[0-9][0-9]|ERR_(CONNECTION|TIMED|ADDRESS|EMPTY|NETWORK|SOCKET)')" ""
no_ "the passwords are not in the logs" sh -c "journalctl -b | grep -qF -e '$first' -e '$PASSWORD'"
page stop
end
