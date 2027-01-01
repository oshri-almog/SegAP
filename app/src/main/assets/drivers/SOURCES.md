# Sources of the drivers in `app/src/main/assets/drivers`

Written by `pack.sh`. Each package is the source at that commit plus its `0001.patch`, built by its `build.sh`;
its `NOTES.md` says what was changed and why. The licence text is in [`COPYING`](COPYING).

The changes and build scripts are in <https://github.com/oshri-almog/SegAP/tree/master/native/usbwifi>. Releases of SegAP that contain the drivers
have the complete sources too, as `segap-usbwifi-*.tar.xz`.

| Modules | Chip | Source | Commit | Licence | Changes | Kernel |
|---|---|---|---|---|---|---|
| `8812au` | RTL8812AU | <https://github.com/morrownr/8812au-20210820> | `4722250273e4316daf9d8688e9916ea94c36a5ff` | GPL-2.0 | [`8812au/`](8812au/) | 4.14.133 |
| `8821cu` | RTL8821CU | <https://github.com/morrownr/8821cu-20210916> | `bda65aac150d2cde0df9603206eec23a6f3b77c4` | GPL-2.0 | [`8821cu/`](8821cu/) | 4.14.133 |
| `8192eu` | RTL8192EU | <https://github.com/clnhub/rtl8192eu-linux> | `c1f8f7c7095985c007c2da627d8339a1b99aa46d` | GPL-2.0 | [`8192eu/`](8192eu/) | 4.14.133 |
| `8192cu` | RTL8192CU | <https://github.com/pvaret/rtl8192cu-fixes> | `e5c01a328d2a17f6e6553e30c9cf546076d61021` | GPL-2.0 | [`8192cu/`](8192cu/) | 4.14.133 |
| `ath`, `ath9k_common`, `ath9k_htc`, `ath9k_hw`, `ccm`, `mac80211`, `rt2800lib`, `rt2800usb`, `rt2x00lib`, `rt2x00usb` | AR9271, RT2870/RT5370 | <https://github.com/Iscle/android_kernel_unisoc_ums512> | `9d88b309b1eaf38f7bdf910f094af530d3178fe7` | GPL-2.0 (ath, ath9k: ISC) | [`mac80211/`](mac80211/) | 4.14.133 |

Firmware files, unchanged from <https://gitlab.com/kernel-firmware/linux-firmware>; their licences are in `app/src/main/assets/drivers/fw`:

| File | For | sha256 |
|---|---|---|
| `ath9k_htc/htc_9271-1.4.0.fw` | `ath9k_htc` | `78f7d592a95b419a02fde7440f30c606fc31a871cf0ce150ced40d4857173eb0` |
| `rt2870.bin` | `rt2800usb` | `251b8918391eac6415d60dca239e415aad0177e885376f2a17782e64fcbbe317` |
