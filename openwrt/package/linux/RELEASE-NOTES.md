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
- **Only on a PC and in a virtual machine: version 0.9.4-1, and what is new in it.** It notices an access point that moves no data and
  starts it again, warns of weak adapters, blocks a device without a restart of the Wi-Fi, keeps its log over a restart, gives back the
  Wi-Fi's IPv6 settings when it is removed, and brings a repaired driver for some USB adapters (`segap-rtw88-usb`).
- **Not tested on a real board:** devices on 5 GHz, phones that save power for hours, a HaLow board on the Pi, a network with a Tailscale of its own,
  other Raspberry Pi models. The [whole list](https://github.com/oshri-almog/SegAP/wiki/Raspberry-Pi-troubleshooting#what-is-not-tested-yet).

**Know before you start**

- Take a USB Wi-Fi adapter with the chip RTL8812CU: the best one tried. The kernel's driver for it can go deaf after errors on the USB connection;
  `sudo segap-rtw88-usb install` builds a repaired one. Adapters with the RTL8192CU are not recommended.
- On the test board the USB hub dropped out several times, with everything that was plugged into it. The cause is not known.
- SegAP's program runs as root in this version.
- Networks reach your home network unless you switch that off. In the first steps, switch **May reach the home network** off for *Guest*.
- SegAP has no licence yet, so nobody has been given permission to copy, change or pass on its own code. The parts made by others have their own
  licences, which are in the package: `/usr/share/doc/segap/licences.txt`.
