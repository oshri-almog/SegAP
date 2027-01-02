# dev_zigbee: Zigbee on the board, for the first time

A test firmware, not SegAP: the Zigbee stack (esp-zigbee-lib 2.0.5) on the ESP32-P4, the ESP32-C5 as OpenThread's RCP, its stream over our lane
(`components/segap_lane/src/lane_vfs.c`). Wi-Fi is off until a command starts it. Names and passwords typed here are kept in memory only.
Board: OSPTEK ESP32-P4C5, console on UART0 (the serial chip, 115200 8N1), slide switch **up** (P4).

It uses SegAP's partition table and doesn't touch SegAP's settings: in NVS it adds the namespaces `zigbee` (the library's) and `dev_zigbee` (the last role).

## On the board and back
The radio needs firmware with the RCP (ability bit 1, built with ESP-IDF 5.5.6 as this). If it isn't on it yet, write the radio's file into the partition
`radiofw`: at the next start this firmware (or SegAP) loads it into the radio, a minute, and restarts the board 8 s later.
In the folder of the images (`esptool` of ESP-IDF 5.5):
```
esptool --chip esp32p4 -p <port> -b 921600 write_flash 0x820000 <segap-radio_N_esp32c5.bin>       # only if the radio needs it
esptool --chip esp32p4 -p <port> -b 921600 write_flash "@flash_args_app"                          # this app, and the mark "start slot 0"
```
Back to SegAP, with its settings as they were: the same with SegAP's `segap.bin` at 0x20000 and its `ota_data_initial.bin` at 0x19000. SegAP 0.4.0 works
with the new radio firmware. `flash_args` writes everything, for an empty board.

## What to type, and what should come
Each command ends with Enter. Lines of the stack (`zb: ...`) may come at any time.

**0. Start.** Expected within about 5 s (after a power-on):
```
radio: ESP32-C5, running 2.13.1 build N, stored ...
radio: esp32c5 2.13.1 build N, ESP-IDF 5.5.6, abilities 0x03, link up, started 1 times
radio: RCP off, reason 0
ready. "help" lists the commands
```
`abilities 0x01` or `needs new firmware`: the radio has the old firmware. Another ESP-IDF than 5.5.6: `zb form` is refused with a text.
`echo 50 1000` and `echo 1400 1000`: the lane by itself, 0 damaged, all back.

**1. Form a network (E4).** `zb form 15`
```
zb: the stack runs as coordinator after ... ms, memory taken: ... internal, ... PSRAM
zb: looking for a quiet channel and a free network number
zb: network formed: coordinator, channel 15, PAN 0x...., own address 0x0000
```
This alone proves the whole way: lane, device, spinel, RCP. Then `radio`: RCP running, its stream lost 0 in 0 out, `/dev/uart/2 open`, lost 0. Note the radio's memory
(free, lowest), "took ... bytes" and how much of the RCP's stack was never used: less than 500 is too little (`STACK` in `segap_rcp_cp.c`). `zb info`: memory here, NVS entries.

**2. A device.** `zb open 120`, and on the partner board (`images-zb/PARTNER.md`) `channel 15`, `role lamp` (it restarts, and only then the channel counts), `join`. Here:
```
zb: open for 120 s
zb: device 0x.... (................) has joined, capability 0x8e
zb: device 0x....: key exchanged (type 1, status 0)
zb: 0x.... is "<maker>" "<model>", 1 endpoints          3 to 5 s later
```
`zb list` shows endpoints and clusters. `zb toggle 0x....` (also `on`, `off`): `0x.... toggle: done (status 0x00) after ... ms`, and the lamp follows.
`zb read 0x.... <ep> 0x0006 0x0000`: the lamp's state, `yes` or `no`. `zb read 0x.... <ep> 0 4`: its maker.

**3. Pings (E5).** `zb ping 0x.... 1000`: n questions one after the other, each with an answer; counted are the answers, "acknowledged" are the questions that the stack
confirmed as sent. Any key ends it. Do it in this order, `radio` after each, and keep the last two lines:

| | before it |
|---|---|
| Wi-Fi off | a fresh start |
| uplink 2.4 GHz | `wifi sta <name> <password>`, wait for `wifi: connected` |
| the same without power save, as SegAP has it | `wifi ps none` (default here: `min`, as in Espressif's gateway) |
| uplink 5 GHz | `restart`, `zb start`, then another network |
| hotspot | `restart`, `zb start`, `wifi ap <name> <password> 6`, with a phone or computer that downloads |
| hotspot and uplink | both |

Names with spaces in quotes. `wifi` shows the state. After `wifi off` ESP-Hosted may not connect a second time: `restart` between measurements.
After `restart` the network comes back by `zb start`: `zb: the network is back: coordinator, channel 15 ...`. The device needs no new joining.

**4. The radio goes away.** With the network running: `rcp off`, then `zb ping 0x.... 5`. Expected within 5 s:
```
zb: the radio's 802.15.4 part doesn't answer (failure 1). Zigbee waits for it
zb: the radio is back, Zigbee goes on
```
and the next `zb ping` is answered. Not good: a restart of the board, or `zb: BROKEN`.

**5. Stop and start without a restart.** `zb stop` -> `zb: the stack has ended (ESP_OK), ... of 8192 bytes of its stack were never used`. `zb start` ->
`the network is back`. Ping again. Five times; `zb info` each time: internal memory must not fall from round to round.

**6. Another one's network.** The partner as coordinator (`role coordinator`) with its network open: `zb router` -> `zb: joined: router, channel ..`. The partner can switch this device:
`zb: somebody switched this device on`. `zb ping 0x0000 100`. Then `zb leave`, and **E8**: `zb end` -> `zb: joined: end device, ...`. If the library can't:
`zb: the stack doesn't start: ...`, or it joins as something else: the partner's list tells. Then it is routers only.
Changing between coordinator, router and end device forgets the network before; the text says so.

**7. Clean up.** `zb leave`, `zb stop`, `zb erase`, then SegAP again.

## If it goes wrong
- `zb: BROKEN: ...`: OpenThread would have ended the program. The rest still works: `radio`, then `restart`. If a command noticed it (`zb info` asks the radio
  too), the board restarts by itself.
- `zb: the stack is busy: it waits for the radio`: see 4. `radio` says whether the link is up.
- No answer after a command at all: the crash, if any, is in the partition `coredump` (0xfe0000, 128 KB); keep `dev_zigbee.elf`.
- `log * warn` makes the library's own lines fewer, `log OPENTHREAD info` more.

## Sizes (build of 2 January 2027, ESP-IDF 5.5.6, from the .map)
| | |
|---|---|
| this app | 1,136,976 bytes, of a slot of 4 MB |
| what Zigbee adds in flash | about 264 KB: the library 202 KB, OpenThread's spinel part 37 KB, C++ 2 KB, their texts 23 KB |
| internal memory, fixed | 7.3 KB (OpenThread 5.9, the library 1.4) |
| internal memory when it runs | the task's stack 8 KB, the idle UART driver about 1.5 KB, and the stack's own heap: the start line and `zb info` tell |
| PSRAM | 16 KB for the stream, 18 KB for this app's list of devices |
| NVS | namespace `zigbee` in the partition `nvs` (64 KB, shared with SegAP): `zb info` counts the entries of 32 bytes, before and after a device joins |

On a PC: `test/run.sh lanevfs zcl_text` runs the device and ESP-IDF's spinel code above it against a pretended radio that restarts and goes silent.
