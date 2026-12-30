#!/bin/bash
# Changes in the web page, in a real browser: kept, taken back, not kept because the page was cut off, and made while somebody
# else changes the settings; the password of a network; logging out and in.
# limit: 1100
. /lab/guest/lib.sh
SSID="Garden Wi-Fi"
first=$(head -c 9 /dev/urandom | base64 | tr -d '/+=')x
page_start
yes_ "a network runs" setup "$(config '{}' "$(network 1 "$first")")" "$PLATFORM"
page_login

echo "== a change that is kept"
settled
page click "Wi-Fi"
yes_ "the Wi-Fi's name" page see "Name and channel"
page fill "Wi-Fi name" "Garden Two"
yes_ "the bar comes" page see "Unsaved changes"
page click "Save & Apply"
yes_ "it asks, and says what it costs" page see "All devices lose the Wi-Fi and have to join again" 30
shots 09-review
page click "Apply"
yes_ "it is kept by itself, and the check runs" page see "Checking the Pi's connection" 60
is "really kept" "$(state .pending.confirmed)" true
shots 10-checking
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
# (The second when it was cut off before the Pi's answer: then it never knew of the trial.)
yes_ "the page says so" until_ 60 eval 'page see "went back to the old settings" 1 || page see "the Pi still has the old settings" 1'
shots 11-went-back
page click "Discard"

echo "== somebody else was faster"
settled
page fill "Wi-Fi name" "Garden Four"
yes_ "somebody else changes the settings" setup "$(ctl config-get | jq -c '.config | .hidden = true')"
settled
yes_ "the page notices" page see "The settings changed meanwhile" 60
shots 12-conflict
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
shots 13-login
page fill "Password" "not-the-password"; page click "Log in"
yes_ "a wrong password is refused" page see "Wrong password" 20
page fill "Password" "$PASSWORD"; page click "Log in"
yes_ "the right one is not" page see "Networks" 30
systemctl restart segap
yes_ "the login outlives a restart of segapd" until_ 40 ctl ping
page open "$URL/#/system"
yes_ "and the page goes on" page see "Version and updates" 40
is "the browser complains about nothing else" "$(page complaints | grep -vE 'status of 4[0-9][0-9]|ERR_(CONNECTION|TIMED|ADDRESS|EMPTY|NETWORK|SOCKET)')" ""
no_ "the passwords are not in the logs" sh -c "journalctl -b | grep -qF -e '$first' -e '$PASSWORD'"
page stop
end
