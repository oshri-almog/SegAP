# SegAP for ESP32-P4

**[Live demo](https://oshri-almog.github.io/SegAP/esp32-p4/)**: the setup page with a fictional device, in your browser.

Gives an ESP32-P4 board its connections: internet over HaLow boards on USB, Wi-Fi, Ethernet or a USB adapter with failover, a hotspot, networks
on the HaLow boards and on its ports, Tailscale, a setup page, its position, firmware updates, and management by the SegAP management server. Use it as

- a **finished firmware** (`apps/segap`) for a board that does nothing else, or
- **components** in a project of your own, with ESP-IDF ([examples/sensor](examples/sensor)) or as an Arduino sketch
  ([examples/arduino](examples/arduino)).

Why it is built like this: [DESIGN.md](DESIGN.md). The configuration: [components/segap/CONFIG.md](components/segap/CONFIG.md).
The setup page's API: [components/segap_web/API.md](components/segap_web/API.md), and
[where each setting is](components/segap_web/SETTINGS.md), on the page and on the server.

<p align="center">
<a href="https://oshri-almog.github.io/SegAP/esp32-p4/"><img src="../docs/screenshots/esp32-p4-demo.png" width="760" alt="The setup page's network map: the ESP32-P4, its uplinks, four HaLow boards and the devices on them (click to open the live demo)"></a>
</p>

> **State: January 2027.** 0.4 (ESP-NOW, updates by itself, firmware of our own for the radio) runs on a FireBeetle 2 ESP32-P4, whose radio is an
> ESP32-C6, and on an OSPTEK ESP32-P4C5 with an ESP32-C5. See [What is untested](#what-is-untested).

## Components

| Folder | What it does |
|---|---|
| `segap` | what a project includes (`segap.h`); start, configuration, secrets, log, console, firmware update, board profiles |
| `segap_net` | up to ten uplinks, checked through themselves (away from a dead one after about 15 s, back after a minute), hotspot, ports as WAN or LAN, forwarding and address translation, DNS, clock |
| `segap_radio` | the radio (ESP32-C6, C5 or C61): which chip it is, version and update of its firmware |
| `segap_lane` | our own messages to the radio's firmware, beside Wi-Fi. The firmware's side, for the C5 and C6: [radio/](radio) |
| `segap_things`, `segap_espnow` | sensors and switches around the device in one list; ESP-NOW as gateway for them, or as client that sends this device's values. Off until you switch it on |
| `segap_usb` | USB host: HaLow boards on a hub and on both ports (network, console), USB Ethernet adapters (RTL8152/8153/8156, AX88179A, AX88772D, other CDC-ECM and CDC-NCM ones) |
| `segap_eth` | Ethernet: the board's own PHY, or a module on the header over SPI (W5500, W6100, CH390, DM9051, KSZ8851SNL). [Wiring, texts](components/segap_eth/README.md) |
| `segap_usbport` | the main USB-C port: console, one more HaLow board, or a network adapter for a computer, phone or router. [Jobs, rescue, flashing](components/segap_usbport/README.md) |
| `segap_gps` | a GPS receiver on the header, and which position counts: its own, a HaLow board's or the typed one. [Wiring, filter](components/segap_gps/GPS.md) |
| `segap_store` | the SD card: logs, traffic, track, copies of the settings. [Folders, states](components/segap_store/CARD.md) |
| `segap_ts` | Tailscale with shared networks as routes, on top of `microlink` and `wireguard_lwip` (third party, patches in `microlink/README.segap.md`) |
| `segap_agent` | enrollment, connection to the management server, its requests |
| `segap_web` | web server and setup page |

Not in `components/`, for firmwares that name it: `optional/segap_rtl433` receives and decodes 315 and 433.92 MHz with four CC1101
([RTL433.md](optional/segap_rtl433/RTL433.md)). It contains GPL code ([LICENSING.md](optional/segap_rtl433/LICENSING.md)). Firmware with it: `apps/rtl433`.

## Boards

| Id | Board | |
|---|---|---|
| `firebeetle2-p4` | DFRobot FireBeetle 2 ESP32-P4 | the default; tested |
| `waveshare-p4-wifi6`, `waveshare-p4-nano`, `waveshare-p4-eth` | Waveshare | from the schematics; console on UART0 |
| `p4-function-ev` | Espressif Function EV Board | from the schematics |
| `olimex-p4-pc`, `olimex-p4-devkit` | Olimex | from the schematics |
| `osptek-p4c5` | OSPTEK ESP32-P4C5, chip v1.3 | tested. Its radio is an ESP32-C5: 2.4 and 5 GHz. Build with `-DSEGAP_BOARD=osptek-p4c5`; console on UART0. The slide switch must point to the P4 |

Choose one with `CONFIG_SEGAP_BOARD="<id>"` (menuconfig: SegAP) or `segap_config_t.board`. Boards with the console on UART0 also
need `sdkconfig.console-uart0` in the list of settings files. These settings are for chips before v3.0; later ones need an image
of their own.

## Build

ESP-IDF 5.5.5. On Windows, from PowerShell (not from Git Bash: `idf.py` refuses to work there, without an error code):

```
powershell -ExecutionPolicy Bypass -File idf.ps1 segap build     # the first time 10-15 minutes
powershell -ExecutionPolicy Bypass -File nin.ps1 segap           # after changes of sources only
```

Elsewhere: `idf.py -C apps/segap build`. After a change in `sdkconfig.p4` or another settings file, delete the generated
`apps/segap/sdkconfig` first: it wins over them.

The version is `PROJECT_VER` in `apps/segap/CMakeLists.txt`, in the form `1.2.3-4`.

**A release** that the server can install: GitHub release with the tag `esp32-v<version>`, in it `apps/segap/build/segap.bin` as
`segap_<version>_<board>-rev1.bin` (`-rev3` for chips from v3.0 on), for example `segap_0.2.0-5_firebeetle2-p4-rev1.bin`, one for each
board, the radio's files `segap-radio_<build>_<esp32c5|esp32c6>.bin`, and one `SHA256SUMS` with the sums of all. `tools/release.sh` makes both and refuses an image that names the folder it was built in. After such an update the board must be connected to the server for a minute within 15
minutes, else it goes back to the old firmware. **Keep the .elf of every image that was ever installed** (`release.sh` copies it to `<folder>/elf`):
without it a crash dump can't be read. Don't publish it.

**Images for tests** are the same code with another version, or bad on purpose. The choice stays in the build's folder until it is taken back:

```
idf.ps1 segap -DSEGAP_VERSION=0.2.1-2 build                 # another version, to fill the second slot
idf.ps1 segap -DSEGAP_BAD=A build                           # 0.2.1-901 crashes 5 s after the start; B -902: a start function never returns;
                                                            # C -903: has internet, but never talks to the server
idf.ps1 segap -DSEGAP_BAD= -DSEGAP_VERSION= build           # back to normal
bash tools/release.sh firebeetle2-p4-rev1 <folder> 0.2.1-901
```

## Flash

1. Connect the board's USB socket for flashing to the PC. Close every program that has its serial port open.
   When that socket has another job (`esp32.usbPort.use`): with `boards` plug the PC in and press RST; with `network` `flash.sh` asks for the console by
   itself, and the board comes back on another port. Or the console's command `flash` first, or hold BOOT and press RST.
2. From Git Bash: `./flash.sh segap <port> <MAC>`, for example `./flash.sh segap COM7 0e:5e:a1:00:00:01`. It writes the boot
   loader, the partition table, the OTA data and the firmware, and only to the board with that MAC.
   `./flash.sh segap <port> <MAC> erase` clears the whole flash first: settings, login and the stored radio firmware are gone.
3. The radio must have ESP-Hosted 2.13.1. A board with an older one updates it by itself from the partition `radiofw`. From 0.4 on the setup page
   loads the radio's file (**System**, **Updates**); by cable:
   ```
   python tools/mkradio.py network_adapter.bin 2.13.1 1 radiofw.bin
   python -m esptool --chip esp32p4 --port <port> write_flash 0x820000 radiofw.bin
   ```
   `network_adapter.bin` comes from [radio/](radio), ESP-Hosted's `slave` project with our additions, built for the chip of your board's radio
   (FireBeetle: ESP32-C6); 1 is its build number. Wi-Fi works with ESP-Hosted's own firmware too, ESP-NOW needs ours. An image for
   another chip is never sent: the log says `stored image is for ESP32-C6, not ESP32-C5: write the right one`. The update takes about a minute, then the board
   restarts. Don't switch it off meanwhile.

Without esptool's `flash_args`: boot loader 0x2000, partition table 0x8000, OTA data 0x19000, firmware 0x20000.

## First setup

1. The board opens a hotspot `SegAP-<4 characters>`. Its password is printed on the USB console (any serial terminal) at every start
   until the board is set up, and by the command `hotspot`.
2. Join it with a phone. The setup page opens by itself, else open `http://192.168.4.1`.
3. Choose a password for the page. It is not the hotspot's.
4. Page **WAN / Uplinks**, **Wi-Fi networks to join**: search, choose a network, type its password.
   With HaLow boards on USB, page **USB**: at each board **What is this board for?** - **Internet**, **Access point**, **Mesh gateway**, **Mesh
   point** or **Not used** - and its networks and channel; then **Save**. The board restarts, about 15 seconds. When SegAP can't log in: **Manage**,
   **Login**, where you type the board's user name and password, ask the management server, or read the login over USB.
5. After each change a bar asks **Keep these settings?** Press **Keep**. Without it they go back after 5 minutes, in case they cut you off. While the
   bar says what is still to do, the time doesn't run.
6. Page **Management server**: paste the enrollment link, or type the server's public enrollment URL and the code. It must be a
   code of the kind **Router** (on the server: Enrollment, New code). The board joins the tailnet and connects.

On a phone the pages **Status**, **Map**, **Networks** and **USB** stand at the bottom, the others under **More**.

Page **Logs**, **Memory** shows the free memory, the reserves of the tasks' stacks and the open connections; **Ping** there tries an address
through any uplink. Both work only while you look, so they cost no speed.

What the board could do and doesn't is in the card **Not switched on** of the page **Status**. All of it is off until you switch it on, and is tried out
like every other change:

| | Page | You need |
|---|---|---|
| Ethernet, as WAN or LAN | **Ethernet** | a module on header P2: SCLK 20, MOSI 21, MISO 22, CS 23, INT 51, 3V3, GND, RST to 3V3. Wires under 10 cm |
| A USB Ethernet adapter | **Ethernet** | an adapter with CDC-NCM or CDC-ECM on the hub or the high-speed port |
| The main USB port for a HaLow board, or as a network adapter for a computer | **USB** | for a HaLow board an OTG adapter that supplies 5 V. The device restarts once |
| A GPS receiver | **Location (GPS)** | NMEA: its TX to GPIO32, its RX to GPIO33, 3V3, GND. HaLow boards' positions are used without it |
| The SD card | **SD card** | FAT32, or any card and the button **Format** |
| A network or HaLow board for the whole tailnet | **Networks**, **USB**: *Share with tailnet* | somebody approves it once in Tailscale's admin console: Machines, this device, Edit route settings |

The same on the console: `wifi "My network" "my password"`, `enroll <link>` or `enroll <server> <code>`, `status`, `log`. `help` lists all.

**Back to a new board:** hold the button until the LED stops blinking fast (10 seconds), then let go, or `reset yes` on the
console, or on the setup page.

## When something goes wrong

- **The board restarts by itself** when a task hangs for 3 minutes, when its start doesn't come to an end, and when the internet works but the
  server has been away for two hours. Why stands in the log (`log prev`: the lines before the last start) and in `status`.
- **Safe mode** after three crashes soon after the start: Wi-Fi, hotspot, Tailscale, server and setup page work, the rest stays off, except the
  way over which the server was last reached (that one too, in every second start, when the crashes go on). After three more the other firmware
  runs, or the configuration before the last change is used; what you change then counts after safe mode. Install another firmware, or leave it:
  button on the setup page, `safe off` on the console. It tries a normal start once by itself after 6 hours. The rules: [DESIGN.md](DESIGN.md), section 11.
- **After a crash** the dump of its memory lies in the flash. Setup page: **Logs**, **Load the dump**. Or `GET /api/v1/crash`. With
  ESP-IDF's tools and the .elf of the same image (the first 16 digits of its SHA-256 stand in `crash show`):
  ```
  espcoredump.py --chip esp32p4 info_corefile --core-format raw --core crash-0.2.1-1-01234567.bin segap_0.2.1-1_firebeetle2-p4-rev1.elf
  ```
  The dump holds parts of the memory, perhaps with passwords.
- **From a distance:** the console's commands `status`, `log`, `tasks`, `mem`, `net`, `usb`, `crash show` and some for the HaLow boards also run on the
  setup page and for the server's administrators; those that interrupt the device (`restart`, `safe`, `fw back`, `crash panic`, `uplink fault`) after
  a confirmation. Nothing that shows or takes a password does. The switch **Remote access for tests** (setup page, **System**; console `remote off`)
  takes the console, the dump and the installing of images away from the server. 0.2.1 switched it on at its first
  start; on a device that never ran 0.2.1, and after a factory reset, it is off.

## In a project of your own

Copy [examples/sensor](examples/sensor): a value in the server's telemetry, a request from the server, a page of its own, its own
version, in 57 lines. The shortest form:

```c
#include "segap.h"
void app_main(void) {
    segap_config_t c = SEGAP_CONFIG_DEFAULT();
    c.product = "my-sensor";            // name on the network, the setup page and the server
    c.version = "1.0.0-1";              // the same as PROJECT_VER
    ESP_ERROR_CHECK(segap_start(&c));   // returns at once
    segap_wait_online(portMAX_DELAY);
}
```

- Set `SEGAP` in the example's `CMakeLists.txt` to where this folder lies, for example a git submodule. The settings files, the
  components and `COMPONENTS main` are named there. The components bring their own dependencies from the registry.
- Copy `partitions_16MB.csv` and set `CONFIG_PARTITION_TABLE_CUSTOM_FILENAME` in your `sdkconfig.defaults` (the path is relative to
  your project). The partitions `nvs`, `otadata`, `ota_0`, `ota_1` and `storage` are needed, `radiofw` only for the radio's update.
- The name in `project()` counts too: an update is accepted only from an image with the same one, built for the same `CONFIG_SEGAP_BOARD`.
- Updates from your own releases on GitHub, by hand and by themselves: name the repository before `segap_start()`. Without the three lines the
  firmware gets nothing from GitHub but its radio's file; files and the management server work all the same.

  ```c
  c.release_repo = "owner/my-sensor";   // public; at most 47 characters
  c.release_tag = "v";                  // at most 15: the release 1.0.1-1 has the tag v1.0.1-1
  c.release_asset = "my-sensor";        // at most 23: my-sensor_1.0.1-1_firebeetle2-p4-rev1.bin
  ```

  A release holds one such image for each board (`-rev3` for chips from v3.0 on) and `SHA256SUMS`, made with `sha256sum *.bin`. The image's own version must
  be the tag's, in the form `1.2.3-4`: releases with other tags are passed over, and so is one without an image for the board. Mark test versions as
  "pre-release". The radio's file comes from SegAP's releases; `segap-radio_<build>_<chip>.bin` in the release of the running version goes before it.
- A start function or a handler that blocks for 2 minutes restarts the board (section "When something goes wrong"). The chip's RTC watchdog
  belongs to SegAP.
- Don't call `esp_wifi_*`, `esp_netif_set_default_netif()` or `nvs_flash_erase()`: SegAP does. Don't write flash or NVS from
  `app_main`: its stack may lie in memory where that aborts. Use a task of your own, or `segap_flash_run()` (`segap_int.h`).
- The chip's ADC feeds the random number generator, on which all keys and passwords rely; SegAP switches that on. A project that uses
  the ADC must call `bootloader_random_disable()` before and `bootloader_random_enable()` after each use.

| Function | For |
|---|---|
| `segap_on_event()` | online, offline, uplink changed, server connected, ... |
| `segap_set_telemetry()` | your values, sent to the server as `project`. **Today's server drops them**: it has to learn to keep and show them |
| `segap_register_op()` | requests from the server, names `app.*`. **Today's server never sends one** either |
| `segap_web_register()` (`segap/web.h`) | pages, with or without the setup page's login |
| `segap_web_link()` (`segap/web.h`) | their entry in the setup page's menu |
| `segap_status_json()` | the state of everything |
| `segap_confirm_update()` | you decide when a new firmware is good (`SEGAP_FLAG_MANUAL_CONFIRM`), within 22 minutes after the start: then it goes back |
| `segap_watch_add()`, `segap_alive()` (`segap/core.h`) | the board restarts when your task hangs, too |

**Arduino and PlatformIO:** only with the Arduino core as a component of an ESP-IDF build (PlatformIO: `framework = arduino, espidf`).
[examples/arduino](examples/arduino/README.md) has the project, the reasons, and what a sketch must leave to SegAP.

## Memory

Tasks and their stacks: the table in `components/segap/include/segap_int.h`. Internal memory is what is short. TLS, lwIP, JSON, the
log, received frames, ESP-Hosted's buffers and everything over 1 KB from a plain `malloc()` lie in PSRAM (`sdkconfig.p4`,
`sdkconfig.radio-c6`). `status` on the console shows what is free for DMA; the lowest value counts from the network's start and is
at most what was really left. After heavy load the log has a line with all the values and the frames that were dropped (`log 50 app`).

| Internal memory, KB | |
|---|---|
| free when idle in 0.1.0-1 (measured; about 40 of it can't be used for DMA) | 88 |
| ESP-Hosted's fixed buffers, now in PSRAM | +115 |
| more code and variables (from the image) | -5 |
| control blocks of three more tasks, longer mailboxes | about -4 |
| not counted by `status` any more: what DMA can't use | about -40 |
| **what `status` shows when idle, measured** | **155** |
| the lowest under full load in both directions, measured | 139 |

0.1.0-1 fell to 4 KB under load; the received frames that caused it are now in PSRAM.

From the images: 0.2.1 takes 9 KB more internal memory than 0.2.0-5 (fixed: 167 KB instead of 157; the crash dump's own stack, more sockets and
ARP entries, the supervisor), 9 KB of the slow RTC memory for the log's end and the guard's record, and 47 KB of flash (1.83 of 4 MB). On the board
`status` shows 147 KB free when idle, 140 KB at the lowest after an hour of tests.

0.3 takes 20 KB more than 0.2.1 (fixed: 187 KB; about 55 KB of tables lie in PSRAM) and 507 KB more flash (2.34 of 4 MB). Each HaLow board costs about
20 KB less than before, because the USB library's buffers moved to PSRAM. **Measured with three boards,** two on a hub: 130 KB free, 121 KB at the lowest. Four boards were not tried.
It should never fall below 60. What each driver takes when it is switched on: [DESIGN.md](DESIGN.md), section 17.

## Tests

On a PC, in Linux or WSL, with gcc and ESP-IDF's sources (`IDF=<path>`), after `apps/segap` was configured once:

```
bash test/run.sh            # all of them, a few minutes
bash test/run.sh net web    # some
```

`page`, `map` and `page_browser` need node (in WSL the one of Windows will do). `page_browser` takes about 2 minutes, needs node 22 and Edge, Chrome or
Chromium, and is content without them.

Before another ESP-Hosted is taken (now 2.13.1) run `test/run.sh radio`: it compares our view of its private structure and walks its own code.

`apps/hwtest` prints what a new board has. `apps/dev_*` start everything and print one component's state; `dev_core` checks itself.

## What is untested

- **Proven on a FireBeetle 2 (chip v1.3) with an RC32 on USB:**
  - start, hotspot, setup page, Wi-Fi uplink, enrollment over the server's public address, Tailscale, restart (back on the server in 17 s)
  - an RC32 as the source of internet over HaLow, 4 Mbit/s at full load for a device on the hotspot, and Wi-Fi as the second way: when
    the RC32 restarts, devices on the hotspot lose nothing; when only the internet behind it is gone, they wait 12 s; the way back costs
    nothing
  - full load in both directions: 139 KB of internal memory free at the lowest, no `Failed to send data`
  - configurations from the server with trial and confirmation; one that cuts the board off is undone after 120 s
  - firmware for the RC32 from the server through this board (2.8 MB in 45 s), and a report kept from a time without the server
  - three hours without a pause, the setup page answering over Tailscale every minute
  - 0.2.1: console, crash dump and installing of images from the server; three firmware images that were bad on purpose (one crashes, one hangs
    in its start, one never reaches the server) were undone without anybody's help, after 10 s, 2 minutes and 15 minutes; three crashes lead to
    safe mode 1 with the server connected, or back to the other firmware when that one is good; `safe 2` and `safe off` work; a hanging agent or supervisor restarts the board after 3 minutes, also
    while the radio is dead; a crash dump read with the .elf names the line; installing an image twelve times in a row
- **0.3, on the same board** with three RC32 (HaLowRouter 1.11), two of them and an RTL8153 adapter on a hub at the high-speed port, one on the main port:
  - one board gives internet over HaLow, two are access points: one Wi-Fi name on three 2.4 GHz channels (the board's own radio, both RC32), two HaLow
    access points on channels that SegAP chose; a mesh gateway with a mesh point; changing what a board is for takes 10 to 20 s
  - uplinks HaLow, cable and Wi-Fi at once. An RC32 on USB that restarts costs a device on the hotspot no answer; internet that is gone only behind it costs
    14 s; a wrong HaLow password nothing, and after 5 minutes the board has its old settings again
  - two networks on one RC32 are kept apart; a blocked device is out within seconds; a network password reaches the boards with one restart
  - logins of two new boards came from the server by themselves; HaLowRouter 1.11 installed on them through this board
  - a shared network reached from another machine of the tailnet; positions sent to the boards and the server (played ones: `gps play`)
  - the SD card: logs, download over the server, eject, and reports from a time without the server that were sent later
  - Ethernet and GPS switched on without the hardware: a text that says what is missing, nothing else
  - going back to 0.2.1 with a 0.3 configuration and forward again; 129 KB of internal memory free with all of this running
  - a device behind an RC32 with about 6 Mbit/s in both directions together over HaLow
- **0.4, on the OSPTEK ESP32-P4C5 (radio ESP32-C5) and the FireBeetle 2 (ESP32-C6):**
  - the radio's firmware loaded from a file on the page and from the management server: one restart, about half a minute; both boards went on with Wi-Fi on the
    old one before. 2,000 messages to the radio and back while the hotspot was at full load: none lost, 2 ms on average, 17 ms at most
  - ESP-NOW as a gateway for an ESP32-C5 as the sensor (`apps/now_sender`): `segap` with a key, `json` and `raw`; an unknown sender stays hidden until
    joining is open; messages without encryption from a device listed with a key are refused; 12 of 12 switching commands at full load; 200 messages a second are
    cut to 20, and the hotspot goes on; the list and the keys survive a restart
  - ESP-NOW as a client: the FireBeetle sent its values, encrypted, to the other board
  - long range, with a device that uses it and one that doesn't, at the same time: values and switching
  - firmware of the device from a file, over the hotspot and over Tailscale; eight wrong or damaged files were refused; an image that crashes was undone by itself,
    online again after 30 s, and isn't taken again
  - enrollment over the public address; an order of the server to install its own firmware is refused until the device's own page allows it
  - updates by themselves, from GitHub and from the management server: a test copy called 0.3.9 found 0.4.0-1 at its hour, loaded it, restarted and kept it, in about
    two and four minutes; the hour in the server's time zone
  - the release itself from GitHub: 0.3.0 to 0.4.0-1 on a FireBeetle, the radio's firmware too, and the way back to 0.3.0
  - the server took the release from GitHub and handed it out
- **Not yet on a board**; built, and the logic tested on a PC:
  - Ethernet modules on the header and the boards' own PHYs; a GPS receiver, here or on a HaLow board (only played sentences); four HaLow boards at once
  - the main USB port as a network adapter; a USB Ethernet adapter as a LAN
  - several networks on the board's own radio (they come with 0.3.1)
  - the chip's own watchdog behind the supervisor
  - from the server: confirms while the server is away
  - both examples
- **PlatformIO** itself was not run with `examples/arduino`.
- The setup page was tried in Edge against a pretended device, not in Firefox, Safari or on a phone.
- **Of 0.4:** a power cut while the radio is written; a run of more than about an hour; ESP-NOW's range; the radio's firmware coming by itself after the device's.
- A radio with an ESP32-C61: no such board was there. On an ESP32-C5 hotspot and uplink ran on 2.4 and on 5 GHz, both at once, for a short time.
- **Boards** other than the FireBeetle 2 and the OSPTEK ESP32-P4C5, chips from v3.0 on.
- **Phones:** whether iOS and Android open the setup page by themselves.

When boards on a hub drop out again and again, look at the cables first: one bad plug disturbs every device on the hub. `usb` on the console counts the
repairs, and the log says why (`error on the bus`). Switch the links off one after the other to find it.

Known limits:

- Old Wi-Fi sticks with heavy power saving (a 2007 Ralink driver on Windows) lose packets on the hotspot while there is little traffic;
  an Intel AX211 on the same PC loses none.
- The internet check is a ping to 1.1.1.1 and 8.8.8.8. On a network that blocks ping the board counts as offline, and Tailscale and
  the management server are not tried.
- The device's own radio carries one network for at most 10 devices. With a Wi-Fi uplink the hotspot is on its channel. Further networks run on
  HaLow boards, each on its own radio.
- A device on a cable keeps its old address after a change of the network's addresses until its lease is renewed or the cable is pulled.
- Ethernet and USB Ethernet as LAN ask for a router on the cable first (3 s), and again every minute while there is one.
- HaLowRouter's own hotspot, whose password is public, goes off when the board becomes an access point without a network on Wi-Fi, or *Not used*. On a
  board that gives internet it stays as it was set up: switch it off under **Manage**, or change its password on the board's own page.
- Each radio of a network has addresses of its own. A device that walks from one access point to the next gets a new one within a second, and its open
  connections break. Phones and computers ask for it by themselves (not yet tried with a phone); a device that doesn't is offline until it joins anew.
- On the main USB port a hub with two boards takes all channels: SegAP can't use these boards' consoles then. Three boards need the high-speed port.
- A HaLow board gets its login only over HTTP. Without it SegAP changes the board over the console, where nothing goes back by itself, and never
  while it carries the uplink in use. Two HaLow boards whose router is this device don't reach each other.
- A change on the setup page that nobody keeps goes back after 5 minutes.
- Network map: a HaLow board that was pulled stays on it, pale, for ten minutes or until the page is left; readings of boards older than 30 s and
  pings older than 15 s aren't shown. `node test/map/show.js out.html` writes a page with made-up data for looking at it.
- With `gps.share` off a HaLow unit's own position can still reach the server when the server asks that unit itself.
- A new password for an RC32 that is set on the setup page isn't told to the server, only that it was changed.
- SD card: exFAT cards must be formatted first. Files on it aren't encrypted, and a reset leaves them.
- The main USB port has one job at a time, and a new one costs a restart. As a network adapter it does about 5 Mbit/s.
- ESP-NOW hears only the channel the radio is on, and only 2.4 GHz: on a radio with both bands a 5 GHz uplink moves to 2.4 GHz while it is on. During a search
  for Wi-Fi networks it hears little: sensors should repeat. Frames without the format `segap` can be forged by anybody in range.
- At most 8 routes for the tailnet; with an address block from the server it is one. Another route restarts Tailscale: some seconds without the server.
- Without a position from a receiver or board within 50 s the typed one counts. Positions aren't told to other devices on the networks.
- No exit nodes, no IPv6 for the networks' devices. The server's access policy is not enforced.
- The setup page is plain HTTP, and it can be opened from the uplinks' networks too (with its password). Over Tailscale it opens without the password
  for the computers and phones of people in the device's tailnet (setup page, **System**, switches that off): who may use those, or joins that tailnet as a user, can change the device. Use it from the hotspot or
  over Tailscale. Everybody who knows the hotspot's password can listen in there.
- Wi-Fi passwords, the server's token, the Tailscale keys and the HaLow boards' logins lie unencrypted in the flash. A reset removes
  them from use, but old copies may stay in the memory chip: before you give a board away, clear it with `flash.sh ... erase`.
- The automatic update is off until it is switched on. Every ESP32 release is a test version at present, so it finds something in SegAP's releases only with "also test
  versions", the radio's file for a project's own firmware too. Images that only the management server has need a switch on the device's own page.
- Firmware images aren't signed: whoever knows the setup page's password can load any image with the same project name, and while "Remote access
  for tests" is on also whoever controls the management server.
- Devices on the hotspot reach the networks behind the uplink too, like behind any router.
