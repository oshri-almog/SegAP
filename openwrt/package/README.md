# SegAP packages for OpenWrt

This folder builds the SegAP packages for OpenWrt 22.03 and newer. GL.iNet firmware 4.x is OpenWrt 22.03. The build uses Docker and needs no OpenWrt SDK.

| Package | Contents |
|---|---|
| `segap_<version>_mipsel_24kc.ipk` | `segapd`, the init script and the hotplug script, for little-endian MIPS: GL-MT1300 and other MT7621 routers |
| `segap_<version>_mips_24kc.ipk` | The same for big-endian MIPS: GL-AR300M and other ath79 routers |
| `segap-lite_<version>_all.ipk` | The lite edition for routers with little flash (any arch): `segapd` in Lua on lua-eco, about 96 KB, with the same CLI, local API, files and scripts. No Tailscale node per network. See `../segap-lite` and "segap-lite" below. |
| `luci-app-segap_<version>_all.ipk` | The LuCI pages (Services → SegAP), the rpcd plugin and its ACL. See `../luci-app-segap/README.md`. |

## Build

```sh
sh openwrt/package/build.sh
```

The script:

1. runs `openwrt/segapd/build.sh`, if it exists, to cross-compile `segapd`;
2. packs the `.ipk` files in a Debian container into `openwrt/package/dist/`;
3. runs `segap-lite/build.sh` (an Alpine container: comments and indentation stripped from the Lua sources, each
   checked to compile, then one gzip'd tar) and copies `segap-lite_<version>_all.ipk` into `dist/`.

The packing (`assemble.sh`, `ipkg-build.sh`) works like OpenWrt 22.03's `scripts/ipkg-build`:

- The `.ipk` is a gzip'd tar holding `./debian-binary` (`2.0`), `./data.tar.gz` and `./control.tar.gz`.
- The tars are GNU format, owned by root (0:0), with sorted names and a fixed mtime (`SOURCE_DATE_EPOCH`, default: the last commit).
- Files get their final modes when staged.
- Text files lose any CR, so a Windows checkout can't break the shell scripts.

The build reads these variables:

| Variable | Use |
|---|---|
| `SEGAP_VERSION` | The package version. The default comes from `VERSION`, e.g. `0.1.0-1`. |
| `SEGAPD_MIPSEL`, `SEGAPD_MIPS` | Paths of `segapd` binaries to use. The default is the newest matching file in `segapd/dist`, `out`, `build` or `bin`. |
| `SKIP_SEGAPD_BUILD=1` | Don't run `segapd/build.sh`. |
| `REQUIRE_SEGAPD=1` | Fail when a `segapd` binary is missing. Without it, that arch's package is skipped with a warning. |
| `SKIP_LITE=1` | Don't build `segap-lite`. |
| `BUILD_IMAGE` | The container image. The default is `debian:trixie-slim`. |

## Install

Copy the packages to the router, for example with `scp -O` (GL's dropbear has no sftp). Then install both packages together:

```sh
opkg update        # only for missing dependencies, e.g. rpcd-mod-ucode
opkg install ./segap_*_mipsel_24kc.ipk ./luci-app-segap_*_all.ipk
```

`segap` depends on:

- full hostapd: `wpad-openssl`, `-wolfssl`, `-mbedtls`, `wpad`, or a `hostapd-*`; the basic variants lack `wpa_psk_file` VLANs;
- `dnsmasq`, `dnsmasq-full` or `dnsmasq-dhcpv6`;
- `firewall4`;
- `ip-full`;
- `kmod-veth` (0.3.0, P3): each network's Tailscale node is joined to the router by a veth pair. GL's feed has it;
  the router needs `opkg update` and internet access when it isn't installed yet.

Tailscale itself is not a dependency: segapd installs the official static build (pinned 1.106.6, SHA-256 checked)
on an SD card or USB drive, or uses the router's own (GL's 1.32.3, which also needs `iptables-nft`; GL firmware has it).

**Flash:** `segap` 0.4.0 takes about 2.1 MB (segapd packed with UPX; 0.3.0 took 1.4 MB: the management agent's TLS
adds 0.7 MB). Check `df -h /overlay` first: the GL-MT1300 has room, the GL-AR300M (180 KB free) does not.

`luci-app-segap` depends on `luci-base`, `rpcd`, `rpcd-mod-ucode` and `segap`. If a dependency is not installed yet, opkg needs `opkg update` and internet access.

What installing does:

- **`segap` postinst:** enables the service at boot.
  - On a fresh install, it starts SegAP only if `/etc/segap/config.json` already exists, for example kept from an earlier install. Otherwise nothing comes up until SegAP is set up in LuCI.
  - On an upgrade, it restarts SegAP if it was running.
- **`luci-app-segap` postinst:** clears LuCI's caches and sends SIGHUP to rpcd. rpcd then reloads its plugins and ACLs and keeps the login sessions. Reload the browser page afterwards.

### segap-lite (the GL-AR300M and other routers with little flash)

```sh
opkg install ./segap-lite_*_all.ipk ./luci-app-segap_*_all.ipk
```

- It takes about 96 KB of flash (`df -h /overlay` first): the Lua code stays gzip'd in
  `/usr/lib/segap-lite/segapd.tgz`, and `/usr/sbin/segapd` (a launcher) unpacks it to `/tmp/segap-lite/<version>`
  at its first run per boot, then runs it with `/usr/bin/eco`.
- It depends on `lua-eco` (GL firmware has it: the 2023-12-17 snapshot) and on the same packages as `segap` but
  `kmod-veth`. **`ip-full`**: if it isn't installed yet, opkg pulls in about 400 KB (libbpf, libelf, zlib), more than
  a 180 KB router has: check `opkg list-installed | grep ip-full` first.
- **The HaLow board's console** needs lua-eco's termios module (`opkg install lua-eco-termios`) or `stty`
  (`coreutils-stty`): stock OpenWrt 22.03 BusyBox has no `stty`. Without either, everything works but the console
  operations (switching a board's direction, turning on its USB networking, the password reset, the probe of a board
  without a link).
- It Provides and Conflicts `segap`, so `luci-app-segap` installs on it and the two editions can't be installed
  together (`segap` conflicts with `segap-lite` too). Its status says `"edition": "lite"`; the LuCI pages then hide the
  per-network Tailscale node UI.
- The init script, hotplug scripts, `fastcall.sh`, `udhcpc.sh` and the files in `/etc/segap` are `segap`'s own.

## Uninstall

```sh
opkg remove luci-app-segap segap
```

The `segap` prerm runs `/etc/init.d/segap stop`, which runs `segapd stop`. That removes everything SegAP set up:

- its `segap_*` UCI sections;
- the bridges;
- the nft table;
- the ip rules;
- the dnsmasq drop-in;
- the Tailscale nodes: their `tailscaled`, network namespaces `sgts-*`, links `sg<N>`, exit tables 60001+ and
  `/var/run/segap`. Their logins stay (`/etc/segap/ts/`, or `segap/ts/` on the SD card).

The router is then as before. The settings in `/etc/segap/` stay (the management enrollment `mgmt.json` too). Delete
that folder to forget them.

## Files

| File in this folder | Installed as | Use |
|---|---|---|
| `segap/files/etc/init.d/segap` | `/etc/init.d/segap` (0755) | The procd service. START=99, STOP=10, with respawn (3600 s window, 5 s delay, 5 retries). `start_service` runs `segapd run`; `stop_service` runs `segapd stop`. |
| `segap/files/etc/hotplug.d/net/30-segap` | `/etc/hotplug.d/net/30-segap` (0644, sourced by hotplug-call) | When hostapd adds a per-password VLAN port (`*-v<n>`), it runs `segapd hotplug` (environment: ACTION, DEVICENAME, INTERFACE). It does so only while segapd's socket `/var/run/segapd.sock` exists. |
| `segap/files/etc/hotplug.d/usb/32-segap` | `/etc/hotplug.d/usb/32-segap` (0644) | A USB device came or went (add, remove, bind, unbind): `segapd usb-hotplug` in the background, so segapd takes GL's tethering back from a HaLow board at once (after GL's `31-tethering`). Only while segapd runs. |
| `segap/files/usr/libexec/segap/udhcpc.sh` | `/usr/libexec/segap/udhcpc.sh` (0755) | udhcpc's script on a USB link to a board that is the router: it hands the event and udhcpc's environment to segapd (`fastcall.sh usb_dhcp_event`, else `segapd usb-dhcp-event`), which checks them and applies the lease. |
| `segap/files/usr/libexec/segap/fastcall.sh` | `/usr/libexec/segap/fastcall.sh` (0755) | `fastcall.sh <method> [params]`: segapd's local API over HTTP on 127.0.0.1 with the daemon's token, without running segapd: through BusyBox nc, else uclient-fetch. Exit 0 with the result, 1 when the daemon doesn't serve the call (the caller runs segapd instead), 2 on segapd's error or when the call may have run without an answer. The hotplug and udhcpc scripts use it. |
| `segap/files/lib/upgrade/keep.d/segap` | `/lib/upgrade/keep.d/segap` | Keeps `/etc/segap/` across a sysupgrade that keeps settings. |
| (built) | `/usr/sbin/segapd` (0755) | The daemon and its CLI. |
| (built) | `/etc/segap/` (0700) | The settings folder. `segapd` creates `config.json` with defaults when it is first read, and doesn't start those defaults by itself. |
| `segap/control` | control | Package metadata. `@VERSION@`, `@ARCH@` and `@SIZE@` are filled in by the build. |
| `segap/conffiles` | conffiles | `/etc/segap/config.json`, so opkg upgrades keep it. |
| `segap/postinst`, `segap/prerm` | maintainer scripts | See "Install" and "Uninstall" above. |
| `luci-app-segap/control`, `postinst`, `postrm` | `luci-app-segap` metadata | `postrm` also removes `/var/run/segap-rpc`. |
| `build.sh` | – | The host entry point. |
| `assemble.sh` | – | Stages each package in the container. |
| `ipkg-build.sh` | – | Packs one `.ipk`. |
| `VERSION` | – | The package version (0.4.0-1: P5, the management agent). |

## Tests (`openwrt/test/`, Docker only; nothing touches a router)

| Script | What it checks |
|---|---|
| `check-render.sh <dir>...` or `--golden` | `segapd render` output (`uci.batch`, `segap.nft`, `dnsmasq.conf`, `ip.batch`) on the GL-MT1300's own `/etc/config` (`fixtures/mt1300`, fake keys), in the `openwrt/rootfs:x86-64-22.03.4` container. See the details below. |
| `check-packages.sh [--browser]` | Builds the packages if `dist/` is empty, then checks the JavaScript and the packages. See the details below. |
| `check-luci.sh` | The LuCI pages in a real LuCI (uhttpd + rpcd), driven by headless Chromium, with a stub `segapd`. See the details below. |
| `check-tailscale.sh <dir>` | The real `tailscaled` per network (P3), run by the real `segapd` (x86_64) in a privileged 22.03 container with an ext4 volume as its SD card. `<dir>` holds `tailscale_1.106.6_amd64.tgz` (and optionally `tailscale_1.32.3_amd64.tgz`) from pkgs.tailscale.com, kept out of the repository; their published SHA-256 is checked first. See the details below. |
| `lite/check-lite.sh` | segap-lite (P7): golden parity of the Lua renderer and engine with `segapd/testdata/golden`, its unit tests, the package installed in the 22.03 container with the real daemon on lua-eco (built from the router's 2023-12-17 snapshot by `lite/build-eco.sh`: apply, confirm, rollback, stop restoring UCI byte for byte, the local API the plugin uses, the management agent against a fake server, RSS, removal), and the board console on a pseudo-terminal plus the board API. |

`check-render.sh` runs these checks for each render folder:

- `uci batch`, which must print nothing. `uci batch` exits 0 even on parse errors, so the output is what counts.
- Nothing but `segap_*` sections may change, apart from a radio's channel, htmode or txpower.
- `fw4 check` must pass on the whole ruleset, SegAP's zones included.
- `nft -c -f segap.nft` must pass.
- `dnsmasq --test` must pass, with the drop-in in GL's `conf-dir`.
- `ip -batch` must pass on dummy links (with the boards' interfaces as dummies), for `commands.sh` and the USB links'
  `usb.sh` (protocol-83 routes, tables 61000+, rules 950+).
- `sh ts.sh` (P3, the container runs privileged): every Tailscale node's namespace, veth (a ping across it), its
  rules, `ip_forward` and nft table inside, its exit table, and the daemon's command line with a stub `tailscaled`,
  which must see the node's private `/etc` (its own `resolv.conf`) and its state dir, while the container's own `/etc`
  stays byte-identical.

`check-packages.sh` runs these checks:

1. **JavaScript and JSON:** in a node container, each LuCI JavaScript file must compile the way `luci.js` loads it, and the menu and ACL JSON must be valid.
   The QR encoder (`segap/qr.js`) must decode back exactly with jsQR (npm; 25 texts, versions 1-33).
2. **Install:** opkg installs `segap` (mipsel, as files) and `luci-app-segap`, with their dependencies from the 22.03 feeds.
3. **Files:** modes, ELF types, the maintainer scripts, and the procd JSON of the init script.
4. **Hotplug:** the hotplug filters (net and usb), and udhcpc's script handing its event to segapd.
5. **The local API**, with segapd's x86-64 build (UPX like the router builds) as the real daemon: the token file
   (0600) and port; listening on 127.0.0.1:7380 only; the plugin's calls and the scripts through BusyBox nc (and,
   with nc hidden, uclient-fetch) without running segapd; a raw nc request answered and closed; 403 without the
   token or with a wrong one, 404 for another path; the token removed when the daemon exits; the fallback to
   `segapd ctl` without a daemon and after a crash (stale token); timings.
6. **rpcd plugin:** every ubus method through the plugin against a stub `segapd`, plus errors and a time-out.
7. **ACL:** a read-only login and a read-write login get the right methods.
8. **Removal:** removing the packages stops SegAP and keeps the settings.

`check-luci.sh` checks these things:

- the menu entry;
- every page renders without JavaScript errors;
- the HaLow (USB) page: links with their states and boards, boards on USB, the HaLow network; the link editor, a
  direction switch, "Set up the board", Manage board (`board_set` gets only the changed setting), "Add link" filled
  from a board, "Turn on USB networking"; the Status page's HaLow tables; the `usb:` uplink in the network editor;
- the network editor and its checks;
- the draft is kept across pages;
- Save & Apply runs validate → apply → status → confirm with apply's token;
- Reset and Stop work;
- unknown config keys survive.
- Tailscale (P3): the Status page's node (login link, its QR code, "New login link", an auth key, then signed in with
  its exit node in use and its subnet approved), the binary, storage and memory; the network editor's Tailscale
  section with the exit-node picker (`ts_exit_nodes`); the Tailscale settings survive the editor.

`check-tailscale.sh` checks, with 1.106.6 on the storage: `ts_info` (storage found as ext4, `tailscale set`), a login
link from Tailscale's control server (NeedsLogin), `tailscaled` in its namespace seeing its private `/etc` (through
`/proc/<pid>/root`), the fw4 zone and the tailnet rule, the state on the storage, `ts_login`'s fresh link, a
restart after SIGKILL and after SIGTERM, and stop leaving nothing; the router's `/etc/resolv.conf`, a planted
`/etc/resolv.pre-tailscale-backup.conf` and the rest of `/etc` byte-identical after start, SIGKILL, SIGTERM and stop.
With 1.32.3 as the router's own: the "needs iptables" error without iptables, then (with iptables-nft) the same
checks with the state on flash bound past the private `/etc`.

Screenshots go to `test/out/`.
