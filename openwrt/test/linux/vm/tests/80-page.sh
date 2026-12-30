#!/bin/bash
# The web page on the first visit, in a real browser on a host at home: the setup code, the password, the first steps on a Pi
# without a country, a device that joins with the password the page shows; then every page. Pictures of all of them are kept.
# limit: 900
. /lab/guest/lib.sh
SSID="Garden Wi-Fi"
page_start

echo "== the first visit"
yes_ "the page welcomes" page see "Setup code" 40
shots 01-setup
code=$(setup_code)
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
shots 03-start-radio
page click "Next"
yes_ "the name" page see "Networks to begin with"
page fill "Name of the new Wi-Fi" "$SSID"
shots 04-start-name
at=$(date +%s)
page click "Start the Wi-Fi"
yes_ "the Wi-Fi is on" page gone "First steps" 90
yes_ "the page says so" page see "Your Wi-Fi is on"
note "$(($(date +%s) - at)) s from the click"
yes_ "really" sh -c "iw dev | grep -q 'ssid $SSID'"
page click "Show the password and QR code" 0
yes_ "the page shows a password" page see "Everyone who sees this"
first=$(password_on_page)
shots 05-start-password
yes_ "a device joins with it" join c1 "$first" "$SSID"
is "and has the internet" "$(get c1 198.51.100.10 12)" "inet 203.0.113.2" # (no names: the networks of the first steps ask 1.1.1.1, which the lab has not)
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
	shots "08-$n"
done
page click "Devices"
yes_ "the device is on the list" page see "c1-phone"
no_ "no password is in the pages' texts" sh -c "grep -rq '$first' /run/lab/page.log"
is "the browser complains about nothing" "$(page complaints | grep -v 'status of 4[0-9][0-9]')" ""

slowest
page stop
end
