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
[Troubleshooting](https://github.com/oshri-almog/SegAP/wiki/Raspberry-Pi-troubleshooting), which also says what is not tested yet.

**Know before you start**

- Tested on a Raspberry Pi Zero 2 W. Other models should work and have not been tried.
- USB Wi-Fi adapters with the chip RTL8812CU work best so far. Their driver has a fault that `sudo segap-rtw88-usb install` repairs. Adapters with
  the RTL8192CU are not recommended.

`segap_@VERSION@_arm64.deb` has the licences of its parts in `/usr/share/doc/segap/licences.txt`.
