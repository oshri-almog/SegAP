# SegAP on a board that systemd-networkd runs

Raspberry Pi OS uses NetworkManager. Armbian and many small server images use systemd-networkd, often with netplan, which
only writes networkd's files. SegAP runs beside either one, never both at once. Code: `internal/linux/host/networkd.go`
(what SegAP writes, and whether it can run) and `internal/linux/facts/networkd.go` (reading networkd's files, radios in use).
Raspberry Pi OS keeps its behaviour; the one new thing there is the `.link` file below, which changes nothing on it.

## 1. What SegAP writes

An interface gets the first `.network` file that fits, by file name. So SegAP's files sort before netplan's
`10-netplan-*`. The user's netplan files are never changed.

| File | What for |
|---|---|
| `/etc/systemd/networkd.conf.d/90-segap.conf` | `ManageForeignRoutingPolicyRules=no`, `ManageForeignRoutes=no`: else networkd deletes SegAP's ip rules |
| `/etc/systemd/network/03-segap.network` | SegAP's own interfaces (`br-sg*`, `segap-*`, `sg<N>`, `sg<N>p`): `Unmanaged=yes` |
| `/etc/systemd/network/03-segap.link` | udev keeps the name of `segap-*`. Also written with NetworkManager |
| `/etc/systemd/network/03-segap-board-<serial>.network` | A HaLow board in an enabled link: `Unmanaged=yes` |
| `/etc/systemd/network/03-segap-radio.network` | The radios given to SegAP, by permanent MAC: `Unmanaged=yes` |
| `/etc/systemd/network/05-segap-halow.network` | Every other HaLow board: an address, but the last way to the internet |

- **`host.SystemdOn`** writes the general ones and brings them into force. Call it before SegAP makes its first interface
  and whenever the uplinks change. When all is as wanted it only reads. When neither network program runs, it writes the
  files too, as `HoldBoards` and `HoldRadio` do: networkd may start a moment later, or is being started again.
- **networkd has to be able to read them.** It runs as the user `systemd-network`, and passes over a folder that is closed to
  it without a word in its log. Debian ships no `networkd.conf.d` (Armbian does), and `segap.service` has `UMask=0077`. So
  SegAP opens the folder it makes (`chmod a+rx`), and one that somebody else closed. The empty folder stays after a stop.
- **`host.SystemdOff`** removes everything, from what is there, so also after a crash or with a file cut short. Call it when
  SegAP stops, after `ReleaseHeld`, and when the package is removed. While the system shuts down it does nothing, so the next
  boot begins with the settings.
- `/run/segap/networkd.reload` is there from before a file changes until networkd has read it. `/run/segap/networkd.conf` says
  which start of networkd runs with or without the settings. So a crash between two steps is repaired at the next call, and
  networkd is not started again without need.

## 2. Measured on a MangoPi MQ-Quad

29 December 2026, Armbian on Debian 13, systemd 257.13, netplan 1.1.2, kernel 6.18.71.

| Question | Answer |
|---|---|
| What takes `networkd.conf` into force? | **Only a restart** of systemd-networkd. After `networkctl reload` and after `systemctl reload` it still deleted a foreign rule as soon as a new `e*` interface appeared |
| Does the restart disturb? | No. It took 0.6 s (all of `SystemdOn`: 0.8 to 1.0 s). No address, default route or rule went away, the leases were renewed, and a ping every 0.2 s lost nothing |
| Does `networkctl reload` disturb? | No. It took 0.07 s, with no event at all on the uplink or `tailscale0`. Only interfaces whose file changed are set up again |
| Can networkd read `90-segap.conf` in a folder with mode 0700? | **No**, and its log says nothing. After a restart it deleted a foreign rule; after `chmod a+rx` and another restart it left it alone |
| Another program's address on an interface networkd runs (a tunnel, `Name=tstun*`) | Gone after a restart of networkd. With `Unmanaged=yes`, or no file that fits, read by a reload first, it stays |
| A boot with SegAP's files in place | networkd leaves the held HaLow board and foreign rules alone from the start, the cable has its lease as before, and `SystemdOn` needs no restart |
| Which rules does networkd delete without the settings? | All foreign ones, **Tailscale's too**: they were gone for 0.26 s until tailscaled put them back |
| A managed interface becomes `Unmanaged=yes` | networkd takes its own address and routes away at once. What others set later stays, also over a restart |
| It becomes managed again | networkd removes the addresses and routes SegAP set, and has a lease within 0.1 s |
| Two default routes with the same metric | The kernel keeps both and uses the older one. Netplan gives every card 100, so `facts` orders equal ones as the kernel lists them |
| Can netplan's `e*`, `lan*`, `wan*` catch SegAP's interfaces? | Not by the names SegAP gives, which begin with `br-sg`, `segap-` and `sg` |
| Does an access point keep its name? | **Not on a USB radio.** Debian's `73-usb-net-by-mac.link` renamed `segap-2g` to `wlx<mac>` within a second, also while it was up. `03-segap.link` prevents it once udev has read it (`udevadm control --reload`; by itself within 3 s). On the built-in chip the name stayed |
| A board as the only interface with a DNS server, `DNSDefaultRoute=no` | Name lookups fail. systemd-resolved 257 has no "last resort", so the setting is no help |

## 3. Decisions

**When SegAP runs beside networkd** (`host.Conflicts`, `host.Coexist`): NetworkManager isn't active, networkd's configuration
keeps foreign rules and has been read, no interface of SegAP's is run by networkd (`networkctl list`), and none would be. For
interfaces that don't exist yet networkd has no command, so its files are read by its own rules, with drop-ins and files that
hide others. What can't be told (a match by driver for an access point) counts as fitting. Each refusal names the file and the
command. If networkd runs `tailscale0`, that is a warning: a user's `Name=*` takes its address away.

**When networkd is not started again.** A restart takes the addresses away that other programs gave to interfaces networkd runs:
with `Name=*` that is Tailscale's or WireGuard's, and with it perhaps the only way in. `SystemdOn` looks for that
(`networkctl --json=short list`: a foreign address on an interface without hardware; `tailscale0` in any case) before it
changes anything, and refuses with a `*ConflictError` that names the file and the commands. SegAP does not claim `tailscale0`
with a file of its own: when that file went at a stop, networkd would take the address at its next reload. An address that
somebody added by hand to a network card is not looked at; it doesn't outlive a reboot either.

**HaLow boards that SegAP uses** are matched by serial (`ID_SERIAL_SHORT`), as in the udev rule for NetworkManager: a board's
MAC and name can change. networkd wants all properties in a file to hold, so there is a file per board.

**HaLow boards that nobody uses** look like any network card. With netplan's file one gets the cable's metric, and the way to
the internet it offers usually leads nowhere. So they keep DHCP, with metric 3000 (behind the cable's 100, Wi-Fi's 600,
networkd's 1024 and the USB port's 2000) and without DNS. Three exceptions:

- The board is the only way out: then it is asked for names. The metric stays.
- The owner has a file that names this board (MAC, udev property, path, or its full name): it is left alone, and noted in the
  file by its serial, so that this holds while it is unplugged.
- For `facts.ForeignBoard` a board in this state isn't the device's own connection, unless nothing else is.

At a stop the file goes, but networkd isn't told: the board would take the cable's place at that moment. This counts from
networkd's next reload or the next boot, as before SegAP.

**Radios.** Without NetworkManager a radio is the device's own when it is connected, or when `wpa_supplicant@<it>`,
`wpa_supplicant-nl80211@<it>` or `netplan-wpa-<it>` runs or is enabled. The files of these units hold passwords and aren't
read, so the unit's name is shown. Such a radio is not taken: unlike NetworkManager, the supplicant would go on beside the
access point and come back at each boot. The message has the command that switches it off. `iwd`, and a supplicant started by
hand or by `ifupdown`, are only noticed once connected.

**The USB port** (`usbotg0`) has a kind of its own, `usbport`. A default route on it counts only with protocol `static`, which
SegAP sets in the role WAN. It never comes from a DHCP client that took the port for a network card.

**The country** needs nothing new. `SetCountry` works on this board with `iw reg set`, also from "none", and SegAP sets it at
each start.

## 4. Hooks in files of other packages

| File | Line |
|---|---|
| `facts/radios.go`, `Radios`, after `markInUse(...)` | `markUnits(s, radios)` |
| `facts/board.go`, `foreignBoard`, where `uuid == ""` | `return board.Default && !networkdStray(s, links, netdev), ""` |
| `host/hold.go`, end of `HoldRadio` | `return networkdRadio(s, next.ids, func() error { return switchHeld(s, radioKind(s), old, next) })` |
| `host/hold.go`, end of `HoldBoards` | `return networkdBoards(s, next.ids, func() error { return switchHeld(...as now...) })` |
| the backend, at each start before `Coexist`, and when the uplinks changed | `host.SystemdOn(s)`; a `*ConflictError` is to be treated as one from `Coexist` |
| the backend, `StopLast`, after `ReleaseHeld`; the package's removal | `host.SystemdOff(s)` |
| `package/linux/files/usr/lib/systemd/system/segap.service`, `After=` | add `systemd-networkd.service` |
| `package/linux/install.sh`, `check_neighbours` | it refuses every active systemd-networkd. Instead: `if active NetworkManager.service && active systemd-networkd.service; then die "NetworkManager and systemd-networkd both run. Only one of them may run the network: switch the other off first"; fi`. The note at its end that NetworkManager doesn't run is only for a device where networkd doesn't either |
| `package/linux/debian/postrm`, `give_back` (for a segapd that couldn't) | see below |

    rm -f /etc/systemd/network/03-segap*                # before "udevadm control --reload"
    systemctl is-active -q systemd-networkd && networkctl reload || :
    # Not told to networkd: an unused HaLow board would take the cable's place.
    rm -f /etc/systemd/network/05-segap-halow.network* /etc/systemd/networkd.conf.d/90-segap.conf*

With the two lines in `hold.go`, the test box in `host/box_test.go` has to know the new commands: `systemctl is-active
NetworkManager.service systemd-networkd.service` (`active`, `inactive`; both `inactive` with `noNM` or `noDBus`), `networkctl
reload` (an error: it doesn't run), `systemctl list-units ...` (nothing), `stat -c %a ...` (`755`), `chmod a+rx ...`.

The callers of `HoldRadio` and `HoldBoards` don't change. `HoldRadio` can now refuse a radio that is in use, and its message is
meant for the user.

## 5. Tests

`go test ./internal/linux/facts ./internal/linux/host` runs with files and answers recorded on the board (`facts/testdata/mq-*`).
Every step fails once, before and after its effect, and segapd is killed after every step.

`TestRealNetworkd` runs on a test board: build with `GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go test -c ./internal/linux/host`, copy
it, and run it as root with `SEGAP_NETWORKD_REAL=1` and, if there is an unused Wi-Fi adapter, `SEGAP_REAL_RADIO=<interface>`.
Arm a way back first, with the interpreter named, because `/run` is mounted without execution there:

    systemd-run --on-active=300 bash /root/back.sh    # rm SegAP's files, systemctl restart systemd-networkd

`TestRealNetworkdBoot` looks at a boot: `SEGAP_NETWORKD_BOOT=before`, a reboot, `SEGAP_NETWORKD_BOOT=after`.

After the test start networkd once more: `SystemdOff` leaves it running with the settings on purpose.

Not tested on the board: a cable pulled so that a HaLow board is the only way out (unit tests only), segapd
before networkd at a boot (unit tests only), netplan's own Wi-Fi connected to a real network, and SegAP's service itself.
