# The USB port's part of the Linux package

`files/` is the tree as it is installed; the files in `usr/lib/segap` have mode 0755, everything else 0644. The
program is `/usr/sbin/segapd` (`segapd usbport ...`, `segapd/internal/linux/usbport`).

For the package:

- Depends on `dnsmasq-base`, `udhcpc`, `nftables`, `iproute2`, `iputils-ping`, `kmod`.
- `postinst`: `udevadm control --reload`, `systemctl daemon-reload`, then what `/usr/lib/segap/usbport-free` says. Free:
  start `segap-usbport.service` and enable it. No such port: only enable it. In use by another program, or a host with
  something plugged in: neither, and the user is told. It is noted as switched off then, so that no upgrade takes the port
  because it happens to be free. No `networkctl reload`: it can restart DHCP on the other cards, and without a file that
  matches the port systemd-networkd leaves it alone anyway. The file counts from the next boot.
- `prerm` (removal only, not an upgrade): refuses on the port's own console, whose end would end dpkg (another program's USB
  device keeps its console). Then `systemctl disable --now segap-usbport.service`, which takes the port away, and after it
  `/usr/sbin/segapd usbport down || true`: for a unit whose start failed, systemd runs no stop command, and the watcher
  would go on without its program.
- `postinst` of an upgrade: `systemctl try-restart segap-usbport-watch.service`. The port itself and the console keep
  running, so an upgrade over the cable doesn't cut itself off.
- `purge` also deletes `/etc/segap-root/usbport*.json`, and `/run/segap-root/usbport` with what `down` leaves there.

The units: `segap-usbport` brings the port up at boot, unless `usbport-free` says no (`ExecCondition=`). It has no
`Wants=` for the watcher, which `up` starts: else the watcher would run, and try to take the port, where the service
doesn't. `segap-usbport-watch` makes changes and undoes those nobody keeps. `segap-usbport-dhcp` (off, LAN) and
`segap-usbport-client` (WAN) are started by them. `segap-usbport-console` answers on the console, and
`segap-usbport-login` stands in when that can't run.

`getty@ttyGS0` and `serial-getty@ttyGS0`, which a rescue link or a guide for USB consoles may have switched on, aren't
started while SegAP has the port (`segap.conf` in their folders). Two programs on the terminal end each other for ever, and
each end costs systemd up to 15 seconds in which it does nothing else: on the MangoPi every SSH login then took 10 to 40
seconds.
