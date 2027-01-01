# 8812au.ko - RTL8812AU (Edimax AC1200, USB 7392:a822) for kernel 4.14.133

**State: built, checked by reading and by the symbol/struct comparison, and run in an emulated car (QEMU) with a fake
adapter, see "Emulator". It has never met a real adapter, a radio or the car.**
A first review (6 findings, 3 of them major) is worked in, see "Changes after the review". A second, independent
review read those changes and the hotspot path; it found them correct and repaired three small leaks and a wait that was too short, see "Second review".
A third pass looked for every fault that was found in the sister drivers (8821cu, 8192cu, 8192eu), see "Third review".
A fourth pass took over three late repairs of 8192eu and looked for other ways to silence the hotspot, see "Fourth review".
A fifth pass looked up the last faults found in 8821cu, see "Fifth review"; an independent check of it repaired one more, see there.

## Source
- https://github.com/morrownr/8812au-20210820 at 4722250273e4316daf9d8688e9916ea94c36a5ff (Realtek v5.13.6-23-g232107d9b.20210820). Licence GPL-2.0.
- Why not aircrack-ng/rtl8812au v5.6.4.2: its vendor base is from 2019, without Realtek's fragment-attack fixes
  (CVE-2020-24586/24587/26139..26147) and the reassembly length check; it carries injection/monitor code we do not need;
  its tracker has open reports of "scheduling while atomic", lockups at unplug and rmmod, and a stack overflow.
  The chosen tree is maintained, and its maintainer reports a stable AP on arm64 (Raspberry Pi 4).

## Files
8812au.ko (strip --strip-debug, the one to ship), 8812au.ko.debug (same with DWARF, for decoding an oops),
0001.patch, build.sh (rebuilds both; two runs gave identical files), chk.txt (chk.py output), SHA256SUMS.
chk.py on the debug file needs a name ending in .ko: with ".ko.debug" modinfo finds no vermagic.

## Load order and use
- No other module needed (only cfg80211, built into the kernel). `insmod 8812au.ko`, no parameters.
- One netdev, "wlan%d": wlan1 while sprdwl_ng holds wlan0. Find it by the USB sysfs path.
- Firmware is inside the module, no file is read.
- Set the MAC while the link is down; it is programmed when the link goes up.
- Stop: end hostapd, link down, rmmod.
- insmod returning 0 does not mean that there is a netdev: a failed probe (memory, firmware, USB) only shows in the
  kernel log. Wait a few seconds for the netdev; if none comes, rmmod and try again.
- While the AP runs /sys/class/net/<if>/carrier is 1. When the adapter is lost the driver closes the interface: hostapd
  prints INTERFACE-DISABLED, `ip link set up` is refused (EIO). End hostapd, rmmod, insmod, start again.
- hostapd that was killed (not ended) leaves the interface in AP mode: a new start works, `ip link set down` first is best.
- hostapd: driver=nl80211, up to 2.10 (2.11 breaks WPA2 AP mode with this driver, upstream issue 41). Use CCMP, not TKIP.
- Set country_code: with the kernel's world domain "00" channels 12 and 13 may not be used for an AP.

## Configuration changed
AP mode, cfg80211 station events, 802.11w and NAPI on. Off: P2P, TDLS, bridge extension, roaming, power saving
(power_mgnt and ips are 0), PHY parameter files, beamforming, global UI pid. Already off upstream: CONCURRENT_MODE, MP,
monitor, USB autosuspend, WoWLAN, /proc debug. Log level: errors. Compiler warnings that upstream hides are visible again.

## Code changed (0001.patch)
Reachable by radio, before or without association:
- a protected auth frame shorter than its ICV gave WEP decryption a length of about 4 GB (memory overwrite);
- minimum lengths for every frame type, action frames, decryption, MIC check, header conversion; RX descriptors must be inside the USB transfer;
- protected management frames: length underflow and two double frees; fragmented management frames are dropped;
- information element and WPS parsers never read past the end (upstream issue 74).
From user space:
- private ioctls (including Android private commands) and vendor commands removed; no file access and no signals from the driver;
- beacon from hostapd checked (SSID, HT, WMM and total length); the driver's only interface cannot be deleted through nl80211.
Stability:
- a regulatory change that timed out was run twice on one allocation (use after free);
- probe failure, failed firmware download (link up now fails with an error), failed URB submit (queue counters);
- musb reports a lost OUT transfer as -ETIMEDOUT: the driver gave up the adapter at the first one, now see "Third review" 1;
- a transmit frame buffer leaked for packets shorter than an Ethernet header;
- no suspend/resume callbacks: the USB core unbinds at system suspend and probes again at resume.

### Changes after the review
1. Stations freed while still on the list of associated stations (endless loop or corrupted list; needs a station that
   comes back at the wrong moment): rtw_free_stainfo() takes the entry off every list and runs only once per station; a
   leave event that is overtaken by a new association no longer frees the new one; an entry being freed is not linked
   again; the expiry of auth entries checks again under the lock; a forged auth frame cannot free an 802.11w station.
   A station that associates again starts with an empty receive reorder window.
2. Receive buffers: 31744 bytes, so one block of 32 KB each (before: 64 KB with the overhead). 12 are allocated at
   insmod, none later. Fewer than 4: the probe fails with an error. A transfer that cannot start is tried again; when
   none is running for about 8 s the adapter is reported as lost. If none can start at link up, link up fails. The
   longest frame announced to stations now fits behind the 20 KB aggregation limit.
3. Lost adapter: link up and AP start fail with EIO, the interface is closed (third review), one error line is logged.
   AP start reports a failed, dropped or timed out command (wait now 20 s, was 2 s, and the result was ignored).
4. Both tasklets are killed at removal, before their memory is freed.
5. No memory for a frame copy: the frame is dropped. Before, it pointed into the USB buffer already in use again.
6. AP stop: a failure is logged (cfg80211 is still told that it stopped), and a small leak is closed.
Found on the way: a timer stayed armed in freed memory when the driver data could not be allocated at probe.

### Second review
Read: the changes above, removal, failed probe and unplug, and the hotspot path from link up to a second start.
No crash, deadlock or double free was found in them. Repaired (each is a slow leak that ends in a silent stop):
1. rtw_free_stainfo(): management frames in the send queue of a station were freed without their transmit buffer
   (32 exist; without one no beacon, auth or assoc response can be sent). Needs a station that is removed while
   its waiting management frame is about to be sent.
2. rtl8812au_hal_mgmt_xmitframe_enqueue(): the same leak when the station disappears while it wakes up.
3. recv_func_posthandle(): a frame put together from fragments, but outside the reorder window, was not freed (an
   already free entry was freed again instead). 256 of them, all from an associated station, stop reception.
4. AP start and stop wait 20 s for the command thread (was 5 s). Seen in the emulator with slow USB: the AP came up
   after roughly 9 s, but the start had already been reported as failed. A lost adapter ends the wait at once.

### Third review
The 32 faults found in the sister drivers were looked for here. 18 were repaired already or cannot happen, the others
were there in whole or in part and are repaired:
1. USB errors: 16 failed bulk transfers that also last 2 s end the driver (before: 5 in a row, a few ms). Receive buffers
   that failed start again after 20 ms, a halted endpoint is cleared. When the driver gives up it closes the interface,
   so hostapd notices; only rmmod/insmod or a new plug brings the adapter back. Retries of register accesses pause (10 ms, growing).
2. Stations were freed by the command thread while the receive tasklet could use the entry (expired authentication, leave
   event, AP stop): the tasklet is held during the check and the freeing.
3. A stop that overtakes a queued start: the start fails now instead of reporting an AP that is not there. A "station
   joined" event after a stop is dropped silently (before: warning with a call trace).
4. An auth frame with our own MAC as sender is refused; a station that was thrown out loses the "has a key" mark.
5. The answer of a sleeping phone to the keep-alive counts as activity (hostapd removed it after 300 s).
6. A beacon that is too large no longer costs a transmit buffer. Memory for received frames is not waited for with
   interrupts off. More endpoints than the arrays hold: the adapter is refused. Receive buffers handed back at a stop are kept
   for the next start.
Found while testing, not in the sisters' list:
7. After hostapd was killed and the link went down, every AP start failed until the interface type was changed (the mode
   in the driver was reset, the type in cfg80211 was not). The start sets the mode again.
8. A chip that answers 0xff to everything held `ip link set up` (and with it the rtnl lock: all network settings of the
   unit) in an endless loop in rtl8812au_hw_reset(); now at most 1000 rounds.

### Fourth review
Taken over from 8192eu:
1. **Forged fragments silenced the hotspot (seen in the emulator with the version before: 0 of 6 pings answered in each round, all
   256 receive frames held).** Any plain data fragment that looks like EAPOL was kept. Now plain fragments are dropped in a
   protected network, and only the next fragment of the waiting frame is kept. Real frames in three fragments arrive, also
   during the attack.
2. The timer of the reorder queue went on every 50 ms after a station had associated again (seen: it ran in 13 of 28 looks,
   now in none). It is stopped, and fragments of the old association are dropped (CVE-2020-24586).
3. A management frame of an 802.11w station with a wrong TKIP MIC was freed twice. Found by reading, never run.
Found while looking for other ways:
4. Fragments with a group address or our own MAC as the sender collected at entries that nobody frees: 255 of 256 receive frames
   were gone until the hotspot stopped (seen). Such senders are refused.
5. Management frames for a sleeping station keep one of 32 buffers until it wakes. Forged requests in its name took all of them
   (seen: 0 left), then no station could join. At most half may wait now.
6. Forged ADDBA requests kept the command thread busy up to 1.6 s each, without a limit on waiting ones: no keys, no beacon
   changes, no new stations, long after the attack (seen). At most 4 may wait, and for a sleeping station the thread does not wait.
7. Stations that associate without knowing the password were each checked up to 4 times 1.6 s: with a full station table no
   client could join for more than 45 s after the attack (seen). A silent station without a key now leaves at once.
8. **hostapd killed while the link came up: every later start failed until rmmod (seen, also with the version before).** The
   failed start had switched reception off and nothing switched it on again.
9. A probe answer that is too large lost a transmit buffer. Messages that frames can cause are limited in number.
10. rmmod or unplug waited for the reorder timers while holding a lock that such a timer needs: a deadlock was possible (reported by
   the checking kernel; as in the version before; never seen to happen). Solved as in 8821cu.

### Check of the fourth review
Somebody else read the changes again, built the package from the upstream commit (identical files) and ran the shipped 8812au.ko on
the exact kernel. No mistake was found, the code is unchanged. New tests:
- Fragments of real clients in eight ways: plain sequence, every fragment repeated, a new frame before the old one ended (same and other
  traffic class), first fragment lost, other frames in between, forged plain fragments in between, ten fragments: 240 of 240
  pings answered. The version before the fourth review lost every ping with forged fragments in between.
- The simulated client now decrypts what the driver encrypted itself and checks the MIC: under 14 kinds of forged frames 18 of 18 pings
  are answered. The losses seen before came from the simulation.

### Fifth review
The last nine faults found in 8821cu were looked up here. "Former" = the module of the fourth review in the same test.
Repaired:
1. **One forged frame silenced a client (shown: 0 of 6 pings answered afterwards).** A block ack request moved the receive window by up
   to 2047 frames, and the client's good frames were dropped as old. One plain EAPOL frame far ahead did the same. Block ack requests are now
   ignored (the reorder timer does their work within 50 ms), and frames without protection do not go through the reorder queue of a
   protected network.
2. **Reorder queue.** Frames of block ack sessions with gaps in their numbers waited until hardly any receive frame was left for the others (shown with
   forged EAPOL frames: 4 of 256 free, client 1 got no answer any more while it lasted; now 256 free, 111 of 112 pings answered). A client
   that has the passphrase can do the same (shown: 39 free; now never below 64).
   Now, with fewer than 64 receive frames left, no frame waits, neither for a missing one nor for its other fragments.
3. The hotspot's own station entry (number 64) was cleared one place behind a table, and gave a kernel warning if the address had changed
   meanwhile. Only after a failed start. Found by reading, not seen in a test.
Already repaired in the fourth review, tested again with the former module:
- Type "AP" set but the hotspot not started, then link down: four ways in the former and this module, in this one also hostapd killed at eleven
  moments between 0 and 600 ms. Every later start served its client.
- rmmod and unplug wait for the reorder timers without the station lock: the former module on the checking kernel (client associates again under load, then unplug)
  gives no report of a wrong lock order, this one neither.
- Session requests: at most 13 commands were waiting. Management buffers: 16 of 32 stay free. Clients are served and can join.
Not in this chip's code path: the kernel warning per damaged chip report (only newer chips; core/rtw_odm.c), and the gain table read out of
range (the 8812A uses no table for it, its index has 3 bits).

### Check of the fifth review
Somebody else read the changes, built the former package from the upstream commit (identical files) and tried to break it. One real mistake,
repaired; the rest is unchanged:
- **Point 1 of the fifth review did not hold during the handshake (shown with the former module: the client joined, then got no answer:
  0 of 20 pings, now 20 of 20).** Whether a frame without protection stays out of the reorder queue was decided by the key of the station,
  and during the handshake it has none yet. One forged session request and one plain EAPOL frame 2000 ahead in that moment moved the window, and
  the first 2000 protected frames of the client in this traffic class were dropped as old. Now the cipher of the network decides, as in
  8821cu. File `core/rtw_recv.c`, `recv_indicatepkt_reorder()`.
- The runs on the checking kernel named under "Already repaired" (rmmod and unplug, reorder timers) prove little: where it was counted, no reorder timer fired.
  Repeated with frames missing before each new association: the timers fired (3 times), then rmmod, no report. The same test had reported the fault
  before the fourth review repaired it.

Function: get_station and dump_station give bytes, packets, failures, inactive time, signal and TX/RX rate.

## Limits
- A station that vanishes while asleep, during a heavy UDP stream to it, can hold almost all 256 transmit frames:
  the others then get nothing until it is removed (about 12-20 s by reading). Vendor design, not changed.
- While somebody floods the hotspot with associations of invented stations, the 64 places are full and real clients rarely get
  one. Afterwards the places are free again within seconds. Forged frames can also put a client to sleep or stop its aggregation.
- Under forged protected frames the driver encrypts in software for a while (vendor design). A client that checks AES-CCMP as
  a real one reads all of it, see "Check of the fourth review".
- Duplicates are recognized by the sequence number before decryption, whatever the retry bit says (vendor design): who guesses the next
  number of a client at the right moment can make the hotspot drop that frame. As in the versions before.
- Without block ack requests a lost frame costs up to 50 ms (the reorder timer).
- Two frames in fragments of one client at the same time (two traffic classes): only the one that started last arrives (by reading).
- 64 stations at most. DTIM period in the beacon is always 1.
- 5 GHz: VHT elements of hostapd are not used as given (VHT only with rtw_vht_enable=2). 2.4 GHz 20/40 MHz HT is the intended use.
- Built only for vermagic "4.14.133 SMP preempt mod_unload modversions aarch64" and the car's symbol CRCs.

## Open risks
- Not tested on hardware. First load should be done with the car parked: an oops restarts the head unit.
- After lasting USB errors the interface is closed and stays dead: rmmod and insmod. The driver does not reset the adapter
  itself, and the chip is not switched off: it may go on sending beacons until it is unplugged or loaded again.
- A hidden SSID (ignore_broadcast_ssid=2) can be taken over as all zeros from a later beacon change. Use 0 or 1.
- After suspend/resume the netdev is a new one: hostapd must be started again.
- insmod needs memory in pieces of 32 KB: at least 4 of 12 receive buffers, and the transmit buffers. On very
  fragmented memory the probe fails: insmod succeeds, no netdev appears.
- Current at high TX power on the head unit's USB port is unknown; a voltage drop looks like an unplug.
- Upstream issue 54 (oops after 2-3 days, no trace given) has no known cause. Point 1 above could be it; that is a guess.
- Stations without 802.11w can be disconnected by forged frames, as on any AP.
- Vendor code of this size surely has more faults than the ones found here.

## Emulator
~/usbwifi/vm, exact kernel (A) in QEMU, this 8812au.ko, fake adapter over USB/IP that answers registers and plays two
WPA2 stations; hostapd with a password file. Done there, without a warning or an oops:
insmod and rmmod 20 times (that run with the build before repair 4); AP start (about 1 s), two stations join (4-way handshake), ping both ways (20 of 20 with
1400 bytes), a station leaves and returns many times, stop, new MAC, second start, stations again, adapter pulled out
with the AP running, rmmod. The fake says nothing about radio, calibration, speed or the car's USB controller (musb).
- Third review, its 8812au.ko on the exact kernel: insmod/rmmod 20 times; AP with two stations; traffic while hostapd ends,
  the link goes down, rmmod, unplug; one station leaving again and again under load; 8 quick stop/starts with a killed
  hostapd between them; bursts of USB errors, lasting errors, reload; adapters that fail in the probe or while the link goes
  up. Nothing found.
- The same source on the checking kernel (B: KASAN, list, timer, sleep-in-atomic, lock order and URB buffer checks): the same
  tests. Nothing found. An adapter that dies while the link goes up was only tried on the exact kernel.
- Until the first encrypted frame of any station has arrived, the driver encrypts in software (vendor design).
- With an extremely slow USB (10-30 ms per register access) commands pile up; start and stop then take seconds.
- Fourth review, this 8812au.ko on the exact kernel, nothing found: fragment flood (three-part fragments of real clients arrive
  during it), 14 kinds of forged frames, ADDBA requests in the name of a sleeping client, a client that associates again under
  load, two clients with traffic, 10 quick starts and stops, disable/enable, a client leaving under load, unplug, rmmod, failed
  probes, USB errors, insmod/rmmod 20 times. With the build before point 10 (only the removal differs): also joining without
  the password, fragments with odd addresses, random frames.
- The same source on the checking kernel, shorter: the same kinds of test without the USB errors and the random frames. Nothing found
  after point 10.
- **Fifth review, this 8812au.ko on the exact kernel**, nothing found: type AP set without a start in five ways and
  hostapd killed at eleven moments, each with a normal start afterwards; quick stops and starts, disable/enable; 11 attacks of 6 to 20 s by
  frames without a key and two by a client with the passphrase (client 1 served, client 2 can join afterwards); genuine fragments in eight ways;
  fragment flood; forged and random frames; a client that associates again under load, also with unplug; a client leaving in the middle of a
  download, 3 rounds; much traffic with stop, link down, rmmod, unplug; USB errors; failed probes of 8 kinds; 20 times insmod and rmmod.
- The same source on the checking kernel, each lock with a class of its own for lockdep: the same kinds of test,
  shorter, 4 attacks, 3 kinds of failed probe, 10 times insmod and rmmod, without the USB errors and the eight kinds of fragments. No report of
  KASAN, UBSAN, lockdep, list, timer, sleep or URB buffer checks.
- **Check of the fifth review, this 8812au.ko on the exact kernel**, 19 runs, nothing found: the attack during the handshake; the start scenarios (two
  scripts); two clients with traffic, also with forged frames and a fragment flood; genuine fragments in eight ways; quick stops and starts, disable/enable;
  a client leaving during a download; much traffic with stop, link down, rmmod, unplug; a client that associates again under load, then
  unplug; block ack requests and EAPOL frames far ahead, sessions with gaps with and without the passphrase, forged associations; failed probes of 8 kinds; 20 times
  insmod and rmmod.
- The same source on the checking kernel, 8 runs, no report: the attack during the handshake, a client that associates again under
  load (with reorder timers firing; also with unplug), type AP without a start, a client leaving under load, traffic with stop, link down, rmmod and
  unplug, fragment flood, 3 kinds of failed probe.
- The simulated adapter never confirms a frame, so waits for a confirmation always take their full time there.

## chk.py
RESULT OK. The one struct shown as different, kernfs_node_id, is a union: pahole prints no size line for it, so chk.py
reads on into the next struct. The definition in both modules is identical (8 bytes).

## Late repairs: floods of the command queue (29 December 2026)

Forged frames of a stranger could queue commands without a limit. Memory use grew as long as the
flood lasted, and new clients were kept out. Measured in the emulated car (kernel A) with about 800
forged frames per second for 15 seconds, before and after:

- Requests to join: 5845 commands waiting before, about 64 now. While 64 or more commands wait,
  authentication and (re)association requests are ignored; a real client asks again.
- Power save (asleep, awake, again and again): 6104 before, a few now. A beacon update is
  skipped while two of them wait or run: the waiting one sends the beacon as it is then.
- Operating mode changes (VHT) are ignored while 64 commands wait; the SM power save command, which
  does nothing in this build, is not queued any more.
- A lock was released without being held if a signal arrived while waiting for it
  (mutex_lock_interruptible() with an ignored result): now mutex_lock().

Known and left: a forged end of a block ack session (DELBA) costs one command per frame while data
flows to that client. In the same test nothing piled up.

