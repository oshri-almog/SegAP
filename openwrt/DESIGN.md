# SegAP for OpenWrt: design (draft for review, 2026-12-22)

SegAP on an OpenWrt router does what SegAP does on a rooted Android phone. It serves one Wi-Fi name with a
different password per network, and every network gets its own subnet, rules and internet path. Each network can
have its own Tailscale node, used as an exit node or to share the subnet. HaLowRouter units on the router's USB are
driven in both directions. The router is managed from the management server like a phone. The first target is
your GL.iNet GL-MT1300; the same package should run on other OpenWrt 22.03+ routers.

Sources: the inventory of the Android app (every feature, with file references) and read-only checks on the
GL-MT1300. Items still to prove on the router are marked **(prototype)**.

## 1. Scope: parity, feature by feature

| Android feature | On OpenWrt |
|---|---|
| One SSID, one password per network (multi-PSK), device → network by its password | hostapd `wpa_psk_file` with a VLAN per password (`vlanid=`), `dynamic_vlan`, one bridge per network. The device lands in its network's bridge by itself. No log watching, unlike Android's logcat daemon. **(prototype)** |
| Per-network subnet, gateway, DHCP range, lease, DNS | One netifd interface and one dnsmasq pool (`dhcp` section) per network, owned by SegAP. |
| Internet on/off; devices see each other or not; one-way reach between networks; anti-spoof; MSS clamp | A fw4 zone per network, plus SegAP's own nftables table `inet segap` for the rules UCI can't express: per-MAC anti-spoof, one-way reach with replies only, MSS. Devices of one network are kept apart by a filter on each of its Wi-Fi ports (same band) plus bridge port isolation (between the bands); hostapd's `isolate` does nothing there. See `segapd/README.md`, "Devices of one network kept apart". |
| Strict isolation, blocked devices, fixed IPs | `isolate`, hostapd `macfilter=deny` with `maclist`, dnsmasq `host` sections tagged per network. |
| Channel, 20/40 MHz, tx power, hidden, max clients, BSSID | UCI `wifi-device` / `wifi-iface` options. The router has two radios (2.4 and 5 GHz). A profile chooses which radios carry the SSID and the settings of each. |
| Internet source (upstream) | Each network follows the router's normal default route by default: WAN, the Wi-Fi repeater, a modem or USB tethering, as GL's multi-WAN (mwan3) decides. It can be pinned to one uplink with `ip rule iif br-segap-<id> lookup <table>`. Pinning to a HaLow unit's internet keeps Android's health check. |
| Access to the tailnet through the router's own Tailscale | Route the network's 100.64/10 traffic into the existing `tailscaled` (GL's package) with masquerade, when that is on. **(prototype: GL's tailscale firewall rules)** |
| Tailscale node per network: exit node, subnet sharing | Same model as Android: one `tailscaled` per network in its own network namespace (`ip netns` + `veth`), kernel tun, its own state dir, hostname `segap-<network>`. The routing rules and fallback logic are ported from the engine. The binary is the router's installed `tailscale` (1.32.3 on the GL: it has `--exit-node` and `--advertise-routes`, but **no `tailscale set`**, so changes go through `tailscale up --reset` with every flag, as the Android engine's login already does). About 27 MB RAM per instance: the number of instances is capped by free memory. |
| Login of those nodes | The login link and QR code, as on Android, in LuCI and on the server. New and optional: the management server mints a one-time auth key for the node (it already holds an OAuth client with Keys scope), so nobody has to open a link. |
| HaLow units on USB (both directions, console, board API, logins, polling, networks behind the unit, internet source) | A port of the engine's `usb` part: detect boards by sysfs (303a:4071 / 1001, serial = factory MAC), DHCP client or static address per mode, routes and tables, firewall, health ping. The console uses termios set in code (never 1200 baud), so no `stty` is needed. The board HTTP API client, stored logins and `?watch=1` follow the app. |
| Connected devices with RSSI, rates, bytes, hostnames | `ubus call hostapd.<if> get_clients`, `iwinfo` assoclist and the dnsmasq leases. "Via HaLow" devices come from the boards' `/api/clients`, as on Android. |
| Network map | In LuCI, a simple tree. The full map is on the management server's Topology page. |
| Profiles, Apply / Start / Stop, pending changes, QR per network, logs | LuCI pages. Apply goes through LuCI's apply-with-rollback (§4). |
| Management server | The same WebSocket agent protocol, with the same config model plus router fields (§5). |
| Android-only: widget, Shizuku engine, foreground notification, wake locks, Android permissions | Not ported. The LuCI status page replaces the notification. |
| ~~WireGuard per network~~ (dropped on 2026-12-22, §3a) | – |

## 2. What the GL-MT1300 offers (checked)
- **System:** GL firmware 4.3.31 on OpenWrt 22.03.4, mipsel_24kc, 4 threads, 256 MB RAM (about 140 MB available), **about 4 MB free flash**, 120 MB tmpfs.
- **Wi-Fi:** full hostapd (wpad-openssl 2.10) with `wpa_psk_file`, `vlan_file` and `dynamic_vlan`. netifd's hostapd.sh handles `wpa_psk_file`, `vlan_file` and wifi-vlan sections. GL's own SSIDs are off today; the router is a Wi-Fi client (wwan) and has a wired WAN.
- **Firewall and routing:** fw4 (nftables), mwan3, ip-full (`ip netns`), network namespaces in the kernel, `/dev/net/tun`.
- **Feeds:** kmod-veth, coreutils-stty, picocom, rpcd-mod-ucode, libuwsc and kmod-tun are available.
- **Tailscale:** 1.32.3 in ROM (29 MB), running as gl-mt1300.
- **LuCI:** installed (luci-base, mod-network, rpcd) behind GL's nginx.
- **GL and the HaLow board:** GL already uses the HaLow board on USB as a WAN. Its hotplug script `/etc/hotplug.d/usb/31-tethering` creates `network.tethering` (DHCP on eth1, metric 30, an mwan3 member). SegAP must take that over or cooperate with it (decision 4).

## 3. Architecture

```
 LuCI app (luci-app-segap, JS)  ──rpcd (ucode plugin, ACL)──┐
 Management server  ──WSS over the tailnet──┐                │
                                            ▼                ▼
                     segapd (one binary): agent | engine | local API (unix socket)
                        │ UCI (segap_* sections), ubus, nft table inet segap, ip rules/tables,
                        │ netns + veth + tailscaled per network, USB boards (sysfs, DHCP, console, HTTP)
                        ▼
                     netifd / hostapd / dnsmasq / fw4 / mwan3 (OpenWrt's own daemons do the work)
```

- **segapd**, a single static binary (procd service, respawn), has three parts:
  - The engine renders the config into UCI sections that SegAP alone owns (`segap_*` in wireless, network, dhcp and firewall). It reloads only what changed, through `ubus call network reload`, `wifi reload <radio>` and `service dnsmasq reload`. It keeps its own nft table, ip rules, namespaces and USB loop.
  - The agent is the management-server connection.
  - A local JSON API on a unix socket serves LuCI.
- **Config:** the Android model, unchanged where it applies (Group, StaticLease, UsbLink, HotspotConfig, profiles), stored as `/etc/segap/config.json`. The server's existing validation and phone config editor keep working. Router additions:
  - per-profile radio choice and per-band channel, width and tx power;
  - an "uplink" choice per network (auto or a named uplink) in place of "Phone's own Wi-Fi" KEEP/OFF;
  - a fixed location, since there is no GPS.
- **State:** login state of the per-network Tailscale nodes in `/etc/segap/ts/<id>/` (flash, small, rarely written); everything else in `/tmp/segap`.
- **Never touched:** GL's lan, wan, wwan, guest, tailscale and modem sections, the user's other UCI, and GL's UI. SSH and the router's own Tailscale must stay reachable whatever SegAP does.

## 3a. WireGuard (dropped on 2026-12-22)
**Dropped by the user on 2026-12-22:** per-network Tailscale nodes, run from external storage when flash is short (§11), cover the same needs. P4 and P6 are cancelled, and the lite edition has no WireGuard. The design below is kept for reference only.

Each network can use WireGuard in three ways, next to or instead of Tailscale:

1. **Exit tunnel.**
   - The network's internet goes out through a WireGuard peer: a VPN provider, or your own server.
   - You import a `.conf` or paste the keys and endpoint.
   - It is active only while the latest handshake is under 3 minutes old. Otherwise the network falls back to its normal uplink, like the Tailscale exit node's fallback.
   - It has its own DNS (the tunnel's) and a kill-switch option (no fallback).
2. **Site-to-site.**
   - The network's subnet is shared with a remote peer, and the subnets behind that peer are reachable.
   - Direction (one-way or both ways) follows the network's existing reach rules (canReach).
3. **WireGuard server.**
   - Phones and laptops connect into a chosen network from anywhere, on a UDP port the router listens on.
   - Peers (name, generated keys, an address in a tunnel subnet routed into the network) are made in the UIs, which show the client config as text and QR code.
   - Revoking a peer removes it at once.

**Config:** `Group.wireguard`:

- `exit` (peer, keys, allowed IPs, DNS, kill switch);
- `sites[]` (peer, keys, remote subnets, direction);
- `server` (port, tunnel subnet, `peers[]`).

**Secrets.** Private keys and preshared keys are stored encrypted on the server, like the other secrets. They are sent only inside the authenticated agent connection and never shown again; a peer's QR code is shown once, when the peer is made.

| | OpenWrt | Android (root) |
|---|---|---|
| Implementation | kmod-wireguard + wireguard-tools; netifd `proto wireguard` interfaces `segap_wg_<id>` | Static arm64 `wireguard-go` + `wg` (downloaded like the Tailscale package, pinned SHA-256), one per network in its own netns, like the Tailscale instances; the kernel module where the phone's kernel has it |
| Exit routing | `ip rule iif br-segap-<id> lookup <wg table>` while the handshake is fresh | The same table/rule scheme as the Tailscale exit (rule 21450 slot) |
| Server | listen port opened in fw4, peers into the network's zone | a port opened in the engine firewall; the phone must be reachable (port forward or Tailscale) |
| Lua lite edition | exit tunnel and site-to-site only (kernel WireGuard costs little RAM) | n/a |

## 3b. Editions and UIs
- **segapd (Go), full edition:** everything in this document. For routers with about 3.5 MB of free flash or more.
- **segap-lite (Lua on lua-eco, already on GL firmware):** for routers with less flash. It covers:
  - networks and multi-PSK Wi-Fi, DHCP, firewall, reach, uplinks, and access to the tailnet through the router's
    own Tailscale;
  - HaLow boards on USB (both directions, console, board API);
  - the management agent.

  It has no per-network Tailscale nodes, because they need RAM these routers lack.

  **Built (P7, 2026-12-22):** `openwrt/segap-lite`, package `segap-lite_<version>_all.ipk` (Provides and Conflicts
  `segap`; `segap` conflicts with it too).
  - It installs as `/usr/sbin/segapd` with the Go edition's CLI, local API (unix socket, and HTTP on 127.0.0.1:7380
    with the token), files and init/hotplug scripts, so the LuCI app works unchanged. Its status says
    `"edition": "lite"`; the `ts_*` methods answer that lite has no Tailscale nodes, and LuCI hides that UI.
  - About 96 KB of flash: the Lua code stays gzip'd on flash and is unpacked to RAM (about 330 KB in /tmp) at the
    first run per boot. The daemon's RSS is about 3-6 MB.
  - It passes 25 of the 27 golden cases byte for byte; the two `ts-*` cases need Tailscale nodes.
  - **The board console needs lua-eco's termios module (`lua-eco-termios`) or `stty` (`coreutils-stty`).** Stock
    OpenWrt 22.03 BusyBox has no `stty`; the Go edition sets termios in code.
  - It depends on `lua-eco` and, like `segap`, on `ip-full` (about 400 KB with libbpf when it isn't installed yet).
  - lua-eco's TLS checks the server's certificate chain; it checks the host name only when lua-eco is built with
    mbedTLS.

  Both editions read the same `config.json` and speak the same protocol. The installer checks free flash and RAM and offers the edition that fits. The renderers (config → UCI, nft, rules) are specified once, by golden test files that both editions must pass.
- **UIs:**
  - **LuCI app** (Services → SegAP): every setting and status page.
  - **Management server:** the same settings remotely (§5).
  - **GL.iNet UI page:** a SegAP entry in GL's interface showing status, networks and enrollment. It links to the LuCI app for the rest. GL's plugin mechanism is undocumented: P0 checks how GL 4.x adds menu pages (`/www/js`, gl-sdk4 UI routes) before this is promised beyond a status page.

## 4. Safety on a real router
- **Apply with rollback**, LuCI style. Write, then reload. If the router loses the management session, or LuCI's confirm doesn't arrive within 60 s, restore the previous `segap_*` sections and reload. The previous config is kept as `config.prev.json`.
- **No surprise uplink changes.** SegAP creates new networks and bridges. It never edits `lan` or `wan`, and never takes the default route unless a network is pinned to an uplink.
- **Stop means stop.** `service segap stop` removes every `segap_*` section, the nft table, the rules, the namespaces and the instances, and the router is as it was. Uninstalling does the same.
- **Hard limits:** at most 8 networks and 4 USB links (as on Android). Tailscale instances are capped by free RAM, and no new instance starts while less than 60 MB would remain.

## 5. Management server changes
- **Enrollment** gains `platform: "android" | "openwrt"`, plus `os` and `model` (today: an `android` field). Routers appear with the phones, with a type shown in the list, Topology and Map.
- **Config:** the shared zod schema gains the router fields (§3). The server's config editor shows radio and uplink settings for routers and hides Android-only ones (engine mode, Shizuku).
- **Telemetry:**
  - battery null;
  - location from the router's fixed position;
  - the per-network Tailscale state, which Android never sends today (status lines `EXIT`/`SUBNET`);
  - the same raw HaLow board `status` and `clients` as the phone.
- **Optional:** "Log this network's Tailscale node in" mints a one-time tagged key (needs the server's OAuth client with Keys scope) and sends it to the router.

## 6. Packaging and install
- **Packages:** `segap_<ver>_<arch>.ipk` and `luci-app-segap_<ver>_all.ipk`.
  - Built in Docker without the full OpenWrt SDK: cross-compile segapd, then `ipkg-build`.
  - First arch mipsel_24kc; then aarch64 and x86_64.
  - Hosted on GitHub releases. Installed with `opkg install`, later updated by the server.
- **Dependencies:**
  - kmod-veth, ip-full, kmod-usb-net-cdc-ncm, kmod-usb-acm, wpad (full);
  - kmod-tun and tailscale, recommended.
- **Flash budget:** segapd must fit in about 3 MB with room left on a 4 MB overlay. A compressed Go binary is about 2.5-3.5 MB **(prototype: measure)**. A Lua implementation is about 0.3 MB (decision 1).

## 7. Testing
- **Unit tests:** pure renderers (config → UCI sections, nft rules, ip rules, hostapd psk/vlan files) with golden files; the agent against a fake server; the USB state machine with a fake sysfs.
- **Integration:** an OpenWrt 22.03 x86_64 rootfs container covers UCI, fw4, netns, veth and Tailscale, without Wi-Fi.
- **On the GL-MT1300**, after your OK for each step:
  1. a networks-only test (one SSID, two passwords, two networks);
  2. HaLow USB in both directions;
  3. Tailscale nodes;
  4. enrollment to the dev server, then the real one.

## 8. Phases (rough, my estimates)
| Phase | What | Effort |
|---|---|---|
| P0 prototype | By hand on the router, reversible: PPSK with two VLAN bridges; one netns + veth tailscaled; one WireGuard interface; the board in both USB modes with GL's tethering off for 303a; how GL 4.x adds a UI page. Measure the Go binary size and RAM. | 3-4 days |
| P1 core (Go) | segapd engine: networks, Wi-Fi, DHCP, firewall, isolation, reach, uplinks, status. LuCI basic pages; packaging; apply with rollback. | 2 weeks |
| P2 HaLow USB | Both modes, console, board API, logins, polling, networks behind the unit, internet source. GL tethering off for 303a. | 1-1.5 weeks |
| P3 Tailscale per network | Instances, exit node, subnet sharing, fallback, login (link, plus the server's one-time key). | 1 week |
| ~~P4 WireGuard on routers~~ | Dropped (2026-12-22). | – |
| P5 management | Agent and server changes: platform, router config fields, WireGuard secrets, Phones renamed Devices with a type, router icons in Topology and Map. | 1.5 weeks |
| ~~P6 WireGuard in the Android app~~ | Dropped (2026-12-22). | – |
| P7 Lua lite edition | The lite feature set against the same golden tests; installer edition choice. **Built 2026-12-22** (`openwrt/segap-lite`, §3b); the installer's edition choice came with P8 (`package/install.sh`). | 2-3 weeks |
| P8 GL UI page and polish | The GL.iNet page, profiles, LuCI device list and map tree, docs, release. **Built and tested 2026-12-23:** `gl-segap-ui` (Applications → SegAP), LuCI Devices (with the HaLow devices and the map tree) and Profiles pages, the installer (`package/install.sh`, the edition choice of P7), `README.md`. | 1-1.5 weeks |

## 9. Decisions (2026-12-22)
| # | Decision |
|---|---|
| 1 | **Go** for the full edition, plus a **Lua lite** edition for routers with too little flash (§3b). |
| 2 | **All three UIs:** a LuCI app, the management server, and a page in GL.iNet's UI (§3b). |
| 3 | The SSID on **both radios**, chosen per profile (recommended default). |
| 4 | **SegAP owns HaLow boards** (USB 303a): GL's tethering is turned off for them only. |
| 5 | **The router's installed Tailscale package** for the per-network nodes (recommended default). |
| 6 | Tailscale login per network: **the link and QR code, plus the server's one-time key** (recommended default). |
| 7 | **Phones renamed Devices**, with a type (Phone / Router) and a filter. |
| 8 | **OpenWrt 22.03 and newer** (recommended default). |
| 9 | ~~WireGuard per network on routers and in the Android app~~: **dropped on 2026-12-22**. Tailscale per network, from external storage where flash is short, covers it (§3a). |

## 10. P0 results (2026-12-22, GL-MT1300, all undone afterwards)
| Test | Result |
|---|---|
| One SSID, two passwords, two networks | **Works.** netifd turned `wifi-vlan`/`wifi-station` sections into hostapd's `wpa_psk_file` + `vlan_file` (`wlan0-v1`, `wlan0-v2`), each VLAN in its own bridge. The AR300M, as a test client, got 10.211.1.137 with password one and 10.211.2.137 with password two on the same SSID. |
| Tailscale node in a netns | **Works.** `ip netns` + veth + a fw4 zone forwarded to `wan` (masquerade by the wan zone): internet and DNS inside the namespace; a second `tailscaled` (the router's binary) reached the control server (NeedsLogin); 23 MB RSS; 128 MB still available. |
| WireGuard | **Works.** Kernel interface with a generated key on a UDP port; an interface moved into a namespace. |
| HaLow board, board is the router | **Works** once GL's tethering is off (`network.tethering.disabled=1`) and SegAP sets the link up itself: own DHCP lease, default route only in a separate table, board ping and API (401 = login needed), internet through the board via that table. |
| HaLow board, router is the router | **Works.** `config set {"usb":{"mode":"wan"}}` over the console: the board came back within seconds as `usb0` (locally administered MAC), reachable at its static uplink address; GL's tethering stayed off. Restored to `lan` mode: board config identical to before. |
| Console | 115200 raw with `stty` works; the first `\n` yields `ERR unknown command` (the reply is the last OK/ERR/JSON line, as on Android). Go's termios works on both routers, so `stty` is not needed in the product. |
| Go binary | A probe with TLS, WebSocket, JSON and termios: 7.8 MB stripped, **2.0 MB with UPX**, for mipsle (MT1300) and mips (AR300M). It runs from RAM on both, about 6 MB of memory. HTTPS on the AR300M took 2.9 s (TLS on its slow CPU). |

**Design consequences**
1. **Never reload netifd as a whole.** Both `/etc/init.d/network reload` and `ubus call network reload` restart GL's `tailscaled` (about 15 s without the router's own Tailscale). SegAP adds and removes its interfaces with `ubus call network add_dynamic` / `ifup` / `ifdown` and edits its bridges directly. Wi-Fi changes use `wifi reload <radio>`, which is per radio. Firewall changes use `fw4 reload`, which doesn't restart Tailscale.
2. **Per-network `tailscaled` must not share `/etc` with the router's Tailscale.** On stop, the test instance "restored" DNS and deleted the router Tailscale's `/etc/resolv.pre-tailscale-backup.conf`. The router then lost DNS for internet names until GL's Tailscale was restarted with the backup recreated. Fixed during P0. Each instance runs with `--accept-dns=false` from its first start, in its own mount namespace with a private `/etc`, and is stopped with `--cleanup` disabled.
3. **GL's tethering:** its `31-tethering` hotplug script takes the last USB network interface as `network.tethering.ifname`, with one global `disabled` switch and no device filter. SegAP installs a later hotplug script that keeps HaLow boards (303a) out of `tethering`. Other USB devices keep GL's behaviour, and when no other USB uplink is plugged in, `tethering` is left disabled.
4. **The GL-AR300M has 180 KB of free flash** (128 MB RAM, big-endian MIPS). The Go edition can only run from RAM there (2 MB download at boot), so the Lua lite edition is its real target. It already has kmod-wireguard, wireguard-tools and a newer lua-eco (2023-12).

## 11. External storage for routers with little flash (tested 2026-12-22, GL-MT1300 + 32 GB microSD)
| Test | Result |
|---|---|
| Format and mount | ext4 (`mkfs.ext4 -L segap -m 1`), mounted by UUID through block-mount (`fstab`), so it comes back at boot: `/mnt/segap`, 28.8 GB free. The router's flash is untouched (2.7 MB free). |
| Latest Tailscale on the card | Official static `tailscale_1.106.6_mipsle.tgz` from pkgs.tailscale.com, SHA-256 checked: 77 MB (`tailscale` 35 MB, `tailscaled` 42 MB). Unlike GL's 1.32.3 it has `tailscale set`. |
| Per-network node from the card | In its own netns (veth + a fw4 zone forwarded to `wan`), with a **private `/etc`**: a copy of ssl, hosts, passwd and group plus its own resolv.conf, bind-mounted over `/etc` inside `ip netns exec`'s mount namespace. It reached the control server (NeedsLogin with a link). Afterwards the router's own Tailscale kept its process and its DNS backup file, and the router resolved internet and tailnet names. 36 MB RSS, against 23 MB for 1.32.3. |
| segapd from the card | `segapd version`, `sysinfo` and `ctl status` run from `/mnt/segap/segap/bin`. |

**Design**
- **SegAP storage.** segapd uses a mounted ext4 filesystem on SD or USB that holds a `segap/` directory, or one chosen in LuCI or on the server. It downloads the official Tailscale build for the router's arch there (pinned version + SHA-256, like the Android app's TailscalePackage), and runs the per-network nodes from it, each with a private `/etc`.
- **Without storage,** it uses the router's installed `tailscale`. On GL that is 1.32.3: changes go through `tailscale up --reset`, as on Android.
- **segap-launcher package (about 5 KB):** the init script, the LuCI app and a launcher that runs segapd from storage, downloading it there if missing. It makes the full Go edition usable on routers with under 1.5 MB of free flash but an SD or USB port. Routers with neither get the Lua lite edition.
- **RAM is the real limit.** The latest tailscaled needs about 36 MB per node. segapd starts a node only while at least 60 MB would remain: on the GL-MT1300 (110 MB available) that is two nodes. The GL-AR300M (128 MB RAM, its only USB port taken by the HaLow board) stays on the lite edition.
