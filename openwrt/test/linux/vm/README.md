# SegAP in a virtual Raspberry Pi

A Debian 13 machine (amd64) in QEMU, in a Docker container, with simulated Wi-Fi radios (`mac80211_hwsim`), cables, a home
network, an internet and four devices. Its kernel, systemd, NetworkManager, hostapd and SegAP's package are real, and so are
restarts and power cuts. PI-DESIGN.md 12.2 lists what is to be tested here.

```sh
cd openwrt/segapd
sh build-pi.sh --arch amd64                       # or with --no-gui: quicker, without the web pages
docker volume create segap-pi-vm                  # once: the image, the prepared disk, QEMU's packages (about 2 GB)
cd ../..
docker run --rm --device /dev/kvm --cpus 2 --memory 2g -v segap-pi-vm:/vm -v "$PWD:/src" debian:trixie \
  sh /src/openwrt/test/linux/vm/run.sh /src/openwrt/segapd/dist/pi-test/segap_0.9.3-1_amd64.deb
```

(On Git Bash put `MSYS_NO_PATHCONV=1` before `docker`.) Names of tests after the package run only those: `... 10-first-network`.
GitHub runs them too: the last commit of a push names them in its message, `[vm 10-first-network 70-package]` (`../ci.sh vm <test...>`).
(`ci.sh vm` makes the package with the web page when one of 80 to 82 is named. `[upgrade power kill bad any]` runs `../package/upgrade.sh` with these parts.)
`run.sh prepare` only makes the disk. The container needs no privileges but `/dev/kvm`.

The first run downloads Debian's cloud image (437 MB; its version and SHA-512 are fixed in `vm.py`) and makes the disk, which
needs the internet and takes 5 to 15 minutes. Later runs need no network. The disk is made again when `guest/prepare.sh`, the image
or the package's `Depends:` change. The disk with SegAP's package installed is kept as well, until another package comes.

A test prints `PASS` and `FAIL` lines, and the last line of each says how it went. A test that fails leaves its logs in
`segapd/dist/vm/<test>/`: its output, the machine's console, the journal, the state of the network, SegAP's files. The exit code is
0 only if all tests passed. A test ends 300 seconds after its machine is up (its line `# limit:` sets another time), the whole run after 19 minutes
(`-e VM_LIMIT=<seconds>`).

## The lab

```
 inet 198.51.100.10 (internet.test, web server)
   |                       |
 home 10.77.0.1           lan2 10.78.0.1         namespaces, each with a router, DHCP and DNS
   |     |      \           |
   |   nas       Wi-Fi      |                    nas: 10.77.0.10, web server.  Wi-Fi: "HomeNet", password home-password
   |  10.77.0.10    .       |
 --+----------------.-------+-------
  eth0            wlan0    eth1                  the "Pi": the machine itself, wlan1 and wlan2 are for SegAP
                  wlan1  wlan2
                    .      .
                 c1  c2  c3  c4                  devices: a namespace each, with a radio wlan0
```

- The cable of `eth1` is out at the start. A test's line `# cables: eth0,eth1` (or `none`) sets which are in.
- The Pi's own Wi-Fi has no profile until a test calls `own_wifi`. Then it is bound to no radio, as Raspberry Pi OS makes it.
- `wlan1` and `wlan2` look as if they were on USB (see below). MACs: `guest/radios.sh`.
- Commands reach the machine over a virtio serial port, never over a network. So a test can cut everything.
- Every test starts from a fresh copy of the disk with the package installed; with the line `# disk: bare`, without it (it is at
  `/lab/segap.deb`).
- `ufw`, `docker.io`, `docker-cli`, `dnsmasq` and `modemmanager` are in apt's cache but not installed: `apt-get install -y --no-download
  --no-install-recommends ufw` works without the internet.

## The tests

| Test | What it shows |
|---|---|
| `01-lab` | The lab itself, without SegAP |
| `10-first-network` | A fresh installation: SegAP takes a USB radio by itself; a device gets an address, the internet and names; the Pi's own Wi-Fi stays; `stop` leaves everything as it was before |
| `11-two-radios` | Two networks on 2.4 and 5 GHz, with radios that the settings name; ports in the right bridges |
| `12-networkd` | The first network on a machine that systemd-networkd runs, without NetworkManager; networkd starts anew; a second connection; `stop`; a restart |
| `13-power` | The limit of the transmit power: from an access point's first moment, changed while it runs, gone when it stops |
| `14-bad-start` | An access point that is up but moves no data: SegAP notices by its devices and starts it again, also when a device loses it seconds after each joining as with the real RTL8192CU, and when nobody gets in any more after that, but not for a wrong password; somebody outside who sends goodbyes in a device's name gets three new starts at most (`guest/frames.py` sends the frames; with an adapter that isn't known for it only the status says so); a device that leaves and comes back by its own will, or one faulty device beside a good one is no reason; growing pauses and a warning when it doesn't help |
| `15-rights` | What `segapduser` can do with its three rights and what it can't, program by program; what the root helper does for it and never does; pipes and links in its folders |
| `16-exit-node` | A network with an exit node, with a stand-in for Tailscale (`guest/tailscale.py`; no account, no login): its internet goes through it, and the normal way while it is off; what the network's Tailscale may do and see; it is silent for 12 and 40 seconds and goes on, or is killed meanwhile; it, its namespace and segapd killed; stop and start; a device that forbids user namespaces: no internet, and the status says why |
| `17-tailscale` | The real Tailscale of the version SegAP downloads, without the internet and logged out: it starts for a network and for the Pi itself, without root. The Pi's own node with the stand-in, up to a management server behind Tailscale |
| `20-power-cut` | The power goes while a network runs, and while a change waits for its confirmation |
| `30-isolation` | Devices are kept apart: unicast to the other one's MAC, in one network and across two, on one radio and two; while segapd is dead, around a restart of hostapd, after `nft flush ruleset`. With each protection off the frames arrive |
| `31-access` | What a network may reach: internet, home, other networks, the Pi; names; false addresses; a download that ends with its permission; blocked devices (without a new start of the access point), fixed addresses, the access policy, passwords |
| `32-same-radio` | Two devices kept apart and two that may see each other, on one access point, all sending without a pause while SegAP starts, hostapd and segapd are killed and the switch is turned |
| `40-uplinks` | No connection at the start, a second one, one with the addresses of a network of SegAP's |
| `41-adapters` | A saved Wi-Fi profile that fits every radio, over two restarts; NetworkManager starts anew; adapters pulled out, put in, and late |
| `42-own-radio` | SegAP on the Pi's own radio while a cable is in; without the cable the Pi gets it back |
| `43-same-home` | Cable and own Wi-Fi to the same router, whose packets for one come in by the other: the guard undoes nothing for that |
| `50-firewalls` | Another DNS server, a VPN of the Pi, `nft flush ruleset`, `nftables.service` with segapd running and dead, ufw |
| `51-docker` | Docker installed later, started before, and after SegAP's stop |
| `60-kills` | dnsmasq, a bridge, hostapd and segapd killed, segapd in a loop and hanging |
| `61-guard` | Changes that nobody confirms or that cost the Pi its connection; a cable that is pulled out |
| `62-cut-applies` | The power goes at five moments of an apply |
| `63-country` | A country without the channel of the Pi's own Wi-Fi is refused; another one is taken, and taken back |
| `64-helper-hangs` | The root helper hangs, then the firewall is gone and can't be loaded: both access points are off the air within seconds, and come back when it works again. The same while a change waits for the helper |
| `70-package` | `install.sh`, an upgrade, one that doesn't work, the power cut in two phases of an upgrade, removed after a restart, installed again, purged |
| `71-rescue` | Installed with apt from a file, with settings of the user's own around it; a timer that removes SegAP and restarts the Pi when nobody winds it up |
| `73-from-root` | A SegAP that ran as root becomes `segapduser`'s with the upgrade, goes back to the old package, and comes again, over a restart; a network's Tailscale stays logged in all the way. It needs `segap_0.9.2-1_amd64.deb` beside the tested package: version 0.9.4 or older, built with `SEGAP_VERSION=0.9.2-1` from commit `bedc5b9` |
| `80-page` | The web page in Chromium, from the setup code to the first network; every page, with pictures |
| `81-page-changes` | Changes in the page: kept, taken back, cut off, made by two at once; passwords; logging out and in |
| `82-page-update` | An update by the page |
| `90-numbers` | Memory, programs started at rest, times. Numbers, not a verdict |

Pictures and numbers are in `segapd/dist/vm/out/<test>/`, also when the test passed.

## Writing a test

`tests/NN-name.sh` runs as root in the machine. It starts with `. /lab/guest/lib.sh` and ends with `end`. In `guest/lib.sh`:

| | |
|---|---|
| `yes_ "text" command...`, `no_`, `is "text" got wanted` | A check: the command works, doesn't, the texts are the same |
| `until_ <seconds> command...` | Tries again until it works |
| `setup "$(config '{}' "$(network 1 password-1)")" "$PLATFORM"` | A config, applied and confirmed; `apply` and `confirm` by themselves |
| `join c1 <password>`, `leave c1`, `addr c1`, `get c1 internet.test`, `ping_ c1 <address>`, `in_ c1 command...` | A device. The web servers answer with their name and the address they were asked from |
| `ctl <method> [JSON]` | segapd's local API |
| `snapshot <file>`, `same "text" <file> <file>` | The Pi's whole network state, before and after |
| `host cable eth0 off` | Pulls the cable out (`on`: puts it in) |
| `unplug $AP1_MAC`, `plug $AP1_MAC` | One of SegAP's adapters |
| `power_cut`, `reboot_` | The test starts again with `$PHASE` one higher (see `20-power-cut.sh`). `/var/tmp/lab` stays |

To try things by hand, start the container with `--name lab` and `... run.sh <package> serve` (or `serve bare`, without SegAP). It keeps
one machine running until the time is up. From another shell:

```sh
docker exec lab python3 /src/openwrt/test/linux/vm/vm.py sh '. /lab/guest/lib.sh; setup "$(config "{}" "$(network 1 password-1)")" "$PLATFORM"; ctl status'
docker exec lab python3 /src/openwrt/test/linux/vm/vm.py sh 'bash /lab/tests/10-first-network.sh'
```

Two things that look like faults and are none: a network that was closed to the home (`"uplinkLan": false`) stays closed when a later
config doesn't say `true` (PI-DESIGN 5.5), and while no network may reach the home, dnsmasq refuses answers with private addresses, among
which it counts the lab's 198.51.100.0/24.

A check that something does *not* get through needs its counterpart: the same with the protection off gets through.

## What is not as on a Pi

- **USB.** SegAP takes a radio by itself only when it is on USB, and reads that from sysfs, where a simulated radio is on a bus of its
  own. `usb_view` (`guest/radios.sh`) lays a folder over `/sys/class/ieee80211` in which the bus of SegAP's two radios is `usb`. Nothing in
  the product knows of it, and what a radio can do (AP/VLAN, channels) still comes from the kernel. `usb_view off` shows the radios
  as they are: SegAP then uses them only when `platform.json` names them. The remedy for a deaf adapter (loading the driver
  of a USB device again) can't be tested here.
- **One country for everybody.** All radios share one kernel. The home's access point therefore announces no country.
- Every simulated radio has AP/VLAN; the Pi's built-in chip has not. Signals are always good and nothing disturbs anybody.
- Debian's kernel is 6.12, Raspberry Pi OS has 6.18. No HaLow board, no arm64.
- A power cut loses what the machine's kernel had not written yet, but not what the disk had taken.
