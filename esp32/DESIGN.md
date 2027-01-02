# SegAP for ESP32-P4

A connectivity baseline for ESP32-P4 boards: a project adds the `segap` components, names its board, and gets uplinks with
failover, a hotspot, Tailscale, a setup page, firmware updates and management by the SegAP management server. `apps/segap`
is the same thing as a finished firmware for a board that does nothing else.

First board: DFRobot FireBeetle 2 ESP32-P4 (DFR1172, chip rev v1.3, 16 MB flash, 32 MB PSRAM, ESP32-C6 radio), with a Heltec
RC32 (HaLowRouter) on its high-speed USB port.

## 1. Decisions

| Subject | Decision | Why |
|---|---|---|
| SDK | ESP-IDF 5.5.5 | the current ESP-Hosted, USB and Arduino releases all fit it; 6.1 means porting without a gain for these chips |
| Chip revision | two images: rev < 3.0 (`SELECTS_REV_LESS_V3`) and rev >= 3.1 | one image can't start on both |
| Radio | ESP32-C6, C5 or C61, one firmware for all; ESP-Hosted 2.13.1 on both sides, esp_wifi_remote 1.6.5 | 2.13.1 allocates the receive buffers in advance (issue 243: one failed allocation stops Wi-Fi for good); 3.x has an open start-up race. The radio's firmware must match: the P4 updates it over SDIO |
| USB | our own copy of espressif/usb 1.7.0 with patches, at full speed, and our own driver: boards behind hubs and on both ports, CDC-NCM and CDC-ECM adapters | there is no published NCM host driver, and the library gives up on a hub too easily |
| Tailscale | MicroLink (espkvm/microlink `upstream-1117`, dd5a668), pinned, own patches listed | runs on a P4 in two other projects |
| Server | a router on the wire: `platform` `openwrt` plus the capability `esp32` | the server that is in use accepts it as it is (the Linux boards do the same with `linux`) |
| Hotspot | one network (one name, one password), 2.4 GHz | the radio's firmware has one access point interface, and the channel follows the Wi-Fi uplink |
| JSON config | the router's config format; anything the board can't do is refused with a clear text, never dropped silently | the server's editor and its config sets work unchanged |

## 2. Parts

```
esp32/
  components/
    segap/        the public API (segap.h), start, config store, log, console, firmware update, board profiles
    segap_net/    uplinks, hotspot, routing and address translation, DNS, clock; repairs of ESP-Hosted from outside
    segap_radio/  version and update of the radio's firmware
    segap_usb/    USB host: the HaLow boards' network (CDC-NCM) and console (CDC-ACM), USB Ethernet adapters
    segap_eth/    Ethernet: a PHY on the board, or a module on the header over SPI
    segap_usbport/ the main USB-C port: console, HaLow boards, or a network adapter for a computer or phone
    segap_gps/    the GPS receiver, and which position counts
    segap_store/  the SD card
    segap_ts/     Tailscale: start, login, reconnect, status (wraps microlink)
    segap_agent/  the management server: enrollment, connection, telemetry, requests; the releases on GitHub
    segap_web/    the setup page and its API
    segap_mqtt/   MQTT and Home Assistant (esp-mqtt), for the device and for the project
    microlink/ wireguard_lwip/ usb/   third party, pinned; usb: our copy of espressif/usb 1.7.0 with patches
  apps/segap/     the finished firmware
  apps/hwtest/    prints what a new board has: chip, radio, Wi-Fi, USB, memory
  apps/dev_*/     one component each, for work on it
  examples/       a project of one's own: ESP-IDF, Arduino; segap.cmake and USING.md for one outside this tree (rtl433_p4_4ch)
  test/           unit tests that run on a PC (parsers, config rules, protocol)
  sdkconfig.p4, sdkconfig.radio-c6, partitions_16MB.csv
```

Parsers and rules (NCM blocks, console answers, config validation, protocol messages) are plain C without ESP-IDF calls, so
the tests run them on a PC.

## 3. What a project writes

```c
#include "segap.h"
void app_main(void) {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "my-sensor";          // name on the network, the setup page and the server
    c.version = "1.0.0-1";
    segap_start(&c);                  // returns at once; the network comes up in the background
    segap_wait_online(portMAX_DELAY);
}
```

Optional: `segap_on_event()` (online, offline, uplink changed, tailnet up, server connected), `segap_set_telemetry()` (the
project's own values in the server's telemetry), `segap_register_op()` (requests of its own from the server),
`segap_httpd()` (its own pages on the board's web server), `segap_confirm_update()` (the project decides when a new
firmware is good), `segap_announce()` (a capability of its own for the server, `rtl433`), `segap_mqtt_app()` (`segap/mqtt.h`: its values in the MQTT
state, its Home Assistant sensors, its own messages). How to set up such a project, with the example [rtl433_p4_4ch](https://github.com/oshri-almog/rtl433_p4_4ch): [USING.md](USING.md).

A project with releases on GitHub names them: `c.release_repo = "owner/name"`, `c.release_tag = "myapp-v"`, `c.release_asset = "myapp"` (images
`myapp_<version>_<board>-rev<n>.bin` and `SHA256SUMS` in the release `myapp-v<version>`). Without them the server, the page and the console install images only.
`apps/segap`: `oshri-almog/SegAP`, `esp32-v`, `segap`; the example rtl433_p4_4ch: its own repository, `v`, `rtl433`.

## 4. Network

- **Uplinks**, up to ten, in the order of `esp32.uplinks` (`uplink.c`, rules in `uplink_rules.c`, pings in `probe.c`). Each is asked through
  itself: its router and the first of two hosts, 2 s later the second one, 2 s later the round has failed. The one in use every 5 s,
  the others every 15 s, every 3 s while a verdict is open. Three failed rounds take it out of use (about 15 s, at most 17), two good
  ones bring it back, more after quick relapses. One raw socket of lwIP serves them all; our echo ids are 1 to 9999.
- **Choice**: *Use now* as long as it works; else internet before unchecked before link only, then the order. Away from a dead one at once,
  back to an earlier one after 60 s without a failed round, other changes 10 s apart. In the first 90 s, and for 10 s after the user
  changed something, nobody waits. When none has internet, the one in use stays.
- **A switch**: default route and DNS, then `UPLINK_CHANGED`. Connections of an uplink that lost its link end at once; those of one that
  stopped answering only when another one has internet, because it may come back in time.
- **Same addresses**: an uplink in use that has those of a subnet this device chose for 30 s makes that one move. With a network's own
  subnet the network steps aside, unless another uplink has internet and devices are on the network: then the new uplink is refused, and
  stays so while another one works.
- **Forwarding** (`hooks.c`, `fwd.c`, `conn.c`): one table of interfaces and one decision per packet in lwIP's task. `fwd.c` says who may go where and over which interface; `conn.c` remembers 2048 connections (137 KB of PSRAM) with the uplink each began on, and translates in place of lwIP's NAPT, whose functions are wrapped. No interface has the flag `napt`, also when MicroLink asks for it.
  - *The same addresses twice:* our own questions go to the router of the uplink in use, also when a board or a network behind a board has the same addresses: without it there are no names and no server. What stands behind a board and also elsewhere isn't routed (`not_behind`).
  - *A board that is the router* is a device of the internet for us, and we are one of its own LAN: it would let everybody into its page at its other addresses. Those (from its status) are closed for networks without `canReach` to it. Before its status is known, they are open.
  - *ICMP errors of a device* go on only when they are about a packet that came to its own network where it is; a board may speak for those behind it.
  - Order: input hook (nothing from outside aims into a LAN) → `ip_napt_recv` (an answer, or an error about one, gets the device's address) → forward hook (decision) → route hook (the interface decided on) → `ip_napt_forward` (size first, then our address).
  - A packet of our own goes by its destination first, then by our address, then out at the uplink in use: else the page's answers leave at the interface that has the address, not where the question came from.
  - Translated ports and echo ids are 20000-48999; our own sockets use 49152 and up, our own pings ids 1-9999. One port for all peers of a device's port.
  - An uplink fails: its TCP connections are reset towards the devices, UDP begins anew at the next one. It only loses its first place: they stay. TCP in the middle of a connection nobody knows (after a restart) is reset too.
  - A rule that is taken back ends what it allowed at once.
  - Lifetimes: TCP 30 min, 60 s without an answer or after its end, UDP 120 s, ping 10 s. A device has at most 512. When there is no room, what has used up most of its lifetime goes.
  - Blocked devices: at our own LANs by MAC, behind HaLow boards by address (`segap_net_blocked`).
  - Interfaces have numbers of our own there, because lwIP's change whenever one stops and starts.
- **Tests**: `test/run.sh lwip lwip_speed`: ESP-IDF's real lwIP, packets in, packets out.
- **Own LANs** (`hotspot.c`, `ports.c`, `lan.c`): the hotspot and each port that is a LAN have an interface, a DHCP server and DNS of their own.
  Before a port becomes a LAN it asks for a router on the cable (3 s, again at each link-up and every minute while there is one).
- **Ethernet** (`segap_eth`, [wiring, texts, chips](components/segap_eth/README.md)): the board's own PHY, or a module over SPI2. The module's pins are
  looked at before anything drives them, all known chips are asked for their ID by reading only, and the first bit rate that carries
  patterns without an error is taken. Its ID is read every 10 s; a silent one is looked for every 30 s. Frames go to the port `eth`; segap_eth makes
  no interface and knows nothing of WAN or LAN. Its drivers get SPI functions of ours, because one of ESP-IDF's can loop for ever
  when its module goes.
- **The main USB port** (`segap_usbport`, [jobs, rescue, flashing](components/segap_usbport/README.md)) has one job per start, because its
  controller has one role at a time. Every start begins with the console for 4 s. `boards`: a computer seen in that time keeps the port the console
  (HELD, and the change goes back). `network`: TinyUSB with CDC-NCM for the port `usbport` and a serial port that is the console. Another job is a
  planned restart, and the step RESTART of its change. The console's command `flash`, esptool's reset or 1200 baud make the next start a console.
- **DHCP**: ESP-IDF's server; `dhcp_fixed.c` gets each message first and puts the device into the server's list with its address: the fixed
  one, else the one of last time (64 devices, kept in NVS, written at most every 6 minutes), else a free one. It includes ESP-IDF's
  `dhcpserver.c`, so the private structure is always the right one; `test/run.sh dhcp` runs it with the real server.
- **Wi-Fi uplink**: after 2 minutes without internet the next saved network in range gets its chance, but not while devices on the
  hotspot have internet over another uplink.
- **lwIP's task never waits for the radio.** ESP-Hosted would block it until its queue has room; then nothing moves over USB,
  Ethernet or Tailscale either, and received frames pile up in internal memory (from 78 KB free to 4 under load).
  `hosted_fix.c` drops what finds no place: at most 40 frames wait, small ones (acknowledgements, ping, DNS) have places of
  their own, both directions get the same share. Received frames and ESP-Hosted's buffers lie in PSRAM.
- **All `esp_wifi_*` calls go through one task** (ESP-Hosted issue 242: answers can be swapped between callers), scans are
  non-blocking (issue 270).
- **No radio** (none fitted, or its firmware is dead): the board still starts, and is managed over the HaLow board.

## 5. HaLow boards on USB

- **The library** is our own copy of espressif/usb 1.7.0 (patches: `usb/private_include/usb_ext_private.h`), at full speed: it can't speak to
  full-speed boards behind a hub that runs at high speed. One task, one client, one data task (`sg_usb`) for both ports.
- **Channels:** the high-speed port has 16. A hub takes 2, a board 3, a console conversation 2 more while it lasts, an adapter 3: three
  boards, an adapter and one console fill it. So consoles are claimed for a conversation only, one at a time per port. The main port has
  8: one board, or a hub with two boards and no console any more (no login over the cable, no settings without a login).
- **Recovery**, in this order: the endpoint, the network function, a replug of the board's place, its root port only when nothing else works
  there and at most every 10 minutes. The library tries a device that didn't enumerate again after 1, 3, 10 and then every 60 s, or at once
  when channels become free. Never close a device with a control transfer under way (the stack asserts).
- **A hub that the library gave up** takes everything behind it along, so its port gets a new start at once, then after 5, 15, 60, 300 and
  600 s. A hub that only seems to be dead, since nothing is left on it, gets one without a word: the boards may have been pulled out.
- The board starts as 303a:1001 for up to 15 s: no error before 30 s. On that interface no line state is ever sent.
- **5 V can't be switched off on the FireBeetle**: recovery is by USB reset or the board's own console.
- Two directions. The board is the router (`usb.mode` `lan`, link `RC32_ROUTER`): the uplink `usb:<link>` when `internetSource` is set.
  This device is the router (`wan`, `PHONE_ROUTER`): the board has a fixed address, its 2.4 GHz and HaLow networks are segments behind it.
- **What a board gets** is computed from the plan (`board_plan.c`, plain C) as the part of the board's configuration that is ours, and
  compared with what the board has. Only what differs is sent, all in one request, for each write restarts the board (15 s). A link that
  carries nothing gets what 0.2 wrote. Compared is its export with passwords (HTTP) or, without a login, the console's `config` without
  them; then a note says whether these passwords were given to it.
- **Order:** access points, then boards that give internet, the uplink in use last; one at a time. None in safe mode, none by the start
  itself while the firmware is on trial.
- **When it counts:** over HTTP the board waits for our confirm (120 s, with internet 300 s) and else goes back by itself. Confirmed is an
  access point that answers at its new address, and an internet board that has internet again, if it had any before. What went back or was
  refused isn't sent again until the settings, the board's firmware change, or *Try again*; at most three times an hour the same. The
  configuration stays as it is. Over the console nothing goes back by itself: a board that doesn't return as our client is made the router.
- **How a board is found again:** it may be the other way round than we think. After 8 to 12 s of silence the other way is tried, after
  20 s its console is asked.
- **What was ours** stands per serial number in NVS (`segap_usb`): a radio that we switched on is switched off once when its job ends. A HaLow
  access point whose network leaves it gets HaLowRouter's own addresses and NAT back.
- **No network for its Wi-Fi** means off, on an access point and on a board that isn't used: HaLowRouter's own hotspot has a published
  password. A board that gives internet keeps its Wi-Fi as it was set up.
- **Nobody waits for one that can't:** a board in flashing or safe mode is *refused* until it is plugged in anew, one where somebody else's
  change waits for its confirm comes later. *Can't* is looked at again after a minute (over the console after 10). Of several internet
  boards with the same HaLow name and password only one tries a wrong one: the change has 15 minutes for all of them.
- **A fifth board** waits: a board that left keeps its place for a minute, for it may be restarting.
- **HaLow channels** (`halow_plan.c`): the widest at which every access point has one of its own, one free beside it where possible, not
  that of the access points above. Chosen for all at once, kept in NVS. If the channel above was still unknown and turns out to
  collide, they are chosen once more.
- **Loops:** own access points are refused in `bases`; with the same HaLow name above and below the board is pinned to the access point
  it is connected to; an own board above an internet board (`/api/clients`) takes that uplink out.
- **Logins:** a refused one is never sent again (the board locks out after 5). An unknown board: the server first, if it answers such
  questions, `admin`/`admin` after its no or 20 s. An access point still on the factory login gets a random one in the same request.
- **Tasks:** `sg_board` decides and never waits; each board has its own task for everything that takes time, so a silent board delays
  nobody. A board that stays silent: its link started over twice, replugged, restarted over its console.
- **Tests:** `test/run.sh board_plan usb_boards console`. With `HLR=<HaLowRouter's repository>` `board_plan` also gives every change to
  the firmware's own parser and validator.
- Several console commands that belong together (`usb.pair`) hold the board (`segap_usb_hold`): nothing else changes it meanwhile,
  and a new password is tried only after the board has restarted with it.

## 6. Tailscale

- Two-phase start: enrollment runs over the plain uplink and brings the login key; only then Tailscale starts.
- The key is used once, kept in RAM only and wiped once connected. The node's own keys stay in NVS.
- 64 peers, the server as priority peer, rules enforced, control connection over TLS, library's OTA confirmation off (it
  writes flash from a task whose stack is in PSRAM), TOS 0 on boards with a C6.
- `rebind` waits longer than the library's own 500 ms poll (patch).
- Shared networks and boards are routes of the node (`segap_ts`, rules and limits in `microlink/README.segap.md`): the server's address
  block when there is one, else one by one, at most 8. Other routes are a restart of the library, at most once a minute, as the step
  TAILNET of the change. A route goes only with a new plan, not when a board is away. Without `CONFIG_ML_SUBNET_ROUTER` the config refuses to share.
  Not offered, and refused in the config: exit nodes, routes of other nodes, per-network nodes.

## 7. Management server

- Enrollment with a **router code**: `POST https://<server>:8443/api/v1/agent/enroll` with `needsTailnet`, or
  `/agent/v1/enroll` when the board is on the tailnet already. Typed on the setup page or on the console.
- WebSocket to the server's name; a resolve hook gives it the stored 100.x address, so the certificate check and the Host
  header are right. SNTP first.
- Capabilities: `openwrt`, `esp32`, `config`, `hotspot`, `watch`, `logs`, `diag.ping`, `uplinks`, `usb-boards`, `rc32`,
  `radio.auto24`, `node.http`, `node.sign`, `node.tunnel`, `node.confirm`, `usb.pair`, `addressing`, `mqtt`; `node.blob` with at least 12 MB of
  PSRAM; `segapd.upgrade` in a firmware with a release source (`apps/segap`, a project that names one); the project's own (`segap_announce`: rtl433_p4_4ch's
  `rtl433`, whose settings `esp32.rtl433` the server then shows); `diag.coredump`, `segapd.trial`; while
  "Remote access for tests" is on `diag.console`, and with `node.blob` `segapd.install`. A capability is announced only when
  its requests work. From 0.3 also `net.carriers`, `uplink.use`, `rc32.login.ask`, `usb.apply`, `gps`; `radio.5g`, `radio.multinet`, `storage`
  and `ts.routes` by what the device has. When that changes (the radio names its chip only after the start) the agent signs in again.
- The connection's task never waits for a request: changes run in one worker, one at a time, calls to boards and the internet in two
  others, uploads of images in a fourth. `sg_card` alone waits for the SD card. `sg_arms` delivers the confirms the server has left here when the server goes silent.
- Reports from the time without the server are kept in memory (one per 5 minutes, 24 hours) and sent as `tel.batch`. With an SD card
  (`esp32.storage.reports`) each is also written to `reports/<window>-<first 8 letters of the device's id>.json`. After the next welcome
  the ones in memory go first, then those on the card in messages of at most 128 KB; a file is removed when its message was sent, after 14
  days, or when the enrollment ends. Firmware images that an upload used are kept in `images/<sha256>.bin`, at most 8; today's server sends
  each image again all the same.
- **Positions:** live ones leave the device only when `gps.share` is on and the server wants them (`welcome.telemetry.location`); the
  boards' raw status and client lists are stripped or rounded to `gps.precisionM` in the same way. The set position is always told. Not
  covered: what a unit itself answers to the server's own calls (`node.http`) is signed and passed on unchanged.
- **Logins of boards:** the server is asked (`rc32.login.wanted`) once per plug-in and connection, and again on request; only a server that
  says `login.ask` in its welcome.
- **While somebody tries out settings on the page**, the server's `config.put` gets `busy` with the seconds left. At the end of that trial it
  gets `config.changed` in any case, also with the old revision, so that it sends again what was refused.
- A `config.put` with the content the board already has changes nothing and answers with the same revision.

## 8. Config and secrets

- One JSON document (the server's router format plus `esp32`: Wi-Fi uplink and order of the uplinks), stored in LittleFS as
  two copies with a CRC, written only when it changes. Revision: SHA-256 of the stored bytes.
- Secrets (server token, Wi-Fi passwords, the board's login, the MQTT broker's password) are never logged and are masked on the setup page. The broker's
  password lies beside the document like the Wi-Fi passwords; the server gets the mask.
- **Commit-confirm:** a change from the server that takes the board offline is undone after 120 s without the server.

## 9. Setup

- A new board opens a hotspot `SegAP-<4 hex>` with a random password, printed on its USB console, and the setup page on
  `http://192.168.4.1`: Wi-Fi network, enrollment code, own password.
- The console takes the same steps: `wifi <name> <password>`, `enroll <link or code>`, `status`, `reset`.

**The setup page** is one document from flash (68 KB compressed), without a library: `segap_web/page/`, joined by `pack.py`; how to work on it:
`segap_web/dev/README.md`. What can be set where, here and on the server: `segap_web/SETTINGS.md`. Its API: `segap_web/API.md`.

- **The page has no rules.** It sends the whole document with the revision it was made from; what the device refuses is shown in the device's
  words. So the rules exist twice (C here, TypeScript on the server), not three times. A form writes only what the user changed.
- **Every change goes on trial** (section 13). After 300 s without *Keep* it goes back: a page that doesn't know the trial can't change anything for good.
- **"What is this board for?"** makes one change of the link, the networks' `on`, the channel and the uplinks (`setJob` in `doc.js`), because each
  saving restarts the board.
- **What takes long** runs in the one task `sg_web`, one thing after the other: at most four wait, a download from the card holds up the rest. HaLow
  searches are answered 202 until the result is there.
- **The network map** (`map.js`): the device only collects (`GET map`, in pieces, the boards' lists as the text they came in); what belongs together
  is worked out in the browser. Pings run only while somebody looks.
- **A network's password** is shown only after the page's password, and only to callers on a network of ours or over Tailscale.

## 10. Updates

- Two slots of 4 MB. A new image runs on trial; a restart meanwhile brings the old one back. On an enrolled board only the server ends the
  trial (60 s connected), whoever installed the image: the internet alone doesn't prove that the board can still be managed. Elsewhere 60 s
  online count. After 15 minutes without that it goes back, so a server that is away for 15 minutes undoes a good update too.
- The server can hold a trial (`segapd.install` with `holdMin`): then only `segapd.confirm` ends it.
- In any case a timer ends a trial by a restart 2 minutes after the later of 20 minutes and `holdMin`, when the task that should judge it hangs.
- Releases on GitHub: tag `<release_tag><version>` of `release_repo` with `SHA256SUMS` and `<release_asset>_<version>_<board>-rev1.bin` (chips before
  v3.0) or `-rev3.bin`: `esp32-v` and `segap_` for `apps/segap`, a project's own (`segap_config_t`; `tools/release.sh <app or project folder>`).
  `<board>` is the profile's id: the profile and the radio's pins are compiled in. From 0.2.1 on the image says so itself: 48 bytes at offset
  288, behind the application description, `SEGAP-BOARD:<id>-rev<n>` filled up with 0. A board refuses one for another board before it erases
  anything; images without these bytes are older and pass.
- **Who installs** (`esp32.update`): by hand the setup page (*Install from a file*, *Check GitHub*, *Install*), the console (`update check|install
  [version]|status`) and the server (`segapd.upgrade`); by itself with `auto` `github` the device, `server` the server (its hourly job; the device only
  tells the setting). The device's own: the task `sg_release` (12 KB PSRAM, only with a release source) looks 10 minutes after the start or the change,
  then every `checkH` hours, each ±10 %, only online, not on trial and not in safe mode; it installs the newest release newer than the running one
  (pre-releases with `pre`) when the local time is inside `window` (the position's longitude gives the time zone, 15° an hour; without a position UTC),
  else that one waits for the window. A version that went back on this device (`segap_update_status().rolled_back`) goes into NVS (`upd.refused`, the
  last four) and is never installed by itself again. The last install that was started (`upd.last`: time, by itself or not, from, to) says after the
  restart how it ended. The rules: `segap_agent/src/upd_rules.c`, tested on a PC.
- The radio's firmware lies in the partition `radiofw`, and is written only when the versions differ and
  the running one answers, and only when the stored image is for the radio's own chip. The radio names its chip when it starts; ESP-Hosted
  would stop the board if it isn't the one it was built for, so `segap_radio` enters a C5, C61 or ESP32 as that one (wrap of
  `process_priv_communication`). A chip that can't be a radio on SDIO is a dead radio with a text, no restart.

## 11. When something goes wrong

Nobody may be at the board. Three things keep it reachable; the rules are plain C (`guard_rules.c`) and tested on a PC.

**The boot guard** (`bootguard.c`) keeps a record in RTC memory, which a crash, a watchdog and a restart leave alone, with a copy in NVS
(written at each start, after 10 minutes, every hour while there is something to count, and when what it says changes). A board that
crashes before it can read the copy counts that as well, and adds it to the copy later.

| | |
|---|---|
| A bad start | panic, watchdog or supervisor within 10 minutes of the start. Six restarts of that kind within 24 hours of running count as three, however long each run was |
| 3 in a row | **safe mode 1**. A firmware confirmed less than 24 hours ago goes back to the one before it instead |
| 3 more | the other firmware, if it can run; else **safe mode 2** |
| 3 with the same optional driver (its task crashed, or it started less than a minute ago and no other part's task is to blame) | only that driver stays off. Never the one that last carried the connection to the server: that is an ordinary bad start. With one left out already the next bad one leads to safe mode. Ethernet and the main USB port are tried again 6 hours after their last crash when nobody has been reached since the start: they may be the only way at another place |
| Counted from anew | after 10 minutes with the server (30 minutes online when not enrolled), or after 6 hours of running without another bad start, over several runs: a device in a car may never see its server |
| What doesn't count | planned restarts, also when only a watchdog could end one; restarts because the server or every uplink is away; the power; and what another firmware did: a bad image on its trial leaves no trace in the old one's record |

Safe mode 1 runs the Wi-Fi uplink, the hotspot, Tailscale, the agent, the setup page, and the part that last carried the connection to the
server for a minute (the record also says whether that way hung on the main USB port: then that port goes to the boards); HaLow boards get no
other settings. Each start function asks `segap_safe_allows()` for its own part. It ends by `safe off` (console, setup page), by another
firmware, and once by itself after 6 hours of running, as soon as no update and no change is on trial.

**The way to the server may be what crashes** (a HaLow board on USB or an Ethernet module that brings the internet). When the crashed task
belongs to it, or when bad starts go on in safe mode, the next start leaves it out: then there is only Wi-Fi. If that one crashes too, it was
something else, and the way is back; so every second start can be reached. Without the way and with nobody reached for 30 minutes it is tried again.

**Safe mode 2** also leaves out the hotspot and runs with the configuration before the last change. The last one stays the stored one: the
server, the setup page and the console show and change that (`segap_cfg_stored()`), what they change is stored without a trial, and it counts
after safe mode. So the server finds the revision it knows and doesn't send its own again, the older configuration stays as long as it is
needed, and nobody's last change gets lost. After a trial that was undone there is no older one.

**The supervisor** (`supervisor.c`) is a timer that only looks, notes down and restarts.
- The start must be over after 120 s (120 more when the storage is formatted). The record names the part that hung.
- `segap`, `sg_net`, `sg_check`, `sg_usb`, `sg_board`, `sg_ts`, `sg_agent` and lwIP's task say `segap_alive()`; one that is silent for 180 s
  restarts the board. Longer work says `segap_busy()` first: the radio's check and update, Tailscale's stop, a new connection.
  lwIP's task counts as silent only while a call waits for it.
- Behind it the chip's RTC watchdog, 300 s during the start and 60 s afterwards, for the case that the timer itself doesn't run. Only the timer
  feeds it, and without the timer it isn't switched on.
- `segap_restart_now()` runs no handler: `esp_restart()` would first ask the radio, which may be what is dead. A planned restart does run them,
  after saving the log (3 s at most), and gets 20 s before the supervisor ends it.
- Every start and every restart give the main USB port to the console and reset both USB controllers (`main_port.c`).

**When the way is gone** (`guard_look()`, never during an update or a trial): internet but no server for 4 minutes → Tailscale starts again, and once more after 30;
2 hours → one restart, then at most one a day and only with nobody on a network, HaLow boards' included; with somebody there again only after a
day in which the server was there for 10 minutes. No internet at all for 30 minutes → a restart only when
there was some since the start, or the device has reached its server before, and the fault is on our side (the radio is dead, the USB port hangs), at most every 6 hours. A hotspot
without internet in a car or a field is never restarted.

**What is left afterwards:** the core dump in its partition (16 tasks), what the panic handler noted in RTC memory (task, PC, RA, text: for
when no dump could be written), the last 8 KB of the log after a crash or the last 64 KB after a planned restart (`log prev`), and the
Wi-Fi network over which the server was last reached for 10 minutes: an enrolled board whose configuration is lost joins it.

**From a distance:** `diag.console`, `diag.coredump`, `segapd.install`, `segapd.confirm`, `segapd.back`. The console lets only commands
through that don't give out or take passwords (`console_rules.c`); those that interrupt the device need `dangerous`. A command waits at most
2 s for another one, and that is part of its time: none runs when nobody waits for its answer any more. The switch "Remote
access for tests" turns the console, the dump's content and the install off. It is stored at the first start: **0.2.1 stores "on", so that
a later version, which takes "off" when nothing is stored, doesn't lose these tools in the middle of its own trial**. After a factory reset
it is off, as in those.

**A factory reset** is marked in NVS and done at the next start, so a power cut only repeats it. What can't be removed is tried once more, not
for ever. `segap_on_reset()` takes NVS namespaces of up to 15 characters, and files under `/sg`.

## 12. Order of work

1. `hwtest` on the FireBeetle: radio, Wi-Fi, HaLow board, memory.
2. Radio firmware update, USB driver, uplinks.
3. Tailscale, config, hotspot, setup page.
4. Agent stage 1, enrollment on the real server.
5. Agent stage 2, updates, the direction `wan`, other boards, use from Arduino/PlatformIO.

1 to 4 ran on the board, and most of 5 (README, "What is untested").

## 13. When a change counts

The rule of the config store, for everybody (`segap/config.h`: trials and steps).

Order at a new configuration: the store writes, makes the plan (`segap/plan.h`), puts it in force, opens the steps, and then
emits `CONFIG`. `wifi.c` takes the plan once and calls `net_ap_plan`, `net_ports_plan`, `net_uplink_plan`, `net_fwd_plan` in this
order; it closes the step NET when these and the default route have followed.

0. *What is on trial*: every flag but `OTHER`, MQTT's included (`SEGAP_CFG_MQTT`: a broker that takes the uplink's time or crashes is undone like a
   driver). `esp32.update` is `OTHER`: who installs releases changes nothing on the air.
1. *The server's change* is on trial for 120 s. The agent confirms it when it heard from the server with the change in force and an
   uplink works. *The page's change* is on trial for 300 s, and the user keeps it. *The console* has no trial: it is the last word at the
   device itself.
2. **The time runs only while no step is open**, and nothing can confirm before. NET: as above. TAILNET: the routes are
   unchanged, or the node is up again, at most 60 s. BOARDS: every attached board that had to change has been written and is *confirmed*,
   *refused* or *back on its old settings*; boards that aren't plugged in are not waited for. RESTART: the main USB port runs its new job
   after the planned restart.
3. Hard end 15 minutes after the change: back. That is room for three access points (15 s and the check each) and one board that
   gives internet (300 s).
4. A board that failed doesn't take the whole change back: it has its old settings again, the document says what was wanted, and page
   and server show the board's text with *Try again*. So a wrong HaLow password from the server ends with the old link up, the server
   reached, the change kept and one board marked.
5. **One trial at a time.** During the page's trial the server's `config.put` is answered `busy`, and the agent sends `config.changed`
   only when the trial has ended. During the server's trial the page gets "The management server is changing the settings: try again in
   {n} s", with *Revert now*.
6. A restart that nobody planned during a trial: back. The one planned for `usbPort.use` is marked by bit 1 of the stored trial field
   (0.2.1 reads bit 0 only, and so goes back). While a new firmware is on trial the port gets no new job: that restart would end the
   trial with the old firmware. Page, console and server are told to keep the firmware first (`busy`).

## 14. Start order and safe mode

1. Main port to the console, USB controllers reset, boot guard, deadline timer. 2. Log, flash, storage, configuration, events, network
stack. 3. `segap_net_start`. 4. `segap_usbport_start` (returns at once, its task waits 4 s). 5. `segap_usb_start`. 6.
`segap_eth_start`. 7. `segap_ts_start`, `segap_agent_start` (with `sg_release`), `segap_web_start`, the console. 8. `segap_mqtt_start` (its task only with
`esp32.mqtt.enabled`). 9. `segap_gps_start`. 10. `segap_store_start`.

**Safe mode 1:** Wi-Fi uplink, hotspot, tailnet, agent, page, and that part which last carried the connection to the server: the main
port and USB for a board there, one board on the hub, Ethernet, or an adapter. **Safe mode 2:** also without the hotspot, and with the
configuration before the last change (in RAM only). No part knows this rule; each asks `segap_safe_allows()` for its own name:

| Part | In safe mode |
|---|---|
| uplinks | one whose name isn't allowed is *refused*, "Safe mode" |
| hotspot, ports | 2: no hotspot. Ports: only the allowed one |
| `segap_usb` | `"usb"` false: nothing starts. Else only the allowed board gets its network; no settings are written to any board |
| `segap_usbport` | `"usbport"` false: the port stays the console |
| `segap_eth`, `segap_gps`, `segap_store` | not started unless allowed |
| `segap_ts` | starts, without routes |
| `segap_mqtt` | not started; `status.mqtt.error` says why |
| `segap_agent`, `segap_web` | as always; `safeMode` in telemetry and status |
| config store | 2: `segap_cfg_previous()`; a change by server, page or console is stored and counts after safe mode. Whoever reads the document asks for `segap_cfg_get()` (what runs) or `segap_cfg_stored()` (what is shown and changed) |

The tasks with their stacks and priorities stand in `segap_int.h`. Each one that has to come round is watched (`segap_watch_add`,
`segap_alive`); longer work begins with `segap_busy`.

## 15. Location

`segap_gps` ([receiver, filter, trying it without one](components/segap_gps/GPS.md)). One position counts: the typed one when it is preferred; else the
own receiver's; else the best of the HaLow boards', kept for 30 s before another board's; else the typed one; else none.

- The task runs always, also without a receiver: it reads the boards' positions, tells a change (`LOCATION`) and writes the track. Only
  `esp32.gps.mode` starts the receiver.
- Pin and bit rate are found by counting edges on the free pins meant for it. No pin is driven meanwhile.
- A device that stands still doesn't wander on the map, and a jump counts only when three fixes agree. A fix that is awaited is a hint, no error.
- To the boards (`segap_usb`): the exact position every 30 s or after 20 m, from HaLowRouter 1.11 on, never to the board it came from.
  To others: `segap_location_public()`, which leaves live positions out or makes them coarse. Nothing else may tell one.

## 16. SD card

`segap_store` ([folders, limits, states](components/segap_store/CARD.md)). Nothing depends on the card: callers leave a job and wait a limited time, and
the task isn't watched by the supervisor.

- FatFs over SPI3, not over the SDMMC controller: the radio hangs on that one, and a hung card would hold it up.
- A file is replaced so that a cut of the power leaves the old or the new one.
- Passwords are never written: copies of the configuration are masked. The full crash dump stays in the flash.

## 17. What is off, and what it costs

A new device, and one that comes from 0.2, has one task more than 0.2 that isn't asked for (`sg_gps`, in PSRAM); the other drivers below
start nothing until the configuration names them. Then each of them goes on trial like every change, and the boot guard leaves out the one that crashes.

| Driver | Switched on by | Internal memory, KB (estimated, not measured) |
|---|---|---|
| Ethernet module | `esp32.eth.module` | 6 |
| the board's own PHY | `eth` in `esp32.uplinks` or a network's `on`; without `esp32.uplinks` it is there, as in 0.2 | 20 |
| USB Ethernet adapter | `usbeth` in the same places | 2 |
| main port as a network adapter | `esp32.usbPort.use` | 5 |
| GPS receiver | `esp32.gps.mode` | 3 |
| SD card | `esp32.storage.enabled` | 8 |
| routes for the tailnet | `shareSubnet`, `shareBoard` | - |
| MQTT (task `sg_mqtt` and esp-mqtt's `mqtt_task`, both stacks in PSRAM) | `esp32.mqtt.enabled` | 2 |

Below 40 KB of free memory for DMA Ethernet, the receiver, the main port's adapter and the SD card don't start, and say so.
