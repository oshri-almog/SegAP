# SegAP — segmented Wi-Fi hotspot for Android (rooted, or a simpler mode without root)

**One Wi-Fi name, several passwords — each password is its own network.**
Devices that join with the *Home* password land in the Home LAN, the *Guest* password puts them in an
isolated guest LAN, the *IoT* password in a LAN without internet, and so on. Every network gets its own
subnet, gateway, DHCP range, DNS and firewall policy.

**[Live demo of the management server UI](https://oshri-almog.github.io/SegAP/)**: the real web UI with fictional phones and
HaLow units, running in your browser (nothing is sent anywhere).

<p align="center">
<img src="docs/screenshots/status.png" alt="Status tab: the hotspot is on, its profile, connected devices with signal and live traffic" width="270">
&nbsp;
<img src="docs/screenshots/networks.png" alt="Networks tab: Home, Guest and IoT, each with its own password and subnet, each switched on or off" width="270">
</p>

Built for (and tested on) a rooted **Samsung Galaxy S10 (SM-G973F, Exynos, Android 12 / One UI 4.1, Magisk)**.
Without root, SegAP can still run the phone's own hotspot with one network through Shizuku — see
[Without root](#without-root-the-shizuku-engine).

## Features

- **Password-per-network on one SSID** (multi-PSK): each password maps to its own LAN with its own subnet,
  gateway, DHCP range, lease time and DNS servers. Up to 8 networks.
- **Isolation between networks** enforced by the phone's firewall (Hotspot tab → *Strict isolation*, on by
  default), plus per-network options:
  - internet on/off (e.g. an IoT network that only talks locally)
  - devices in the same network can / can't see each other
  - **access to other networks** — one-way (e.g. Home → IoT; IoT can only reply)
  - **access to your Tailscale tailnet** through the phone, per network (optionally MagicDNS)
- **Per network, its own Tailscale device** (optional, see [below](#tailscale-exit-nodes-and-shared-networks)):
  - **its own exit node** — e.g. Home's internet leaves through a server at home while Guest uses the phone's
    connection, each network with a different exit node;
  - **shared with your tailnet** as a subnet route, so tailnet devices reach the network's devices.
- **Exact channel selection** (2.4 GHz, 1–13), hidden SSID, max clients.
- **Radio options** (root engine, saved per profile):
  - **channel width** 20 or 40 MHz — 40 MHz only where no neighbouring network overlaps (802.11n coexistence
    rules), otherwise 20 MHz; the Status tab shows the width actually in use;
  - **transmit power** limit (maximum, 17, 14, 11, 8 or 5 dBm) through the Broadcom driver — a limit for the whole
    Wi-Fi radio while the hotspot runs, never above the legal maximum, removed when it stops;
  - **access point MAC**: a random address SegAP keeps (or a new one), or the hotspot interface's own hardware MAC (the one the Wi-Fi driver assigns; not the phone's
    client MAC - using that confused the S10's driver until a reboot). SegAP learns it at the first hotspot start
    after the phone restarts; until then it keeps the interface's current address.
- **Fixed IPs** per device, **block** devices.
- **QR code** per network — scan to join with that network's password.
- **Connected devices**: signal strength in dBm with animated bars, live download/upload rate,
  total usage, link rate, hostname, IP, network. Each device's menu (also in *Via HaLow*) copies its IP or MAC
  address.
- **Network map** (*Map* on the Status tab's device headers): every device SegAP knows of in one tree — the phone under Internet,
  the devices on its hotspot networks, and the HaLow networks behind its RC32s (each HaLowRouter unit and the
  devices on it), laid out like HaLowRouter's own map. Pinch or double-tap to zoom. Tap a device for its addresses,
  MAC and name, each with a copy button; the *Devices* tab lists them all with search and sorting, and the copy
  button at the top copies the whole list as a table (pastes into a spreadsheet).
  Each link shows how it is doing, coloured by quality: on a link between routers the signal at both ends (e.g.
  *-61/-58 dBm*: as the remote hears its access point / as the access point hears it; *–/-58 dBm* when the remote
  doesn't report its side), on an end device the one value its access point measures, then the ping time and
  loss. Only while the map is open, the phone pings its own neighbours (hotspot
  devices, the RC32s on USB) every 5 s, and SegAP asks its RC32s for their devices with *watch*: the HaLowRouter
  units then ping theirs and report it, until a minute after the map closes (polling in the background starts no
  pings). Readings from an RC32 that hasn't answered for 30 s are left out rather than shown as current. A link
  whose pings get no reply is dashed, not an error: many devices don't answer pings. Two RC32s on the phone's USB
  in one HaLow network are both under the phone; the link between them is a line just below their boxes, its
  values on the last line of the remote one's box and in both boxes' details. The board-side values (the
  remote's signal, the units' pings) need HaLowRouter 1.7.0 or newer; older firmware shows the signal from the
  access point's side only.
- Internet from the phone's **Wi-Fi (repeater mode) or mobile data**.
- Full-screen app with five tabs: **Status** (hotspot and devices), **Hotspot** settings, **Networks**,
  **Fixed IPs** & blocked devices, **Logs**.
- **Switch networks on and off** (Networks tab): a switched-off network's password stops working and nothing of
  it is set up (its Tailscale device stops too, keeping its login). While the hotspot runs it applies at once.
- **Hotspot profiles**: saved sets of hotspot settings — Wi-Fi name, hidden, channel, max devices, radio settings,
  engine — e.g. "Home" and "Travel". Choose the one in use in the Status tab's drop-down or the widget (a running
  hotspot restarts with it, on the profile's engine); the Hotspot tab edits any profile without putting it in use.
  The lists show each profile's Wi-Fi name, the channel its engine really uses, and its engine when it isn't
  Automatic. The networks and their passwords are shared by all profiles.
- **Home-screen widget**: hotspot on/off button, profile picker, Wi-Fi name, channel and internet source, and every
  device as a scrolling tree — each network with its devices, each RC32 with its HaLow units and theirs — with IPs
  (Hotspot tab → *Add to home screen*, or from the launcher's widget list).
- Foreground notification with device count; status is polled from the engine.
- **Two engines**: root (everything above) or, without root, [Shizuku](#without-root-the-shizuku-engine)
  (the phone's own hotspot, one network; root-only settings are greyed out).
- **RC32 (HaLow) boards on USB** (root): plug in an RC32 running HaLowRouter and either the phone is its router
  (it shares the phone's internet over its HaLow network) or the RC32 is the router (an internet source for the
  hotspot, and a way into its HaLow network). Manage the RC32 from the app, and see the devices of its HaLow
  network in the Status tab and the widget. Use HaLowRouter 1.5.0 or newer (older versions weren't tested); the
  phone as the RC32's router needs 1.6.0 — see [RC32 (HaLow) over USB](#rc32-halow-over-usb).
- **Management server** (preview, optional): enroll the phone with your own self-hosted server, reached over
  Tailscale, to see and manage many phones and their HaLow networks from one web UI — see
  [Management server (preview)](#management-server-preview).

## Screenshots

From the Galaxy S10 with the root engine (for the no-root mode see [Without root](#without-root-the-shizuku-engine),
for Tailscale [below](#tailscale-exit-nodes-and-shared-networks), for the RC32 [further below](#rc32-halow-over-usb)).
MAC addresses, tailnet addresses, the management server's address and the names of private Wi-Fi networks are
blurred, and the QR code is replaced by a sample.

<table>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/status.png" width="250" alt="Status tab"><br><sub><b>Status</b> — the hotspot, internet source, Tailscale, the profile in use, connected devices with signal and live traffic (and, further down, the devices reached over HaLow), each list with a map</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/device-menu.png" width="250" alt="Device actions menu"><br><sub>Device actions: copy its IP or MAC, give it a fixed IP, or block it</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/networks.png" width="250" alt="Networks tab"><br><sub><b>Networks</b> — one password each, each switched on or off: show, QR code, copy, edit</sub></td>
</tr>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/hotspot.png" width="250" alt="Hotspot tab"><br><sub><b>Hotspot</b> — profiles, Wi-Fi name, hidden network, channel</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/hotspot-radio.png" width="250" alt="Hotspot tab: channel, channel width and transmit power"><br><sub>Channel, channel width and transmit power</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/hotspot-advanced.png" width="250" alt="Hotspot tab, lower part"><br><sub>Strict isolation and the BSSID (random or the hardware's); further down the radio interface and the engine (root / Shizuku)</sub></td>
</tr>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/qr.png" width="250" alt="QR code dialog"><br><sub>QR code to join a network (a sample code here: the real one holds the password)</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/network-editor.png" width="250" alt="Network editor"><br><sub>Network editor — password and addressing: gateway, DHCP range, lease time, DNS</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/network-other.png" width="250" alt="Network editor, lower part"><br><sub>Access to other networks (an RC32's USB link too), and the network's fixed IPs</sub></td>
</tr>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/fixed-ips.png" width="250" alt="Fixed IPs tab"><br><sub><b>Fixed IPs</b> & blocked devices of all networks</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/fixed-ip-add.png" width="250" alt="Add fixed IP dialog"><br><sub>Adding a fixed IP: network, device MAC, address</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/logs.png" width="250" alt="Logs tab"><br><sub><b>Logs</b> — engine state and log; the radio log on request</sub></td>
</tr>
</table>

### Home-screen widget

The hotspot at a glance without opening the app: on/off, Wi-Fi name, channel and internet source, the profile in
use, and every device SegAP knows of, as a tree under the phone (the network map's tree): each hotspot network with
its device count and its devices, then each RC32 on USB with the HaLowRouter units behind it and each unit's
devices. Each device shows its IP and, where known, its signal and ping; the list scrolls, however many there are.
**Turn on / Turn off** starts or stops the hotspot right from the home screen, the profile button opens a list to
switch profile (the hotspot restarts with it), and tapping the widget or a device opens the app. Add it from the
Hotspot tab (*Add to home screen*) or the launcher's widget list.

<table>
<tr>
<td align="center" valign="top" width="50%"><img src="docs/screenshots/widget.png" width="300" alt="SegAP home-screen widget: hotspot on, profile WH, and the device tree: the phone, its hotspot devices, the RC32 on its USB, the HaLow units behind it and their devices, with IPs, signal and ping"><br><sub>The widget: state, channel, internet source, profile, and the device tree — the hotspot's devices per network, the RC32 on USB, the HaLow units behind it and each unit's devices, with signal and ping</sub></td>
<td align="center" valign="top" width="50%"><img src="docs/screenshots/widget-profiles.png" width="275" alt="Profile list opened from the widget"><br><sub>Tap the profile to switch</sub></td>
</tr>
</table>

## Why one SSID with several passwords (and not several SSIDs)?

The goal was several SSIDs with separate LANs. Testing on the S10 showed what its Broadcom BCM4375 /
Samsung `bcmdhd` driver allows:

| Attempt | Result |
|---|---|
| Multiple SSIDs on one interface (hostapd `bss=`) | Kernel panic in `wl_cfg80211_set_channel` |
| Second AP on the other interface (wlan0 + swlan0) | Driver refuses: `Beacon set failed: Operation not permitted` |
| 5 GHz AP (SegAP's own) | Refused when tested under the IL regulatory domain. The phone's own hotspot does run on 5 GHz (channel 149), which the [Shizuku engine](#without-root-the-shizuku-engine) can use |
| **One AP, several passphrases (hostapd `wpa_psk_file` with `keyid=`)** | **Works** — the `keyid` of the password a device used is reported on connect |

So SegAP runs a single access point, and the password a device used decides its network.

SegAP doesn't pick a regulatory domain: it starts hostapd with the country the phone's Wi-Fi currently
reports (`cmd wifi get-country-code`), falling back to `IL` if that can't be read. Channels 12–13 are
offered but only work where the firmware allows them.

## How it works

```
 Compose UI ──► HotspotController ──► RootShell (one long-lived su) ──► mh_engine.sh (root)
                                                                         ├─ hostapd   (vendor binary, our config, wpa_psk_file + keyid)
                                                                         ├─ dnsmasq   (per-network DHCP ranges, tag per device)
                                                                         ├─ iptables  (mh_IN / mh_FWD / mh_SRC / mh_XG / mh_NAT / mh_MSS)
                                                                         ├─ ip rule   (21500 upstream, 21400 Tailscale, 10500 local)
                                                                         └─ daemon    (hostapd events from logcat → per-device rules, watchdog)
 Device list ◄── status ◄── libmhwl.so (Broadcom wl ioctl "sta_info": RSSI, bytes, link rate)
```

- **`app/src/main/assets/mh_engine.sh`** — the root engine (POSIX sh for Android's mksh/toybox).
  `start <cfgdir>` / `stop` / `status`. It runs the vendor `hostapd` with a generated config, puts each
  network's gateway address on the AP interface, runs `dnsmasq` for DHCP, sets up NAT/forwarding and policy
  routing to the current upstream, and starts an event loop that follows hostapd's
  `AP-STA-CONNECTED <mac> keyid=<id>` lines in logcat (`<id>` is the network's internal id such as `g1`,
  not its display name) to tag each device (DHCP host entry + anti-spoof rule).
- **Isolation**: `mh_SRC` only lets a device send from its own network's subnet (MAC + subnet); `mh_XG`
  decides all device-to-device traffic (same network, allowed cross-network pairs, replies). `ap_isolate`
  (Hotspot tab → *Strict isolation*, on by default) forces that traffic through the phone — with it off,
  devices on all networks reach each other directly over Wi-Fi and the per-network isolation options are not
  enforced. ARP entries of connected devices are pinned; IPv6 is disabled on the AP interface.
- **`native/mhwl.c`** → `libmhwl.so` — hostapd's `STA` command reports signal 0 and no byte counters on this
  driver, so the app reads the firmware's per-station `sta_info` record through the same private ioctl
  Broadcom's `wl` tool uses. It is a standalone executable run as root (named `lib*.so` only so Android
  extracts it from the APK), not a JNI library.
- **Per-network Tailscale instances** — see the next section.
- **`root/HostapdCtl.kt`** — an optional debugging tool, not used by the app or the engine: a small hostapd
  control-socket client you can run by hand as root
  (`CLASSPATH=<apk> app_process /system/bin com.oshri.multihotspot.root.HostapdCtl <ctrl-socket> <cmd>`).
  It exists because toybox `nc` can't bind a reply path for UNIX datagram sockets.

## Tailscale: exit nodes and shared networks

Two ways to use Tailscale:

- **Access to Tailscale network** (per network): devices reach your tailnet through the **Tailscale app** on
  the phone, as if they were the phone.
- **Tailscale for this network** (per network): SegAP runs a **separate Tailscale device for that network**
  (`segap-<network name>` in your tailnet). The Tailscale app holds one exit node for the whole phone, so this
  is what lets every network have its own:
  - **exit node** — the network's internet leaves through the chosen tailnet device. While that node can't be
    used (offline, no longer offered as an exit node, or the network's Tailscale isn't connected), the network
    falls back to the phone's normal connection. Exit-node networks need public DNS servers, and can't reach
    private addresses behind the exit node (its LAN, subnet routes) or the tailnet itself.
  - **sharing with the tailnet** — the network's subnet is advertised as a subnet route. Approve it once in the
    admin console (Machines → `segap-…` → Edit route settings, or with `autoApprovers`). Tailnet devices then
    reach the network's devices (whatever its isolation setting; connections appear to come from the phone),
    but never the phone itself.

How it works: the first time, the app downloads the official static Tailscale package for Linux
(`tailscale_1.104.1_arm64.tgz` from pkgs.tailscale.com, about 38 MB, checked against a pinned SHA-256) and
the engine installs it to `/data/adb/multihotspot/ts/bin`. Each such network gets its own `tailscaled` in its
own network namespace, joined to the phone by a veth pair (`sg<N>` ↔ `198.18.<N>.0/30`), so Tailscale's
usual routing rules never touch Android's. The engine routes the network into it (`ip rule` 21450 → table
`60000+N`) only while its exit node is usable, and the watchdog restarts instances, follows upstream changes
and switches back and forth automatically. Sign-in happens in the network editor (link or QR code); the login
is kept in `/data/adb/multihotspot/ts/<network>/`. Deleting the network signs its device out.

<table>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/network-access.png" width="250" alt="Network editor: access and Tailscale"><br><sub>Per network: access to the tailnet through the Tailscale app, and the network's own Tailscale device: an exit node, sharing its subnet</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/network-exit-node.png" width="250" alt="Network editor: exit node picker"><br><sub>Choosing the network's exit node from your tailnet's exit nodes</sub></td>
<td></td>
</tr>
</table>

Tailscale is © Tailscale Inc. & contributors, BSD-3-Clause (https://github.com/tailscale/tailscale); SegAP
doesn't redistribute it, the app downloads the official package.

## Without root: the Shizuku engine

Without root, SegAP drives the phone's **own hotspot** through [Shizuku](https://shizuku.rikka.app/), which
gives apps the rights of `adb shell`. That is enough to set the hotspot's name, password, band and channel and to
start and stop it, but not to run SegAP's own access point, DHCP server or firewall. So with Shizuku:

| | Root engine | Shizuku engine |
|---|---|---|
| Networks | up to 8 passwords, a LAN each | one: the first network's password |
| Addresses, DHCP range, DNS, lease time | per network | chosen by Android |
| Internet on/off, access between networks, strict isolation | yes | — |
| Devices can't see each other | yes | if the phone's hotspot supports it (Samsung: yes) |
| Max devices | yes | if the phone's hotspot supports it (Samsung: yes) |
| Block devices | yes | only with driver support for client control (not on the S10 or S24) |
| Fixed IPs | yes | — |
| Tailscale (access, exit nodes, sharing) | yes | — |
| Band | 2.4 GHz | 2.4 or 5 GHz, where the phone allows it |
| Device list | signal, traffic, link rate | name, IP, time connected |

Root-only settings stay visible but greyed out, with the reason, and are kept for when root is available.
Screenshots from the Galaxy S10 with the Shizuku engine:

<table>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/shizuku-status.png" width="250" alt="Status with the Shizuku engine"><br><sub>Status: the phone's own hotspot, here on 5 GHz; devices with name, IP and time connected</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/shizuku-hotspot.png" width="250" alt="Hotspot tab with the Shizuku engine"><br><sub>Band and channel (2.4 / 5 GHz) and max devices; root-only settings greyed out</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/shizuku-engine.png" width="250" alt="Engine choice with the Shizuku engine"><br><sub>The engine choice; isolation, BSSID and radio settings need root</sub></td>
</tr>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/shizuku-networks.png" width="250" alt="Networks tab with the Shizuku engine"><br><sub>Only the first network is used; the others need root</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/shizuku-network-editor.png" width="250" alt="Network editor with the Shizuku engine"><br><sub>In the network editor, what needs root is greyed out with the reason</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/shizuku-fixed-ips.png" width="250" alt="Fixed IPs tab with the Shizuku engine"><br><sub>Fixed IPs need root; blocking needs the phone's hotspot to support it</sub></td>
</tr>
</table>

Setup: install Shizuku and start it (with wireless debugging on Android 11+, or over `adb`; again after every
reboot), then open SegAP and tap **Allow SegAP in Shizuku**. The **Engine** setting near the bottom of the Hotspot
tab picks **Automatic** (root when available, Shizuku otherwise — the default), **Root only** or **Shizuku
only**. It is saved with each hotspot profile (e.g. a "Phone hotspot" profile on Shizuku and the others on root);
switching to a profile with another engine, or saving another engine for the profile in use, restarts the hotspot
on it.

- Starting the hotspot from SegAP replaces the phone's own hotspot settings (name, password, band) with SegAP's.
- While the phone itself is on Wi-Fi, its hotspot may have to use that Wi-Fi's channel or fall back to 2.4 GHz;
  the Status tab shows the band actually in use.
- How it works: Shizuku runs `shizuku/HotspotCore.kt` in its own process with the shell user's rights
  (uid 2000). It sets the configuration through Android's `WifiManager` (and Samsung's Wi-Fi service when
  present, for max devices and isolation) and starts tethering through `TetheringManager`.
- Tested on the S10 (Android 12) and a Galaxy S24 Ultra (Android 16 / One UI 8.5).

## RC32 (HaLow) over USB

SegAP can use **Heltec RC32** boards running the [HaLowRouter](https://github.com/oshri-almog/HaLowRouter)
firmware (Wi-Fi HaLow, 802.11ah), plugged into the phone's USB-C port (OTG). It needs **root** (whatever engine
the hotspot uses) and works whether the hotspot is on or off: plugging in, unplugging or editing an RC32 never
restarts the hotspot. Up to 4 RC32s.

**Firmware.** *RC32 is the router* works with HaLowRouter 1.5.0 or newer (older versions weren't tested).
*Phone is the router* needs HaLowRouter **1.6.0** or newer, in its RC32 build with the Heltec HaLow driver (the
RC32 Morse build has no USB uplink mode). On older firmware, and on the Morse build, SegAP says "This RC32's
firmware has no USB uplink mode - update it first". 1.6.0 is recommended either way: it also fixes a boot loop
with the RC32's Wi-Fi and Ethernet both off (see *Limits* below).

**First plug.** Plug the RC32 in and open SegAP (Android offers to open it). The **Networks** tab lists it under
*USB networks (RC32)*:

- *New RC32 plugged in* → **Add**. A new link starts as *RC32 is the router*.
- *RC32 with USB networking off* (a factory-fresh board: USB networking is off by default) → **Turn it on**. SegAP
  turns it on over the RC32's USB console (no login needed there); the RC32 restarts and is added by itself.
- *RC32 in flashing/safe mode*: it booted for flashing; unplug it and plug it in again.

**Two directions** (per RC32, in its editor; changing it also changes the RC32's USB mode, and it restarts):

- **RC32 is the router** (the RC32's USB mode "lan"). The phone gets an address from the RC32's USB network
  (192.168.170–249.x, by DHCP through Magisk's busybox `udhcpc`; SegAP also looks for KernelSU's and APatch's
  busybox). If the RC32 picked a subnet the phone already uses, the card offers *Move the RC32 to another subnet*.
  - *Use as internet source for the hotspot*: while the RC32 has internet, the hotspot's devices use it — only
    the internet, never the RC32's own networks. Otherwise the phone's own connection.
  - *Which Wi-Fi networks may reach the RC32 side*: those networks' devices can open the RC32's pages and reach
    the networks behind it (NAT by the phone: the RC32 has no routes back).
- **Phone is the router** (the RC32's USB uplink mode "wan", HaLowRouter 1.6.0 or newer). The USB link is a
  SegAP network with its own subnet (10.48.K.0/24 by default): the phone is .1, the RC32 gets a fixed address (.2)
  that SegAP writes into it over its console. The phone runs no DHCP server on the link. The RC32 then shares the
  phone's internet with its HaLow network. On the RC32 the USB uplink is one more uplink, with its own health
  check. SegAP doesn't change the RC32's uplink order, where USB comes last by default: an RC32 that also has
  another uplink (say its Wi-Fi client) uses the phone as its backup.
  - *Internet access*, *Reach your tailnet (Tailscale app)*, access to and from other networks — like a Wi-Fi
    network.
  - Edit the addressing while the RC32 is plugged in and SegAP writes it into the RC32 (it restarts).
  - The phone opens the RC32's pages at its USB address: HaLowRouter 1.6.0 allows that by default
    (`usb.wan_admin`). SegAP keeps the RC32's own setting; it turns it on only for a board that doesn't have it.
- Both: *Networks behind the RC32* (its HaLow or Wi-Fi LAN, *Fill from the RC32*), so your networks can reach
  them; *Let other apps on this phone reach the RC32* (off: only SegAP opens its pages).

To change the direction, plug the RC32 in and pick the other one in its editor (*Change direction...* in
Manage RC32 opens it). SegAP tells the RC32 over its console first, and saves the link only once the RC32
confirms; the RC32 then restarts in the new USB mode (about 15 s). If the RC32 refuses or doesn't answer, nothing
changes. If the RC32 is in the wrong mode for its link (say it was changed elsewhere), the card offers *Set up the
RC32* or *Switch the RC32 to LAN mode*.

The links come up by themselves after the phone starts and after SegAP is updated, without opening the app (with
root granted; on the S10 that means booting with Magisk, see [Requirements](#requirements)).

**Managing the RC32** (*Manage RC32* on its card): status (HaLow, uplinks, USB), its name, HaLow and 2.4 GHz
Wi-Fi settings and admin password, restart, firmware update, the devices in its network, and its **full web UI**
inside SegAP, signed in automatically — limited to the RC32's address on the USB link; every other link opens in
the browser without the login. SegAP keeps the RC32's login on the phone (default admin / admin; change it).
If the password is lost, *Reset the RC32 password over USB* sets a new one through the console. On HaLowRouter 1.9
the form never shows a password back: an empty field keeps it, and an open network is its own switch.

**Prepare for management** (*Manage RC32*, or the card of an RC32 plugged in without a link: a station you visit)
sets over the console, without its login: automatic firmware updates on, a new random admin password (SegAP keeps
it) and a new random password for its rescue Wi-Fi, shown once. An enrolled phone also sends them to the management
server, which pairs the unit later (HaLowRouter 1.9: signed management).

**Managed HaLow network** (link editor, *Phone is the router*): SegAP turns off NAT on the RC32's HaLow network and
routes that network through the phone, so the management server reaches the units on it (their answers come back
unchanged); their devices use the phone's internet, so the link needs *Internet access* or the tailnet. SegAP
warns when the RC32 has another uplink besides USB (a failover would leave without NAT).

<table>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/usb-rc32.png" width="250" alt="Networks tab: USB networks (RC32)"><br><sub><b>USB networks (RC32)</b> in the Networks tab: an RC32 on USB with the phone as its router, and 12 devices via HaLow</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/usb-rc32-edit.png" width="250" alt="USB link editor: direction"><br><sub>The link's editor: the direction (phone or RC32 as the router), with the RC32's firmware and USB mode</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/usb-rc32-access.png" width="250" alt="USB link editor: addressing and access"><br><sub>Phone is the router: the addresses SegAP writes into the RC32, internet, the tailnet, other networks</sub></td>
</tr>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/rc32-manage.png" width="250" alt="Manage RC32: status"><br><sub><b>Manage RC32</b>: status, a warning while it keeps the default password, change direction</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/rc32-settings.png" width="250" alt="Manage RC32: settings"><br><sub>Its name, HaLow mode, network name, password and region; further down its 2.4 GHz Wi-Fi, admin password, restart, firmware update and devices</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/rc32-web.png" width="250" alt="The RC32's web UI inside SegAP"><br><sub>The RC32's full web UI inside SegAP, signed in automatically</sub></td>
</tr>
</table>

**Devices**: the Status tab's *Via HaLow* section and the widget list every device in the RC32s' HaLow networks
(one entry per device, without the phone itself). The **network map** (*Map* on the Status tab) shows them in
place: each RC32 on USB under the phone, the other HaLowRouter units of its network below it (an RC32's own base
station too, marked *upstream*), and each unit's devices with their connection (HaLow, Wi-Fi 2.4 GHz, Ethernet,
USB). A unit with client-list sharing off shows only its own devices; the map says so.

<table>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/status-halow.png" width="250" alt="Status tab: Via HaLow"><br><sub><b>Via HaLow</b> in the Status tab: the HaLowRouter units in the RC32's network with their signal, and the devices behind them</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/network-map.png" width="250" alt="Network map"><br><sub>The <b>network map</b>: the phone, the RC32 on USB, the HaLow units and their devices; each link with its signal (both ends), ping and loss</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/network-map-details.png" width="250" alt="Network map: a box's details"><br><sub>Tap a box: its addresses (to copy), connection, the phone's ping of it, firmware, devices</sub></td>
</tr>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/network-map-devices.png" width="250" alt="Network map: device list"><br><sub>The map's <b>Devices</b> list: search by name, IP or MAC, sorted by map order, name, IP or connection</sub></td>
<td></td>
<td></td>
</tr>
</table>

**Power.** One RC32 runs from the phone's port. For two or more, use a **self-powered** USB hub: the phone gives
at most about 900 mA on OTG, and bus-powered hubs refuse the RC32's 500 mA configuration.

**Interface names.** The phone's kernel names the link by the MAC address the RC32 gives it. In LAN mode (*RC32
is the router*) that MAC is universal, so the S10's stock kernel names the link `eth0` (`ethN`). In uplink mode
(*Phone is the router*) it is locally administered, so the link is `usb0` (`usbN`). SegAP finds each board's
interface by its USB device, never by name: names move between boards on replug.

**Check on the phone** (as root, e.g. `adb shell su`):

```sh
sh /data/adb/multihotspot/mh_engine.sh usb status   # what SegAP sees: USBDEV / USBLINK lines (with the interface)
ls /sys/class/net                          # eth0 (RC32 is the router) or usb0 (phone is the router) while plugged in
ip rule                                    # SegAP's rules: 10520, 10530 (RC32 tables 61000-61003), 21410, 21520
ip route show table 61000                  # an RC32-is-the-router link's table (61000-61003): default via the RC32
cat /proc/sys/net/ipv4/conf/eth0/rp_filter # the link's interface (eth0 or usb0): 2 (loose), set by SegAP
/data/adb/magisk/busybox udhcpc --help     # the DHCP client used when the RC32 is the router
sh /data/adb/multihotspot/mh_engine.sh usb console <serial> status   # the RC32's status over its USB console
```

The USB part's log is `/data/adb/multihotspot/usb/usb.log`.

**Tested** on the S10 (Android 12, stock kernel, Magisk) with two RC32s, one at a time:

- *RC32 is the router* with HaLowRouter 1.5.0 and 1.6.0: the phone got its address by DHCP and the link was up
  about 4 s after plugging in.
- Switching to *Phone is the router* from the app (HaLowRouter 1.6.0): SegAP wrote the RC32's address, the RC32
  restarted, and the link was up about 4 s after it came back (ping about 2 ms). The RC32 reported the USB uplink
  healthy with internet through the phone, as a backup behind its Wi-Fi client uplink, and its admin API answered
  the phone over USB.
- Turning the RC32's Wi-Fi off in *Manage RC32* (USB its only uplink): this showed the firmware boot loop fixed in
  HaLowRouter 1.6.0 (see *Limits*); with 1.6.0 the RC32 runs normally with its Wi-Fi off.
- Updating SegAP while links were up: the USB part switched to the new version within about 20 s, and the links
  stayed or came back up.

- The network map (SegAP 1.4) with an RC32 on USB (*Phone is the router*) and a second RC32 over HaLow with a
  tablet on its USB: the map showed phone → RC32 → RC32 → tablet with their addresses, the details and copy
  buttons worked (Android 12 shows SegAP's own "Copied" message).
- Link status (SegAP 1.4, both RC32s on pre-release builds of HaLowRouter 1.7.0, a XIAO on 1.6.0 as a second
  HaLow station with a phone on its USB): the phone's own ping of the RC32 on USB, 2.2 ms with no loss (Android's
  `ping` runs from the app); the HaLow link between the RC32s with both signals, *-3/-4 dBm*, and its ping time; the XIAO's link
  as *–/-29 dBm* (1.6.0 doesn't report its side); the tablet on the second RC32's USB, 8 ms.

Not tested yet: an RC32 as the hotspot's internet source, HaLow devices in the *Via HaLow* list and the widget,
two RC32s at once on a hub (and the link between them on the map), the network map with a mesh or with an RC32
on USB that is a HaLow station, the phone's pings of its hotspot devices, other phones.

**Limits.**

- The phone's own apps don't use the RC32's internet: Android doesn't know the USB link (only the hotspot does).
- A phone-is-the-router link has no Tailscale exit node or shared subnet of its own, and no fixed IPs (the RC32's
  address is fixed anyway).
- In LAN mode the link is `ethN`, and Android's Ethernet service notices it: on the S10 it showed an Ethernet
  cable notification and logged `interfaceLinkStateChanged eth0`, but in testing it didn't start its own DHCP or
  network on the link. Other phones may differ. In uplink mode the link is `usbN`, which Android ignores.
- HaLowRouter before 1.6.0 (Heltec HaLow build) restarts in a loop when the RC32's Wi-Fi and Ethernet are both
  off, and ends in USB safe mode. On such firmware don't set its 2.4 GHz Wi-Fi to off in *Manage RC32* while its
  Ethernet is off; update it first.
- Going back to HaLowRouter 1.5.x on an RC32 that was ever in *Phone is the router* needs its USB uplink settings
  reset first: see *Downgrade* under [USB uplink](https://github.com/oshri-almog/HaLowRouter/blob/main/firmware/README.md#usb-uplink-phone-as-the-router)
  in HaLowRouter's firmware README.
- Needs root. Without root the USB section says "Needs root (Magisk)"; saved links are kept.

## Management server (preview)

A self-hosted management server (`server/` in this repository, run with Docker) can watch and manage many SegAP
phones and the HaLowRouter networks behind them from one web UI: their status and hotspot devices, battery and
(optionally) location, the RC32 boards on their USB ports with the HaLow units behind them, and statistics over
time. From the server you can change the whole SegAP configuration (with history), choose the profile in use,
start and stop the hotspot, switch networks on and off, ping from the phone, read the phone's logs, and relay
calls to the HaLowRouter boards' `/api/` (only to the phone's own boards and the networks the phone routes behind
them; never `/api/factory`, `/api/usb/flashmode` or `/api/mgmt/unpair` unless the server marks the call
dangerous). For HaLowRouter 1.9 units the phone relays the server's signed requests unchanged and never adds the
board's password to them. The protocol is in [server/PROTOCOL.md](server/PROTOCOL.md).

Try it without installing anything: the [live demo](https://oshri-almog.github.io/SegAP/) is the same UI with fictional data.

<p align="center">
<a href="https://oshri-almog.github.io/SegAP/"><img src="docs/screenshots/mgmt-topology.png" width="800" alt="SegAP management server: the Topology page with phones, the RC32 boards on their USB, HaLow units and the devices behind them (click to open the live demo)"></a><br>
<sub><b>Topology</b>: phones, the boards on their USB, HaLow units and their devices, with live signal and ping. Click it to open the live demo.</sub>
</p>

On the phone (Hotspot tab → *Management server*; the server's address is blurred):

<table>
<tr>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/mgmt-server.png" width="250" alt="Management server screen on the phone"><br><sub>Enrolled: the server, the connection, <i>Connected to the server</i> and location sharing</sub></td>
<td align="center" valign="top" width="33%"><img src="docs/screenshots/mgmt-enroll.png" width="250" alt="Enrolling with a server"><br><sub>Enrolling: the server's address and a one-time code from the server</sub></td>
<td></td>
</tr>
</table>

- **Enrolling**: create an enrollment code on the server, then on the phone open the Hotspot tab → *Management
  server* → *Connect to a server*, enter the server's address and the code, and tap **Enroll**. Or scan the
  server's QR code with the camera: it opens SegAP (`segap://mgmt/enroll?...`) with both filled in, and SegAP asks
  before it enrolls. A code works once, for 24 hours. Enrolling again (with a new code) replaces the old enrollment;
  *Forget this server* deletes it.
- **Reachable only over Tailscale**: the server listens on its tailnet only, so the phone needs the Tailscale app
  on and signed in to the same tailnet. The phone always connects out to the server (it works on mobile data and
  behind any NAT) and keeps one connection open, reconnecting by itself.
- **Notification**: while the phone is enrolled and *Connected to the server* is on, SegAP keeps a quiet
  notification *Managed by <server>* (a foreground service, so Android doesn't stop it); it starts again after
  the phone restarts. Turn *Connected to the server* off to disconnect without forgetting the server.
- **Location sharing** is off by default. *Share this phone's location* asks for the location permission (allow
  it while using the app) and then sends the phone's position (Android's GPS and network location, no Google
  services) with its reports, only while the server asks for it, for maps of signal strength by place. With the
  screen off the position keeps coming while the notification shows; after a restart it resumes once SegAP is
  opened (Android allows location for a service started at boot only after that).
- While the server can't be reached the phone keeps up to 24 hours of reports (one per 5 minutes) and sends them
  when it is back. Changes made on the phone reach the server as a new revision of its configuration.
- The server sees the configuration as it is, Wi-Fi passwords included, and keeps them encrypted. Enroll only
  with a server you run.

## SegAP on OpenWrt routers (pre-release)

The same SegAP runs on OpenWrt 22.03+ routers, GL.iNet firmware 4.x included: one Wi-Fi name with a password per
network, each network with its own subnet and rules, a Tailscale node per network, HaLowRouter boards on the router's
USB, and the management server. Routers appear with the phones on the server. It has its own pages in LuCI
(Services → SegAP) and in GL.iNet's web UI (Applications → SegAP), and it upgrades itself from a release (from LuCI,
the GL page or the server). Install it with one command on the router: see [openwrt/README.md](openwrt/README.md)
and the release [openwrt-v0.7.0-1](https://github.com/oshri-almog/SegAP/releases/tag/openwrt-v0.7.0-1).

## Requirements

- Android 11+ (minSdk 30), rooted with **Magisk**. On the S10, Magisk lives in the recovery partition: a
  normal reboot starts *without* root — use `adb reboot recovery` (or the Magisk key combo) to boot with root.
  Without root: [Shizuku](#without-root-the-shizuku-engine), with fewer features.
- Android's vendor `hostapd` at `/vendor/bin/hw/hostapd` and `dnsmasq` at `/system/bin/dnsmasq`.
- For per-device signal/traffic: arm64 and a Broadcom `bcmdhd` Wi-Fi driver (the bundled `libmhwl.so` is
  arm64-v8a only). Otherwise the app falls back to upload counters from the firewall and shows no signal.
- Optional: the Tailscale app, signed in, for "Access to Tailscale network". Per-network exit nodes and shared
  networks need an arm64 phone and internet access for the one-time download, not the Tailscale app.
- Optional, for [RC32 boards over USB](#rc32-halow-over-usb): root, USB OTG with a kernel that has the CDC-NCM
  driver (the S10's stock kernel has it), a busybox with `udhcpc` (Magisk's) for *RC32 is the router*, and
  HaLowRouter 1.5.0 or newer on the RC32 (1.6.0 or newer for *Phone is the router*).

Other phones may work but are untested; hotspot interface names, driver capabilities and vendor binaries differ.

## Download

Get the signed APK from [**Releases**](https://github.com/oshri-almog/SegAP/releases/latest), install it on the
rooted phone, open SegAP and tap **Grant** when Magisk asks for root (without root, see
[Shizuku](#without-root-the-shizuku-engine)). Each release lists the APK's SHA-256 and the signing certificate's
fingerprint.

## Build & install

Requirements: JDK 17+ (tested with 21) and the Android SDK with platform 35 and build-tools 35.0.0. The
included Gradle wrapper downloads Gradle 8.11.1. Point the build at your SDK with `ANDROID_HOME` or a
`local.properties` file containing `sdk.dir=/path/to/Android/Sdk`.

```bash
./gradlew assembleDebug testDebugUnitTest      # Windows: .\gradlew assembleDebug testDebugUnitTest
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Open the app on the phone and grant root when Magisk asks.

`./gradlew assembleRelease` builds a shrunk (R8) release APK, about 3.5 MB. To sign it, add
`segap.signing=<path>` to `local.properties`, pointing to a properties file with `storeFile`, `storePassword`,
`keyAlias` and `keyPassword`; without it the release APK is unsigned. A debug build and the published release are
signed with different keys, so switching between them means uninstalling first (the app's settings are lost).

The native helper is prebuilt in `app/src/main/jniLibs/arm64-v8a/libmhwl.so`. To rebuild it on Windows run
`native/build.ps1` (it expects NDK r27d unpacked at `%LOCALAPPDATA%\Android\Sdk\ndk-extract\android-ndk-r27d`;
edit `$ndk` if yours is elsewhere). On Linux/macOS:
`$NDK/toolchains/llvm/prebuilt/<host>/bin/aarch64-linux-android30-clang -O2 -fPIE -pie -s -o app/src/main/jniLibs/arm64-v8a/libmhwl.so native/mhwl.c`.

## Usage tips

- Changes apply when you tap **Apply changes** (on any tab while the hotspot runs; the hotspot restarts and
  devices reconnect by themselves). Switching a network on/off or choosing another profile (Status tab or widget)
  applies at once. Choosing a profile in the Hotspot tab only opens it for editing.
- With the Shizuku engine, the phone's hotspot uses the first network that is switched on: switch networks on/off
  to choose which password it uses.
- The root engine can't start while **USB tethering** (or another tethering that runs Android's DHCP server) is
  on: the DHCP port is taken ("DHCP server failed to start").
- Phones use a **different random MAC per Wi-Fi name (SSID)**: after changing the Wi-Fi name in the Hotspot tab,
  re-create fixed IPs / blocks. Renaming a network (Home, Guest, …) only changes its label in the app
  (and the name of its Tailscale device, if it has one).
- If Samsung's own hotspot (or Quick Share / Smart View) starts, it takes the radio; SegAP stops cleanly and
  says why.
- Devices that disconnect exactly **18 s** after connecting failed Android's IP provisioning — check DHCP with
  `adb logcat -s dnsmasq` and `/data/adb/multihotspot/dnsmasq.leases` (root). The app's Logs tab shows the
  engine log (connects and the network each device was assigned).
- The Android package is `com.oshri.multihotspot` (Gradle project `MultiHotspot`). The root engine keeps its
  state and full log in `/data/adb/multihotspot/` (`engine.log`, `state`, `dnsmasq.leases`) and hostapd's
  generated files in `/data/vendor/wifi/hostapd/mh/`.
  `adb shell su -c 'sh /data/adb/multihotspot/mh_engine.sh status'` prints the current state.

## Limitations

- Root engine: one access point, 2.4 GHz only (5 GHz was refused when tested, see above; the Shizuku engine can use
  5 GHz where the phone allows it); up to 10 clients (driver limit).
- Up to 8 networks; each needs its own password (8–63 printable ASCII characters, no leading/trailing space).
- IPv4 only. With *strict isolation* turned off (needed for casting/discovery), devices on all networks can
  reach each other directly over Wi-Fi.
- RC32 over USB: root only, up to 4 boards; the phone's own apps don't use an RC32's internet; *Phone is the
  router* needs HaLowRouter 1.6.0 or newer, and the boards' side of the map's link status 1.7.0 or newer (see
  [RC32 (HaLow) over USB](#rc32-halow-over-usb)).
- Without root only the Shizuku engine's subset works (see above). This is a personal project, not a Play Store
  app.

## Project layout

```
app/src/main/assets/mh_engine.sh   root engine
app/src/main/java/.../engine        HotspotBackend (root / Shizuku engines and their capabilities), RootShell, Engine
                                    (script install/start/stop/status, Tailscale instances, USB links and the RC32
                                    console), ConfigWriter, UsbStatus, TailscalePackage (pinned download),
                                    ShizukuBackend / ShizukuSupport
app/src/main/java/.../shizuku       HotspotUserService + HotspotCore (the phone's hotspot, run as shell by Shizuku)
app/src/main/aidl/                  IHotspotService (app <-> Shizuku service)
app/src/main/java/.../model         config model (networks, profiles, USB links), IPv4/MAC helpers, validation,
                                    profile editing, rate tracking
app/src/main/java/.../data          ConfigStore (saved config), Prefs
app/src/main/java/.../rc32          RC32 (HaLowRouter) API client, logins, device list, console replies, USB link decisions
app/src/main/java/.../mgmt          management agent: enrollment, the connection to the management server, telemetry,
                                    the server's requests (AgentOps), offline reports (TelBuffer), its service
app/src/main/java/.../netmap        the network map: one tree of every known device (NetworkMap) and its layout (MapLayout)
app/src/main/java/.../ui            Compose screens (tabs: status, hotspot, networks, fixed IPs, logs; profile drop-down;
                                    network and USB link editors; Manage RC32 and its web page; network map; QR)
app/src/main/java/.../widget        home-screen widget and its profile list
app/src/main/java/.../service       foreground service (notification, status polling), BootReceiver (USB links after
                                    boot or an app update)
app/src/main/java/.../root          HostapdCtl (optional root hostapd control client for debugging)
native/                             mhwl.c (Broadcom sta_info reader) + build script
app/src/test/                       unit tests (model, config writer, QR round-trip, rates, engine script guards, Shizuku
                                    engine, profiles, USB links, RC32 API and console, network map, management agent)
```
