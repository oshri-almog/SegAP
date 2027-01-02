# Zigbee on the ESP32-P4: work in progress

**This branch has never run on a board.** It builds (ESP-IDF 5.5.6, esp-zigbee-lib 2.0.5) and its PC tests pass; nothing here is in a release.

The idea: the Zigbee stack runs on the ESP32-P4, and the board's Wi-Fi radio (ESP32-C5 or C6) is also its 802.15.4 radio, as OpenThread's RCP. Its stream goes over
SegAP's own messages between both chips (`components/segap_lane`), without more wires.

| Folder | |
|---|---|
| `radio/main/segap_rcp_cp.c`, `radio/sdkconfig.multipan` | the RCP in the radio's firmware |
| `components/segap_lane/src/lane_vfs.c` | the stream on the P4, as the device `/dev/uart/4` |
| `apps/dev_zigbee` | a test firmware with a console: form a network, let devices join, list, switch, read, measure; also as a router in another network |
| `apps/partner_zigbee` | the other side on an ESP32-C5 of its own: lamp, sensor, coordinator, listener |

To find out first: whether it runs at all over this link, the radio's memory, and how much a hotspot or a Wi-Fi uplink on the same radio disturbs Zigbee (Espressif calls a
hotspot beside a Zigbee coordinator or router not supported). Then the real thing in SegAP: gateway and client, on the setup page and the server. Then Thread.
