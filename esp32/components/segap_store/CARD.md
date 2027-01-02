# The SD card

Off until `esp32.storage.enabled` is on. Nothing depends on the card: without one, with a slow one, or when it is pulled out, everything
else goes on. Tested with a 32 GB card in a FireBeetle 2 (GPIO 39-45 over SPI3); not tested: pulling the card out, *Format*.

## Cards
FAT32 (small ones also FAT16). Most cards over 32 GB come with exFAT: the device says so and can format them (*Format*, everything on the card
goes; FAT32, name SEGAP). *Remove safely* writes what is open and switches the slot's supply off; *switch on again* looks at once. An empty slot is
looked at every 10 s, after five minutes every minute.

| State | |
|---|---|
| `OFF` | not switched on, or why it stays off: no slot, safe mode, memory, a pin in use |
| `NONE` | no card, or it was just pulled out |
| `READY` | |
| `UNREADABLE` | not formatted, NTFS, damaged, or it failed three times within 10 minutes |
| `EXFAT` | can only be formatted |
| `FULL` | even without the device's old files there is too little room: nothing is stored any more |
| `READONLY` | worn out: files can be loaded, nothing is stored |
| `EJECTED` | removed safely |

## Files
All under `/segap`; other files are neither shown nor touched. Times are UTC. Without a clock `start-0007` stands for the date.

| | Written by | Kept |
|---|---|---|
| `logs/2027-01-01.log`, `_02.log` ... | this component, every 30 s, after an error within 5 s; a new part at 8 MB | `storage.logDays`, 200 MB |
| `traffic/2027-01.csv` | `segap_store_line("traffic", ...)`: `time,kind,name,rx_bytes,tx_bytes` | 12 months, 20 MB |
| `reports/*.json` | the agent, while the server is away | 14 days, until they are sent |
| `track/2027-01-01.csv` | `segap_store_line("track", ...)`: `time,lat,lon,alt_m,speed_kmh,course_deg,acc_m,sats` | 90 days, 50 MB |
| `signals/2027-01-01.jsonl` | a project's radio receiver (`segap_rtl433` of rtl433_p4_4ch), each received signal with its pulses | 90 days, 2 GB |
| `decoded/2027-01-01.jsonl` | the same, each message that was understood | 12 months, 500 MB |
| `config/2027-01-01_101500-<rev8>.json` | this component, after each change; passwords are masked | 50 files |
| `crash/2027-01-01_101500.txt` | this component, at the start after a crash: task, address, cause, the log's last lines. The full dump stays in flash | 20 files |
| `images/<sha256>.bin` | the agent: firmware for HaLow boards | 8 files |

2 % of the card stay free (at least 100 MB, at most a tenth). Below that the oldest logs go first, then traffic, reports and tracks.

No passwords, tokens or keys are written. But logs, reports and tracks name devices, networks and places, and anybody can read a card that
was pulled out. A factory reset doesn't erase it.

## For developers
- Only the task `sg_store` touches the card. The functions of `segap/store.h` leave it a job and wait a limited time.
- `segap_store_list("")` gives the folders: `{ name, size, time, files }`; `time` is in seconds since 1970, or null. In a folder the files are sorted by name, so oldest first where the
  name begins with a date. Is there more? Ask for one more than you need.
- The task isn't watched by the supervisor: a card must not be able to restart the device.
- Power cuts: a log line is appended and the file closed. A whole file is written as `.new-x`, renamed to `.ok-x`, the old one deleted, then renamed
  to `x`. `clear_up()` puts right what a cut leaves. `test/test_store.c` cuts at every single write, and again while clearing up.
- Speed: 20 MHz, then 10 and 4 when the card answers but fails. SPI3 and not the SDMMC controller, which the radio uses: a hung card would hold it up.
