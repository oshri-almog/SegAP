# Zigbee on the ESP32-P4: work in progress

**First run on a board: 2 January 2027**, an OSPTEK ESP32-P4C5 (its radio is an ESP32-C5) with a second ESP32-C5 beside it. As a gateway: a network, a lamp that joined, was
recognised, switched and read, in about 50 ms. As a client: the board joined the other side's network, as a router and as an end device, and was switched from there. Nothing here is
in a release yet.

The idea: the Zigbee stack runs on the ESP32-P4, and the board's Wi-Fi radio (ESP32-C5 or C6) is also its 802.15.4 radio, as OpenThread's RCP. Its stream goes over
SegAP's own messages between both chips (`components/segap_lane`), without more wires.

| Folder | |
|---|---|
| `radio/main/segap_rcp_cp.c`, `radio/sdkconfig.multipan` | the RCP in the radio's firmware |
| `components/segap_lane/src/lane_vfs.c` | the stream on the P4, as the device `/dev/uart/2` |
| `apps/dev_zigbee` | a test firmware with a console: form a network, let devices join, list, switch, read, measure; also as a router in another network |
| `apps/partner_zigbee` | the other side on an ESP32-C5 of its own: lamp, sensor, coordinator, listener |

What was measured with everything on one radio (Zigbee channel 15, Wi-Fi channel 6): beside a Wi-Fi uplink Zigbee answered 400 of 400 requests, and the uplink went on, slower. **Beside a
hotspot with a device on it nothing works:** not one of 50 pings came through while Zigbee ran, 20 of 20 before. A hotspot then has to be on another radio, for example a HaLow board's.

Found on the way, both in `apps/dev_zigbee`: ESP-IDF 5.5 has no place for a device in front of UART 3 or 4, and esp-zigbee-lib 2.0.5 uses an instruction that an ESP32-P4 before v3.0
doesn't have (`zb_queue.c` replaces it).

Next: gateway and client in SegAP itself, on the setup page and the server. Then Thread.
