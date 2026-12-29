# Tests of SegAP's Debian package

For throw-away `debian:trixie` containers only: the scripts install and purge packages and replace `systemctl`. They use the
packages in `segapd/dist/pi-test`:

```sh
cd openwrt/segapd
for v in 0.9.3-1 0.9.4-1; do SKIP_TESTS=1 SEGAP_VERSION=$v sh build-pi.sh --no-gui --arch amd64; done
SKIP_TESTS=1 sh build-pi.sh --no-gui --arch arm64
cd ..
docker run --rm --cap-add NET_ADMIN -v "$PWD:/src" debian:trixie bash /src/test/linux/package/package.sh
```

| Script | What it shows | systemd |
|---|---|---|
| `package.sh` | shellcheck and dash; modes and owners; install, again, upgrade, remove, purge, half installed; files, accounts, units and network before and after | A stand-in that runs segapd as a real process |
| `upgrade.sh` | An upgrade through segapd from a made-up github.com; eleven kinds of bad packages; a locked dpkg, a removal, a restart and old package lists meanwhile; cut at every step and at random times (about an hour; `quick` leaves the cuts out) | The stand-in |
| `installer.sh` | `install.sh`: its checks, damaged, cut and missing downloads, a redirect to http, the password on a terminal | The stand-in |
| `systemd.sh` | The units: watchdog, crashes, five failures, hostapd with and without the firewall, NetworkManager, upgrades with the real times | The real one |
| `build.sh` | Two builds have the same bytes; the guard against a release without web pages. In `golang:alpine` | – |

`systemd.sh` makes systemd the container's first process and writes to `segapd/dist/pi-test/systemd.log`:

```sh
docker run --rm --cgroupns=private --cap-add SYS_ADMIN --cap-add NET_ADMIN --security-opt apparmor=unconfined \
  --security-opt writable-cgroups=true --tmpfs /run -v "$PWD:/src" debian:trixie bash /src/test/linux/package/systemd.sh
```

Not shown by any of them: a real restart of a device, files lost in a real power cut, a radio.

On Git Bash put `MSYS_NO_PATHCONV=1` before `docker`.
