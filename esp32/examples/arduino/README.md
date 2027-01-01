# An Arduino sketch with SegAP

Checked for pioarduino 55.03.311: Arduino core 3.3.11, whose ready-made libraries are ESP-IDF 5.5.5 with esp_hosted 2.12.11.

## Build

- **PlatformIO:** `pio run -e firebeetle2-p4`. Not run yet, see the end.
- **ESP-IDF:** set the environment variable `ARDUINO_CORE` to the folder of the Arduino core, then `idf.py build`.

`framework = arduino, espidf` builds ESP-IDF, SegAP and the Arduino core together. All settings, components and linker options are the
same as in `examples/sensor`; Arduino libraries from `lib_deps` work as usual. The first build takes a while: about 2000 files.

## What a sketch must leave to SegAP

- **Wi-Fi, hotspot, Ethernet, mDNS, time:** no `WiFi.begin()`, `WiFi.softAP()`, `ETH.begin()`, `MDNS.begin()`, `configTime()`.
  `HTTPClient`, `NetworkClient`, `NetworkClientSecure` and `NetworkUdp` are fine. Ask `segap_wait_online(0)` instead of `WiFi.status()`.
- **Updates:** no `ArduinoOTA` or `Update`: use the setup page. The Arduino core calls a new firmware good at its first start; SegAP
  prevents that (`verifyRollbackLater()` in `segap.c`), so don't define this function yourself.
- **Start:** `main.cpp` has its own `app_main()`. SegAP starts first, then the sketch in a task whose stack lies in memory from which
  flash may be written. Keep `CONFIG_AUTOSTART_ARDUINO=n`.
- **Serial port:** SegAP's console uses it. For your own commands there set `SEGAP_FLAG_NO_CONSOLE`; `printf()` works either way.
- **`analogRead()`:** the ADC feeds the random numbers behind all keys. Call `bootloader_random_disable()` before and
  `bootloader_random_enable()` after it (`bootloader_random.h`).
- **Files:** `LittleFS.begin()` on another partition than `storage`.
- **USB host port:** SegAP's.

## Why not `framework = arduino` alone

Then the libraries are ready-made and their settings fixed. All of SegAP's sources but one (`segap_net/src/hosted_fix.c`, which needs
esp_hosted's private headers) could be compiled and linked against them, with: the `CONFIG_ML_*` and `CONFIG_SEGAP_*` values in a header
included by force, espressif/usb 1.7.0 compiled along (the built-in one lacks `usb_host_endpoint_reset_data_toggle`), the setup page
packed by a script, and three `--wrap` options. But it would not work well, and partly not safely:

| Fixed in the ready-made libraries | What follows |
|---|---|
| lwIP without SegAP's hooks (`segap_lwip_hooks.h`) | **devices on the hotspot reach the tailnet even when that is switched off**, "internet off" has no effect, blocked devices get in, no device names |
| lwIP's task with 4 KB of stack instead of 6 | forwarding and WireGuard run on it: it may overflow |
| esp_hosted 2.12.11, and SegAP's repairs for it missing | one failed allocation stops Wi-Fi for good (issue 243), a crash when the radio answers late (288), a stuck radio stops USB and Tailscale too |
| 128-byte cache lines | with esp_hosted before 2.13.0 "Failed to send data: 258" when its buffers lie in PSRAM (219, 252) |
| 16 sockets instead of 32 | SegAP needs about 25: connections fail |
| TLS buffers in internal memory | some 40 KB for each connection, of 88 KB that are free |
| certificates checked without their dates | an expired one is accepted |
| UDP sessions through the hotspot end after 2 s instead of 120 s | calls, games and VPNs of its devices break |
| no reassembly of fragments, DNS servers don't follow the uplink, 8 leases, 1 KB of request headers | large Tailscale packets get lost, names fail after a failover, ... |

NAPT, forwarding, LittleFS, app rollback and the hook for host names are there and would work.

pioarduino can also rebuild the ready-made libraries (`custom_sdkconfig`, `custom_component_add`). That mends the settings and versions,
but not lwIP's hooks and the UDP time, which are compiler definitions; and it changes the libraries of all projects on the PC.

## What was checked

- Built with `idf.py` and the Arduino core 3.3.11 of the PlatformIO package: it compiles and links, with esp_hosted 2.13.1 and all of SegAP's settings.
- **Not** built with PlatformIO, and never run on a board.
