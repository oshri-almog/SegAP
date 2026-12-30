#!/bin/bash
# The web page, from the first visit on, in a real browser on a host at home: the setup code, the password, the first steps on a
# Pi without a country, a device that joins with the password the page shows; changes that are kept, undone, refused because
# somebody else was faster; the login; an update.
# limit: 1000
. /lab/guest/lib.sh
SSID="Garden Wi-Fi"
PASSWORD=$(head -c 12 /dev/urandom | base64 | tr -d '/+=')
mkdir -p $OUT
works() { [ "$(get "$1" 198.51.100.10 2)" = "inet 203.0.113.2" ]; }
# shots <name>: the page as it is, wide and on a phone, light and dark.
shots() {
	local s
	for s in light dark; do
		page size 1280 900 $s; page shot "$OUT/$1-1280-$s.png"
		page size 375 812 $s; page shot "$OUT/$1-375-$s.png"
	done
	page size 1280 900
}
shot() { page size 375 812; page shot "$OUT/$1-375.png"; page size 1280 900; page shot "$OUT/$1-1280.png"; }
wide() { is "$1: nothing is wider than a phone" "$(page size 375 812; page js 'document.documentElement.scrollWidth <= 375'; page size 1280 900)" true; }
# slowest: the page's calls that took longest, since it was loaded.
slowest() { note "slowest calls: $(page js 'performance.getEntriesByType("resource").map(e => [Math.round(e.duration), e.name.replace(/.*api\//, "")]).sort((a, b) => b[0] - a[0]).slice(0, 8).map(e => e.join(" ms ")).join(", ")')"; }
password_on_page() { page js 'document.querySelector("[data-testid=password]").innerText'; }

until_ 20 online || fail "the Pi has no connection"
iw reg set 00; sleep 1
until_ 20 ctl ping
URL=https://$(own_ip eth0):8443
yes_ "the browser starts" page start
page open "$URL/"

echo "== the first visit"
yes_ "the page welcomes" page see "Setup code" 40
shot 01-setup
code=$(segapd webui setup-code | grep -oE '[A-Z0-9]{4}-[A-Z0-9]{4}(-[A-Z0-9]+)?' | head -n 1)
page fill "Setup code" "AAAA-AAAA-AA"; page fill "New password" "$PASSWORD"; page fill "The password again" "$PASSWORD"; page click "Set the password"
yes_ "a wrong code is refused" page see "left with this code"
page fill "Setup code" "$code"; page fill "The password again" "something else"; page click "Set the password"
sleep 1
no_ "two different passwords too" page see "First steps" 2
page fill "The password again" "$PASSWORD"; page click "Set the password"
at=$(date +%s)
yes_ "the right one lets in, to the first steps" page see "First steps" 60
note "after $(($(date +%s) - at)) s; load $(cut -d' ' -f1-3 /proc/loadavg)"
slowest

echo "== the first steps"
is "no country is chosen" "$(page js 'document.querySelector("input[placeholder=\"Choose the country\"]").value')" ""
shots 02-start-country
wide "the first step"
page fill "Country" "Germ"; page click "Germany"; page click "Next"
yes_ "the radio" page see "GHz reaches further"
shot 03-start-radio
page click "Next"
yes_ "the name" page see "Networks to begin with"
page fill "Name of the new Wi-Fi" "$SSID"
shot 04-start-name
at=$(date +%s)
page click "Start the Wi-Fi"
yes_ "the Wi-Fi is on" page see "Your Wi-Fi is on" 90
note "$(($(date +%s) - at)) s from the click"
yes_ "really" sh -c "iw dev | grep -q 'ssid $SSID'"
page click "Show the password and QR code" 0
yes_ "the page shows a password" page see "Everyone who sees this"
first=$(password_on_page)
shot 05-start-password
yes_ "a device joins with it" join c1 "$first" "$SSID"
is "and has the internet" "$(get c1 internet.test)" "inet 203.0.113.2"
page click "Close"; page click "Done"
yes_ "the status page" page see "Checking the Pi's connection" 20
yes_ "names the running Wi-Fi" page see "$SSID"
shots 06-status
wide "the status"
page click "Networks"
yes_ "the networks page" page see "Add network"
shots 07-networks
wide "the networks"
for p in Devices USB Wi-Fi Profiles "Fixed IPs" Tailscale Management System Logs; do
	page click "$p"; sleep 1.5
	n=$(tr 'A-Z ' 'a-z-' <<< "$p")
	is "$p opens" "$(page js 'document.querySelector("h1,h2")?.innerText || ""')" "$p"
	wide "$p"
	shot "08-$n"
done
page click "Devices"
yes_ "the device is on the list" page see "c1-phone"
no_ "no password is in the pages' texts" sh -c "grep -rq '$first' /run/lab/page.log"
is "the browser complains about nothing" "$(page complaints | grep -v 'status of 4[0-9][0-9]')" ""

slowest

echo "== a change that is kept"
settled
page click "Wi-Fi"
yes_ "the Wi-Fi's name" page see "Name and channel"
page fill "Wi-Fi name" "Garden Two"
yes_ "the bar comes" page see "Unsaved changes"
page click "Save & Apply"
yes_ "it asks, and says what it costs" page see "All devices lose the Wi-Fi and have to join again" 30
shot 09-review
page click "Apply"
yes_ "it is kept by itself, and the check runs" page see "Checking the Pi's connection" 60
is "really kept" "$(state .pending.confirmed)" true
shot 10-checking
yes_ "the device joins under the new name" join c1 "$first" "Garden Two"
is "with the internet" "$(get c1 198.51.100.10)" "inet 203.0.113.2"

echo "== and taken back"
page click "Go back"; page see "Go back to the old settings?"; page click "Go back"
yes_ "the old name is back" until_ 40 sh -c "iw dev | grep -q 'ssid $SSID'"
yes_ "on the page as well" until_ 20 eval '[ "$(page js "labFind.field(\"Wi-Fi name\")[0].value")" = "$SSID" ]'
yes_ "the device joins under it" join c1 "$first" "$SSID"

echo "== a change after which the page is cut off"
until_ 60 page gone "Checking the Pi's connection" 1
page fill "Wi-Fi name" "Garden Three"; page click "Save & Apply"; page see "Apply these changes?" 30; page click "Apply"
ip -n home link set nas0 nomaster
yes_ "it is tried" until_ 30 sh -c "iw dev | grep -q 'ssid Garden Three'"
yes_ "nobody keeps it: the old one returns" until_ 150 sh -c "iw dev | grep -q 'ssid $SSID'"
ip -n home link set nas0 master br0
yes_ "the page says so" page see "went back to the old settings" 60
shot 11-went-back
page click "Discard"

echo "== somebody else was faster"
settled
page fill "Wi-Fi name" "Garden Four"
yes_ "somebody else changes the settings" setup "$(ctl config-get | jq -c '.config | .hidden = true')"
settled
yes_ "the page notices" page see "The settings changed meanwhile" 60
shot 12-conflict
page click "Keep mine"
settled
yes_ "it asks again" page see "Apply these changes?" 40
page click "Apply"
yes_ "mine are kept" page see "Checking the Pi's connection" 60
yes_ "and saved when it is over" page see "Saved. The Pi uses the new settings." 90
is "on the Pi" "$(ctl config-get | jq -r '.config.ssid')" "Garden Four"
settled
page fill "Wi-Fi name" "Garden Five"
yes_ "once more" setup "$(ctl config-get | jq -c '.config | .ssid = "Garden Six" | .hidden = false')"
settled
yes_ "it notices" page see "The settings changed meanwhile" 60
page click "Load the new settings"
yes_ "the other's settings are on the page" until_ 20 eval '[ "$(page js "labFind.field(\"Wi-Fi name\")[0].value")" = "Garden Six" ]'

echo "== the password of a network"
page click "Networks"
name=$(ctl config-get | jq -r '.config.groups[0].name')
page click "Password and QR code of $name"
yes_ "the dialog" page see "Everyone who sees this"
is "it is the real one" "$(password_on_page)" "$first"
page click "Close"
yes_ "it is gone from the page" until_ 5 eval '[ "$(page js "document.body.innerHTML.includes(\"$first\")")" = false ]'

echo "== log out and in"
page click "Log out"
yes_ "the login" page see "Log in" 20
shot 13-login
page fill "Password" "not-the-password"; page click "Log in"
yes_ "a wrong password is refused" page see "Wrong password" 20
page fill "Password" "$PASSWORD"; page click "Log in"
yes_ "the right one is not" page see "Networks" 30
systemctl restart segap
yes_ "the login outlives a restart of segapd" until_ 40 ctl ping
page open "$URL/#/system"
yes_ "and the page goes on" page see "Version and updates" 40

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
shot 14-update
page click "Install"; page see "Install SegAP $B?"; page click "Install"
yes_ "it says that it is updating" page see "Updating to $B"
shot 15-updating
yes_ "and that it is done" page see "SegAP $B is installed" 240
shot 16-updated
is "it is" "$(dpkg-query -W -f '${Version}' segap)" "$B"
page click "Load the page again"
yes_ "the page goes on without a new login" page see "Installed" 40
yes_ "the Wi-Fi is back" until_ 60 sh -c 'iw dev | grep -q "ssid Garden Six"'
yes_ "a device joins" join c1 "$first" "Garden Six"
is "the browser complains about nothing else" "$(page complaints | grep -vE 'status of 4[0-9][0-9]|ERR_(CONNECTION|TIMED|ADDRESS|EMPTY|NETWORK|SOCKET)')" ""
no_ "the passwords are not in the logs" sh -c "journalctl -b | grep -qF -e '$first' -e '$PASSWORD'"
page stop
end
