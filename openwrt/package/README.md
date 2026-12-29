# SegAP packages for OpenWrt

This folder builds the SegAP packages for OpenWrt 22.03 and newer. GL.iNet firmware 4.x is OpenWrt 22.03. The build uses Docker and needs no OpenWrt SDK.

| Package | Contents |
|---|---|
| `segap_<version>_mipsel_24kc.ipk` | `segapd`, the init script and the hotplug script, for little-endian MIPS: GL-MT1300 and other MT7621 routers |
| `segap_<version>_mips_24kc.ipk` | The same for big-endian MIPS: GL-AR300M and other ath79 routers |
| `segap-lite_<version>_all.ipk` | The lite edition for routers with little flash (any arch): `segapd` in Lua on lua-eco, about 96 KB, with the same CLI, local API, files and scripts. No Tailscale node per network. See `../segap-lite` and "segap-lite" below. |
| `segap-launcher_<version>_all.ipk` | The full edition for routers with little flash (P5b): a few KB on flash (the init and hotplug scripts, and `/usr/sbin/segapd` as a launcher), with segapd itself on an SD card or USB drive. See "segap-launcher" below. |
| `luci-app-segap_<version>_all.ipk` | The LuCI pages (Services → SegAP), the rpcd plugin and its ACL. See `../luci-app-segap/README.md`. |
| `segap-gl-ui_<version>_all.ipk` | SegAP's page in GL.iNet's own web UI (GL 4.x: Applications → SegAP) and its RPC object. See `../gl-segap-ui/README.md`. |
| `install.sh` | The installer: looks at the router and installs the edition that fits, with its pages (below). |
| `segapd-<arch>-unpacked` | segapd without UPX, for the launcher's storage (the installer puts it there). |
| `SHA256SUMS` | The checksums of all of the above; the installer checks every file it downloads. |

## Build

```sh
sh openwrt/package/build.sh
```

The script:

1. runs `openwrt/segapd/build.sh`, if it exists, to cross-compile `segapd`;
2. packs the `.ipk` files in a Debian container into `openwrt/package/dist/`;
3. runs `segap-lite/build.sh` (an Alpine container: comments and indentation stripped from the Lua sources, each
   checked to compile, then one gzip'd tar) and copies `segap-lite_<version>_all.ipk` into `dist/`.

`segap-launcher_<version>_all.ipk` is packed in step 2 (shell only: no binary in it).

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

The simple way is the installer, on the router:

```sh
wget -O /tmp/install.sh https://github.com/oshri-almog/SegAP/releases/download/openwrt-v<version>/install.sh
sh /tmp/install.sh --dry-run && sh /tmp/install.sh
```

It reads the OpenWrt release (22.03+), the architecture, the flash free on `/overlay`, the RAM, SegAP storage (the
first disk mounted under `/mnt` with 64 MB free that can run programs, or `--storage`), GL firmware and LuCI, and
what is installed. Then:

- **The edition** (`--edition auto`, the default): the one installed, else **full** when the flash holds `segap` plus
  its missing dependencies with 256 KB to spare (mipsel_24kc and mips_24kc), else the **launcher** when there is
  storage, else **lite**; or it says what is missing. A forced edition is checked the same way.
- **The pages:** `luci-app-segap` from flash when about 320 KB would be left, from storage with the launcher (`segapd
  luci-install`), else skipped with a note; `segap-gl-ui` on GL firmware.
- **The files** come from `--source` (a folder or a URL), else the installer's own folder when it holds them, else the
  GitHub release of its version. Each is checked against `SHA256SUMS` before use.
- **Installing:** the missing dependencies (`opkg update` and `opkg install`, only when needed), another edition
  removed first (`opkg remove --force-depends`: the settings in `/etc/segap` stay), the package (the full edition
  over another version with `segapd upgrade`), for the launcher segapd copied to `<storage>/segap/bin/segapd`, the
  pages, then the service enabled and started (its networks come up only if they were set up before). With
  `--enroll '<link>'`, `segapd ctl mgmt_enroll` last.
- `--dry-run` says all of that and changes nothing; without `--yes` it asks once before installing.

Tested (2026-12-23): dry runs on the GL-MT1300 (full, installed) and the GL-AR300M (launcher; a forced full refused
with the numbers; a forced lite says it removes the launcher first and skips LuCI), and a real install on the
GL-AR300M after removing the launcher: the launcher chosen, segapd put on the USB drive, the launcher and the GL page
installed, LuCI linked from the drive again, the settings and the enrollment kept byte for byte, the management
connection back by itself.

### By hand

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

`kmod-sched-core` (lite: `tc-tiny`, which brings it) is recommended on OpenWrt 22.03 and 23.05, and not a dependency:
without it a network with "Devices can see each other" off can't separate the devices on the same Wi-Fi band. SegAP then says so in
its status, with what to install; `install.sh` installs it when it is missing and fits. OpenWrt 24.10 needs neither, and GL's
firmware has both. Why it is no dependency: an upgrade must never fail because opkg can't fetch it or the flash is full.

Tailscale itself is not a dependency: segapd installs the official static build (pinned 1.106.6, SHA-256 checked)
on an SD card or USB drive, or uses the router's own (GL's 1.32.3, which also needs `iptables-nft`; GL firmware has it).

**Flash:** `segap` 0.5.0 takes about 2.1 MB (segapd packed with UPX; 0.3.0 took 1.4 MB: the management agent's TLS
adds 0.7 MB). Check `df -h /overlay` first: the GL-MT1300 has room, the GL-AR300M (180 KB free) does not: there,
`segap-launcher` (about 11 KB, segapd and LuCI on a USB drive or SD card) or `segap-lite` (about 96 KB).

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

### segap-launcher (the full edition from an SD card or USB drive)

For a router whose flash can't hold segapd (the GL-AR300M: about 180 KB free) but which has a USB port or SD slot:
everything of the full edition (Tailscale per network, the router node and the enrollment through the server's public
address, the HaLow boards, the management agent), with segapd on SegAP storage.

```sh
# the drive: ext4 recommended (FAT/exFAT/NTFS mounts usually can't run programs), mounted under /mnt, e.g. /mnt/segap
mkdir -p /mnt/segap/segap/bin /mnt/segap/segap/pkg
cp segapd-mips_24kc-unpacked /mnt/segap/segap/bin/segapd     # from openwrt/segapd/dist (mipsel_24kc for MT7621)
chmod 755 /mnt/segap/segap/bin/segapd
opkg install ./segap-launcher_*_all.ipk
# LuCI: with about 300 KB of flash free or more, from flash:   opkg install ./luci-app-segap_*_all.ipk
# below that (the GL-AR300M), from the storage:
cp luci-app-segap_0.5.0-1_all.ipk /mnt/segap/segap/pkg/
segapd luci-install            # or: segapd ctl luci_install ['{"ipk":"/path/to/luci-app-segap_0.5.0-1_all.ipk"}']
```

**On routers with less than about 300 KB of flash free, install `segap-launcher` only: LuCI comes from the storage.**
`luci-app-segap` installs about 200 KB, and jffs2 on 64 KB-erase-block NOR flash keeps erase blocks in reserve: on the
GL-AR300M, with 160 KB shown free, even `opkg install --force-space` ran out of space halfway (and left files behind).

- **`segapd luci-install [ipk]`** (the launcher's own command; default `<storage>/segap/pkg/luci-app-segap_<version>_all.ipk`)
  unpacks the package's files to `<storage>/segap/luci/root/` (with its version in `<storage>/segap/luci/version`; a
  new install replaces the old one) and links them into LuCI. The package must be the launcher's own version.
- **The links** (5 symlinks on flash, a few bytes each): `/www/luci-static/resources/segap` and
  `/www/luci-static/resources/view/segap` (folders; an empty leftover folder is replaced, one with files in it is left
  and named), `/usr/share/luci/menu.d/luci-app-segap.json`, `/usr/share/rpcd/acl.d/luci-app-segap.json` and
  `/usr/share/rpcd/ucode/segap.uc`. They are made or repaired at every start (`segapd run`, once the drive is mounted)
  and by `segapd luci-links`; LuCI's caches are cleared and rpcd reloaded (SIGHUP: the sessions stay) only when a link
  changed, or when rpcd has no `segap` object yet (rpcd starts before the drive is mounted). A re-run with everything
  in place does nothing. GL's nginx and uhttpd follow the links.
- **Not linked:** when `luci-app-segap` is installed on flash (it wins), or when the storage holds another version (the
  launcher says to run `segapd luci-install`). The plugin needs `rpcd-mod-ucode` (GL firmware has it; the launcher
  warns when it is missing).
- **No storage at boot:** the links are left as they are (dangling: LuCI shows no SegAP pages) and the launcher logs it.
- **Removing `segap-launcher`** removes the links (`segapd luci-links off`); the pages stay on the storage.

- **The launcher** (`/usr/sbin/segapd`, a shell script) finds SegAP storage the way segapd does: the config's
  `tailscaleStorage`, else the first disk filesystem mounted under `/mnt` (not the router's flash or RAM) that holds a
  folder `segap`, and runs `<storage>/segap/bin/segapd` with the same arguments. At boot (`segapd run`) it waits up to
  60 s for the drive to be mounted.
- **Without the binary** it says so and exits 1: `segapd: the full edition is on external storage: <path> not found`
  (with "no SD card or USB drive with a folder segap is mounted under /mnt" when there is no storage), or that the file
  can't be run (a `noexec` mount, no x permission). `segapd ctl …` prints it as `{"error": …}`, so LuCI shows it.
- **Which binary:** `segapd-<arch>-unpacked` (8.4 MB) is recommended on the drive: nothing to unpack at each run (UPX
  costs about 0.7 s and 8 MB of RAM per run on a MIPS router), its code paged in from the drive. The UPX build works
  too.
- **Installed size:** about 11 KB of files (see the build's output: "segap-launcher: … bytes in files"); on the
  GL-AR300M it and `kmod-veth` took 16 KB of flash.
- It Provides `segap` and Conflicts `segap` and `segap-lite` (they conflict with it too), so `luci-app-segap` installs
  on it and only one edition is ever installed. Same dependencies as `segap` (`ip-full`, `kmod-veth`, …): check that
  they are installed already on a router with little flash.
- The init script, hotplug scripts, `fastcall.sh`, `udhcpc.sh` and the keep.d file are `segap`'s own. Removing it runs
  `segapd stop` (the storage's segapd) like `segap`.

### Note for 0.9.3: "Devices can see each other: off"

Until 0.9.2-1 this switch did not separate devices on the same radio (Wi-Fi band) of one network. Separate networks
always were separated. From 0.9.3 on it does. On OpenWrt 22.03 and 23.05 this needs one more package, which an upgrade doesn't
install by itself: look at SegAP's status page after upgrading, it names the package when it is missing. With the
switch on, broadcasts no longer arrive twice.

### Upgrading on routers with little flash

`opkg install` of a new `segap` over the old one needs room for the whole new package while the old one is still
there (on the GL-MT1300 with 0.4.0-1 installed: "Only have 1804kb available on filesystem /overlay, pkg segap needs
2110"). Forcing it is risky: jffs2 must hold both binaries during the write. `segapd upgrade` removes the old package
first, safely:

```sh
scp -O segap_0.5.0-1_mipsel_24kc.ipk root@<router>:/tmp/
segapd upgrade /tmp/segap_0.5.0-1_mipsel_24kc.ipk      # or: segapd ctl upgrade '{"ipk":"/tmp/segap_…ipk"}'
segapd ctl upgrade_status                              # {running, result, log}
```

1. **Checks** (nothing changes when one fails): the file is a `segap` package for this router's architecture (that of
   the installed `segap`), another version than the installed one; the flash free now plus the installed package's
   size covers the new one with at least 256 KB (or 10 %) to spare (else it says so with the numbers); `/tmp` can
   hold a copy of the old package; no upgrade is running. `segap-launcher` and `segap-lite` are refused (opkg
   upgrades them; the launcher's segapd is a file on the storage).
2. **A detached runner** (`/tmp/segap-upgrade/run.sh`, its own session, SIGHUP ignored) does the rest, so it goes on
   when segapd stops, and when the management connection or an SSH session over the tailnet drops:
   - backs up `/etc/segap` (`/tmp/segap-upgrade/etc-segap.tgz`) and notes whether SegAP runs and is enabled at boot;
   - rebuilds the installed package from its files and maintainer scripts as
     `/tmp/segap-upgrade/segap_<old>_previous.ipk`;
   - `opkg remove --force-depends segap` (its prerm stops SegAP: when SegAP had GL's tethering it gives it back, so
     GL's Tailscale restarts once and the management connection drops and comes back); anything of `/etc/segap`
     that went is put back before the new segapd starts (opkg keeps it: the config and `mgmt.json` stay as they are);
   - stops whatever still runs the removed segapd (a process whose `/proc/<pid>/exe` or `maps` names
     `/usr/sbin/segapd (deleted)`: a daemon not gone yet, the CLI of an older segapd following an upgrade): jffs2 can't
     free a file a process still runs from. Each is asked to exit (TERM), and killed 5 s later if it is still there;
     each is logged;
   - waits for the flash to show the freed space: jffs2 frees it lazily (its garbage collection). After `sync` it polls
     `df` every 2 s for up to 120 s until the package plus the margin fits, and installs only then. If it doesn't
     show, nothing is installed: a 99 % full overlay is worse than a missing package. `--force-space` only when `df`
     shows the room and opkg's own check is just more conservative ("Only have …kb available"), logged;
   - `opkg install <ipk>`, then `segapd version` must say exactly the package's version (a package whose binary says
     another version, 0.5.0-10 for 0.5.0-1 say, counts as failed);
   - if that fails: what the failed install left is cleared first (opkg's record, the package's files by its data's
     list, opkg's info files; `sync`), then the old package goes back from the copy, with the same holder check and
     wait, retried up to three times;
   - if neither version installs, or the space doesn't show: the copy of the old package is also on SegAP storage
     when there is some (`<storage>/segap/pkg/segap_<old>_previous.ipk`, made before the removal: it survives a
     reboot or a power cut), the result and the log's end go to `/etc/segap/upgrade-failed.json` too (removed by the
     next good upgrade), and the message says why ("flash space not freed (pid … still runs …)") and which file to
     install by hand;
   - `/etc/segap` is checked after the removal: anything missing comes back before the new segapd starts (but
     `state/`: the stop's tethering hand-back removes its marker on purpose);
   - running and enabled at boot as before.
3. **The outcome:** `/tmp/segap-upgrade/result.json` `{ok, from, to, installed, rolledBack, wasRunning, running,
   restartedTailscale, etcKept, previous, kept, log, message}` (`kept`: the copy on storage) (`restartedTailscale`: whether GL's tailscaled has a new pid,
   null without one; waited for up to 60 s when a tethering hand-back was due). `segapd upgrade` follows the log and
   prints it, exit 0 when it worked; the log is also in syslog (`segap-upgrade`). `segapd upgrade` starts the runner
   and then becomes a shell (`exec /bin/sh`) that follows the log: nothing keeps running from the old binary.

### Upgrading from a release (LuCI, the GL page, the management server)

`segapd ctl upgrade_releases` lists the published releases (GitHub tags `openwrt-v<version>`, newest first, with the
installed version and the newer one); `segapd ctl upgrade_release '{"version":"0.6.0-1"}'` upgrades to one. LuCI's
Status page (Software: Check for updates, Upgrade to …), the GL page (Software) and the management server (the op
`segapd.upgrade`, cap `segapd.upgrade`) use the same. segapd:

1. checks at once (an edition it can upgrade, not the installed version, an https release address, no upgrade
   running) and answers with the plan: the files it needs from the release;
2. in the background reads the release's `SHA256SUMS`, fetches each file over HTTPS (its own small HTTP client,
   following GitHub's redirects to its storage) and checks it against `SHA256SUMS` (a file with a wrong sum, or
   missing from it, stops everything; nothing is installed);
3. hands them to the edition's runner, detached (it goes on when segapd restarts):
   - **full** (`segap`): the runner above (`segapd upgrade`), then `luci-app-segap` and `segap-gl-ui` of the new
     version when they are installed (their failure is logged; the upgrade stands);
   - **full from storage** (`segap-launcher`): the new segapd is fetched next to the old one on the storage
     (`segapd.new`); it must say its version, else nothing changes; the old one is kept as `segapd.prev`, the new one
     put in its place, then the launcher package (opkg), the LuCI pages on the storage (`segapd luci-install`) and
     the GL page; if the launcher package doesn't install, or the launcher doesn't say the new version once SegAP is
     back, the old segapd goes back;
   - **lite**: not from a release (`sh install.sh` or opkg).
4. `segapd ctl upgrade_status` follows it: `{running, current, edition, fetch: {phase: fetching|failed|started,
   version, files, done, message}, result, log}` (`result` is the runner's `result.json`).

The release's address can be given (`base`, https only) for a mirror; the files are the same names.

**Tested (2026-12-23) with the release openwrt-v0.6.0-1 from GitHub:** the GL-MT1300 (full edition) from LuCI's
Status page, 0.5.0-3 → 0.6.0-1: three files fetched and checked, the safe runner, then the LuCI pages and the GL page
upgraded, the page following through segapd's absence, done in 2.5 minutes; the GL-AR300M (full edition from a USB
drive) from the GL page: four files (the 8.8 MB segapd in about 25 s), the new segapd in place with the old one kept as
`segapd.prev`, the launcher, LuCI on the drive and the GL page upgraded, the management connection back. Settings and
enrollment byte for byte the same on both.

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
  `/var/run/segap`. Their logins stay (`/etc/segap/ts/`, or `segap/ts/` on the SD card);
- the router node (P5b): its `tailscaled`, rules 898 and 899 and `/var/run/segap/router`. Its login stays
  (`segap/ts/router` on the storage); `mgmt_remove` signs it out and deletes it.

The router is then as before. The settings in `/etc/segap/` stay (the management enrollment `mgmt.json` too). Delete
that folder to forget them.

## Files

| File in this folder | Installed as | Use |
|---|---|---|
| `segap/files/etc/init.d/segap` | `/etc/init.d/segap` (0755) | The procd service. START=99, STOP=10, with respawn (3600 s window, 5 s delay, 5 retries). `start_service` runs `segapd run`; `stop_service` runs `segapd stop`. |
| `segap/files/etc/hotplug.d/net/30-segap` | `/etc/hotplug.d/net/30-segap` (0644, sourced by hotplug-call) | When hostapd adds a per-password VLAN port (`*-v<n>`), it first sets the filter of a network whose devices must not see each other (with `tc`, else `nft`; at boot, before segapd runs, by the settings), then has segapd attach the port (`fastcall.sh`, else `segapd hotplug`; environment: ACTION, DEVICENAME, INTERFACE), the latter only while segapd's socket `/var/run/segapd.sock` exists. |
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
| `segap-launcher/segapd` | `/usr/sbin/segapd` (0755) in `segap-launcher` | The launcher: runs `<storage>/segap/bin/segapd`, and puts LuCI for SegAP on the storage (`luci-install`, `luci-links [off]`, `ctl luci_install`; see "segap-launcher"). Its `@VERSION@` is filled in by the build. `SEGAP_MOUNTS` replaces `/proc/mounts` (tests). |
| `segap-launcher/control`, `postinst`, `prerm`, `conffiles` | `segap-launcher` metadata | As `segap`'s. |
| `VERSION` | – | The package version (0.5.0-1: P5b, the router node, the enrollment through the server's public address, segap-launcher). |

## Tests (`openwrt/test/`, Docker only; nothing touches a router)

| Script | What it checks |
|---|---|
| `check-render.sh <dir>...` or `--golden` | `segapd render` output (`uci.batch`, `segap.nft`, `dnsmasq.conf`, `ip.batch`) on the GL-MT1300's own `/etc/config` (`fixtures/mt1300`, fake keys), in the `openwrt/rootfs:x86-64-22.03.4` container. See the details below. |
| `check-packages.sh [--browser]` | Builds the packages if `dist/` is empty, then checks the JavaScript and the packages (`segap-launcher` too: control, files and modes, size, the launcher with and without storage, conflicts, LuCI on it, LuCI from the storage: unpacked, linked, rpcd's `segap` object, an idempotent re-run, repair at start, dangling links without storage, removal). See the details below. |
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
