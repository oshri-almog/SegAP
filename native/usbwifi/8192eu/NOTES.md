# 8192eu.ko - RTL8192EU USB (TP-Link 2357:0107 and others) for kernel 4.14.133 arm64

Built for: vermagic `4.14.133 SMP preempt mod_unload modversions aarch64`, clang 9.0.3, CFG80211=y,
no MAC80211, no wireless extensions. **Not tested on hardware: built, compared, read by three
reviewers and run in an emulated machine (QEMU) with a simulated adapter.**

## Source
- https://github.com/clnhub/rtl8192eu-linux commit c1f8f7c7095985c007c2da627d8339a1b99aa46d
  (Realtek v5.11.2.3), local clone `~/usbwifi/src/8192eu-a`. Licence GPL-2.0 (Realtek headers, MODULE_LICENSE "GPL").
- Why not Mange realtek-4.4.x (v5.6.4, `8192eu-b`): older vendor base; open reports of an access point that
  crashes or does not work; without the repair of the stack overflow when multicast is sent to each station
  (`rtw_ap_data_bmc_to_uc`, clnhub issue 126 / PR 127) and without the fragment attack repairs
  (CVE-2020-24587, -26145, -26146). Both build for 4.14.
- `build.sh` makes both files again from the clone and `0001.patch` (identical result on every run).

## Use
- No dependencies, no parameters: `insmod 8192eu.ko`. One netdev, "wlan%d" (the first free number).
- `ip link set <if> address ..` with the link down, then hostapd (driver=nl80211, hw_mode=g, ieee80211n=1).
  The driver answers authentication/association itself and hostapd does the WPA2 handshake.
- Set `country_code` in hostapd.conf. Without a country channels 1-11 can be used, 12 and 13 cannot start an AP.
- Stop hostapd, then `rmmod 8192eu`.
- After every suspend of the head unit hostapd must be started again, even though the interface is still there:
  without WoWLAN cfg80211 stops the AP before the suspend (wiphy_suspend -> cfg80211_leave_all) and nobody starts
  it again. hostapd may keep running without noticing. The app has to watch for the resume.
- If the link goes down by itself and the log says "8192eu: the USB adapter does not answer, interface closed",
  the driver has given up: stop hostapd, `rmmod`, `insmod`, start again (or plug the adapter in again).
  `ip link set up` is refused with ENODEV until then.

## USB ids
0bda:818b, 0bda:818c (interface ff/ff/ff), 2357:0107 (TL-WN821N), 2357:0108 (TL-WN822N), 2357:0109 (TL-WN823N),
2357:0126 (TL-WN8200ND), 2001:3312, 2001:3319, 2019:ab33, 2c4e:0100, 2c4e:0104

## What was changed (0001.patch)
Configuration: off = P2P, MP test mode, power saving, BT coexistence, efuse and PHY parameters from files, bridge
extension, /proc files, wireless extensions, private ioctls, Android and vendor commands, netlink debug;
no second interface (no add/del interface ops). USB autosuspend, WoWLAN and debug log were already off.
Errors are logged with a rate limit ("8192eu: ").
Makefile: no `make kernelrelease` or header probing in the kernel folder; the warnings that are errors for the
kernel stay errors; no build date in the module.

Repairs:
- get_station/dump_station: bytes (64 bit), packets, failed, inactive time, signal, tx/rx rate for each station.
- Country from cfg80211 was ignored: now it sets the channel plan. Channels 12-14 are passive only with no country.
- Keep-alive check of a silent station after 60 s instead of 6 s (sleeping phones).
- Bounds: SSID element (32), beacon head/tail from user space, length of mgmt_tx frames, number of USB endpoints.
- Unplug/rmmod: receive and transmit tasklets are killed before their memory goes; station timers and work are
  stopped before the station table is freed; the signal timer is stopped when the probe fails; NULL receive buffer.
- Leaks: parameter of the stop AP command, frame of a beacon that is too large.
- `issue_action_ba`: value that was not set when the station had just left.

Repairs after the review of the first version:
- USB errors: one failed transmit (musb: -ETIMEDOUT) or five receive errors ended the driver for good while the
  interface still looked alive. Now a failed transfer is only lost; receive buffers are submitted again after 20 ms,
  a halted endpoint is cleared, a register access is tried again with a pause. The driver gives up after 16 errors
  over 2 s without a good transfer, after 5 failed register accesses in a row, or when the chip takes no frame for
  10 s; then it closes the interface, so that hostapd and the app see it. rmmod then still tries to switch the chip off.
- Station table: a freed station is always taken out of the list of associated stations; a late "station left" event
  or an expired authentication no longer frees a station that has come back; frees outside the receive tasklet
  keep that tasklet away; the lists of the periodic check are bounded.
- 802.11w: a forged authentication frame with a wrong sequence or algorithm no longer removes a protected station.
- Channels which the kernel's rules for the country do not allow are disabled, also if Realtek's plan has them
  (example: US 12 and 13).

Second review (reading the repairs above and the hotspot path, then trying them in the emulated machine):
- Receiving could stay dead after the interface was opened again (after suspend): frames left in the queue made it
  longer than one, and only a queue of one started the tasklet. It is always started now.
- A receive buffer allocated while only the interrupts are off (not "in an interrupt") used an allocation that may
  sleep; the checker kernel reported it. The car's USB host should not get there, repaired anyway.
- A sleeping phone that answered the driver's keep-alive still looked inactive to hostapd, which removes a client after
  300 s: the answer counts as activity now.
- AP stopped before the queued commands of its start, or of a client that had just joined, were done: the driver went
  on with an access point that no longer existed (kernel warnings, seen in the emulated machine). Skipped now.

Run in the emulated machine with the final module, simulated adapter with two WPA2 clients:
- the car's kernel configuration, this very .ko: hotspot started three times with traffic (the last time after hostapd
  was killed; the interface must be taken down after that, otherwise the kernel answers "busy"), a client that leaves
  under load, unplugged while running, rmmod; probe with a dead, silent, nonsense-sending or vanishing adapter (16 cases).
  All passed, nothing in the kernel log.
- a checker kernel (KASAN, lockdep, object debugging), the same source built for it: the same hotspot run, and one with
  randomly damaged frames, passed. Reports that stay, judged harmless: timers of never used (zeroed) station entries
  cancelled at unplug; the regulatory domain read during the probe without RTNL (it is under rcu_read_lock); reading
  past the 2 signal values of a frame that claims 3 or 4 streams (inside the same buffer); "recursive locking" because
  the driver sets up all its locks in one function (gone in a trial build with separate lock classes).
- with 2 % of all USB transfers failing the first start failed with an error to hostapd, a later one worked.
The first and third item of the second review were found by reading and not seen to fail.

Third review (every fault found in the sister drivers 8821cu, 8812au and 8192cu looked up at the same place here):
- **Forged frames could overwrite memory (kernel panic seen in the emulated machine with the version before).** Length
  checks in the authentication frame (protected bit, 24-27 bytes), in the general receive path, before the software
  ciphers, the MIC check, the port control and the Ethernet conversion. (The limit in aes_decipher() of rtw_security.c
  is not compiled: NEW_CRYPTO is 1. The cipher in use, core/crypto/ccmp.c, has no fixed buffer.)
- Frames with our own address as the sender are dropped: they removed the access point's own station entry.
- A management frame that could not be decrypted, or that was a fragment, was freed twice; a frame refused by the
  reorder queue freed the wrong (first) fragment.
- A station is freed only once, also when the receive tasklet and the driver thread remove it together.
- A station that associates again starts with a new receive window; before, its first frames could be dropped as old.
- Start and stop of the hotspot wait up to 20 s for the driver thread (was 2 s) and report a failure as a failure. An
  outdated start that comes after a stop is dropped.
- hostapd killed between setting the type "AP" and the start, then link down: the chip left AP mode, the driver did not
  know, and the next start said yes but no beacon was sent (seen in the emulated machine). The start sets the mode again.
- No memory while the beacon's TIM or another element is changed: the old beacon stays (was a beacon with a random tail).
- Leak: the stored authentication frame of a removed station.
- Failed probe: the signal timer is not started when the receive buffers could not be made, and the pointer to the
  freed adapter is taken out of the table.
Not there: faults of the management frame queue (this version sends management frames directly) and the double free of
the country entry (it points into a constant table here).

Run with the module of the third review: kernel of the car: three hotspot rounds with two clients, traffic, hostapd killed, unplug, rmmod;
twice ten starts and stops within 0-4 s and three quick disable/enable, each followed by traffic; a client that leaves
during a download; the same hotspot with about 6000 forged frames (14 kinds) and with random frames; probe with 16 cases of
broken adapters; 20 times insmod and rmmod; heavy traffic with stop, link down, rmmod and unplug in the middle.
All passed, nothing in the kernel log.
The checker kernel with the same source: the same runs (one round of quick stops, 8 broken adapters, 5 times insmod)
passed; no memory error found. Only the reports named above came. In most of these runs the regulatory check of the
probe or of the country change was changed for the test, because its report switches the lock checker off; three runs
had it left out completely, and there the lock checker found nothing up to the unload.
Under forged frames most pings to the simulated client are lost: a frame that the chip did not decrypt makes the driver
encrypt in software for a while (vendor design), and the simulated client cannot read that. One of the rounds failed for
this reason. A real client can read it; an attacker nearby can cost CPU time and throughput this way.

Fourth review (independent check of the third; three more repairs):
- **Forged fragments silenced the hotspot (seen in the emulated machine with the version before: every ping lost).** A plain
  data fragment that looks like EAPOL is let through in a protected network, and middle fragments were kept without
  limit until all 256 receive frames were used up. Now only the next fragment of the frame that is waiting is kept (same
  sequence number, same protection), at most 16 for each station. Real fragmented frames still arrive, also during the attack.
- The timer of the reorder queue is stopped when a station associates again; with the emptied queue it could start itself
  again every 50 ms. Found by reading.
- A management frame of an 802.11w station with a wrong TKIP MIC was freed twice. Management fragments are dropped
  before, so the call that did it is gone. Found by reading.

Run with the module of the fourth review: all runs of the third review again on the car's kernel, and three hotspot rounds with 5400 forged
fragments while the clients send in real fragments: all passed, no ping lost in the last one, nothing in the kernel log.
The checker kernel with the same source: the same runs as before and the fragments: passed, no memory error; only the
reports named above. A test build without the regulatory report kept the lock checker on until the unplug: nothing found in
the hotspot rounds with forged fragments, with the 14 kinds of forged frames, and with a client that leaves.
Only read, never run: no memory while the beacon is changed, the 20 s waits, failed allocations in the probe.

Fifth review (the late finds in the sister driver 8821cu, each judged on this code). "Shown" = seen in the emulated machine with the
module of the fourth review:
- **Reordering (shown: one forged frame, and the client got no answer any more).** A block ack request, which is never protected, or one
  plain EAPOL frame moved the receive window by up to 2047 frames, and the client's good frames were dropped as old. Block ack
  requests are ignored now (the reorder timer does their work within 50 ms), and frames without protection stay out of the reorder queue of
  a protected network. The cipher of the network decides that, not the key of the station: during the handshake it has none yet
  (shown: a client joined and got 0 of 20 answers).
- **Receive frames (shown: 0 of 256 free, no traffic).** 16 sessions with gaps in the numbers kept every frame. Now no frame waits, neither for a
  missing one nor for its other fragments, when fewer than 64 are free. That also holds against a client that has the passphrase
  (lowest value seen: 64 free, before: 0).
- **Requests for a block ack session (shown: 8 s of forged requests, then a client got in only after 111 s, or not within 150 s).**
  Each answer to a station that does not acknowledge keeps the driver thread busy for more than 100 ms; up to 4300 of them waited in front of
  keys, joining and leaving. Now 8 may wait, further ones are dropped (a client asks again).
- **rmmod and unplug:** the reorder timers were waited for with the station lock held, while a running timer may wait for that lock: both CPUs
  would hang (reported by lockdep with the former module, never seen to happen). The lock is not needed there.
- The hotspot's own station entry (number 32) could be cleared one place behind a table after a failed start, and removing it after a change of the
  MAC address could give a kernel warning. Found by reading.
Not there:
- Start after hostapd ended between the type "AP" and the start: the repair of the third review covers it (5 variants tried, also with
  the former module: type AP + up + down (+ up), after a normal stop, with a new MAC in between, type managed in between).
- Management buffers used up by frames for a sleeping station: this version sends them at once (32 of 32 free during the attack).
- Reorder timers that run on after a station associates again: stopped since the fourth review (0 runs in 5 s of rest).
- Kernel warning for a damaged reception report: that function does nothing for this chip. The gain table: the index has 3 bits here and the table 8 places.
- Wrong chip number (found in 8821cu): there is no table of functions chosen by the number here.

Run with the module of the fifth review (sha256 e00323f06bc7...), car's kernel, 25 runs, all passed, nothing in the kernel log. Attacks of 6-8 s with
two WPA2 clients; both must be served afterwards:
- one block ack request 2000 ahead; one EAPOL frame 2000 ahead, also during the handshake; 16 sessions with gaps, forged and by a client with
  the passphrase; session requests for a sleeping station and for one that never answers; random block ack requests; EAPOL fragments; floods of
  authentications and associations, also in the name of client 1.
- Fragment flood while each genuine packet comes in 3 encrypted fragments, each sent twice, 3 rounds; the forged frame kinds; random frames.
- The start variants above; quick stop and start (2 tests); client 1 associates again and again under load, also with unplug; a client leaves in the
  middle of a download (3 rounds, 4 traffic classes); much traffic with normal end, stop, link down, rmmod, unplug; an adapter that stops answering,
  stalls or vanishes while the hotspot runs; failed probe (8 kinds, before and after insmod); 10 times insmod and rmmod.
The checker kernel with the same source: 19 runs, all passed: the same attacks except the two floods and the unanswered requests, the same hotspot runs in
shorter form, 3 kinds of broken adapters, an adapter that vanishes, 10 times insmod and rmmod. No report of KASAN, and lockdep
stayed on until after rmmod and found nothing (the former module: the deadlock above). Random frames gave only the known report about frames that
claim 3 or 4 streams. For this build only: a lock class of its own for each lock and timer, no lock check in the regulatory rule of the
probe, and never used station entries are skipped at the unload; those are the harmless reports named above, and they switch lockdep off.
Test with the former module: `~/usbwifi/late-8192eu/vm` (former*.txt, t8l.txt), the runs above: endA.txt, endB.txt.
Not tried: a real adapter, and real clients that send block ack requests.

Independent check of the fifth review (one more repair; the module of the fifth review was built again with the same hashes):
- **A lock that was not held was released (seen in the checker kernel with the module of the fifth review, one time: "bad unlock balance",
  hostapd ended by kill -9 during its start).** The driver took its mutexes with `mutex_lock_interruptible()` and never looked at the result. If
  the lock was taken at that moment and a signal was pending, the call went on without it. In the case seen this does nothing on the car's kernel. In
  another case, by reading only, it can: when the driver thread needs more than 20 s for a command and ends it in the very moment in which a killed
  hostapd stops waiting, it writes to a stack that is no longer valid. The lock is there against exactly this. Now it always waits for the lock.
  File `include/osdep_service_linux.h`, `_enter_critical_mutex()`; `mutex_lock_interruptible` is no longer imported.
- Looked at and left: the wait for the start of the driver thread also ends early on a signal. It only matters in the first "link up" after
  insmod; the next start of the hotspot sets everything again (4 runs with that first "link up" ended by SIGTERM: all served).

Run with the last module (sha256 2822022eff4a...), car's kernel, 17 runs, all passed, nothing in the kernel log:
- hostapd ends between the type "AP" and the start: it refuses a channel, killed 30-500 ms after its start (8 moments), killed while it runs, a scan
  in between, after rmmod and insmod, unplug; the 5 variants of the fifth review; ended by kill -9 or SIGTERM at 14 moments of a start in which each
  register access takes 1 ms; the first "link up" ended by SIGTERM (4 moments). Every normal start after that served the clients.
- Quick stop and start (2 tests), fragment flood with genuine fragments (3 rounds), one block ack request 2000 ahead, 16 sessions with gaps, session
  requests for a sleeping station, the frame in the handshake, a client leaves during a download (2 rounds), client 1 associates again under
  load and then unplug, much traffic with 5 ways of ending, adapter dead, stalled or gone while the hotspot runs, failed probe (8 kinds, before and after
  insmod), 10 times insmod and rmmod.
Checker kernel, same source, 4 runs, no report, lockdep on to the end: the first group above (without the 5 variants and the first "link up"; 28 moments
with 1 ms), 16 sessions with gaps and rmmod, client 1 associates again under load with unplug.
Logs: `~/usbwifi/va-8192eu/vm/log` (B-mode2-v.log has the report).

## Limits
- 2.4 GHz only, 802.11n 2x2, 20/40 MHz. No VHT/HE: leave those out of hostapd.conf.
- About 30 stations. The beacon may have up to 512 bytes with the 40 byte descriptor; a larger one is not sent.
- WPA2-PSK/CCMP; 802.11w is compiled in.
- While somebody sends forged frames, clients can be disturbed and new ones kept out; seconds after the last one all is normal again.
  A lost frame of a client costs up to 50 ms, because its block ack requests are ignored.
- After a cleared halt of a transmit endpoint the first packet can be lost: musb in this kernel keeps its data toggle.

## Open risks
- The limits for giving up (16 errors, 2 s, 10 s) are estimates: no error of the real adapter on musb was seen.
- Nothing was run with a real adapter: probe, firmware start, AP, throughput, unplug and unload must be tried first, away from driving.
  The kernel restarts the head unit on any oops.
- The country change runs in the driver's own thread; hostapd must wait for the channel list (it does by default).
- A few adapters have a channel plan fixed in the efuse: the country is then refused and 1-11 stay.
- Transmit power comes from the efuse; the limit tables per country are not enforced (vendor default).
  Adaptivity (EN 300 328) is off (vendor default).
- A 40 MHz side that is not possible on a channel is not marked: hostapd fails to start with a wrong HT40+/-.
- If the head unit cuts USB power in sleep the adapter comes back as a new netdev: the app must start again.
- A scan on this interface while the AP runs leaves the channel for a short time.
- chk.py reports `kernfs_node_id` as different: it reads the wrong size for that union (pahole prints none);
  the layout is the same in both (8 bytes, `kernfs_node` 128 bytes).

## Late repairs: floods of the command queue (29 December 2026)

Forged frames of a stranger could queue commands without a limit. Memory use grew as long as the
flood lasted, and new clients were kept out. Measured in the emulated car (kernel A) with about 800
forged frames per second for 15 seconds, before and after:

- Requests to join: 5868 to 11685 commands waiting before, about 64 now. While 64 or more commands wait,
  authentication and (re)association requests are ignored; a real client asks again.
- Power save (asleep, awake, again and again): a few without a download before, a few now. A beacon update is
  skipped while two of them wait or run: the waiting one sends the beacon as it is then.
- Operating mode changes (VHT) are ignored while 64 commands wait; the SM power save command, which
  does nothing in this build, is not queued any more.


Known and left: a forged end of a block ack session (DELBA) costs one command per frame while data
flows to that client. In the same test nothing piled up.

