**A test version** of SegAP for a Raspberry Pi and other 64-bit boards with Debian 13: one Wi-Fi name, and every
password opens a network of its own. Not for a place where others depend on the Wi-Fi.

**Install** (Raspberry Pi OS 64-bit "Trixie", Debian 13 or Armbian on Debian 13; you need a USB Wi-Fi adapter for more than one network):

```sh
curl -fsSL https://raw.githubusercontent.com/oshri-almog/SegAP/master/openwrt/package/linux/install.sh | sudo sh -s -- --version @VERSION@
```

At the end it shows the address of SegAP's web page and a setup code. Nothing changes on the board's network before you set
SegAP up there.

**Manual:** [Install SegAP on a Raspberry Pi](https://github.com/oshri-almog/SegAP/wiki/Install-SegAP-on-a-Raspberry-Pi) ·
[Managing a Raspberry Pi](https://github.com/oshri-almog/SegAP/wiki/Managing-a-Raspberry-Pi) ·
[Troubleshooting](https://github.com/oshri-almog/SegAP/wiki/Raspberry-Pi-troubleshooting)

**New since 0.9.4-1**

- **SegAP no longer runs as root.** Its program, the access point, the address and name server and the networks' Tailscale run as the user `segapduser`,
  with the rights over the network only. A small helper is still root.
- An upgrade from 0.9.4-1 changes that by itself and keeps your settings. On a Raspberry Pi Zero 2 W it took about a minute, and the Wi-Fi was away for
  35 to 40 seconds. Going back to 0.9.4-1 worked, too.
- The status warns when the adapter in use is one that often starts badly.

**What was tested on a real board,** each time a Raspberry Pi Zero 2 W, with devices on 2.4 GHz that were not phones

- **This version, 0.9.5-1,** on 2 January 2027 before its release, with one device and an RTL8812CU adapter: the upgrade from 0.9.4-1, the way back and the
  upgrade again; two networks with internet; a guest who reached neither the home nor the Pi's own pages (IPv4); blocking a device; a change that nobody
  confirmed and that was taken back; 10 minutes without a lost ping; SegAP's programs killed; a restart after which everything came back by itself; the
  repaired adapter driver; removal, and a new installation from the file. A third network had a Tailscale of its own, which ran up to the link for signing in.
- **0.9.4-1,** on 1 January 2027: the installation with the command above, and 10 minutes of steady traffic.
- **0.9.3-1,** on 30 December 2026: two devices at once, kept apart, and 30 minutes of light traffic. With 0.9.5-1 that was seen in a virtual machine only.
- **Not tested on a real board:** signing in to a network's Tailscale and using an exit node, an upgrade to this version by the web page, devices on 5 GHz,
  phones, a HaLow board on the Pi, other Raspberry Pi models.
  The [whole list](https://github.com/oshri-almog/SegAP/wiki/Raspberry-Pi-troubleshooting#what-is-not-tested-yet).

**Know before you start**

- Take a USB Wi-Fi adapter with the chip RTL8812CU: the best one tried. The kernel's driver for it can go deaf after errors on the USB connection;
  `sudo segap-rtw88-usb install` builds a repaired one.
- **Don't use an adapter with the RTL8192CU.** Only 2 of 10 starts were good. SegAP noticed the 4 starts in which the device got no data, but starting
  again cured only 1 of them. In the other 4, devices lost the connection every few seconds, which SegAP didn't notice. Since that
  test it has been changed to notice it, which has been tried with simulated adapters only.
- On the test board the USB hub dropped out several times in the earlier tests, with everything that was plugged into it. The cause is not known.
- A network's own Tailscale needs user namespaces. Debian 13 allows them. Where somebody has switched them off, a network with an exit node has **no
  internet**, and the web page says why.
- While an exit node can't be used (before you sign in, when it is offline, and until Tailscale has started), its network uses your normal
  internet. The web page shows it.
- Networks with a Tailscale of their own are made to stay signed in over the upgrade; with a real login that hasn't been tried. An upgrade keeps of each
  login what SegAP needs: what you have switched on in it yourself, such as Tailscale SSH, is off afterwards.
- Networks reach your home network unless you switch that off. In the first steps, switch **May reach the home network** off for *Guest*.
- SegAP has no licence yet, so nobody has been given permission to copy, change or pass on its own code. The parts made by others have their own
  licences, which are in the package: `/usr/share/doc/segap/licences.txt`.
