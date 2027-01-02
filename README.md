# SegAP: segmented Wi-Fi for Android phones, OpenWrt routers and Raspberry Pis

**One Wi-Fi name, several passwords: each password is its own network.** Devices that join with the *Home* password
land in the Home LAN, the *Guest* password puts them in an isolated guest LAN, the *IoT* password in a LAN without
internet. Every network gets its own subnet, DHCP, DNS and firewall rules, and can have its own Tailscale exit node.

**[Wiki](https://github.com/oshri-almog/SegAP/wiki)**: installing, using and configuring every platform ·
**[Live demo](https://oshri-almog.github.io/SegAP/)**: the management server's web UI with fictional devices, in your
browser · **[ESP32-P4 live demo](https://oshri-almog.github.io/SegAP/esp32-p4/)**: the setup page of an ESP32-P4 board with
four HaLow boards · **[Raspberry Pi live demo](https://oshri-almog.github.io/SegAP/raspberry-pi/)**: SegAP's web page on a
Raspberry Pi · **[Releases](https://github.com/oshri-almog/SegAP/releases)**

<p align="center">
<img src="docs/screenshots/status.png" alt="Status tab: the hotspot is on, its profile, connected devices with signal and live traffic" width="250">
&nbsp;
<img src="docs/screenshots/networks.png" alt="Networks tab: Home, Guest and IoT, each with its own password and subnet, each switched on or off" width="250">
&nbsp;
<img src="docs/screenshots/network-map.png" alt="Network map: the phone, the RC32 on its USB, the HaLow units and their devices, with signal and ping on each link" width="250">
</p>

## Capabilities

### Segmented Wi-Fi
Up to 8 networks on one Wi-Fi name, each with its own subnet, DHCP range and DNS, internet on or off, devices that do
or don't see each other, and one-way access to other networks. Switch networks on and off, give devices fixed IPs,
block them, share a network by QR code. Hotspot profiles, a home-screen widget, and live signal, traffic and ping for
every device on a network map. [Using the Android app](https://github.com/oshri-almog/SegAP/wiki/Using-the-Android-app)

### Tailscale per network
A network can reach your tailnet, send its internet through an exit node of its own, or be shared with the tailnet as
a subnet route. [Tailscale per network](https://github.com/oshri-almog/SegAP/wiki/Tailscale-per-network)

### RC32 (HaLow) over USB
[HaLowRouter](https://github.com/oshri-almog/HaLowRouter) boards (Wi-Fi HaLow, 802.11ah, on the Heltec RC32) on the
phone's or router's USB, in both directions: the phone or router is the board's internet, or the board is an internet
source and a way into its long-range HaLow network. Manage the board from SegAP, and see its HaLow units and their
devices. [RC32 (HaLow) boards on USB](https://github.com/oshri-almog/SegAP/wiki/RC32-HaLow-boards-on-USB)

### OpenWrt routers
The same networks, Tailscale nodes and HaLow boards on OpenWrt 22.03+ routers, GL.iNet firmware 4.x included, installed
with one command and managed from LuCI, GL's web UI or the server.
[Install SegAP on OpenWrt](https://github.com/oshri-almog/SegAP/wiki/Install-SegAP-on-OpenWrt)

### Raspberry Pi and other Linux boards
The same networks on a Raspberry Pi with a USB Wi-Fi adapter, or on another 64-bit board with Debian 13, set up in the
browser on a page that the board serves itself. A first test version: what it was tested with, and what not, is in the
[wiki](https://github.com/oshri-almog/SegAP/wiki/Raspberry-Pi-troubleshooting#what-is-not-tested-yet).
[Try the live demo](https://oshri-almog.github.io/SegAP/raspberry-pi/) ·
[Install SegAP on a Raspberry Pi](https://github.com/oshri-almog/SegAP/wiki/Install-SegAP-on-a-Raspberry-Pi)

<p align="center">
<a href="https://oshri-almog.github.io/SegAP/raspberry-pi/"><img src="docs/screenshots/linux-demo.png" width="760" alt="SegAP's web page on a Raspberry Pi: three networks on a USB Wi-Fi adapter, their devices, and a HaLow board (click to open the live demo)"></a>
</p>

### Fleet management
A self-hosted server (Docker, reachable over your tailnet only) for many phones, routers and HaLow units: configuration
with history and rollback, topology and maps, statistics, global config sets with schedules and bulk actions, a
fleet-wide access policy, an address plan, HaLow meshes and firmware rollouts.
[Try the live demo](https://oshri-almog.github.io/SegAP/) ·
[Install the management server](https://github.com/oshri-almog/SegAP/wiki/Install-the-management-server) ·
[Management server on a small board](https://github.com/oshri-almog/SegAP/wiki/Management-server-on-a-small-board), without Docker (not released yet)

<p align="center">
<a href="https://oshri-almog.github.io/SegAP/"><img src="docs/screenshots/mgmt-config-sets.png" width="760" alt="The management server's Global config page: config sets, who follows each, their sync state and what each sets (click to open the live demo)"></a>
</p>

### Without root
The phone's own hotspot with one network, through Shizuku: root-only settings stay visible, greyed out.
[Running without root](https://github.com/oshri-almog/SegAP/wiki/Running-without-root)

## Hardware

| | Tested on |
|---|---|
| **Phones** | Samsung Galaxy S10 (rooted with Magisk: every feature); Galaxy S24 Ultra and Galaxy Tab S8 Ultra (Shizuku, without root) |
| **Routers** | GL.iNet GL-MT1300, GL-AR300M, GL-MT300N and GL-AXT1800 (OpenWrt 22.03 to 24.10, GL firmware 4.x) |
| **Linux boards** | Raspberry Pi Zero 2 W with an RTL8812CU USB Wi-Fi adapter (Raspberry Pi OS 64-bit, Trixie): the version before in full, the present one in a short test. MangoPi MQ-Quad (Armbian): an earlier test build |
| **HaLow boards** | Heltec RC32 and Seeed XIAO ESP32S3 with a Wi-Fi HaLow module, running HaLowRouter |
| **Server** | Any machine that runs Docker, with 2 GB of RAM. Without Docker, not released yet: Debian 13 (arm64 or amd64) with 1 GB, tried in containers on a PC only |

Details, notes per device and what other hardware needs: [Hardware](https://github.com/oshri-almog/SegAP/wiki/Hardware).

## Get started

| Platform | Latest | Start here |
|---|---|---|
| Android app | [1.5](https://github.com/oshri-almog/SegAP/releases/tag/v1.5); beta: [1.6-beta1](https://github.com/oshri-almog/SegAP/releases/tag/v1.6-beta1) | [Install the Android app](https://github.com/oshri-almog/SegAP/wiki/Install-the-Android-app) |
| OpenWrt routers | [0.9.4-1](https://github.com/oshri-almog/SegAP/releases/tag/openwrt-v0.9.4-1) (pre-release) | [Install SegAP on OpenWrt](https://github.com/oshri-almog/SegAP/wiki/Install-SegAP-on-OpenWrt) |
| Raspberry Pi, Debian 13 boards | [test versions](https://github.com/oshri-almog/SegAP/releases?q=linux&expanded=true) (pre-release) | [Install SegAP on a Raspberry Pi](https://github.com/oshri-almog/SegAP/wiki/Install-SegAP-on-a-Raspberry-Pi) |
| ESP32-P4 boards | [0.3.0-1](https://github.com/oshri-almog/SegAP/releases/tag/esp32-v0.3.0-1) (pre-release) | [SegAP on ESP32-P4](https://github.com/oshri-almog/SegAP/wiki/SegAP-on-ESP32-P4) |
| Management server | built from `master` | [Install the management server](https://github.com/oshri-almog/SegAP/wiki/Install-the-management-server) |
| Management server without Docker | no release yet: build it from `master` | [Management server on a small board](https://github.com/oshri-almog/SegAP/wiki/Management-server-on-a-small-board) |
| HaLowRouter firmware | [1.11.0](https://github.com/oshri-almog/HaLowRouter/releases/tag/v1.11.0) | [HaLowRouter](https://github.com/oshri-almog/HaLowRouter) |

## Future features

Ideas for what comes next. None of this is in SegAP yet, and there are no dates.

| Feature | What it would add |
|---|---|
| **Reticulum** | Support for [Reticulum](https://reticulum.network/) networks |
| **Zigbee** | SegAP as a Zigbee client or gateway |
| **Thread** | SegAP as a Thread client or gateway |
| **ESP-NOW** | SegAP as an ESP-NOW client or gateway |
| **Your idea** | New features that the community asks for: [open an issue](https://github.com/oshri-almog/SegAP/issues/new) and describe what you need |

### Funding

SegAP is a personal project, and **I need funding to add new support to it**. The money goes to:

- **AI credit**, for developing the new features
- **Hardware**, for developing and testing them on real devices

**Donate with Bitcoin** (Bitcoin network only):

```
bc1q4k3rq77p53gj8c92789mrc4t92hp73zqrldvfe
```

**Gift a Claude subscription:** buy one at [claude.ai/gift](https://claude.ai/gift) and have it emailed to
[Sponsorships.GitHub@almog.me](mailto:Sponsorships.GitHub@almog.me). Please don't post gift links in public issues.

If you want to fund a feature or give hardware for it, [open an issue](https://github.com/oshri-almog/SegAP/issues/new) and
say which one. Issues are public, so leave out payment details and private addresses.

## Documentation

The **[wiki](https://github.com/oshri-almog/SegAP/wiki)** is the manual: installing, using and configuring the app, the
routers and the server, the hardware, [building from source](https://github.com/oshri-almog/SegAP/wiki/Building-from-source)
and [how it works](https://github.com/oshri-almog/SegAP/wiki/How-it-works). The design documents stay with the code:
[server/DESIGN.md](server/DESIGN.md), [PROTOCOL.md](server/PROTOCOL.md), [API.md](server/API.md),
[CONFIG-SETS.md](server/CONFIG-SETS.md), [ACCESS-POLICY.md](server/ACCESS-POLICY.md),
[ADDRESS-PLAN.md](server/ADDRESS-PLAN.md), [NODE-NAMING.md](server/NODE-NAMING.md),
[openwrt/DESIGN.md](openwrt/DESIGN.md) and [openwrt/PI-DESIGN.md](openwrt/PI-DESIGN.md).

## Repository

| Folder | What |
|---|---|
| [`app/`](app/) | The Android app (Kotlin, Jetpack Compose) and its root engine (`mh_engine.sh`) |
| [`native/`](native/) | `libmhwl.so`, the Broadcom `sta_info` reader for per-device signal and traffic; [`usbwifi/`](native/usbwifi/README.md): about the drivers for USB Wi-Fi adapters |
| [`server/`](server/) | The management server: API, web UI and live demo (TypeScript, Docker) |
| [`openwrt/`](openwrt/) | SegAP on OpenWrt and on Linux boards: segapd (Go), the lite edition (Lua), the LuCI and GL pages, packaging |
| [`docs/screenshots/`](docs/screenshots/) | The screenshots used here and in the wiki |

SegAP is under the MIT license ([LICENSE](LICENSE)). Code of others in its folders (for example `esp32/components/microlink`, `usb`,
`segap_usbport/tinyusb`, the Linux package's `licences/`) keeps its own licence, which stands beside it.

A personal project, not a Play Store app. Tailscale is © Tailscale Inc. & contributors (BSD-3-Clause,
https://github.com/tailscale/tailscale): SegAP doesn't redistribute it, the app and the routers download the official
package.
