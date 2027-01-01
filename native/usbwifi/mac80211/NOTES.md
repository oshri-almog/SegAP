# mac80211 module set: AR9271 (ath9k_htc) and RT5370 (rt2800usb)

For kernel 4.14.133 arm64 (UMS512), which has cfg80211 built in and no mac80211.
Never loaded on a real device. Run in the virtual car (`~/usbwifi/vm`, see "Runs in the virtual car"): mac80211 with simulated radios,
the two drivers with fake USB adapters. No radio, no real chip and no real firmware was ever involved.

## Source and licence
- Kernel tree `~/usbwifi/src/kernel`, commit 9d88b309b1eaf38f7bdf910f094af530d3178fe7
  (Iscle ums512, exactly 4.14.133): `net/mac80211`, `drivers/net/wireless/ath` (+ `ath9k`),
  `drivers/net/wireless/ralink/rt2x00`, `crypto/ccm.c`. GPL-2.0 (ath, ath9k: ISC).
- `0001.patch`: the 4.14.133 -> 4.14.336 changes of these folders (kernel.org tarballs, sha256
  checked), later fixes from torvalds/linux (list below), own changes, the Kbuild for the external build.
- Firmware: linux-firmware (gitlab.com/kernel-firmware/linux-firmware, main at 6569e83c, 2026-12-24),
  licence texts and the WHENCE entries are in `firmware/`.

## Why the in-tree mac80211 and not backports
mac80211 and cfg80211 share structures (wiphy, wdev, cfg80211_ops). The car's cfg80211 is part of the
kernel and cannot be replaced; the in-tree mac80211 is written for exactly this cfg80211. Backports bring
their own cfg80211, which would be a second one beside the built-in one (same symbol names, same
nl80211 family): not possible. The price is an old mac80211, so the fixes were ported.

## Proof that the running kernel need not change
`~/usbwifi/out-mac` = copy of `out` with MAC80211=m (mesh off), ATH9K_HTC=m, RT2800USB=m, CRYPTO_CCM=m:
- vmlinux exports: 9754 of 9754 with the same CRC as `out`;
- `pahole vmlinux`: 1857034 lines, identical (same md5);
- code: every vmlinux object identical except init/version.o and kernel/configs.o (the embedded config).
Mesh MUST stay off: it changes LL_MAX_HEADER and the built-in cfg80211.
The modules of this package are built against the untouched `out`, not `out-mac`.

## Files
| set | load order | size |
|---|---|---|
| both | (`ccm.ko` only if needed) `mac80211.ko` | 1.23 MB |
| AR9271 | `ath` `ath9k_hw` `ath9k_common` `ath9k_htc` | 0.62 MB |
| RT5370 | `rt2x00lib` `rt2x00usb` `rt2800lib` `rt2800usb` | 0.30 MB |

Unload in the reverse order. `ccm.ko`: load it before mac80211 only if `grep 'ccm(aes)' /proc/crypto`
finds nothing. The car has CRYPTO_AES_ARM64_CE_CCM=y, which registers itself if the CPU has the AES
instructions. All other imports are in the kernel (CRC_CCITT, CMAC, GCM, ARC4 are built in).

`chk.txt`: RESULT OK. The one line about `kernfs_node_id` is an error of the parser of chk.py (it is a
union, its "size" is that of the next struct: 32, 152 and 16 for the same type); pahole shows
the same 8 byte union in the modules as in the header.

## USB ids
- ath9k_htc: 0cf3:9271 and 16 more AR9271 ids; AR7010 + AR9280/AR9287 (0cf3:7010, 0cf3:7015 ...). The AR7010
  ones need `htc_7010-1.4.0.fw`, which is not in the package.
- rt2800usb: 148f:5370, 5372, 3070, 3071, 3072, 2870, 3572, 5572 ... (`modinfo`), all with rt2870.bin.

## What the engine has to do
Firmware lookup of this kernel: `/vendor/firmware/<name>`, then `<firmware_class.path>/<name>`, then /lib/firmware.
Names: `ath9k_htc/htc_9271-1.4.0.fw` (then `htc_9271.fw`) - keep the subfolder - and `rt2870.bin`.

    P=/sys/module/firmware_class/parameters/path
    old=$(cat $P)
    printf '%s' "$DIR" > $P          # no newline: it would become part of the path; < 256 characters
    insmod ...                        # the firmware is read inside the insmod of ath9k_htc / rt2800usb
    if [ -n "$old" ]; then printf '%s' "$old" > $P; else printf '\0' > $P; fi

- `echo -n ""` writes nothing and does not restore an empty path: write one zero byte as above.
- Both drivers read the firmware in the probe, i.e. in insmod itself, with request_firmware_direct: the file is
  opened with the SELinux domain of the root shell, no label is needed that the kernel domain may read (if that
  domain is confined: `file { open read getattr }` on the label of the files). A missing file fails at once; the user mode helper
  fallback (60 s, /sys/class/firmware/timeout) is never used, that timeout need not be touched.
- insmod returns 0 even if the probe failed (no firmware, no device): look for the netdev, else `dmesg`.
- If the adapter is plugged in after the insmod, the probe runs in a kernel thread: path restored, kernel domain -> it fails.
  Do rmmod + insmod of the last module. The same after every unplug and replug.
- AR9271: rmmod sends the chip back to its boot loader and it enumerates again: wait until the USB device is back
  (about 2-3 s) before the next insmod. The sysfs device number changes, the port path does not.
- Netdev: exactly one, `wlan%d` (wlan1 beside sprdwl_ng, wlan0 without it), type managed, found by
  /sys/bus/usb/devices/<port>:1.0/net/. hostapd changes it to AP. No monitor device appears by itself, and
  hostapd 2.8 makes no mon.* because mac80211 reports data_tx_status and poll_command.
- `ip link set <dev> address ..` while it is down: works. Avoid multicast addresses only.
- hostapd: `country_code` must be the country where the car really is; without a country cfg80211 allows channels 1-11 (12, 13 no AP).
  Use `ieee80211n=1`, `wmm_enabled=1`. AR9271: `max_num_sta=7`. No VHT/HE is offered by either chip.
- Before rmmod: end hostapd, `ip link set down`, then rmmod.
- After a suspend of the head unit cfg80211 has stopped the AP (no WoWLAN), hostapd does not notice: start the hotspot again.
- `/sys/module/ath9k_htc/parameters/target_dead` = 1: the AR9271 firmware crashed, reload ath9k_htc
  (if that is not enough: replug, or switch the port power).

## Read against the task
| point | AR9271 | RT5370 |
|---|---|---|
| clients | firmware table of 8 entries, one is the AP itself: **7**, the 8th is refused. The wanted 10 are NOT possible | 190 station entries in the driver |
| rate control | in the firmware | minstrel_ht |
| get_station | bytes and packets both ways, signal, last TX/RX rate | same |
| broadcast for sleeping phones | as unicast (own change 7); what is not IP: after the DTIM beacon | as unicast (own change 7); what is not IP is sent at once and can be missed |
| 40 MHz | yes | yes |
| hidden SSID, stop/change beacon, del_station | mac80211, no offload | same |
| country | follows cfg80211 (changed) | follows cfg80211 (unchanged) |
| power saving, autosuspend | off; no autosuspend support in the driver | off (changed); no autosuspend support |

No wireless extensions, private ioctls, debugfs, LEDs, Bluetooth coexistence, WoWLAN; parameters need not be passed.

## Own changes
1. ath9k_htc: firmware read synchronously in the probe, kept for the resume; errors are returned by the probe (before: worker, driver released from outside).
2. ath9k_htc: a command that timed out freed its skb although the URB still owned it (double free). Four places.
3. ath9k_htc: after 5 commands in a row without an answer all further ones fail at once. Before, with a crashed firmware each register
   read waited 0.4 s under the RTNL lock: rmmod or `link down` blocked all networking of the system.
4. ath9k_htc: received frames and events are dropped until the init is complete and after the teardown began; a packet split
   over two USB transfers is dropped if the second one is too short (read behind the buffer).
5. ath (regd.c): the EEPROM regulatory domain no longer locks the device (STRICT_REG/CUSTOM_REG, "world" flags that forbid channels 12 and 13, own
   regulatory_hint). The country given to cfg80211 decides; the EEPROM power limits stay. An unknown EEPROM domain no longer
   fails the probe. The caller is therefore responsible for a true country.
6. rt2x00: firmware in the probe, too; no SUPPORTS_PS on USB; race between the TX status timer and the teardown closed.
7. mac80211: while a station sleeps, ARP/IPv4/IPv6 broadcasts are sent as unicast to each station, which are held for sleeping ones
   (else phones miss ARP, DHCP, mDNS). rt2800usb can not send broadcasts after the DTIM beacon at all; ath9k_htc can, but over USB it
   has only a few milliseconds for it (firmware: 9 ms after the beacon event, later ones are dropped).
8. mac80211 on the old cfg80211 (`car_compat.h`): layer 2 update frame, and A-MSDUs with an injected first subframe
   (CVE-2020-24588) are dropped before the old cfg80211 code sees them.
9. No -DDEBUG, progress messages are debug messages.

Fixes after the code review (read again and built, not run):

10. ath9k_htc: `hif_usb_stop` freed the TX buffer that was in flight (this came with the stable changes; 4.14.133 did not). Nothing refilled the
    pool of 8: after 8 such stops, channel sets or resets no data frame (so no EAPOL frame) was sent any more, while beacons went on. Now the
    completion handler returns the buffer and nothing is freed there. The teardown frees all buffers, without the URB reference it leaked.
11. ath9k_htc: a chip reset (`fatal_work`) that waited while the interface was stopped started the chip and the TX cleanup timer again; after
    rmmod the timer would have run in freed memory. Now a reset does nothing once the stop has begun, and the teardown also ends
    the timer and both tasklets before it frees what they use.
12. ath9k_htc: the TX flags (STOP, FLUSH) are cleared when the buffers are allocated again after a suspend.
13. rt2x00usb: the "device is gone" counter was a running total and one disturbance could use it up in one request. Now a request
    that works clears it, as does the start of the radio, and a request counts once, after its whole retry time (100 ms).

Fixes after the second review (a different reader; read again and built, not run). All are faults of the stock driver, too:

14. ath9k_htc: if usb_submit_urb failed while two or more frames waited and no other TX URB was on its way, nothing sent the queue any
    more: no data frame until a reload. Now the next frame sends it.
15. ath9k_htc: the received-data and event URBs submit themselves again in their handler. The usb_kill_anchored_urbs of 4.14 can miss one whose
    handler is just running; it lived on after rmmod had freed its data. Now the anchors are poisoned (a new submit fails) and waited for.
16. rt2800usb: if reading the TX status could not be started or repeated (no memory, USB error), it never started again and the TX queues
    (64 frames) filled up: no traffic until a reload. If the reading itself failed it was repeated at once, without end and with a log
    line each time. Now: again after 10 ms, log line rate limited.
17. rt2x00usb: if padding a frame failed (no memory), the freed skb was used again (oops). Now it is freed once. A frame that could not be
    submitted now also starts the TX status reading, which releases its queue entry after 0.5 s.
18. rt2800lib: a failed read of BCN_TIME_CFG during a beacon update (at every station that falls asleep or wakes) gave 0, which was written back: beacons
    off for good. Now that update is skipped, and the next update turns on beacons that a failed write left off (that next one: see 27b).

Fixes after the runs in the virtual car (each fault was seen there, except 23b and 24, and is gone after the change):

19. ath9k_htc: a frame that the chip delivers before the interface was ever up (no channel yet) was a NULL pointer: oops, so a restart of the head
    unit. After a stop it gave a call trace per frame. Such frames are dropped now.
20. ath9k_htc: a received frame with an impossible HT rate (MCS above 76) gave a call trace per frame in mac80211. Dropped now.
21. mac80211: the frames that wait for a stopped hotspot were freed with interrupts off and a lock held (call trace; possibly a deadlock,
    because freeing can run other network code). They are collected under the lock and freed after it. Fault of the stock code.
22. rt2x00usb: at a restart of the hotspot a receive URB could still be running when it was submitted again ("URB submitted while
    active"). It is ended first. Fault of the stock driver.
23. ath9k_htc: a) the frames held for sleeping stations were queued before the beacon that announces them, so they followed the next beacon, which no
    longer announced them: sleeping stations missed them. Now the beacon goes first. b) both functions check that the hotspot was not stopped
    in the meantime (read, not seen).
24. mac80211: a frame whose TX status hostapd wants, released for a sleeping station while the hotspot stops, was freed without the status (found by reading,
    after one "Have pending ack frames!" call trace at a rmmod with simulated radios that did not come again). Fault of the stock code.
25. rt2x00: a frame whose TX status hostapd wants (EAPOL, "are you still there" to a silent station) was dropped without it when the status of the chip did
    not fit the frame. hostapd can then take a silent phone for gone, and mac80211 kept a copy of each such frame until the rmmod ("Have pending ack
    frames!"). Now the status is reported. About 400 lost frames per round before, none in 12 rounds after. Fault of the stock driver.

A dead adapter is reported (asked for by the app; the vendor drivers of the other packages give the same signs):

26. rt2x00usb, rt2800usb: when the driver gives the adapter up, a work item closes all its interfaces (`dev_close` under the RTNL lock), so hostapd logs
    `INTERFACE-DISABLED` (and goes on running), `ip link set up` fails with ENODEV from then on, and the kernel log has one line:
    `rt2x00usb_work_dead: Error - USB error -110: adapter given up`. Before, nothing told user space. Only rmmod + insmod brings the adapter back.
    - Given up when: a request or transfer fails with ENODEV/ENOENT (as before); 4 or more register requests in a row fail with EPROTO/ETIMEDOUT
      over more than 4 s (before: any 4, see 27a);
      new: register requests, a TX queue or the receiver give errors in more than 10 different seconds, never 10 s apart, without one transfer
      that works in between (a halted endpoint, any other USB error); a frame is not taken by a TX endpoint for 30 s.
    - An access point without traffic sent no register request at all, so a dead adapter was never noticed: now one register is read every 2 s.
    - The closing comes 1 s after the decision. If the adapter was pulled out, the disconnect has begun by then: no line, the interface just goes.
    - Sleep of the head unit: closes nothing by itself; the work waits for the end of a sleep, and an adapter given up before a sleep stays given up.
      (This kernel's USB core does not call the suspend/resume functions of USB drivers in a system sleep: `usb_dev_suspend` is empty. Only cfg80211
      stops and starts the interface.) If the adapter dies while the unit falls asleep or sleeps with the hotspot on, mac80211 writes up to three call traces
      when it wakes (stock behaviour, no oops), then the interface is closed.

Fixes after a third review by a different reader (each fault was produced in the virtual car first and is gone after the change):

27. rt2x00usb, rt2800usb: a healthy adapter in a disturbed place.
    a) A sleeping phone causes several register requests each time it falls asleep or wakes, so a disturbance of 1 s gave 4 failed ones in a row and the
       adapter was given up for good. Now the errors must go on for more than 4 s. And 11 single receive errors 20 s apart closed an idle hotspot where no
       other Wi-Fi is around (nothing received in between): errors 10 s or more apart are no longer added up.
    b) If the beacon update was among the requests that failed, a sleeping phone was not told about its frames until it woke by itself (or the beacons stayed
       off until the next update). Now the beacon is written again as soon as requests work.
    The price: if the adapter dies in the moment the hotspot is stopped, the stop takes up to 5 s instead of 1 s.
28. rt2800lib: a TX status with an impossible rate (HT MCS above 23) made minstrel_ht write behind its tables (KASAN: slab-out-of-bounds; on the car
    damaged kernel memory). Such a rate now counts as the lowest one. Fault of the stock driver, only with a chip that reports nonsense.

Upstream fixes after 4.14.336 (torvalds/linux):
- ath9k: f099c5c9e2ba 0af54343a762 aeaca27c1db3 ad6bdd5f9030 7654cc03eb69 2adc886244df 94745807f3eb 8619593634cb ac4e317a95a1 dad9f96945d7
  498e911ada9c 5ee78539988f 7b14c8f4a961 b93cf2122061 dda63dd136ba 5c1b202d67a2 cb1c171e3210 05497f91c322 f915ef9291f5 176a947f3d98
  666c1149872a df24f6812782 413fd2f5c023; ideas of ec95877e2ea1 b0ec7e55fce6 8b3046abc99e 24355fcb0d4c 1af8dc9ca726
- rt2x00: 3d8f162cb8ec 811a39915107 e383c70474db 41a531ffa4c5 3b902fa811cf 567a9b766b47 ed53ae756930 9d81ecde4dce 570beb6285fd
  25369b22223d 536fb3d739d7 61a4e5ff0d72 bb3b18c92533

## Runs in the virtual car
Kernel A = the car's configuration (with these very .ko files), B = with KASAN, lockdep, debug objects, kmemleak, UBSAN, C = B with network namespaces.
Everything ran in emulation; the "radio" and the adapters are programs. Results of the version in this folder and the ones before it:

- `test/hs.sh`, mac80211 with simulated radios, hostapd 2.8 with `wpa_psk_file` and up to three clients of wpa_supplicant, two passwords: WPA2/CCMP, DHCP,
  pings, client to client, TCP and UDP with iperf3 (C), group and pairwise rekeys, a client that disappears and returns, deauth, 20 MHz, HT40+,
  hidden SSID, own `ccm.ko`, start/stop in five ways (hostapd ended, killed, link down first ...), rmmod under load. No kernel complaint.
- Sleeping clients: about 12000 sleep periods, 0 of about 5000 pings lost, no frame sent to a sleeping client in vain, broadcasts (ARP) reached all.
  Two clients that ping each other through the hotspot while both sleep: no loss. With the previous version, IP broadcasts for the AR9271 depended on the
  DTIM beacon.
- Drivers with a fake AR9271 / RT5370 (they answer the registers, accept the firmware, act as two WPA2 stations): hotspot, traffic, 20 and 40 MHz, garbage
  frames and events, silent, stalling, random and disappearing chips, unplug and rmmod at 13 moments of the probe, faults while the
  hotspot runs, unplug under load, load/unload 20 times.
- Known noise that is not a fault: lockdep's "possible circular locking" for cancel_work_sync on an ordered workqueue is a fault of the 4.14 workqueue code
  (upstream d6e89786bed9); kernel B now has the correction (`vm/kB-workqueue.patch`). mac80211_hwsim itself delivers frames after its stop.
- A race of mac80211's client role (it can fall asleep without telling the access point, stale IEEE80211_STA_NULLFUNC_ACKED) was seen and left alone: a
  hotspot does not run that code.

- Dead RT5370 (own change 26; scripts and logs in `~/usbwifi/up-mac/test` and `log`; all on kernel A, the main six also on B): the fault begins while the hotspot runs, with
  traffic, most also without: all silent, all refused, only register requests silent / refused / failing, send endpoints halted / failing / silent, receive endpoint
  halted / failing. The interface was closed 8 to 24 s later (a send endpoint that takes nothing: 32 s; pulled out: below 1 s) with exactly
  one line (pulled out: none), hostapd was told, `up` was refused, rmmod took less than 1.5 s, and after rmmod + insmod a healthy adapter worked again. With the
  version before, none of the seven faults that were compared was noticed within 40 s. Two interfaces: both closed. rmmod and unplugging at the moment
  of the closing, stop of the hotspot while the adapter dies: nothing. Dead during the start: `up` fails after 11 s (before: up to 92 s with the RTNL lock
  held). The same faults for 3 s only, 3 % failing transfers for 5 minutes: the hotspot goes on.
  A halted endpoint is only noticed when something is sent to it: that of the voice queue (management frames) after 36 s with a second phone that came
  and went, not at all with one phone that stayed connected.

- Version with 27 and 28 (scripts and logs in `~/usbwifi/vf2-mac/test` and `log`): rebuilt from the kernel tree twice, identical. Kernel A, these very files: the
  matrix for both adapters (hotspot with two clients, a sleeping one, random and forged frames, load with five ways of ending, faults while running,
  cut and broken probes) 84 + 84 passed; the dead adapter tests again (closed after 7 to 9 s, requests refused 23 s); disturbances of 0.3, 1 and 3 s with a
  sleeping client: goes on, no ping lost afterwards. Kernel B: 33 + 33 passed, no complaint about these modules (one use-after-free inside `vhci_hcd`, the
  virtual USB host of the test, which the car does not use). Kernel C: simulated radios with and without broadcasts after the DTIM beacon, passed.
- Two complaints with simulated radios are faults of the simulation: frames delivered after its stop (`rx.c:4406`), and "Have pending ack frames!" at a rmmod
  with BC=1: hostapd's broadcast deauthentication that was held for a sleeping client, which mac80211_hwsim frees without a status.
  One of 10 pings between two sleeping clients was lost in one of four runs (a frame on its way while the client fell asleep), none in the other runs.

Not tested by this: radio, range, real firmware and its rate control, the real timing after the DTIM beacon, the musb controller.

## Compiler warnings
Normal build: none. `build.sh warn` (the ones the kernel switches off, and -Wconditional-uninitialized): two frames of 1.1 kB
(limit 2 kB) and "may be uninitialized" places that were read one by one and are complete switches over 2-bit
fields or loops that always run.

## Open risks
- Never loaded on real hardware. First test: with a serial or adb log, sprdwl_ng untouched; insmod, look, rmmod - without hostapd - then the AP.
- musb host: ath9k_htc uses interrupt endpoints for all commands and 16 kB bulk IN URBs, rt2800usb up to 7 bulk endpoints. Neither was seen on this
  controller.
- AR9271 firmware 1.4.0 (open issues 137, 184, 186, 187 of qca/open-ath9k-htc-firmware): it can stop
  when a client at the edge of the range stays connected or leaves. Then only a reload helps, sometimes only a power cycle.
- rt2800usb gives a dead adapter up by itself (own change 26): interface closed, "adapter given up" in dmesg, then rmmod + insmod of the last module.
  "Vendor Request ... failed" alone is harmless. NOT noticed: a chip that answers over USB but whose radio, receiver or firmware hangs (no USB error);
  that shows as clients that lose the connection. The chip may go on sending its last beacon after it was given up.
- AR9271: if the chip dies while the hotspot runs, the interface stays "up" with carrier and hostapd keeps running (seen with a fake
  adapter). The engine has to look: `target_dead`, the netdev and USB path (unplugged), or no beacon/no station for long.
- If the receive pipe of the AR9271 stalls for good, the driver submits its URBs again and again. In the virtual car, where a stalled pipe answers at once,
  this cost a whole CPU and the stop took 43 s (3 s with a silent chip). End hostapd with KILL after some seconds; rmmod then works.
- hostapd rejects the very first WPA2 handshake after its start if /dev/random is empty ("Not enough entropy in random pool"); the phone connects
  at its next try. Seen in the freshly booted guest. On the car: `cat /proc/sys/kernel/random/entropy_avail`, or hostapd `-e <file>`.
- WPA2 with PMF: AR9271 yes; RT5370 only with software encryption (nohwcrypt=1), so do not require PMF there.
- The modules depend on __FILE__ paths of ~/usbwifi/mac-build: build.sh gives identical files only with the same WORK folder.

**Which one to prefer:** RT5370 (more than 7 clients, no firmware rate control, small firmware); AR9271 if 7 clients are enough.
