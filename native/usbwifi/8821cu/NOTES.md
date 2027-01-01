# 8821cu.ko - RTL8811CU / RTL8821CU USB (0bda:c811) as a hotspot, kernel 4.14.133 arm64

Checked by reading, by comparing with the car's kernel, and in an emulated car (QEMU, the car's kernel source and config)
with an imitated adapter, see "Tried in the emulator". It has **never seen a real adapter**, nor the car.

## Source
- https://github.com/morrownr/8821cu-20210916, commit `bda65aac150d2cde0df9603206eec23a6f3b77c4` (2026-08-21),
  Realtek driver v5.12.0.4-1-g9241a6516.20210916_COEX20200730-5151, plus `0001.patch`.
- Licence: GPL v2 (Realtek file headers, `MODULE_LICENSE("GPL")`). Whoever distributes the .ko must offer the source:
  the commit above and `0001.patch` are that source.
- Why this one and not 8821cu-20210118 (driver v5.12.0-16, last commit 2022-04, stops at __DATE__ in rtw_debug.c): it compiles unchanged with
  clang 9 on 4.14.133; it has the FragAttacks fixes (CVE-2020-24586/24587/26139..26147 group), A-MSDU and
  defragmentation length checks, the MAC change that also reaches the chip, the client-isolation fix, the halrf
  out-of-bounds fixes (upstream issues 18, 19); it is maintained and has an issue tracker.

## Files
- `8821cu.ko` stripped (load this one), `8821cu.ko.debug` the same code with debug info (to decode an oops),
  `build.sh`, `0001.patch`. `build.sh` run twice gives the same bytes.

## Load
- `insmod 8821cu.ko`, no parameters. No other module needed: only built-in cfg80211 and usbcore. No firmware file: the
  firmware is inside the module. (The driver of another adapter, or sprdwl_ng, may be loaded or not.)
- One net device, name `wlan%d` = the first free number. With sprdwl_ng loaded that is wlan1; without it, **wlan0**:
  always find it by the USB sysfs path.
- MAC: `ip link set <dev> address ..` while the link is down (refused while it is up).
- Stop order: end hostapd, link down, rmmod.
- If hostapd was killed, or ended itself in the middle of a start ("could not process SIGINT or SIGTERM in two seconds"),
  the AP goes on in cfg80211 and the next hostapd says "Could not set channel for kernel driver" (EBUSY). `ip link set
  <dev> down` and `up` before the next start ends it. It is safe to do that always. Not a fault of this driver.
- hostapd: `driver=nl80211`. The driver does authentication and association itself (AP SME in the driver);
  hostapd does the 4-way handshake, so several passphrases by `wpa_psk_file` work as usual.
  hostapd must not ask for a second interface (`bss=`) or `interface add`.
- Set `country_code`. Without a country the adapter's efuse plan or 0x7F counts, where channels 12 and 13 are
  no-IR (no hotspot there). The country is global in cfg80211, so the car's own Wi-Fi sees it too. If the efuse
  forces a plan, the country is ignored.
- hidden network: `ignore_broadcast_ssid` 1 and 2 both handled.

## USB ids
0bda: c811 8811 b82b b820 c821 c820 c82a c82b 2006 8731 c80c; 7392:c811 (interface class ff/ff/ff).
An adapter that first appears as a CD drive `0bda:1a2b` needs an eject (what `usb_modeswitch -KW -v 0bda -p 1a2b`
does) and then comes back as c811. The module does not do that.

## Changes in 0001.patch
Configuration
- Off: P2P, monitor mode, power saving (LPS and IPS defaults are "active"/"none"), layer-2 roaming, br_ext, LEDs,
  beamforming, 802.11k with ACS, random scan MAC, parameter files, signals to a "UI" process.
  Already off upstream: concurrent mode, MP mode, USB autosuspend, WoWLAN, debug /proc.
- Log level: errors only. Country from cfg80211 is used (`CONFIG_RTW_IOCTL_SET_COUNTRY`).
- `WIPHY_FLAG_PS_ON_BY_DEFAULT` cleared: cfg80211 would otherwise switch power saving on by default.
Attack surface
- Not compiled any more: `ioctl_linux.c` (wireless extensions, private ioctls, the hostapd ioctl of upstream issue
  220 = heap overflow), `rtw_android.c`, `rtw_proc.c`, `nlrtw.c`, `rtw_cfgvendor.c`, `rtw_rhashtable.c`.
  `hotspot_stub.c` has the four functions that the rest still calls; every ioctl gives EOPNOTSUPP.
- No file access from the kernel (no filp_open, kernel_read, kernel_write, kern_path), no kill_pid.
- `update_bcn_wps_ie()` bounded as well, although nothing can set that data now.
- Adding and deleting interfaces removed (upstream issues 63, 151: hang with the RTNL lock held).
Bugs fixed
- `_lok_one_shot_8821c()`: the counter was 8 bits wide and compared with 50000, so the calibration loop never ended
  when the adapter was pulled out or did not answer. It now ends (0.5 s and more, busy waiting).
- Beacon data: too short or too long data is refused (length underflow); SSID element longer than 32 bytes refused;
  HT element only with its exact size; an all-zero SSID in a later beacon change no longer erases the real name.
- `HT_caps_handler()`: copy bounded to the size of the target.
- Management frames from user space bounded to the size of the transmit buffer.
- No memory for a received frame: frame dropped instead of cloning the USB buffer.
- Failed probe: net device no longer freed twice.
- Uninitialised values: scan back channel, block-ack start sequence, IQK result. Two functions that followed an
  uninitialised pointer removed (unused). `||`/`&&` mix-up in a DPK message.
- MAC change before the first `up` only stores the address; the chip gets it at start (it has no power before).
USB errors and teardown (after the review of the first version)
- A failed bulk transfer no longer ends the hotspot. One failed TX transfer (musb: three bus errors in a row =
  -ETIMEDOUT) or five failed RX transfers in a row, which one burst of noise can cause within a millisecond, marked the
  adapter as removed for good. Now that frame is lost and work goes on; a failed RX buffer is submitted again after
  20 ms. The adapter is given up only when errors go on for 5 s without one good transfer in the same direction.
- An RX buffer that could not be submitted (no memory, no DMA mapping) is tried again after 20 or 100 ms. Before, it was
  lost until the next insmod.
- A dead adapter is visible: `carrier` goes to 0 within 2 s and the interface is closed (see the third pass below),
  `ip link set up` gives ENODEV, setting the AP type and start_ap give errors. Before, a new hotspot start on a dead
  adapter succeeded at every step.
- A start_ap or type change whose driver command could not be queued gives an error (it was ignored).
- A failed `up` stops the threads and transfers it had started, so that a second attempt does not submit active ones.
- Firmware download failure: register dump with a 10 s sleep under the RTNL lock removed (`_debug_dlfw_fail`).
- Both tasklets and the new retry timer are stopped before their memory is freed (rmmod, unplug, suspend, failed `up`).
Second review (a different reader: the repairs above, the station list, received frames, probe, the whole hotspot path)
- Station list. `rtw_free_stainfo()` left a station linked in `asoc_list`: the next user of the slot made the list
  endless (hang under a spinlock). It now unlinks it, and freeing the same station twice (receive tasklet and driver
  thread) does nothing the second time. A late "station left" event, the authentication time-out and stop_ap free only with
  the receive tasklet stopped, and the event only if the station has not come back in the meantime.
- A forged authentication frame no longer throws out a station that uses 802.11w and has its key.
- A station that associates again without having left starts with an empty receive window (its first frames,
  the handshake among them, could be dropped as old).
- Received frames: an authentication frame with the "protected" bit and hardly any content gave a negative length to the
  WEP decryption, which then overwrote memory far behind the frame. Any sender in range could do that, without a password.
  Protected authentication frames are now accepted only with a WEP key, and length checks were added for all frame types,
  the software ciphers, the MIC and the conversion to Ethernet.
- A protected management frame that could not be decrypted was used after it was freed and freed twice. Fragments of
  management frames are dropped (they were freed twice as well). A frame refused by the reorder queue is freed once.
- Failed probe: the signal timer, started before the failure, kept running in freed memory.
- Register requests: all 10 tries used to run within a millisecond, and 5 failures in a row mark the adapter as dead,
  so one short burst of noise ended the hotspot. Now there is a pause of 10, 20, 30 .. ms between the tries.
- Leaks: management frames waiting for a station that left lost their transmit buffer (there are 32), also when the frame
  could not be queued; a beacon that is too large; the stored auth/assoc frames of a station; the stop_ap command.
- No memory while the TIM is updated: the old beacon stays (it got a garbage tail).
- Stop and new start in quick succession (found in the emulator): stop_ap and start_ap waited 2 s for the driver thread and
  then reported success in any case. A stop that ran later undid the new start: hostapd said AP-ENABLED, but
  no station got an answer. They now wait up to 20 s, a start that did not finish gives an error, and
  a start command that is out of date is refused.
- No kernel warning any more for a station that was just joining when the hotspot was stopped.
Third pass (every fault that was found in the drivers of the other adapters looked up in this one)
- Dead adapter: the driver now closes the interface itself, within 2 s after it gave the adapter up, whatever the reason.
  hostapd does not look at the carrier; now it logs `INTERFACE-DISABLED` (it goes on running, the next `up` fails).
- The send endpoint stalls (EPIPE): only the frame was lost, but a stalled endpoint stays stalled, and answers on
  the other endpoints hid it: one traffic class was silent for good. Now the adapter is given up at once, as for receiving.
- The reason of every give-up is in the kernel log ("... adapter given up").
- A station in standby that only answers the driver's keep-alive frame: this did not count as a sign of life, so hostapd
  threw it out after 300 s. And the driver asks after 60 s of silence instead of 6 s: 4 frames without
  an answer in about 8 s end the connection, and a sleeping phone does not hear each of them.
- The adapter's descriptor names more endpoints than the driver has room for: it wrote behind its tables.
- Memory was requested in a way that may sleep while a spinlock was held or interrupts were off (only an interrupt itself
  was recognised).
- Send queue: with all 256 send frames in use, the driver read the number of the queue to wake from a frame that another CPU could
  already have taken again. The wrong queue was woken, the right one stayed stopped.
- Channel plan command: after a 2 s time-out it was run a second time, at the same time as the driver thread.
- A start command or a "station joined" event that comes after the hotspot was stopped is dropped without a kernel warning.
Fourth pass (three late finds in 8192eu looked up here, then every way in which frames sent without the passphrase can use up a
store of the driver). All of these faults were in the module of the third pass; "shown" = seen in the emulator with that module.
- **Fragments (shown: the hotspot fell silent).** Plain fragments that look like EAPOL were kept without limit until all 256
  receive frames were used. Now only the next fragment of the frame that waits is kept, with the same protection.
- **Block ack requests (shown: one single forged frame, and the client got nothing any more).** The request moved the receive window
  by up to 2047 frames, and the client's good frames were dropped as old. One plain EAPOL frame far ahead did the same.
  Block ack requests are now ignored (the reorder timer does their work within 50 ms), and frames without protection do not go
  through the reorder queue of a protected network.
- **Reorder queue (shown: all 256 receive frames used, no traffic).** 16 sessions with gaps in the numbers kept every frame.
  Unprotected frames no longer get there; and with fewer than 64 receive frames left no frame waits, neither for
  a missing one nor for its other fragments. The reserve
  also holds against a client that has the passphrase (lowest value seen: 63 free, before: 0; that client was served again afterwards
  with the former module too).
- **Requests for a block ack session (shown: 8 s of forged requests, then no client could join for more than 2 minutes).** Each answer
  to a station that does not acknowledge keeps the driver's command thread busy for more than 100 ms, and the requests were queued
  without limit; keys, joining and leaving wait in the same queue. Now 8 may wait, further ones are dropped (a client asks again).
  For a sleeping station the answer is sent once instead of three times half a second apart.
- **Management buffers (shown: all 32 used, up to 0 free for more than 100 s).** Answers to a station that seems to sleep were kept
  without limit. Now 4 per station, and none when fewer than 16 are free; the others are sent at once.
- Station associates again: its reorder timers are stopped (shown: they ran on every 50 ms for ever, once per session).
- A management frame of an 802.11w station with a wrong TKIP MIC was freed twice. That check is no longer done for management frames;
  protected management frames of TKIP stations are refused (802.11w does not have them).
- **The hotspot could not be started any more (shown, also with the car's config).** hostapd ended after it had set the type "AP" and
  before the start, then `ip link set down`: the chip and half of the driver left AP mode, the type stayed, and every later start was
  refused ("Failed to set beacon parameters") until rmmod or type "managed". The start now sets the mode again.
- rmmod and unplug: the reorder timers were waited for with the station lock held, and a running timer may wait for that lock: both CPUs
  would hang (reported by lockdep, never seen to happen). The lock is not needed there.
- The hotspot's own station entry (number 32) was cleared one place behind a table after a failed start.
- Damaged reception report of the chip: a kernel warning per frame, and a gain read up to 7 bytes behind its table. Both only from the
  chip, not from a sender.
- Looked at and left: the station table (32). Forged authentications and associations fill it, but the entries go after 6 s, or
  when hostapd ends the handshake: seconds after the last frame clients get in again. While such an attack goes on, nobody new gets in.
  The 256 send frames: a client that seems to sleep during a download holds many of them for at most about 2 s.

get_station
- Added: rx/tx bytes, tx and rx rate; station dump now has the same data as a single request.
  TX rate = last report of the firmware; RX rate = last unicast frame, short guard interval not known, width = the
  negotiated one. Signal = Realtek percentage turned into dBm (rough, about +-5 dB).

Final run (one more repair):
- **An adapter that answers with the number of another chip of the family (loose plug, dying adapter) restarted the head unit.** The driver
  took the number, got a table of functions whose entries for that chip are not in this module, and jumped to address 0. Seen with random
  answers in the checker kernel, and with this package's former module each time on the car's config when the number was 8822B. Now every
  number but that of the 8821C ends the probe ("Chip id ... is not a 8821C"). File `hal/halmac/halmac_api.c`.
Independent check of the fourth pass (one more repair, the last change of this package):
- **Block ack requests, the rest of it (shown: the client joined, then got no answer: 0 of 20 pings).** Frames without protection stay out of
  the reorder queue; that was decided by the key of the station, and during the handshake it has none yet. One forged session request and one
  plain EAPOL frame 2000 ahead in that moment moved the window, and it stayed there: the first 2000 protected frames of the client in this
  traffic class were dropped as old, unless the client asked for a session itself or joined again. Now the cipher of the network
  decides. File `core/rtw_recv.c`, `recv_indicatepkt_reorder()`.

## Tried in the emulator
Guest: the car's kernel source and config (arm64, 2 CPUs), or the same source as a checker kernel (KASAN, lockdep, object, list and
sleep checks). The adapter is a program that answers register requests, takes the frames and plays the stations. The radio, real
timing and the musb controller are not covered.
- **The module of the fourth pass** (without the last two repairs), car's config; "former" = the module of the third pass in the same test. Attacks of 6 s, about 550 frames/s,
  two WPA2 clients. "Good" = client 1 gets answers and client 2 can join when the attack is over.
  - Plain EAPOL fragments while both clients send in 3 fragments: former 0 of 6 pings and silent; now 6 of 6, three rounds.
  - Sessions + plain EAPOL with gaps, one block ack request 2000 ahead, one EAPOL frame 2000 ahead: former client 1 silent afterwards; now good.
  - Session requests for a sleeping station (8 s): former client 2 got in only 129 s later; now good. For a station that never acknowledges:
    former more than 6000 commands queued (that run was ended by hand); now good, at most about 30.
  - Random block ack requests, floods of authentications, of associations, in the name of client 1: now good. (A first version that only limited
    the block ack requests failed the first of these. That is why they are ignored.)
  - Client 1 associates again 25 times under load: served, 0 timer runs in 5 s of rest (former 96).
  - Two clients with traffic, hostapd killed, new start, unplug while running, rmmod; forged frames; client leaves in the middle of a download;
    floods with stop, link down, unplug; quick stop and start; dead, stalled, halted adapter and unplug under load; failed probe
    (8 kinds, before and after insmod); 20 times insmod and rmmod: no failure, no kernel warning.
  - Type "AP" set, link up, link down, then start: former 4 of 5 variants refused; now all served.
  - Random receive descriptors: no failure, no kernel warning.
- The same source in the checker kernel: fragment flood with genuine 3-part fragments, sessions with gaps from a client with the passphrase, session requests
  for a sleeping station, random block ack requests, joining in the name of client 1, associating again under load (also with unplug), forged and
  random frames, two clients with traffic, client leaves, floods, quick stop and start, type AP without start, dead and halted adapter, unplug,
  failed probe, 5 times insmod and rmmod: no failure, no report of KASAN, lockdep or UBSAN.
- Not tried: 802.11w with TKIP (the double free, only read), a real adapter, the radio, and real clients that send block ack requests.
- Limits: while somebody sends forged frames, clients can be disturbed and new ones kept out. A forged authentication or association
  throws out a client that does not use 802.11w. Without block ack requests a lost frame costs up to 50 ms.
- The module of the third pass, car's config, all without a kernel warning or error:
  - insmod with the adapter (firmware download included), AP start, two stations with WPA2, ping both ways, stop, new MAC, second start,
    adapter pulled out while the hotspot runs, rmmod.
  - Station leaves in the middle of a download (8 floods in four traffic classes, thousands of frames dropped for lack of buffers), 6 rounds: the
    other station is served in all four classes afterwards.
  - Much traffic both ways, then: normal end, hostapd stopped, link down, rmmod, adapter pulled out.
  - Stop and start without a pause, 6 rounds; hostapd ended 0 to 0.9 s after its start; kill -9; link down under a running AP: traffic each time.
  - Adapter fails while the hotspot runs (no answer, stall, pulled out, stall on a send pipe, stall on the receive pipe, every send fails):
    hostapd logs INTERFACE-DISABLED within 10 s, the interface is closed, rmmod is clean, and the next adapter runs.
  - Standby station that only answers the keep-alive frames: still connected after 700 s, idle time never above 60 s. A station that does not
    answer: dropped after 72 s. Up to 7 endpoints more than the real adapter has: works.
  - Attack (about 560 forged authentication frames, 1600 random or damaged received transfers in 40 s, three stations): hotspot kept working.
  - Failed probes: no answer, stall, 0xff, 0, random, short answers, pulled out after 40 and 400 requests, empty efuse; adapter before or
    after insmod. 20 times insmod + rmmod.
- For comparison, the version before the third pass: the standby station was thrown out after 5 minutes; with a stalled receive or send pipe the
  interface stayed up and hostapd was not told.
- The same source built for the checker kernel, the same kinds of test: no memory, list, object, sleep, bounds or lock order error. For lockdep the
  locks of that build have a class of their own each (the driver makes them all in one function, which gives a false alarm).
- Seen on the way: with an adapter whose registers all read 0xff, rmmod gives one harmless kernel warning (rtl8821c_power_off).
- phydm_cck_rssi_8821c read up to 7 bytes behind a table on the stack when the signal data of a frame was
  damaged (a wrong signal value, nothing else): corrected.
- The module with the chip number repair (without the last one), car's config: five wrong chip numbers; hotspot with two stations, 4 rounds, and unplug; the same
  with random and with forged frames; seven kinds of broken adapters, adapter there before or after insmod; unplug and rmmod at ten moments of the
  probe; load with 6 ways of ending; faults while the hotspot runs; 20 times insmod and rmmod; the order of `vm/real.sh` with 5 ms for
  each register access. Checker kernel: the same in shorter form. No failure and no report.
- **This 8821cu.ko (sha256 11b07d14...)**, car's config, 18 runs, no failure, no kernel warning:
  - Forged session request and EAPOL frame during the handshake of client 2: served (the module before: 0 of 20 pings).
  - Flood of forged fragments, while each genuine packet comes in 3 encrypted fragments, each fragment twice (retry), a frame of another traffic class
    after each of them, and before each packet a first fragment that is never continued: 3 rounds, then unplug and rmmod.
  - EAPOL fragments in order, sessions with gaps, one block ack request or one EAPOL frame 2000 ahead, SA queries, data of unknown stations,
    associations in the name of client 1.
  - Two clients, hostapd killed, new start, unplug, rmmod; client 1 associates again under load, then unplug; type AP without start (5 variants);
    quick stop and start (2 tests); client leaves in the middle of a download (3 rounds, 4 traffic classes); much traffic with 5 ways of ending;
    failed probe (8 kinds, before and after insmod); 20 times insmod and rmmod.
  - Wrong chip number (8822B, 8822C, 8812F), adapter there before or after insmod: probe refused, rmmod clean. The module of the fourth pass:
    kernel panic at the first one.
  - Checker kernel, same source: the handshake attack, the fragment flood with the same genuine fragments (2 rounds, unplug), associating again under
    load with unplug, sessions with gaps: no failure, no report of KASAN, lockdep or UBSAN.
  - Not repeated with this module: dead, stalled and halted adapter while the hotspot runs, random receive descriptors, attack by a client with
    the passphrase, floods of authentications and associations.
- Not tested for lack of a way to provoke it: the wrong send queue woken, the channel plan command run twice (both found by reading).
- The messages `wait_halmac_event ... IQK` seen there come from the imitation (it does not calibrate).

## Limits
- One antenna (1x1), HT 20/40 at 2.4 GHz, VHT 80 at 5 GHz. USB 2.0.
- 32 hardware station ids, some for the driver itself: 10 stations are no problem, about 30 is the end.
- With a hostapd that only does HT, 2.4 GHz has no VHT elements. On 5 GHz the driver would add VHT by itself.
- No WPA3/SAE offload tests, no second BSS, no monitor mode, no WPS buttons, no private `DRIVER` commands.
- TX power comes from the efuse; by-rate and limit tables are off (upstream default), so the country does not lower
  the power.
- Suspend of the head unit takes the adapter's MAC down and up again; stations are lost. Restart the hotspot after
  a resume.

## Open risks (kernel with PANIC_ON_OOPS: any oops restarts the head unit)
- Never run with a real adapter. First load at a standstill, with the log kept (`dmesg -w` to a file), and try in this order:
  insmod + rmmod, insmod + up + down + rmmod, hostapd start/stop, pull the adapter out during traffic, 10 or more
  start/stop rounds.
- The adapter can still end up dead with the net device present: a stall (EPIPE) on a receive or send pipe, 5 failed register
  requests in a row (over at least 100 ms), or bulk errors for 5 s. Only rmmod + insmod (or replugging) helps. How to see it while hostapd runs:
  hostapd logs `INTERFACE-DISABLED` and goes on running, the interface is down, and the kernel log has "adapter given up" with the
  reason and "adapter is dead". Whoever starts hostapd must watch for this and reload the module. Do **not** rely on
  missing beacons (the chip may go on sending the last one by itself) or on the station list (it comes from memory).
  rmmod may not switch the radio off in this state; the next insmod + up should start it anew, or unplug it.
- A chip that still answers register requests but with nonsense (all 0xff), or whose radio or firmware hangs, is not noticed:
  no USB error, so the hotspot is silent and hostapd is not told. This driver has no check for it.
  Seen in the emulator only. Sign: no station stays connected. Help: reload the module.
- After a failed USB transfer the chip may misread the next one. The recovery is written from the source and has not been
  tried on hardware: pull and wobble the plug during traffic as one of the tests.
- musb host: the driver keeps several bulk-in transfers open plus aggregated bulk-out; not tested on this controller.
- A station's address can be used by anybody in a forged authentication frame to throw that station out (vendor design,
  same as any network without 802.11w). A station with 802.11w and a key stays.
- `phydm_phystatus.c`: the signal of CCK frames has a comparison that is always true for the 8821C (offset 100 instead of 102, at
  most 2 dB); left alone.
- Some `RTW_PRINT` lines (load, unload, country, suspend) are always logged; not per packet.
- Comments below the upstream issues could not be read (only titles and first posts).

## Compiler checks
- `build.sh`: no warnings, stack frames limited to 1024 bytes (the largest is 928).
- Once also built with the Makefile's -Wno-* lines removed and -Wconditional-uninitialized: 669 of these warnings, 652 of
  them one line in the kernel's own capability.h. The other 17 were read one by one: none is a real one in this
  configuration (13 are always set on the path that uses them, or not used then; 3 are in the unused monitor mode, 1 in an unused
  Bluetooth efuse write).

## Check against the car
`chk.py` on the module with debug info: vermagic equal, 168 imports, none missing, all CRCs equal in tree and car,
569 kernel structs shared with the car's own Wi-Fi driver. The one it lists as different, `kernfs_node_id`, is a
union whose size the script reads wrongly; the printed definitions are the same.

## Late repairs: floods of the command queue (29 December 2026)

Forged frames of a stranger could queue commands without a limit. Memory use grew as long as the
flood lasted, and new clients were kept out. Measured in the emulated car (kernel A) with about 800
forged frames per second for 15 seconds, before and after:

- Requests to join: 5671 to 11330 commands waiting before, about 64 now. While 64 or more commands wait,
  authentication and (re)association requests are ignored; a real client asks again.
- Power save (asleep, awake, again and again): 5143 before, a few now. A beacon update is
  skipped while two of them wait or run: the waiting one sends the beacon as it is then.
- Operating mode changes (VHT) are ignored while 64 commands wait; the SM power save command, which
  does nothing in this build, is not queued any more.
- A lock was released without being held if a signal arrived while waiting for it
  (mutex_lock_interruptible() with an ignored result): now mutex_lock().

Known and left: a forged end of a block ack session (DELBA) costs one command per frame while data
flows to that client. In the same test nothing piled up.

