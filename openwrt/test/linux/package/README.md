# Tests of SegAP's Debian package

For throw-away `debian:trixie` containers only: the scripts install and purge packages and replace `systemctl`. They use the
packages in `segapd/dist/pi-test`:

```sh
cd openwrt
sh test/linux/package/packages.sh       # needs git, too: one of the packages is an older one
docker run --rm --cap-add NET_ADMIN --cap-add SYS_PTRACE -v "$PWD:/src" debian:trixie bash /src/test/linux/package/package.sh
```

| Script | What it shows | systemd |
|---|---|---|
| `package.sh` | shellcheck and dash; modes and owners; install, again, upgrade, remove, purge, half installed; files, accounts, units and network before and after; the USB port free, in use, missing, failing, switched off, unknown to segapd, and a removal on its console; an upgrade from a package without the newer parts; a faulty Wi-Fi driver; with and without systemd-networkd | A stand-in that runs segapd as a real process |
| `folders.sh` | Attacks on the move of SegAP's folders between root and `segapduser`: a program of `segapduser`'s that goes on and swaps folders for links, what it leaves behind for an older SegAP that runs as root, a move that breaks off. Needs neither packages nor downloads | – |
| `upgrade.sh` | An upgrade through segapd from a made-up github.com; eleven kinds of bad packages; a locked dpkg, a removal, a restart and old package lists meanwhile; cut at every step and at random times (about an hour; `quick` leaves the cuts out) | The stand-in |
| `installer.sh` | `install.sh`: its checks, damaged, cut and missing downloads, a redirect to http, the password on a terminal | The stand-in |
| `systemd.sh` | The units: watchdog, crashes, five failures, hostapd with and without the firewall, NetworkManager, upgrades with the real times; heat protection on a made-up board and beside `heat-guard`; the USB port through upgrades and removal; a removal beside systemd-networkd | The real one |
| `build.sh` | Two builds have the same bytes; the guard against a release without web pages. In `golang:alpine` | – |

`systemd.sh` makes systemd the container's first process and writes to `segapd/dist/pi-test/systemd.log`:

```sh
docker run --rm --cgroupns=private --cap-add SYS_ADMIN --cap-add NET_ADMIN --cap-add SYS_PTRACE --security-opt apparmor=unconfined \
  --security-opt writable-cgroups=true --tmpfs /run -v "$PWD:/src" debian:trixie bash /src/test/linux/package/systemd.sh
```

`packages.sh` builds the packages. As long as `cmd/segapd-pi` has no command `usbport`, it adds that to a copy of the source.

`../ci.sh` runs `folders.sh`, `package.sh`, `installer.sh`, `upgrade.sh quick`, `systemd.sh` and `build.sh` in GitHub's CI, or here: `sh openwrt/test/linux/ci.sh scripts`.

Not shown by any of them: a real restart of a device, files lost in a real power cut, a radio, a real USB device port (its
`/sys` is made up).

(`SYS_PTRACE`: root on a real device may look at the processes of other users, such as `segapduser`'s segapd. In a container it may
not without that, and the scripts would take it for dead.)

On Git Bash put `MSYS_NO_PATHCONV=1` before `docker`.
