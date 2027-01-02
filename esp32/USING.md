# Build your own project on SegAP

SegAP is a framework: a firmware of your own adds its components to SegAP's, and gets uplinks with failover, the hotspot, HaLow boards on USB,
Ethernet, Tailscale, GPS, the SD card, the setup page, MQTT and Home Assistant, firmware updates and the management server without writing any
of it. The example is [rtl433_p4_4ch](https://github.com/oshri-almog/rtl433_p4_4ch): four CC1101 receivers with rtl_433's decoders, their
sensors in Home Assistant, a page of its own and releases of its own. Everything below is taken from its folder `segap/`.

SegAP is under the MIT licence ([LICENSE](../LICENSE)): a project may have any licence that allows MIT code in it. The example contains
rtl_433 (GPL), so its firmware as a whole is GPL.

## The folder

```
segap/                      the project (ESP-IDF), in its own repository
  CMakeLists.txt            names SegAP, the settings files, the components, its version
  sdkconfig.defaults        the board and whatever else the project sets
  main/main.c               segap_config_t, the project's start, segap_start()
  main/idf_component.yml    what the components of the registry need (as in SegAP's apps/segap/main)
  components/segap_rtl433/  the project's own component: radios, decoders, its page, its MQTT
  test/                     its host tests, for SegAP's test/run.sh
  framework/                SegAP as a git submodule
```

```
git submodule add https://github.com/oshri-almog/SegAP segap/framework
git submodule update --init          # after a clone
```

While SegAP and the project are changed together, `SEGAP_DIR` points at another working copy of SegAP's `esp32` folder instead of the
submodule: `$env:SEGAP_DIR = 'C:\work\SegAP\esp32'` (PowerShell) or `export SEGAP_DIR=...`. Nothing else changes.

## CMakeLists.txt

```cmake
cmake_minimum_required(VERSION 3.16)
set(PROJECT_VER "2.0.0-1")                  # "1.2.3-4": three numbers, a dash, a number; the server and the updates compare it
if(DEFINED ENV{SEGAP_DIR})
    file(TO_CMAKE_PATH "$ENV{SEGAP_DIR}" SEGAP)   # C:\... becomes C:/...: a backslash would be lost in sdkconfig
else()
    set(SEGAP "${CMAKE_CURRENT_LIST_DIR}/framework/esp32")
endif()
include("${SEGAP}/segap.cmake")
segap_project(CONSOLE_UART0 DEFAULTS "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults" COMPONENTS "${CMAKE_CURRENT_LIST_DIR}/components")
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(rtl433)                             # an update is accepted only from an image with the same name
```

`segap.cmake` ([the file](segap.cmake)) checks that `SEGAP` is SegAP's `esp32` folder; `segap_project()` sets what ESP-IDF needs before
`project.cmake`:

- **`SDKCONFIG_DEFAULTS`**, in this order, later ones win: `sdkconfig.p4` (every SegAP firmware on the ESP32-P4: PSRAM, TLS, lwIP, the core
  dump, ...), `sdkconfig.radio-c6` (the ESP32-C6 as the radio, ESP-Hosted), with `CONSOLE_UART0` `sdkconfig.console-uart0` (boards whose console
  is UART0, the Waveshare boards), SegAP's partition table by its full path (`build/sdkconfig.segap`: `sdkconfig.p4` names it relative to SegAP's
  own apps), then the project's `DEFAULTS`. A change in one of them counts only after the generated `sdkconfig` is deleted. The partitions `nvs`,
  `otadata`, `ota_0`, `ota_1` and `storage` are needed, `radiofw` for the radio's update; a table of its own goes into the project's defaults.
- **`EXTRA_COMPONENT_DIRS`**: SegAP's components, then `COMPONENTS` (the project's). **`COMPONENTS main`** unless it is set already: only what
  `main` needs is built, the components bring their own.
- The project's **`sdkconfig.defaults`** names at least the board: `CONFIG_SEGAP_BOARD="waveshare-p4-wifi6"` (`components/segap/src/boards.c`).
- **`main/idf_component.yml`**: the versions of the registry's components that SegAP is tested with (`espressif/esp_hosted`, `esp_wifi_remote`,
  `mdns`, `joltwallet/littlefs`); copy them from `apps/segap/main/idf_component.yml`.

## main.c

```c
#include "esp_app_desc.h"
#include "segap.h"
#include "segap_rtl433.h"

void app_main(void) {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "rtl433-p4";                            // its name on the network, the page and the server
    c.version = esp_app_get_description()->version;     // PROJECT_VER
    c.release_repo = "oshri-almog/rtl433_p4_4ch";       // its own releases on GitHub
    c.release_tag = "v";                                // tags v<version>
    c.release_asset = "rtl433";                         // files rtl433_<version>_<board>-rev<n>.bin and SHA256SUMS
    segap_set_telemetry(segap_rtl433_telemetry, NULL);  // its values in the server's telemetry
    ESP_ERROR_CHECK(segap_rtl433_start());              // the project's own start: before segap_start()
    ESP_ERROR_CHECK(segap_start(&c));                   // returns at once
}
```

`release_repo`, `release_tag` and `release_asset` of `segap_config_t` are the release source: the setup page, the console and the management
server install this project's releases from there, not SegAP's. Without them only images are installed (a file on the setup page, or the
server's upload). Whoever installs it, a new firmware is tried out and goes back by itself when it doesn't prove itself (DESIGN.md 10).

## The project's component

What SegAP offers a project (`segap.h` and `segap/*.h`; the rules of threads and memory: `segap_int.h`):

| Call | For | In the example |
|---|---|---|
| `segap_announce("rtl433")` | a capability of its own for the server, before `segap_start()` | the server then shows `esp32.rtl433` |
| `segap_mqtt_app(&app)` (`segap/mqtt.h`) | its subtree `<base>/<device>/<name>/`, its values in the device's MQTT state, their Home Assistant sensors, a discovery callback, a tick; at most 4 | `rtl433`: events, sensors, remotes ([MQTT.md](components/segap_mqtt/MQTT.md)) |
| `segap_mqtt_publish()`, `segap_mqtt_subscribe()` | messages that never wait; commands below `<base>/<device>/` (only with `esp32.mqtt.commands`) | |
| `segap_web_register(&uri, true)`, `segap_web_link(title, uri)` (`segap/web.h`) | its own pages and calls, with the setup page's login, and their entry in the page's menu | `/rtl433`, "Radio signals" |
| `segap_pack_page(html, c_file, name)` (CMake) | packs its page like the setup page: one compressed document with its Content-Security-Policy | `page/live.html` |
| `segap_register_op("app.x", fn, arg)` | requests of its own from the management server | `app.rtl433.status`, `app.rtl433.signals` |
| `segap_set_telemetry(fn, arg)` | its values in the server's telemetry | counters, radios |
| `segap_on_event()`, `segap_plan_get()`, `segap_location()`, `segap_store_line()`, `segap_pin_claim()`, `segap_safe_allows()`, `segap_flash_run()` | events, the configuration, the position, the SD card, pins, safe mode, flash | all of them |

The component's `CMakeLists.txt` packs its page with the framework's packer (`components/segap_web/project_include.cmake`; a path like
`../../components/...` would assume SegAP's tree):

```cmake
set(page "${CMAKE_CURRENT_BINARY_DIR}/live_data.c")
if(NOT CMAKE_BUILD_EARLY_EXPANSION)                 # ESP-IDF reads this file once before the packer is there
    segap_pack_page("${CMAKE_CURRENT_LIST_DIR}/page/live.html" "${page}" live)     # live_gz, live_gz_size, live_csp
endif()
idf_component_register(SRCS ${sources} "${page}" INCLUDE_DIRS "include" REQUIRES segap PRIV_REQUIRES segap_mqtt json esp_http_server)
```

`SEGAP_PACK_PY` is the packer itself, for a call of one's own; `idf_component_get_property(web segap_web COMPONENT_DIR)` finds the same folder.

**Settings of its own** go into the configuration as `esp32.<name>`: a key SegAP doesn't know is kept as it is, by the device, the page and the
server, and the project reads it with `segap_cfg_get()` after each `SEGAP_EVENT_CONFIG`. SegAP checks nothing there, and such a change goes
on no trial (see the limits below).

**The radios' tasks, or any task of the project**, must never wait for the network: hand things over to SegAP's calls, which copy and return.
A task that has to come round says so (`segap_watch_add`, `segap_alive`), one whose stack is in PSRAM touches flash only through `segap_flash_run()`.

## Build, flash, release, test

From SegAP's `esp32` folder (or with its full path), the project's folder instead of an app's name: a folder that exists, or any argument with
`/` or `\` in it, is a project of your own; another name is `apps/<name>` as before.

```
powershell -ExecutionPolicy Bypass -File idf.ps1 C:\work\rtl433_p4_4ch\segap build      # ESP-IDF 5.5.5; the first time 10-15 minutes
powershell -ExecutionPolicy Bypass -File nin.ps1 C:\work\rtl433_p4_4ch\segap 6          # after changes of sources only; at most 6 jobs
./flash.sh /c/work/rtl433_p4_4ch/segap COM7 0e:5e:a1:00:00:01                             # Git Bash: only to the board with that MAC
bash tools/release.sh /c/work/rtl433_p4_4ch/segap waveshare-p4-wifi6-rev1 dist           # rtl433_2.0.0-1_waveshare-p4-wifi6-rev1.bin, SHA256SUMS, elf/
EXTRA_SUITES=/mnt/c/work/rtl433_p4_4ch/segap/test bash test/run.sh rtl433 rtl433_mqtt     # in WSL: the project's host tests
```

- `release.sh` reads `project()` and `PROJECT_VER` from the project's `CMakeLists.txt`, and `release_asset`/`release_tag` from its `main/main.c`;
  the output folder counts from where it was called. It publishes nothing: that is `gh release create v2.0.0-1 dist/*.bin dist/SHA256SUMS`
  in the project's repository. Keep the `.elf` files, don't publish them.
- `test/run.sh` also sources `$EXTRA_SUITES/*.sh`. A suite is a function `t_<name>`; `$PROJECT` is the project's root (`EXTRA_ROOT`, else the
  folder above the suites), `$C` SegAP's components, `$OUT` a folder of its own, and `plain <test> <options> <files>` compiles the copied files
  with `test_<test>.c` of `$EXTRA_SUITES`. The project's `managed_components` count for LittleFS like an app's. The example's suite for the
  decoders copies `$PROJECT/components/segap_rtl433/lib/...` and `$PROJECT/test/fake_rtl433`.

## Known limits

- **`esp32.rtl433` is in SegAP's core**: its rules (`config_rules.c`), the plan (`segap_plan_t.rtl433`), the flag `SEGAP_CFG_MQTT`, the page's card
  *Radio signals* (shown when `status.caps` has `rtl433`) and the server's schema know it. A project's own settings (`esp32.<name>`) have no rules
  and no trial; a way for a project to add rules to the configuration doesn't exist yet.
- Also for the example in the core: the boot guard's names of its tasks (`rtl433`, `rtl_433_Receive`, `rtl_433_Decoder`: three crashes with them
  leave the radios out) and the SD card's kinds `signals` and `decoded`.
- A project can't add settings files or pins to SegAP's board profiles; it claims its pins with `segap_pin_claim()`.
- The setup page's pages and SegAP's console commands are SegAP's; a project adds pages of its own, not cards on SegAP's.
