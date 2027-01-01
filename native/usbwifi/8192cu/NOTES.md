# 8192cu.ko - RTL8192CU / RTL8188CU USB adapters as a hotspot (UMS512, Android 10, 4.14.133)

**State: compiled, matched against the car's kernel, read by several reviewers, and run in an emulated machine (QEMU) with the car's kernel and a simulated adapter. It was never loaded on a real device or with a real adapter, so nothing about its behaviour on hardware is proven.**

- Source: https://github.com/pvaret/rtl8192cu-fixes, commit e5c01a328d2a17f6e6553e30c9cf546076d61021 (2022-02-09), Realtek v4.0.2_9000.20130911
- Licence: GPL v2 (sources and patch). The chip firmware is a byte array inside Realtek's source; no firmware file is needed.
- Files: 8192cu.ko (stripped, load this one), 8192cu.ko.debug (same module with symbols, for addr2line), 0001.patch, build.sh, build.log
- Rebuild: `build.sh`. Two runs gave the same sha256. The build folder (pkg/8192cu/build) is part of the module's strings, so another folder gives another sum.
- Loading: `insmod 8192cu.ko`, nothing before it (cfg80211 is built into the kernel), no parameters. One interface, `wlan%d`. sprdwl_ng may stay loaded.

## Why this base
- rtl8xxxu (in the tree) knows 0bda:8178 but has no AP mode in 4.14.
- rtlwifi rtl8192cu needs mac80211, which the car's kernel does not have; other agent's work.
- This vendor code needs only cfg80211 and has the access point's MLME inside (WIPHY_FLAG_HAVE_AP_SME), which hostapd 2.8 supports. Its weak side is its age: most of the patch repairs robustness and security.

## What was changed
Configuration: power saving (LPS/IPS), USB autosuspend, WoWLAN, P2P, concurrent mode, test mode, Bluetooth coexistence, antenna diversity, LED, bridge extension off; all module parameters removed, defaults compiled in; only errors are logged.

Interface: ioctl_cfg80211.c, ioctl_linux.c and rtw_android.c are not built any more. The new os_dep/linux/cfg80211_ap.c offers only what hostapd needs. No wireless extensions, private ioctls (incl. rtw_hostapd_ioctl), /proc files, file access or signals to programs.

USB and lifetime: limits for repeated USB errors (musb), ordered stop for unplug, rmmod and failed probe, HalData double free after a failed start fixed, command thread ends through kthread_stop.

Access point: station table rewritten (max 15), one path to remove a station, all under one lock; ageing of silent stations with a null-data probe; station_info zeroed (repo issue #158: kernel BUG); no disconnect event in AP mode (#149); start_ap/change_beacon/stop_ap with bounds checks; hidden SSID.

Frames from the air: length checks for management frames and IEs, heap overflow in defragmentation closed, A-MSDU splitting rewritten, plain frames in a protected network dropped except EAPOL, reorder timer against removal of a station, double free of the original frame.

After the review (all five findings were real, see the list below):
- c2h_evt_read (hal_com.c): an adapter that answers 0xff to every read gave an event length of 15 and one byte too many on the stack, i.e. a stack protector panic. Events longer than the buffer are dropped now.
- start_bss_network (rtw_ap.c): with a WPS element in the beacon the access point stayed silent although start_ap said yes. It starts now. WPS itself is still not supported.
- Probe without memory: a missing HalData ends the probe (was a NULL dereference), rtw_init_drv_sw frees what it had allocated (was a leak), the free functions accept half initialised parts, and a failed allocation of hwxmits is noticed (was a NULL dereference, found while checking this).
- rtw_free_stainfo (rtw_sta_mgt.c): removing a station without an association id no longer clears the "group traffic waits" bit.

Second review (reading all repairs and the hotspot path, then trying them in the emulated machine):
- **hostapd 2.8 refused the driver** ("Driver does not support authentication/association or connect commands"): it wants a `connect` operation even for an access point. cfg80211_ap.c offers `connect` (always refused) and `disconnect` now. Without it no hotspot could start at all.
- **The hotspot fell silent when a client left during a download.** The send queue was stopped because of that client's waiting frames, they were thrown away, and nobody started the queue again; the handshake of a returning client uses the same queue. rtw_free_stainfo and stop_sta_xmit (client goes to sleep) start it again (rtw_os_wake_queues). Seen in the emulated machine: without the repair the other client got nothing any more, with it three rounds of three passed.
- Register access: 10 tries without a pause; 12 errors in a row, which are possible within some ms, switched the driver off for good. Now 20 ms between the tries.
- Transmit errors: 200 in a row ended the driver even when they came at once; they must also last 2 s now.
- When the driver gives up it closes the interface (rtw_usb_dead_work), so that hostapd and the app see it. Before, only the carrier went off and hostapd went on as if all was well.
- An adapter that names more than 5 endpoints wrote behind an array during the probe.
- A buffer allocated while only the interrupts are off uses an allocation that does not sleep.

Only the first two were seen to fail in the emulated machine; the others were found by reading.

Third review (every fault found in the sister drivers 8821cu, 8812au and 8192eu looked up at the same place here):
- Management frames with our own address as the sender are dropped (mgt_dispatcher): a forged one removed the access point's own station entry.
- rtw_add_bcn_ie, rtw_remove_bcn_ie: without memory the old beacon stays (was a beacon with a random tail).
- CCMP software cipher: the length limit was 2 bytes too generous for frames with QoS and 4 addresses.
- rtw_stassoc_event_callback: a "station joined" event that is handled after the access point was stopped and left fell into the ad-hoc part and made a station entry; it is ignored now.
All four were found by reading and not seen to fail. The other faults were repaired already or cannot happen here (start and stop run directly, one lock around the whole receive path, no queue for management frames).

Fourth review (three late repairs of 8192eu looked up here, and the lock report):
- rtw_free_recvframe_queue took the lock of the fragment queue without keeping the softirqs away, from the receive tasklet
  and, at unplug or unload, from a process. It uses the _bh form now. All callers may have softirqs off already, none has
  interrupts off (each frame freed inside takes a _bh lock, too, and the kernel would warn).
- **Later fragments without a waiting first one were kept without limit; with all 256 receive frames used up the hotspot
  received nothing more** until the silent clients were removed (about 15 s), and then it began again. Seen in the emulated
  machine with the version before. Forged plain EAPOL fragments, the way it was found in 8192eu, are refused here before
  that place; it takes fragments that are decrypted well: a client that knows the password and misbehaves, or recorded
  fragments sent again (there is no replay check). Now only the next fragment of the waiting frame is kept (same sequence
  number, same protection), at most 16 for each station.
- A client that associates again without a new authentication: the frames that waited for an earlier one stayed in the
  driver (send_delba) until the client opened a new block ack agreement for the same tid or left. Six times 60 of them
  used up the receive frames in the emulated machine: an association request was lost. They are handed on now.
- Not here: the reorder timer that starts itself for ever (with an empty queue it stops; about one start per second was
  counted on an idle hotspot after 20 associations) and the double free of a management frame of an 802.11w station (no 802.11w, management
  frames are not decrypted and their fragments are dropped).

Fifth review (the faults found last in 8821cu looked up here: start after an interrupted start, deadlock at the unload, and every way
in which frames sent without the password can use up a store of the driver). "Shown" = seen in the emulated machine with the module before:
- **One forged frame silenced a client (shown: one plain EAPOL frame numbered 2000 ahead, and the client got no answer any more).** It moved the
  receive window, and the good frames of the client were dropped as old. Frames without protection no longer go through the reorder
  queue of a protected network. (Block ack requests, the other way in 8821cu, never did anything in this driver.)
- **The reorder queue could take all 256 receive frames (shown: 0 free, the clients got no answer).** 16 block ack sessions with gaps in the
  numbers kept every frame. Unprotected frames no longer get there, and with fewer than 64 receive frames left no frame waits
  any more, neither for a missing one nor for its other fragments. This holds against a client that knows the password, too (64 free, all pings
  answered during the attack; before: 0 free, 2 of 5 answered).
- With a sleeping client in the hotspot every group frame that has been sent asks for memory in the USB completion, in a way that may sleep when only the
  interrupts are off (found by the checker kernel, with a sleeping station that asks for sessions; the second review had repaired this for skbs only).
  In the car the completion normally runs in an interrupt, where it was right; when transfers are cancelled (stop, unload) it need not. _rtw_malloc never
  sleeps there now.
- Not here: the start after an interrupted start (start_ap sets the mode again itself), the deadlock (at the unload the timers are waited for
  without any lock, elsewhere only with locks that no timer takes; the checker kernel is silent, and with the fault of 8821cu built in for a test it reports it), a command queue filled by block ack requests (they are answered at once, without the
  command thread), management buffers held for sleeping stations (management frames are never kept back), the entry behind the station
  tables (numbers up to 16 of 32, the own entry has number 0), kernel warnings and table reads for damaged chip reports (no such code).

Check of the fifth review by another reviewer: its four changes are right (read, and run again). One more fault of the same kind was found and repaired:
- **Forged requests to join filled the command queue without limit (shown: requests in the name of client 1, about 700 frames/s for 15 s: 5900 commands
  waited at the end, more than 1000 still 20 s later; every key of a new client waits behind them, and each takes memory).** The fifth review had tried
  block ack requests at a high rate, and these requests only at a low one (100/s). Now an authentication or (re)association request is
  ignored while 64 commands wait (mgt_dispatcher, a counter in rtw_enqueue_cmd and rtw_dequeue_cmd). In the same attack 64 wait at most, and the queue is
  empty right after it. A real client asks again.

Compiler: -Wno-uninitialized removed, all uninitialised uses fixed. Remaining warnings: 4 times superfluous parentheses.

## How it was checked
- chk.py: RESULT OK; 108 imports, no CRC different, 459 shared structs, none different.
- Extra warnings (uninitialised, conversions, implicit declarations, frames > 1024 bytes): none.
- clang static analyzer on 20 main files: one possible NULL (scan list) fixed; the 5 others were read and are false or unreachable.
- Call graph from interrupt/tasklet/timer code to sleeping functions: every path found needs a flag that is not set there (waiting for an ack, not queued, client mode). Calls through function pointers are not covered by it.
- Stripped against unstripped: same sections and same relocation targets.

- Second reading by another reviewer: no blocker, no major finding, five minor ones, all fixed (above). The fixes were read again in the second review (no fault in them); the paths without memory were never executed.

Run in the emulated machine with the final module, simulated adapter with two WPA2 clients:
- the car's kernel configuration, this very .ko: hotspot started three times with traffic (the last time after hostapd
  was killed; the interface must be taken down after that, otherwise the kernel answers "busy"), a client that leaves
  under load, unplugged while running, rmmod; probe with a dead, silent, nonsense-sending or vanishing adapter (16 cases).
  All passed, nothing in the kernel log.
- a checker kernel (KASAN, lockdep, object debugging), the same source built for it: the same hotspot run, and one with
  randomly damaged frames, passed. The one lock report of that time (defrag_q) is repaired, see the fourth review.
- with 2 % of all USB transfers failing the chip does not start; the driver says so and hostapd ends with an error.

Third review, run with the final module on the car's kernel: three hotspot rounds with two clients, traffic, hostapd killed, unplug, rmmod; twice ten starts and stops within 0-4 s and three quick disable/enable, each followed by traffic; a client that leaves during a download; the same hotspot with about 5800 forged frames (14 kinds) and with random frames; probe with 16 cases of broken adapters; 20 times insmod and rmmod; heavy traffic with stop, link down, rmmod and unplug in the middle. All passed, nothing in the kernel log.
The checker kernel with the same source: the same runs (one round of quick stops, 8 broken adapters, 5 times insmod) passed but for one round, no memory error found; the only report was the defrag_q lock, once per run at the unload (repaired in the fourth review).
Under forged frames most pings to the simulated client are lost, and one round with forged and random frames together failed for this reason: a frame that the chip did not decrypt makes the driver encrypt in software for a while (vendor design), and the simulated client cannot read that. Without those frames, but with the other forged ones, no ping was lost. A real client can read it; an attacker nearby can cost CPU time and throughput this way.

Fourth review, run with the final module (folder ~/usbwifi/late-8192cu/vm, a repaired copy of the simulated adapter: the one
before misread the header of aggregated transfers from this driver and lost their frames):
- the car's kernel configuration, this very .ko: three hotspot rounds with two clients, traffic, hostapd killed, unplug, rmmod;
  the same under well decrypted later fragments (5400), plain EAPOL ones and complete rows of 16, while the clients send in real
  3-part fragments: no ping lost (the module before: 6 of 6 lost in each of three rounds); 14 kinds of forged frames (half of the pings lost, as before); random
  frames; a client that associates again 20 times under load, with and without authentication, also with unplug;
  6 times 60 waiting frames; twice ten quick stops; a client that leaves during a download; heavy traffic with stop, link
  down, rmmod and unplug; probe with 16 cases of broken adapters; 20 times insmod and rmmod. All passed, nothing in the log.
- a test build that counts them: all 256 receive frames were back at the end of four such runs.
- the checker kernel with the same source: the same runs (one round of quick stops, 8 broken adapters), no memory error, and
  **no lock report any more**, up to the unload (the source before still gives it in the same test). One round with
  forged and random frames together failed again by lost pings, as in the third review (software encryption, see above); without the
  frames that the driver must decrypt itself no ping was lost.

Check of the fourth review by another reviewer (folder ~/usbwifi/ver-8192cu; the module is unchanged, a rebuild in a fresh folder gave the
same .ko and .ko.debug): no fault found in the three changes. New tests, on the car's kernel with this very .ko and on the checker kernel:
- Genuine fragments: 3 (on the car's kernel also 16) encrypted parts, each part sent two or three times, a whole frame of another
  traffic class between the parts, an unfinished frame before each one, two traffic classes in turn: no ping lost. The same with
  plain fragments in an open hotspot (car's kernel only). Two fragmented frames of one client that overlap (different traffic
  classes) are not supported, as before: there is one queue per station, the older frame is lost.
- **The pings lost under forged frames were a limit of the simulated client, not of the driver.** With a client that decrypts CCMP and
  checks the MIC (pairwise and group key) no ping was lost under the 14 kinds, also together with random frames, on both
  kernels; every frame for one client that the driver had encrypted itself was correct.

Fifth review, run with the final module (folder ~/usbwifi/ap-8192cu/vm, the simulated adapter of 8192cu with the attacks made for 8821cu):
- the car's kernel configuration, this very .ko, 26 runs, all passed, nothing in the kernel log: type "AP" set without a start and then link down, five
  variants (the module before passed them, too); ten quick stops and three quick disable/enable; start and stop without a pause, hostapd killed, link down under
  a running hotspot; attacks of 6 s with two WPA2 clients, each followed by a ping of client 1 and a new join of client 2 (EAPOL far ahead, sessions with
  gaps from outside and from a client itself, also with frames for the other client; sessions for a sleeping and for a silent station; client 1 seems to
  sleep during a download; many stations that associate; block ack requests with any number; associations in the name of client 1); fragment floods while the
  clients send in 3 fragments, 14 kinds of forged frames, random frames: no ping lost; client 1 associates again and again under load, also
  with unplug; 6 times 60 waiting frames; a client that leaves during a download; heavy traffic with stop, link down, rmmod and unplug; adapter dead, pulled
  out or its receiver stalled while it runs; probe with 8 kinds of broken adapters, before and after insmod; 10 times insmod and rmmod.
- the checker kernel with the same source: 12 runs of the same kinds (attacks 4 s), no report of memory, lock or sleep checks. The forged and random frames,
  the fragments and two of the attacks ran there with the source before the last change (the allocation), also without a report.

Check of the fifth review, run with the final module (folder ~/usbwifi/va-8192cu/vm):
- the car's kernel configuration, this very .ko, 29 runs, all passed, nothing in the kernel log: type "AP" set without a start (five variants); ten quick stops
  twice, disable/enable; stop and start without a pause, hostapd killed, link down under a running hotspot; three rounds with two clients, hostapd
  killed, unplug, rmmod; fragment floods while the clients send in 3 fragments, forged frames: no ping lost; a client that leaves under load (four
  rounds, four traffic classes); heavy traffic with stop, link down, rmmod and unplug; client 1 associates again and again, also with unplug; nine
  of the attacks, the two with forged requests to join also at the high rate; adapter dead, pulled out or its receiver stalled while it runs; probe
  with 8 kinds of broken adapters, unplug and rmmod in the middle of the probe; 20 times insmod and rmmod.
- 15 clients that join at the same moment, three times: all in within 3 to 9 s, at most 1 command waiting (10 in one round with the module before): the limit of 64 is far away.
- the checker kernel with the same source: 16 runs of the same kinds, no report of memory, lock or sleep checks, up to the unload.
- a test build that keeps 255 instead of 64 receive frames free (so that the limits of the fifth review act all the time) on the checker kernel: one client that sends
  with gaps, and clients that send in 2 fragments, are served. When a second client keeps unfinished fragments waiting all the time, the fragmented frames
  of the first one are dropped: with 64 that needs 12 clients that know the password and misbehave.

## Hostapd
hw_mode=g, channel 1-13, ieee80211n=1, wmm_enabled=1, WPA2-PSK with CCMP; wpa_psk_file works as with any driver (EAPOL passes through the interface). ht_capab: [SHORT-GI-20], for 40 MHz also [HT40+] or [HT40-] and [SHORT-GI-40]. No ieee80211w, no ieee80211ac/ax, no wps_state (a client that wants to join by WPS is refused). The MAC can be set while the link is down.
Channels and power follow the kernel's regulatory database; the driver forces no domain. Set country_code.

## USB ids
0bda:8178 (RTL8192CU, the wanted one) and the other ids of the original table: `modinfo -F alias 8192cu.ko`. Only one adapter at a time was considered.

## Limits
- 2.4 GHz, HT only (VHT/HE elements ignored); max 15 stations; client mode is not offered (the type "station" exists only as the idle state).
- No scan while the access point runs (EBUSY).
- No 802.11w, no WEP, no WPA3, no WPS.
- While somebody keeps sending forged requests to join, a client in whose name they come is thrown out, and new clients may be kept out. It ends with the attack.
- A phone that vanished holds up the driver's command thread for up to about 1.7 s per check, and with it key and beacon updates.
- get_station: bytes, packets, signal, rates, connected time; no inactive time.
- Fragmented management frames are dropped; sent frames are never fragmented.

## Open risks
1. Not tested on hardware. The kernel restarts on any oops: do the first insmod parked, with a serial/adb log running, before anything loads it automatically.
2. No replay check for CCMP frames in the driver. Somebody in range can send a recorded good frame again with another sequence number (that field is not
   protected by CCMP) and so move the receive window of a client as above, until about 2000 further frames of the client have passed or it opens a new
   session. Only read, not tried; 8821cu has such a check.
3. When USB fails for good (endpoint stall, 200 errors in a row, 13 failed register accesses in a row), the driver gives up, logs it and closes the interface; "link up" is refused with EIO. Stop hostapd, rmmod, insmod, start again, or replug. The chip is not switched off then and may go on sending beacons until the module is loaded again.
4. System suspend removes the interface and creates it again after resume; hostapd must be restarted.
5. Current: RTL8192CU can draw up to about 500 mA; a weak port looks like driver faults.
6. The patch is large (about 2200 lines added, 5400 removed). Two reviewers read the main paths; not covered: the dynamic power watchdog (DIG, power tracking), efuse parsing, real hardware.
7. Until the first encrypted frame of a client came in, the driver encrypts in software (vendor design); after that the chip does it.

## Late repairs: floods of the command queue (29 December 2026)

Forged frames of a stranger could queue commands without a limit. Memory use grew as long as the
flood lasted, and new clients were kept out. Measured in the emulated car (kernel A) with about 800
forged frames per second for 15 seconds, before and after:

- Requests to join: 3323 to 5900 commands waiting before, about 64 now. While 64 or more commands wait,
  authentication and (re)association requests are ignored; a real client asks again.
- Power save (asleep, awake, again and again): up to 317 before, at most 2 on kernel B now. A beacon update is
  skipped while two of them wait or run: the waiting one sends the beacon as it is then.



Known and left: a forged end of a block ack session (DELBA) costs one command per frame while data
flows to that client. In the same test nothing piled up.
A broadcast for sleeping clients that arrives just when rtw_chk_hi_queue_hdl() ends can wait for the
next broadcast, or until all clients are awake.
