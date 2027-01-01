# GPS and location

`segap_gps` decides which position counts and, when `esp32.gps.mode` isn't `off`, reads a receiver on the device's own pins.
Interface: `segap/gps.h`. Settings: `esp32.gps.*`, `location`, `esp32.storage.track`.

**Not tried on a board yet:** no receiver has been connected to a P4. The rules are tested on a PC (below).

## Connecting a receiver

Any GNSS receiver that sends NMEA 0183 over a serial line at 3.3 V (Quectel L76K, u-blox, ...). USB receivers and I2C aren't supported.
FireBeetle 2, header P2 (count against the silkscreen first):

| Receiver | FireBeetle 2 |
|---|---|
| VCC | 3V3 |
| GND | GND |
| TX | GPIO32 |
| RX | GPIO33, or leave it open: nothing is sent to the receiver |

| `gps.mode` | |
|---|---|
| `off` (default) | no receiver. Positions of HaLow boards and the set `location` count all the same |
| `auto` | looks on GPIO32, 33, 4 and 5, unless something else uses them. Only listens |
| `uart` | `rx` (needed), `tx` (driven when it is set), `baud` (0 = finds it) |

The search takes 3 s when the first try fits, at most about 20 s for each pin with traffic. Nothing found: again after 1, 2 and 3 minutes,
then every 10 minutes, or at once with *Look again*. A receiver that is silent for 15 s is looked for again.

## Which position counts

1. `prefer: "fixed"` and a `location` is set: that one.
2. The own receiver, while its last good fix is younger than 10 s.
3. A HaLow board with a fix (`useBoards`): 3D before 2D, then the smaller HDOP. It stays until it has had no fix for 30 s, so that two
   boards side by side don't take turns. A board is asked every 15 s: its position may be 20 s old, and is used up to 50 s.
4. The set `location`. 5. None.

A receiver's or board's position is *live*; only live ones go to the server with their time. `SEGAP_EVENT_LOCATION` comes when one appears or
goes. Nothing is stored in flash, and no position is ever in the log.

**Who is told.** `share: false`: no live position leaves the device. `precisionM` 100 or 1000: rounded to a grid of that size, without
altitude and course. The set `location` is always told, exactly. Boards without a receiver get the exact position (segap_usb, `giveBoards`).

## What makes a fix good

| Rule | |
|---|---|
| Valid | RMC says A, quality 1, 2, 4 or 5, 4 satellites, HDOP up to 8, not 0/0 |
| Accuracy | GST if the receiver sends it, else HDOP x 5 m, at least 3 m; 25 m when nothing is known |
| First | 3 in a row within 50 m |
| Jump | more than 100 m/s from the last good one: refused. 5 that agree with each other are the new truth |
| Standing | under 1.5 km/h the position stays until 3 in a row are further away than 2 x accuracy and 15 m; it moves again at 5 km/h, or after 3 readings over 1.5 km/h |
| Course | over 5 km/h |

For a board's position only *Valid*, *Accuracy* and the distance of *Standing* count: one answer in 15 s is too few for the rest.

**Clock** (`setClock`): three valid sentences in a row that advance with the device's timer, and a date between the firmware's and 15 years
later. SNTP goes before. A board's clock is taken only while the device has no time at all.

**Track** (`storage.track`): `track/<day>.csv` on the card, a line for 10 m, for 10 degrees of course, or after 5 minutes:
`time,latitude,longitude,altitude,km/h,course,accuracy,satellites` (UTC; empty = unknown; segap_store writes the line that names the columns).

## State, and trying it without hardware

`segap_gps_status()`: `state` (`off`, `looking`, `none`, `no-fix`, `fix`), `rx`, `baud`, `sats`, `view`, `hdop`, `type`, `fixAgeS`, `antenna`,
`clock`, `sentences`, `badSentences`, `filter` (`taken`, `held`, `refused`, `why`), `playing`, `error`, or `hint` (no position yet: nothing is broken). It
holds no position.

| Console | |
|---|---|
| `gps` | state, and the position as others are told |
| `gps look` | looks for the receiver again |
| `gps raw` | the last 12 sentences, with the exact position |
| `gps play` | a drive of four minutes around the Royal Observatory in Greenwich, with one wrong fix, as if a receiver sent it. Page, boards and server get it like a real one; it sets no clock and writes no track |
| `gps play track/x.nmea` | the same with a file of NMEA sentences from the card |
| `gps stop` | back to the receiver |

Tests: `test/run.sh gps gps_task`. `test/nmea/` holds sentences made by hand in the form of two receivers.
