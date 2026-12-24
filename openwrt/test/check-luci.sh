#!/bin/sh
# check-luci.sh: the SegAP LuCI pages in a real LuCI, driven by headless Chromium.
#
# An OpenWrt 22.03 container installs the packages (container/packages.sh with KEEP_RUNNING=1: the stub segapd
# answers, ubusd, rpcd and uhttpd serve LuCI), then a Chromium container (browser/, built once) logs in and
# goes through Status, Networks, Wi-Fi, Fixed IPs, Logs, HaLow (USB) and Management (browser/luci-test.js): rendering without JavaScript
# errors, the network editor and its checks, the draft across pages, Save & Apply with its confirm, Reset,
# Stop. Afterwards the stub's call log must show validate -> apply -> status -> confirm. A second pass runs the pages
# against the stub in lite mode (segap-lite: no Tailscale node UI, no ts_* calls, no rejected promise). Screenshots go to
# test/out/ (or $SHOTS).
set -eu
. "$(dirname "$0")/lib.sh"

DIST=$OPENWRT_DIR/package/dist
SHOTS=${SHOTS:-$TEST_DIR/out}
NET=segap-test-net
OWRT=segap-owrt
BROWSER_IMAGE=segap-luci-browser
IMAGE=$(openwrt_image)
mkdir -p "$SHOTS"

cleanup() {
	docker rm -f "$OWRT" >/dev/null 2>&1 || true
	docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup
docker network create "$NET" >/dev/null

echo "== OpenWrt with the packages ($IMAGE)"
docker run -d --name "$OWRT" --network "$NET" \
	-v "$(hostpath "$TEST_DIR"):/segap-test:ro" \
	-v "$(hostpath "$DIST"):/dist:ro" \
	"$IMAGE" /bin/sh -c 'KEEP_RUNNING=1 sh /segap-test/container/packages.sh > /tmp/packages.log 2>&1; touch /tmp/segap-done; while :; do sleep 3600; done' >/dev/null
i=0
until docker exec "$OWRT" test -f /tmp/segap-done 2>/dev/null; do
	i=$((i + 1))
	[ $i -gt 120 ] && { echo "check-luci: the container did not get ready"; docker exec "$OWRT" cat /tmp/packages.log; exit 1; }
	sleep 2
done
if ! docker exec "$OWRT" test -f /tmp/segap-ready; then
	docker exec "$OWRT" cat /tmp/packages.log
	echo "check-luci: installing the packages failed"
	exit 1
fi
docker exec "$OWRT" tail -n 3 /tmp/packages.log
# The package checks left the stub with their own config: start the browser on the canned one.
docker exec "$OWRT" rm -rf /tmp/segapd-stub

echo "== browser ($BROWSER_IMAGE)"
docker build -q -t "$BROWSER_IMAGE" "$(hostpath "$TEST_DIR/browser")" >/dev/null
rc=0
docker run --rm --network "$NET" -e NODE_PATH=/app/node_modules \
	-v "$(hostpath "$TEST_DIR/browser"):/t:ro" \
	-v "$(hostpath "$SHOTS"):/out" \
	"$BROWSER_IMAGE" node /t/luci-test.js "http://$OWRT" /out || rc=1

echo "== what the pages asked segapd (stub call log)"
calls=$(docker exec "$OWRT" sh -c 'cut -d" " -f1 /tmp/segapd-stub/calls.log | uniq | tr "\n" " "')
echo "  $calls"
for seq in "validate apply status confirm"; do
	if printf ' %s ' "$calls" | grep -q " $seq "; then
		echo "  PASS  Save & Apply ran: $seq"
	else
		echo "  FAIL  no \"$seq\" sequence"
		rc=1
	fi
done
if docker exec "$OWRT" grep -q '^confirm { "token": "stub-token-1" }' /tmp/segapd-stub/calls.log; then
	echo "  PASS  confirm sent apply's token"
else
	echo "  FAIL  confirm did not send apply's token"; rc=1
fi
if docker exec "$OWRT" sh -c 'grep "^apply" /tmp/segapd-stub/calls.log | grep -q "\"rollbackS\": 60"'; then
	echo "  PASS  apply asked for a 60 s rollback"
else
	echo "  FAIL  apply did not ask for a 60 s rollback"; rc=1
fi
if docker exec "$OWRT" sh -c 'jsonfilter -i /tmp/segapd-stub/config.json -e "@.groups[1].futureField.kept" | grep -qx true && jsonfilter -i /tmp/segapd-stub/config.json -e "@.unknownTopLevel[2]" | grep -qx 3'; then
	echo "  PASS  unknown keys survived the round trip through LuCI"
else
	echo "  FAIL  unknown keys were lost"; rc=1
fi
if docker exec "$OWRT" sh -c 'c=/tmp/segapd-stub/config.json; [ "$(jsonfilter -i $c -e @.profiles[0].ssid)" = "$(jsonfilter -i $c -e @.ssid)" ] && [ "$(jsonfilter -i $c -e @.activeProfile)" = p1 ]'; then
	echo "  PASS  the profile in use follows the Wi-Fi settings (the app's syncedProfiles)"
else
	echo "  FAIL  the profile in use does not hold the Wi-Fi settings"; rc=1
fi
for m in usb_status usb_link_save usb_direction usb_enable_networking board_get board_set board_fw watch; do
	if docker exec "$OWRT" grep -q "^$m " /tmp/segapd-stub/calls.log; then
		echo "  PASS  the HaLow page called $m"
	else
		echo "  FAIL  the HaLow page never called $m"; rc=1
	fi
done
if docker exec "$OWRT" sh -c 'grep "^usb_link_save" /tmp/segapd-stub/calls.log | grep -q "\"name\": \"Field board 2\""'; then
	echo "  PASS  usb_link_save sent the edited link"
else
	echo "  FAIL  usb_link_save did not send the edited link"; rc=1
fi
if docker exec "$OWRT" sh -c 'grep "^board_set" /tmp/segapd-stub/calls.log | grep -q "\"hostname\": \"field-1\""'; then
	echo "  PASS  board_set sent only the changed setting"
else
	echo "  FAIL  board_set did not send the new name"; rc=1
fi
for m in ts_login ts_auth_key ts_exit_nodes; do
	if docker exec "$OWRT" grep -q "^$m " /tmp/segapd-stub/calls.log; then
		echo "  PASS  the Tailscale views called $m"
	else
		echo "  FAIL  the Tailscale views never called $m"; rc=1
	fi
done
if docker exec "$OWRT" sh -c 'grep "^ts_auth_key" /tmp/segapd-stub/calls.log | grep -q "\"key\": \"tskey-auth-kStub123456\""'; then
	echo "  PASS  ts_auth_key sent the typed key"
else
	echo "  FAIL  ts_auth_key did not send the key"; rc=1
fi
if docker exec "$OWRT" sh -c 'c=/tmp/segapd-stub/config.json; [ "$(jsonfilter -i $c -e @.groups[0].exitNodeIp)" = 100.101.102.103 ] && [ "$(jsonfilter -i $c -e @.groups[0].exitNodeName)" = home-server ] && [ "$(jsonfilter -i $c -e @.groups[0].shareSubnet)" = true ] && [ "$(jsonfilter -i $c -e @.groups[0].tailscale)" = true ]'; then
	echo "  PASS  the network editor kept the Tailscale settings (exit node, its name, sharing, tailnet access)"
else
	echo "  FAIL  the Tailscale settings were changed by the editor"; rc=1
fi
for m in mgmt_status mgmt_enroll mgmt_disconnect mgmt_remove; do
	if docker exec "$OWRT" grep -q "^$m" /tmp/segapd-stub/calls.log; then
		echo "  PASS  the Management page called $m"
	else
		echo "  FAIL  the Management page never called $m"; rc=1
	fi
done
if docker exec "$OWRT" sh -c 'grep "^mgmt_enroll" /tmp/segapd-stub/calls.log | tail -n 1 | grep "\"serverUrl\": \"segap-mgmt.tail1234.ts.net\"" | grep -q "\"code\": \"K7Q2-M9XD-4H\""'; then
	echo "  PASS  mgmt_enroll sent the server address and the code"
else
	echo "  FAIL  mgmt_enroll did not send the address and code"; rc=1
fi
echo "== the lite edition (the stub answers like segap-lite: edition lite, no Tailscale nodes, ts_* refused)"
docker exec "$OWRT" sh -c 'rm -rf /tmp/segapd-stub && mkdir -p /tmp/segapd-stub && touch /tmp/segapd-stub/lite'
docker run --rm --network "$NET" -e NODE_PATH=/app/node_modules \
	-v "$(hostpath "$TEST_DIR/browser"):/t:ro" \
	-v "$(hostpath "$SHOTS"):/out" \
	"$BROWSER_IMAGE" node /t/luci-test.js "http://$OWRT" /out lite || rc=1
if docker exec "$OWRT" grep -q '^ts_' /tmp/segapd-stub/calls.log; then
	echo "  FAIL  the pages called ts_* on lite: $(docker exec "$OWRT" grep '^ts_' /tmp/segapd-stub/calls.log | cut -d' ' -f1 | sort -u | tr '\n' ' ')"; rc=1
else
	echo "  PASS  no ts_* call on lite"
fi
if docker exec "$OWRT" sh -c 'c=/tmp/segapd-stub/config.json; [ "$(jsonfilter -i $c -e @.groups[0].name)" = "Home lite" ] && [ "$(jsonfilter -i $c -e @.groups[0].exitNodeIp)" = 100.101.102.103 ] && [ "$(jsonfilter -i $c -e @.groups[0].exitNodeName)" = home-server ] && [ "$(jsonfilter -i $c -e @.groups[0].shareSubnet)" = true ] && [ "$(jsonfilter -i $c -e @.groups[0].tailscale)" = true ]'; then
	echo "  PASS  the lite editor kept the exit node and sharing it doesn't show (and tailnet access)"
else
	echo "  FAIL  the lite editor changed the hidden Tailscale settings"; rc=1
fi
echo "screenshots: $SHOTS"
exit $rc
