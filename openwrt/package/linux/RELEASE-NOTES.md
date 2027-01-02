**A first test version** of SegAP for a Raspberry Pi and other 64-bit boards with Debian 13: one Wi-Fi name, and every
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

**What was tested**

- **On a real Raspberry Pi Zero 2 W: the version before this one, 0.9.3-1,** on 30 December 2026. Installing the package, two networks, devices
  kept apart, a guest network, the way back after a change that cuts the connection, an upgrade and back, restarts, removal, and 30 minutes of
  light traffic. With USB adapters on 2.4 GHz and two devices that were not phones.
- **On the same Pi, on 1 January 2027: this version, 0.9.4-1,** with one device on 2.4 GHz and an RTL8812CU adapter. The installation with the command
  above, the upgrade from 0.9.3-1, two networks with internet, a guest network that reached neither the home nor the Pi's own pages, blocking a device
  without a restart of the Wi-Fi, 10 minutes of steady traffic, the repaired adapter driver (built in under a minute), a restart of the Pi after which
  everything came back by itself, and removal.
- **Not repeated with this version on a real Pi:** several devices at once, and so that they can't reach each other. That was seen with 0.9.3-1, and
  with this version in a virtual machine.
- **Not tested on a real board:** devices on 5 GHz, phones, a HaLow board on the Pi, a network with a Tailscale of its own, other Raspberry Pi models.
  The [whole list](https://github.com/oshri-almog/SegAP/wiki/Raspberry-Pi-troubleshooting#what-is-not-tested-yet).

**Know before you start**

- Take a USB Wi-Fi adapter with the chip RTL8812CU: the best one tried. The kernel's driver for it can go deaf after errors on the USB connection;
  `sudo segap-rtw88-usb install` builds a repaired one.
- **Don't use an adapter with the RTL8192CU.** Only 1 of 10 starts was good. SegAP noticed all 5 starts in which the device got no data, and starting
  again cured 3 of them. It doesn't notice yet when devices lose the connection every few seconds (4 of 10).
- On the test board the USB hub dropped out several times, with everything that was plugged into it. The cause is not known.
- SegAP's program no longer runs as root, but as a user of its own, `segapduser`, with the rights over the network only. An upgrade from a
  version that ran as root does that by itself. Networks with a Tailscale of their own stay signed in. Their Tailscale runs without root as well, which
  needs user namespaces: Debian 13 allows them. Where somebody has switched them off, a network with an exit node has **no
  internet**, and the web page says why.
- While an exit node can't be used (before you sign in, when it is offline, and until Tailscale has started), its network uses your normal
  internet. The web page shows it.
- An upgrade keeps of each Tailscale login what SegAP needs. What you have switched on in it yourself, such as Tailscale SSH, is off afterwards.
- Networks reach your home network unless you switch that off. In the first steps, switch **May reach the home network** off for *Guest*.
- SegAP has no licence yet, so nobody has been given permission to copy, change or pass on its own code. The parts made by others have their own
  licences, which are in the package: `/usr/share/doc/segap/licences.txt`.
