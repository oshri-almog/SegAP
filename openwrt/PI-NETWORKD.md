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

- **`host.SystemdOn`** writes the general ones and brings them into force, before SegAP makes its first interface and
  whenever the uplinks change (section 4). When all is as wanted it only reads. When neither network program runs, it writes the
  files too, as `HoldBoards` and `HoldRadio` do: networkd may start a moment later, or is being started again.
- **networkd has to be able to read them.** It runs as the user `systemd-network`, and passes over a folder that is closed to
  it without a word in its log. Debian ships no `networkd.conf.d` (Armbian does), and `segap.service` has `UMask=0077`. So
  SegAP opens the folder it makes (`chmod a+rx`), and one that somebody else closed. The empty folder stays after a stop.
- **`host.SystemdOff`** removes everything, from what is there, so also after a crash or with a file cut short. It runs
  when SegAP stops, after `ReleaseHeld`; the package's removal stops SegAP first. While the system shuts down it does nothing, so the next
  boot begins with the settings.
- `/run/segap-root/networkd.reload` is there from before a file changes until networkd has read it. `/run/segap-root/networkd.conf` says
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
| Does `ManageForeignRoutes=no` have a price? | Yes, a small one: after a restart networkd takes its own routes from before for somebody else's. If a card's metric changes later, the route with the old metric stays beside the new one, over the same card and gateway, until the card loses its address. `Unmanaged=yes` takes all of them away |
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
networkd's 1024 and the USB port's 2000), without DNS and without IPv6: SegAP switches that off on every board, and networkd
would switch it on again at each of its starts. Three exceptions:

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

## 4. Where it is called

| Step | What happens |
|---|---|
| The facts | `facts.RadiosIn` gives a radio that a supplicant's unit connects that unit as `InUse` (`markUnits`). `ForeignBoard` doesn't count a board that has its default route only from a file for every card, or from SegAP's own (`networkdStray`) |
| A start, a change, an undone change (`backend.Before`) | In this order: the device's routes are noted for the connection guard, `host.SystemdOn`, `host.Conflicts`, then the radios and boards. So the guard also watches a restart of networkd, and the settings are in force before SegAP's first bridge |
| The running config again (`CauseUpdate`), or a new segapd that takes over | `SystemdOn` only when the device's interfaces, addresses or default routes aren't those of its last success; a new segapd has none. Also when SegAP's networks were removed by something else |
| `SystemdOn` refuses (`*ConflictError`) or fails | At a start or a change: as with `Conflicts`, it isn't made, and the device stays as it was. What runs goes on. Then, and when nobody asked for anything, the status shows a refusal until `SystemdOn` works |
| Each start of an access point | `HoldRadio`: networkd's files first, then NetworkManager's, then the radio is switched on (rfkill). If one part fails, all of it goes back |
| The boards of the enabled links changed | `HoldBoards`, the same way |
| A stop (`backend.StopLast`), when no access point is left | `ReleaseHeld`, then `SystemdOff`. An access point that can't be stopped keeps the files, too |
| The package | `segap.service` is ordered after `systemd-networkd.service`. `install.sh` refuses only a device where NetworkManager and networkd both run. `postrm` removes the files in case segapd couldn't: `03-segap*`, then `networkctl reload`, then the other two without telling networkd (section 3) |

With NetworkManager only the `.link` file is written, and each hold asks `systemctl is-active` twice more. Nothing asks `networkctl`.

`HoldRadio` refuses a radio that a supplicant uses, and its message is meant for the user. SegAP's own list of what it holds stays in the
two files for NetworkManager and udev (`90-segap-radio.conf`, `90-segap-boards.rules`), also where NetworkManager isn't installed.

## 5. Tests

`go test ./internal/linux/facts ./internal/linux/host` runs with files and answers recorded on the board (`facts/testdata/mq-*`).
Every step fails once, before and after its effect, and segapd is killed after every step.

`internal/linux/backend/networkd_test.go` starts, changes and stops all of SegAP on a made-up board that networkd runs, and lets every
call fail once. After every single call it checks that no interface of SegAP's is there while networkd would delete its rules or run it.

`TestRealNetworkd` runs on a test board: build with `GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go test -c ./internal/linux/host`, copy
it, and run it as root with `SEGAP_NETWORKD_REAL=1` and, if there is an unused Wi-Fi adapter, `SEGAP_REAL_RADIO=<interface>`.
Arm a way back first, with the interpreter named, because `/run` is mounted without execution there:

    systemd-run --on-active=300 bash /root/back.sh    # rm SegAP's files, systemctl restart systemd-networkd

`TestRealNetworkdBoot` looks at a boot: `SEGAP_NETWORKD_BOOT=before`, a reboot, `SEGAP_NETWORKD_BOOT=after`.

After the test start networkd once more: `SystemdOff` leaves it running with the settings on purpose.

**The installed package on the MangoPi**, 29 December 2026: two networks on the built-in radio (repaired driver), a USB adapter as
their client, an unused HaLow board plugged in, Tailscale over the cable. A ping five times a second from the board, and one
from the client through it:

| What was done | The board's connections, rules and Tailscale | The client |
|---|---|---|
| The first start (networkd is started again once) | As before; the unused HaLow board goes from metric 100 to 3000 | – |
| `kill -9` of segapd | No packet lost; segapd is back after 5 s | No packet lost |
| `networkctl reload` | The same | One packet lost of 76 |
| `systemctl restart systemd-networkd` | The same. The HaLow board had its IPv6 address back: corrected since | One packet lost of 93 |
| `netplan apply` (takes the cable's address away and sets it again within 0.1 s) | No packet lost | No packet lost |
| A new network card that netplan's `e*` fits | SegAP's rules stay | No packet lost |
| The cable's card switched off, later than a minute after the start | The HaLow board is the uplink and is asked for names within a second; back to the cable after it returns | Has internet over the board |
| The same within the first minute | The connection guard takes it for SegAP's doing: it stops, and tries again after 10 minutes | Off |
| A restart of the device | SegAP is on the air 24 s after the kernel's start; networkd had its settings from the beginning and wasn't started again. USB port and Tailscale are back | Joins both networks |
| A stop, and a start | No packet lost. All of SegAP's files, rules, tables and interfaces are gone after the stop | Joins again by itself |
| An upgrade | No packet lost | Off for 16 s |
| `apt remove` | No packet lost. The board is as before; the kernel's own Wi-Fi driver is back | – |

Not tested on the board: segapd before networkd at a boot (unit tests only), and netplan's own Wi-Fi connected to a real network.
