# segap_eth: Ethernet

A PHY on the board (IP101 on RMII), an RMII PHY on the header, or a module on the header over SPI. Hands frames to `segap_net` as the port
`eth`; whether that is a WAN, a LAN or nothing follows from where the configuration names it.

**Nothing of this has run on hardware yet**: the decisions are tested on a PC against models of the chips (`test/test_eth.c`).

## Modules

| `esp32.eth.module` | Chip | Found by | Driver |
|---|---|---|---|
| `w5500` | WIZnet W5500 | `VERSIONR` = 04 | ESP-IDF |
| `w6100` | WIZnet W6100 | `CIDR` = 6100 | espressif/w6100 |
| `ch390` | WCH CH390H/D | vendor 1C00, product 9151 | espressif/ch390 |
| `dm9051` | Davicom DM9051 | vendor 0A46, product 9051 | ESP-IDF |
| `ksz8851snl` | Microchip KSZ8851SNL | `CIDER` = 887x | ESP-IDF |
| `auto` | the one that answers | | |
| `rmii` | LAN8720, IP101, RTL8201, ... on RMII | | ESP-IDF's generic PHY |

ENC28J60 isn't supported. Without the key a board with its own PHY uses that; `none` switches it off. A PHY runs only while the port is a WAN
or a LAN (it takes about 20 KB of internal memory); a module runs as soon as it is named (about 6 KB).

## Wiring on the FireBeetle 2 ESP32-P4

| Module | SCLK | MOSI | MISO | CS | INT | RST | 3V3, GND |
|---|---|---|---|---|---|---|---|
| GPIO | 20 | 21 | 22 | 23 | 51 | - (to 3V3) | 3V3, GND |

Wires under 10 cm. Other pins: `esp32.eth.pins`. INT may be left out (`"int": -1`), and when it is named but not connected, SegAP notices it
as soon as frames arrive: the module is then asked every millisecond. SPI2 is used; the SD card has SPI3.

`rmii` needs GPIO 28, 29, 30, 34, 35, 49, MDC 31, MDIO 52 and the module's 50 MHz clock on 50. On the FireBeetle GPIO35 is the BOOT button,
so it works there only in a project that gives up the button (`SEGAP_FLAG_NO_BUTTON`).

## What happens

1. The pins are claimed (`segap_pin_claim`) and looked at for 0.2 s without driving them. One that doesn't follow a pull-up and a pull-down
   is driven by something else: SegAP leaves everything alone and says which. A module's own resistor on SCLK or MOSI looks the same: name the
   module instead of `auto`, then only a level that changes by itself counts.
2. All chips are asked for their ID at 5 MHz, by reading only. The result is there about half a second after the start.
3. 40, 20, 10 and 5 MHz are tried with patterns in the chip's address registers; the first rate without an error is taken.
4. While it runs the ID is read every 10 s. Three wrong answers, a second apart: the module is silent, its driver is taken down, and it is
   looked for at once and then every 30 s. If it is there at once, the next lower rate is used from then on. A module that can't send, or
   that keeps its driver going round with nonsense, gets its driver started again.

| State | Text |
|---|---|
| none | `No Ethernet module answers on GPIO20, 21, 22 and 23: check its power and the wires, then look again` |
| none | `The Ethernet module is a CH390, not a W5500: change the module in the settings` |
| none | `Something else drives GPIO20: check the wires, or choose other pins` |
| none | `The Ethernet module (W5500) answers, but with errors: shorten its wires to less than 10 cm, and check GND` |
| none | `Ethernet: GPIO51 can't be used: {why}` |
| silent | `The Ethernet module doesn't answer any more: check its power and the wires. It is looked for every 30 seconds` |
| running | `The module's INT wire brings no signal: it is asked every millisecond instead` |

## Files
`eth.c` the task `sg_eth`: what happens and when. `eth_rules.[ch]` plain C: chips, patterns, pins, watch. `eth_hw.c` SPI, GPIO and ESP-IDF's
drivers, with SPI functions of its own in place of the drivers' (the reasons stand in its head).
