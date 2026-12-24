# SegAP on OpenWrt routers

SegAP on a router does what SegAP does on a rooted Android phone: **one Wi-Fi name, a different password for each
network**, and every network gets its own subnet, rules and internet path. Each network can have its own Tailscale
node (an exit node, or the network shared with your tailnet). HaLowRouter boards on the router's USB are driven in
both directions, and the router can be managed from the SegAP management server like a phone.

It runs on OpenWrt 22.03 and newer, GL.iNet firmware 4.x included. Tested on a GL-MT1300 (MT7621, 4 MB of flash free),
a GL-AR300M (ath79, 128 MB of RAM, about 180 KB of flash free, a USB drive), a GL-MT300N (MT7620, 64 MB of RAM, plain
OpenWrt 24.10, a USB drive) and a GL-AXT1800 (ARM64, GL firmware 4.8 on OpenWrt 23.05, an SD card). On the GL-AXT1800 (ath11k) a radio carrying the
router's own Wi-Fi runs SegAP's network only with a beacon interval of 100 (it was 20 there: the driver then refuses a
second network); SegAP warns about that, and an apply whose Wi-Fi doesn't come back is rolled back at once. An RC32
works plugged straight into its USB port; on an extension cable with an Ethernet hat on the board, or through a USB hub,
the board's USB link kept failing. Its GL kernel has a broken Multipath TCP backport, so segapd's local API listens with
plain TCP (Go would use MPTCP there by default). A router with 64 MB of RAM runs SegAP and its HaLow boards from a USB drive, but a Tailscale
node doesn't fit next to it (tailscaled ran out of RAM and kept reading its code from the drive), so such a router can't
reach the management server by itself.

## Install

On the router, as root (SSH):

```sh
wget -O /tmp/install.sh https://github.com/oshri-almog/SegAP/releases/download/openwrt-v0.9.0-1/install.sh
sh /tmp/install.sh --dry-run     # what it would do, nothing changed
sh /tmp/install.sh               # install
```

On plain OpenWrt 24.10, `wget` (uclient-fetch) may time out on github.com: then `opkg update && opkg install curl` and
fetch it with `curl -fsSL -o /tmp/install.sh <the same address>`. The installer uses curl when it is there.

The installer looks at the router and picks the edition that fits:

| Edition | Package | When | What you get |
|---|---|---|---|
| **Full** | `segap` | about 2.6 MB of flash free (MT7621 or ath79 MIPS) | everything |
| **Full, from storage** | `segap-launcher` | little flash (MIPS), or any ARM64 router (`aarch64_*`), with an SD card or USB drive (ext4) mounted under `/mnt` | everything, with segapd and LuCI's pages on the drive (a few KB on flash) |
| **Lite** | `segap-lite` | little flash and no drive (any architecture; needs `lua-eco`, which GL firmware has) | networks, multi-password Wi-Fi, HaLow boards, management; no Tailscale node per network |

It also installs the LuCI pages (from flash when there is room, from the drive with the launcher) and, on GL.iNet
firmware, SegAP's page in GL's own web UI. Every download is checked against the release's `SHA256SUMS`. Options:
`--edition full|launcher|lite`, `--storage <path>`, `--source <folder or URL>` (packages copied to the router
yourself), `--enroll '<link>'` (enroll in a management server right away), `--no-luci`, `--no-gl`, `--luci-storage` (with the
launcher, the LuCI pages on the drive too, only links on flash), `--yes`. The full edition and the launcher need
`kmod-tun` and `kmod-veth`, installed from the feeds when missing (GL firmware has them).

Nothing comes up until SegAP is set up: the router's own networks, Wi-Fi and internet are left as they are. Running
the installer again keeps what is installed, upgrades another version (the full edition with `segapd upgrade`,
safely on a router with little flash) and adds the pages that are missing. Switching editions keeps the settings.

## Three ways to manage it

- **LuCI** (Services → SegAP): every setting. Status, Devices (every device, the HaLow devices too, and the map as a
  tree), Networks (passwords, subnets, internet, Tailscale per network), HaLow (USB), Wi-Fi, Profiles, Fixed IPs,
  Management (enrollment) and Logs. Save & Apply rolls back by itself if the router can't be reached afterwards.
  See [luci-app-segap/README.md](luci-app-segap/README.md).
- **The GL.iNet web UI** (Applications → SegAP, GL firmware 4.x): SegAP's state with Start / Stop, its networks, the
  devices, the HaLow boards, the profile in use (switch it here) and the management-server enrollment, with links to
  LuCI for the rest. See [gl-segap-ui/README.md](gl-segap-ui/README.md).
- **The SegAP management server**: routers appear with the phones under Devices (type Router), on the Topology page and
  on the Map; their settings, Tailscale nodes and HaLow boards are managed from there. Enroll a router with a router
  code (Devices → Enroll a device → Router): paste the link in LuCI's Management page, in the GL page, or give it to
  the installer with `--enroll`. A router without Tailscale enrolls through the server's public enrollment address
  and gets its own Tailscale node, set up by the server. The server's access policy (who may reach what across
  networks, HaLow boards, the tailnet and the internet, by port) is enforced on routers too, in both editions: each
  router gets its share, turns it into firewall rules and reports what it applied and what it skipped. See
  [../server/README.md](../server/README.md) and [../server/ACCESS-POLICY.md](../server/ACCESS-POLICY.md).

## Upgrade and uninstall

```sh
sh /tmp/install.sh                                   # the installer of the new version
segapd upgrade /tmp/segap_<version>_<arch>.ipk      # or by hand, the full edition (safe on routers with little flash)
opkg remove segap-gl-ui luci-app-segap segap         # uninstall (segap-launcher or segap-lite for the others)
```

Stopping or removing SegAP puts the router back as it was: its UCI sections, bridges, firewall table, rules,
Tailscale nodes and the HaLow boards' links go; the settings stay in `/etc/segap/`.

## In this folder

| Folder | What |
|---|---|
| [`DESIGN.md`](DESIGN.md) | The design, the decisions and the test results by phase (P0-P8) |
| [`segapd/`](segapd/) | The full edition's daemon (Go): engine, management agent, local API, HaLow boards, Tailscale nodes |
| [`segap-lite/`](segap-lite/) | The lite edition (Lua on lua-eco) |
| [`luci-app-segap/`](luci-app-segap/) | The LuCI pages and their rpcd plugin |
| [`gl-segap-ui/`](gl-segap-ui/) | The page in GL.iNet's web UI and its RPC object |
| [`package/`](package/) | Building the packages (Docker, no OpenWrt SDK) and the installer; see [package/README.md](package/README.md) |
| [`test/`](test/) | The integration tests in an OpenWrt container |
