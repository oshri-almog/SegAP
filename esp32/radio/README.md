# The radio's firmware

ESP-Hosted 2.13.1's `slave` project with our additions, for an ESP32-C5 or ESP32-C6 on SDIO. Wi-Fi is ESP-Hosted's; ours are the lane (messages
between our code on both chips, `lane_wire.h`) and ESP-NOW. Bluetooth is off.

| | |
|---|---|
| `lane_wire.h` | the lane's messages, for both chips. `LANE_RADIO_BUILD` is this firmware's number: one more with every release of it that differs |
| `radio_image.h` | the head of a file for the radio |
| `main/segap_lane_cp.[ch]` | the lane on the radio: takes the frames apart, answers echo and status |
| `main/segap_now_*` | ESP-NOW on the radio |
| `patches/` | the places in ESP-Hosted that call us: the received frame, the start message, the start. It also drops the parts from the registry for a console that is off |
| `sdkconfig.segap` | settings on top of ESP-Hosted's own |

## Build
Windows PowerShell with ESP-IDF 5.5.5 and git. ESP-Hosted's sources come with `apps/segap` once that was configured.
```
.\build.ps1 -Chip esp32c5 -Out C:\somewhere\radio
.\build.ps1 -Chip esp32c6 -Out C:\somewhere\radio
```
Each leaves `<Out>\<chip>\segap-radio_<build>_<chip>.bin` and its `.elf`. For a release: `bash tools/release.sh radio <folder> <file>`.

## What to know
- The ESP32-P4 gives the radio what lies in its partition `radiofw` when version **or** build number differ (`components/segap_radio`). The version text stays
  ESP-Hosted's: firmware 0.3.0 compares it, and would load another text again and again.
- An update over SDIO replaces the program only, not the partition table. The C5's has to stand at 0xC000, as ESP-Hosted 2.0.17 to 2.13 have it.
  A radio that doesn't start any more needs its own serial port.
- The start message takes at most 64 bytes, 46 are used. More, and ESP-Hosted stops the ESP32-P4.
- What runs in ESP-Hosted's receiving task or in Wi-Fi's must not wait. Answers leave from our own tasks.
