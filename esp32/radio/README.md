# The radio's firmware

ESP-Hosted 2.13.1's `slave` project with our additions, for an ESP32-C5 or ESP32-C6 on SDIO. Wi-Fi is ESP-Hosted's; ours are the lane (messages
between our code on both chips, `lane_wire.h`), ESP-NOW and the 802.15.4 radio for Zigbee and Thread. Bluetooth is off.

| | |
|---|---|
| `lane_wire.h` | the lane's messages, for both chips. `LANE_RADIO_BUILD` is this firmware's number: one more with every release of it that differs |
| `radio_image.h` | the head of a file for the radio |
| `main/segap_lane_cp.[ch]` | the lane on the radio: takes the frames apart, answers echo and status |
| `main/segap_now_*` | ESP-NOW on the radio |
| `main/segap_rcp_cp.c`, `segap_ot_config.h` | OpenThread's RCP, its stream over the lane; its buffer sizes. `bash test/rcp.sh` tests it on a PC |
| `patches/` | the places in ESP-Hosted that call us: the received frame, the start message, the start; and the linker's `--wrap` for the RCP. It also drops the parts from the registry for a console that is off |
| `sdkconfig.segap` | settings on top of ESP-Hosted's own |
| `sdkconfig.multipan` | on top of those with `-Extra sdkconfig.multipan`: an RCP for Zigbee and Thread at the same time |

## Build
Windows PowerShell with ESP-IDF 5.5.6 in `C:\esp\v5.5.6\esp-idf`, the tools of 5.5, and git. **The same ESP-IDF as the ESP32-P4's firmware**: an RCP of another version
is refused there (`lane_announce_t.idf`); Wi-Fi and ESP-NOW don't mind. ESP-Hosted's sources come with `apps/segap` once that was configured.
```
.\build.ps1 -Chip esp32c5 -Out C:\somewhere\radio
.\build.ps1 -Chip esp32c6 -Out C:\somewhere\radio
```
Each leaves `<Out>\<chip>\segap-radio_<build>_<chip>.bin` and its `.elf`. For a release: `bash tools/release.sh radio <folder> <file>`.
`-Number 20` gives a trial a number of its own, in the file and in what the radio announces: both must be the same, or the ESP32-P4 loads the file again at each start.

## What to know
- The ESP32-P4 gives the radio what lies in its partition `radiofw` when version **or** build number differ (`components/segap_radio`). The version text stays
  ESP-Hosted's: firmware 0.3.0 compares it, and would load another text again and again.
- An update over SDIO replaces the program only, not the partition table. The C5's has to stand at 0xC000, as ESP-Hosted 2.0.17 to 2.13 have it.
  A radio that doesn't start any more needs its own serial port.
- The start message takes at most 64 bytes, 46 are used. More, and ESP-Hosted stops the ESP32-P4.
- What runs in ESP-Hosted's receiving task or in Wi-Fi's must not wait. Answers leave from our own tasks.

## The RCP (Zigbee, Thread)
- It starts when the ESP32-P4 asks for it (`LANE_RCP`), not before. Until then it costs its fixed memory only.
- It can't be ended, ESP-IDF has no code for that. Off = asleep, its stream swallowed; the memory comes back with the radio's next start.
- A fault inside OpenThread, or the command "platform reset", restarts the whole radio, with Wi-Fi. The stacks on the ESP32-P4 send only the "stack reset".
- **One network or several.** The usual image is for one at a time, Zigbee or Thread: that is what both stacks expect unless they were built for "multipan". A multipan RCP
  tells of its reset under interface number 2, which the usual stack doesn't listen to: it would wait in vain and end the program. So the other image announces another
  ability (`LANE_CAN_RCP_MULTI`), and nobody has to find that out the hard way.

## Memory of an ESP32-C5 (bytes, from the map files of 2 January 2027)
Fixed = IRAM, data and bss, gone whether used or not; the chip has one memory for all of it. Only the image counts, nothing here was measured on a board.

| Image | Fixed |
|---|---|
| number 1 of 0.4.0, ESP-IDF 5.5.5, no RCP | 168,360 |
| number 3, released with 0.4.0: Wi-Fi's IRAM options off, no RCP | 144,820 |
| this source (trial 24) | 160,016 |
| the same with `sdkconfig.multipan` | about 2,900 more |

The RCP with its driver has 15,467 of it (IRAM 7,622, data 1,576, bss 6,269). When it starts it takes about 8 KB of heap more: its task 5.4 KB, the stream 2.1 KB, queue, locks and
device numbers below 1 KB (read in the sources; `lane_status_rcp_t.heap` says what it really was, `stack_left` how much of the task's stack was never used).

What is in `sdkconfig.segap` and `segap_ot_config.h` for it already, as it costs nothing: 10 receive buffers of 20 (about 1,900), smaller stream buffers (2,048), the driver's "timing
optimization" off (3,300), no encrypted flash (830), ring buffers in flash (1,170).

Not done, because each has a price:

| Setting | Frees | Price |
|---|---|---|
| `ESP_WIFI_EXTRA_IRAM_OPT`, `PM_SLP_IRAM_OPT` = n, beside Wi-Fi's three that are off already | 2,048 fixed | not measured |
| `ESP_SDIO_RX_Q_SIZE` 20 to 10 | 15,360 fixed | speed towards the radio; frames wait on the ESP32-P4 |
| `ESP_SDIO_TX_Q_SIZE` 20 to 10 | 15,360 heap, taken at the start | speed towards the ESP32-P4, more waiting in Wi-Fi's buffers |
| `SPI_FLASH_ROM_IMPL` = y | 12,850 fixed | the flash driver of the chip's ROM: try an update and the settings first |
| `HEAP_PLACE_FUNCTION_INTO_FLASH` = y | 1,300 fixed | ESP-IDF allows it only when no interrupt asks for memory while the flash is written; not checked for Wi-Fi |
| ESP-Hosted's buffer for one long request, 8,192 (`r` in `esp_hosted_coprocessor.c`) | up to 6,000 fixed (estimated) | a change in ESP-Hosted, and the longest request must be known |
| fewer Wi-Fi send buffers (the ESP32-P4 sends the number) | 1,600 heap each under load (estimated) | 20 instead of 32: 1.2 instead of 1.9 MB/s |

No lwIP is linked. ESP-Hosted's memory monitor and peer data cost flash only. ESP32-C6: 150,604 with number 3, 165,180 now.
