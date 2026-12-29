# SegAP's Debian package (Raspberry Pi OS and Debian 13, 64 bit)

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

## What is where

| Here | What |
|---|---|
| `files/` | The tree as it is installed. Files in `usr/lib/segap` get mode 0755, all others 0644 |
| `root/files/` | The same for the Linux account and the root helper. Any folder `<part>/files` here is taken along; two parts can't have the same file |
| `debian/` | `control.in`, `copyright` and the scripts that dpkg runs |
| `install.sh` | The installer for `sudo sh` |
| `rtw88/` | Kernel fixes for a USB Wi-Fi driver. Not in the package |
| `../../segapd/build-pi.sh` | Builds it |
| `../../segapd/internal/linux/debup` | The upgrade: `debup.go` in segapd, `run.sh` in a unit of its own |
| `../../test/linux/package` | The tests |

## Installed

| Path | What |
|---|---|
| `/usr/sbin/segapd` | The program |
| `segap.service` | segapd. Its stop takes SegAP's networks down; after a crash they stay |
| `segap-root.service` | The part that stays root when segapd will run as `segapduser` |
| `segap-teardown.service` | Switches SegAP off when segapd failed five times in two minutes |
| `segap-hostapd@<band>.service`, `segap-dnsmasq@<dhcp or dns>.service` | Started and stopped by segapd only |
| `segap-upgrade.service` | Runs an upgrade, and ends one that a power cut interrupted |
| `/usr/lib/segap/ap-check` | No access point starts without SegAP's firewall tables |
| `/usr/lib/segap/ap-off`, `udhcpc.sh`, `account.sh` | The units' stop without segapd; DHCP on a link to a HaLow board; the account |
| `/usr/lib/NetworkManager/conf.d/50-segap.conf`, `/usr/lib/udev/rules.d/60-segap.rules` | NetworkManager keeps off SegAP's interfaces, ModemManager off HaLow boards |
| `/usr/lib/tmpfiles.d/segap.conf`, `segap-root.conf` | The folders in `/run` |

Made by `postinst`, all of them root's: `/etc/segap` (settings), `/var/lib/segap`, `/etc/segap-root` (readable by everybody),
`/var/lib/segap-root` (passwords' record, `upgrade/`), `/var/cache/segap-root` (the running version's package, for the way
back). Also the user `segapduser` (expired, without a password and a shell) and the group `segap-tty`.

## What the scripts promise

- Installing changes no network setting and starts no Wi-Fi.
- An upgrade keeps the settings, says whether SegAP was running, and leaves it off if it was off.
- `apt remove` puts the network back and keeps `/etc/segap`. `apt purge` leaves no file, account, rule or unit, and says that
  machines may remain in the Tailscale network.
- Everything can run twice, after a break-off, without a running systemd and without NetworkManager.
- Debian's masked `hostapd.service` is left alone.

## An upgrade

`segapd upgrade <version>`, the web page and the management server do the same: segapd downloads the package and checks it
against the release's `SHA256SUMS`, only from SegAP's own releases and only a newer version. Then `run.sh` installs it in
`segap-upgrade.service`, with the packages that it newly needs; it never removes another package. The new version stays if it is installed, says its version, and its service answers within 60
seconds and for 10 seconds without a restart. Else the kept package is installed again. The result is in
`/var/lib/segap-root/upgrade/result.json` (and `segapd ctl upgrade_status`), the steps in `log` next to it.

An older version: `sudo apt install --allow-downgrades ./segap_<version>_arm64.deb`, or `install.sh --version <version>`.
