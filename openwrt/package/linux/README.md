# SegAP's Debian package (Raspberry Pi OS, Debian 13 and Armbian, 64 bit)

One package, `segap_<version>_arm64.deb`: segapd with its web pages inside, the systemd units and a few settings for other
programs. Design: `../../PI-DESIGN.md` (8.5 to 8.7, 11) and `../../PI-USERS-DESIGN.md`, whose section 12 wins.

## Building

Needs only Docker, on Linux or in Git Bash on Windows:

```sh
cd openwrt/segapd
sh build-pi.sh                          # dist/pi: the package, install.sh, SHA256SUMS (what a release has)
sh build-pi.sh --arch amd64             # dist/pi-test: for tests on a PC, never released
sh build-pi.sh --no-gui --arch amd64    # dist/pi-test: quicker, without the web pages
```

The version is `../VERSION`. `sh build-pi.sh gui` (in `node:22-alpine`) and `sh build-pi.sh deb` (in `golang:alpine`) are the
two steps, for a CI that has its own containers. The same input gives the same bytes. Without the web pages no package gets
into `dist/pi`.

A release has the tag `linux-v<version>` and the files of `dist/pi`. The upgrade and `install.sh` need these names.

## CI and a release

`.github/workflows/linux.yml` runs the steps of `../../test/linux/ci.sh` on every push and pull request that touches the Linux
edition; each also runs on any computer with Docker. A release:

1. In `master`: the version in `../VERSION` (the routers' packages have the same), the notes in `RELEASE-NOTES.md`, and in `linux.yml` the newest images: the
   package contains the library of the Go version that builds it.
2. `git tag linux-v<version>` on a commit of `master`, and push the tag. Not earlier: the page is built with files of `server/web` and `server/shared`,
   the package tests need the old commit that `../../test/linux/package/packages.sh` names (merge, don't squash), and the command in the manual
   fetches `install.sh` from `master`.
3. The workflow makes a **draft** of a pre-release with the package, `install.sh` and `SHA256SUMS`. Nobody else sees it, and neither do `install.sh` and the
   upgrade, until the repository's owner publishes it. An existing release or draft of that tag is never changed.
4. Publish it as a pre-release, never as "latest": that one is the phone app's. `install.sh` and the upgrade take pre-releases, too. The
   wiki's pages go first: the notes link to them.

All of SegAP's releases are in one list. Each program takes only tags with its own beginning: `linux-v`, `openwrt-v`, `esp32-v`; the phone app's are `v<number>`.
Routers up to 0.9.4-1 read only the newest 30 entries of that list.

## Licences

The package has `/usr/share/doc/segap/copyright` (`debian/copyright`) and `licences.txt`, which the build makes from what is really in it
(`../../segapd/cmd/pi-licences`): SegAP's own licence, once the repository has one; Go's library; the npm packages of which the page contains something
(`server/pi-web/bundle/licences.ts`); the Linux kernel's files. The build fails for a part whose licence it doesn't know, for a file that
says something else than `debian/copyright`, and when the repository gets a licence file that `debian/copyright` doesn't name yet. `licences/` has the
texts that the parts only name.

## What is where

| Here | What |
|---|---|
| `files/` | The tree as it is installed. Files in `usr/sbin` and directly in `usr/lib/segap` get mode 0755, all others 0644 |
| `root/files/` | The same for the Linux account and the root helper. Any folder `<part>/files` here is taken along; two parts can't have the same file |
| `heat/`, `rtw88-sdio/`, `rtw88-usb/`, `usbport/` | More such parts, each with its README: heat protection, the repaired drivers for a built-in Wi-Fi chip and for USB adapters, the board's own USB port |
| `debian/` | `control.in`, `copyright` and the scripts that dpkg runs |
| `licences/` | The texts of the GPL 2 and the Apache licence, for `licences.txt` |
| `RELEASE-NOTES.md` | The text of a release; `@VERSION@` is filled in |
| `install.sh` | The installer for `sudo sh` |
| `../../segapd/build-pi.sh` | Builds it |
| `../../segapd/internal/linux/debup` | The upgrade: `debup.go` in segapd, `run.sh` in a unit of its own |
| `../../test/linux/package` | The tests |

## Installed

| Path | What |
|---|---|
| `/usr/sbin/segapd` | The program |
| `segap.service` | segapd. Its stop takes SegAP's networks down; after a crash they stay |
| `segap-root.service` | What needs root, for segapd, which runs as `segapduser` |
| `segap-teardown.service` | Switches SegAP off when segapd failed five times in two minutes |
| `segap-hostapd@<band>.service`, `segap-dnsmasq@<dhcp or dns>.service` | Started and stopped by segapd only |
| `segap-upgrade.service` | Runs an upgrade, and ends one that a power cut interrupted |
| `segap-heat.service` | Slows a hot processor down where nothing else does. Elsewhere it ends at once |
| `segap-usbport.service`, `segap-usbport-*.service` | Console and network on the board's own USB port, if it has one that can be a device |
| `/usr/sbin/segap-rtw88-sdio`, `/usr/sbin/segap-rtw88-usb`, and a `.service` of the same name for each | Repair a faulty Wi-Fi driver, only when the user runs them. Enabled by themselves, not by the package |
| `/usr/lib/segap/rtw88-usb` | The source for the second one: files of the Linux kernel (GPL-2.0 or BSD) and the repair |
| `/usr/lib/segap/ap-check` | No access point starts without SegAP's firewall tables |
| `/usr/lib/segap/ap-off`, `udhcpc.sh`, `account.sh` | The units' stop without segapd; DHCP on a link to a HaLow board; the account |
| `/usr/lib/segap/folders.sh` | Gives SegAP's folders to `segapduser`, and back to root before another version is installed |
| `/usr/lib/segap/usbport-free` | May SegAP have the USB port? |
| `/usr/lib/NetworkManager/conf.d/50-segap.conf`, `/usr/lib/udev/rules.d/60-segap.rules` | NetworkManager keeps off SegAP's interfaces, ModemManager off HaLow boards |
| `getty@ttyGS0.service.d/segap.conf`, `serial-getty@ttyGS0.service.d/segap.conf` | No second login prompt on the USB port's console while SegAP has the port |
| `/usr/lib/systemd/network/04-segap-usbport.network`, `/usr/lib/udev/rules.d/60-segap-usbport.rules` | The same for the USB port, also with systemd-networkd |
| `/usr/lib/tmpfiles.d/segap.conf`, `segap-root.conf` | The folders in `/run` |

Made by `postinst`: `/etc/segap` (settings), `/var/lib/segap` and `/run/segap`, which are `segapduser`'s; root's are `/etc/segap-root`
(the USB port's settings, readable by everybody), `/var/lib/segap-root` (passwords' record, `upgrade/`), `/var/cache/segap-root` (the running version's package, for the way
back). Also the user `segapduser` (expired, without a password and a shell) and the group `segap-tty`.

## What the scripts promise

- Installing changes no network setting and starts no Wi-Fi.
- An upgrade keeps the settings, says whether SegAP was running, and leaves it off if it was off.
- `apt remove` puts the network back and keeps `/etc/segap`. `apt purge` leaves no file, account, rule or unit, and says that
  machines may remain in the Tailscale network.
- A SegAP that ran as root (up to 0.9.4) becomes `segapduser`'s with the upgrade, and the older package works again after a way back.
- Nothing that runs as `segapduser` outlives an upgrade or a removal, and what an older SegAP would do as root with files of
  `segapduser`'s is taken away first (`PI-USERS-DESIGN.md` 14.4).
- Everything can run twice, after a break-off, without a running systemd and without NetworkManager.
- Debian's masked `hostapd.service` is left alone.
- The device's network may be run by NetworkManager or by systemd-networkd. `install.sh` refuses only when both run.
  `postrm` removes the files segapd wrote for systemd-networkd, in case segapd couldn't (`../../PI-NETWORKD.md`).
- No file of the package is outside `/usr`, so dpkg never asks about a changed one.

## The board's own USB port

It may be the only way to the board, or belong to somebody else:

- The first installation starts `segap-usbport.service` and enables it. An upgrade doesn't touch it: only the program that
  watches the port begins anew. A port that somebody switched off stays off, and so does one that the installation left to
  another program, also when it is free at an upgrade.
- A port that another program uses (a gadget in configfs, or a driver such as `g_ether`), and one that works as a host with
  something plugged in, stay as they are. The service isn't enabled then, as at the next boot it could be there first, and
  `postinst` says how to change that. The service itself looks again before each start and ends without an error.
- Without a USB device controller nothing starts. The service is enabled, for a board that gets one later.
- A segapd without the command `usbport` never gets the service enabled.
- A removal takes the port away last. Typed on the port's own console it is refused before anything changes, because the end
  of the console would end `dpkg`, too. The text has the command that works there. The console of another program's USB
  device doesn't count: it stays.

## Heat, and the Wi-Fi driver

`segap-heat.service` is enabled on every board and steps aside by itself. If a service called `heat-guard` runs, that one
keeps the job: two programs that set the same speed limit would each take the other's for the user's.

`postinst` names a faulty driver of the built-in Wi-Fi or of a USB adapter, and the command that repairs it. It never fetches or
builds anything. A removal takes a repaired driver away; an upgrade keeps it.

## The log

SegAP writes to the journal. Where that is only in memory, as on Raspberry Pi OS, segapd also keeps a copy in `/var/lib/segap/segapd.log`
(for `segapduser` only, at most 256 KB with the older file, without passwords). Its web page shows it as "Before the last restart"; `segapd ctl logs_before` prints it.

## An upgrade

`segapd upgrade <version>`, the web page and the management server do the same: the root helper downloads the package and checks it
against the release's `SHA256SUMS`, only from SegAP's own releases and only a newer version. Then `run.sh` installs it in
`segap-upgrade.service`, with the packages that it newly needs; it never removes another package. The new version stays if it is installed, says its version, and its service answers within 60
seconds and for 10 seconds without a restart. Else the kept package is installed again. The result is in
`/var/lib/segap-root/upgrade/result.json` (and `segapd ctl upgrade_status`), the steps in `log` next to it.

An older version: `sudo apt install --allow-downgrades ./segap_<version>_arm64.deb`, or `install.sh --version <version>`.
