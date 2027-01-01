# SegAP on OpenWrt routers

SegAP on a router does what SegAP does on a rooted Android phone: **one Wi-Fi name, a different password for each
network**, and every network gets its own subnet, rules and internet path. Each network can have its own Tailscale
node (an exit node, or the network shared with your tailnet). HaLowRouter boards on the router's USB are driven in
both directions, and the router can be managed from the SegAP management server like a phone.

It runs on OpenWrt 22.03 and newer, GL.iNet firmware 4.x included, in three editions (full; full from an SD card or USB
drive; lite) that the installer picks from the router's flash, storage and architecture.

- **Install, upgrade and uninstall** (one command on the router): [Install SegAP on OpenWrt](https://github.com/oshri-almog/SegAP/wiki/Install-SegAP-on-OpenWrt)
- **Using it**: [Managing an OpenWrt router](https://github.com/oshri-almog/SegAP/wiki/Managing-an-OpenWrt-router): LuCI's pages, the page in GL.iNet's web
  UI, the management server
- **Tested routers** and their notes: [Hardware](https://github.com/oshri-almog/SegAP/wiki/Hardware#routers-segap-on-openwrt)
- **Releases**: the [`openwrt-v*` releases](https://github.com/oshri-almog/SegAP/releases?q=openwrt&expanded=true), each
  with its installer, packages and `SHA256SUMS`

**On a Raspberry Pi or another 64-bit board with Debian 13** the same program runs with a page of its own instead of LuCI:
[Install SegAP on a Raspberry Pi](https://github.com/oshri-almog/SegAP/wiki/Install-SegAP-on-a-Raspberry-Pi),
[Managing a Raspberry Pi](https://github.com/oshri-almog/SegAP/wiki/Managing-a-Raspberry-Pi), and for building it
[package/linux](package/linux/README.md). Its releases have tags `linux-v*`. It is a first test version;
[what isn't tested yet](https://github.com/oshri-almog/SegAP/wiki/Raspberry-Pi-troubleshooting#what-is-not-tested-yet).

## In this folder

| Folder | What |
|---|---|
| [`DESIGN.md`](DESIGN.md) | The design, the decisions and the test results by phase (P0-P8) |
| [`PI-DESIGN.md`](PI-DESIGN.md) | The design for Linux boards, with what was measured; also [`PI-USERS-DESIGN.md`](PI-USERS-DESIGN.md), [`PI-NETWORKD.md`](PI-NETWORKD.md) and [`PI-USB-PORT-DESIGN.md`](PI-USB-PORT-DESIGN.md) |
| [`segapd/`](segapd/) | The full edition's daemon (Go): engine, management agent, local API, HaLow boards, Tailscale nodes. Also the Linux boards' (`cmd/segapd-pi`) |
| [`segap-lite/`](segap-lite/) | The lite edition (Lua on lua-eco) |
| [`luci-app-segap/`](luci-app-segap/) | The LuCI pages and their rpcd plugin |
| [`gl-segap-ui/`](gl-segap-ui/) | The page in GL.iNet's web UI and its RPC object |
| [`package/`](package/) | Building the packages (Docker, no OpenWrt SDK) and the installer; see [package/README.md](package/README.md) |
| [`test/`](test/) | The integration tests in an OpenWrt container |
