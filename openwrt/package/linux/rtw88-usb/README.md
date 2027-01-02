# Repaired driver for USB Wi-Fi adapters of the rtw88 family (RTL8812CU, RTL8822CU, RTL8812BU, RTL8821CU and others)

The kernel's `rtw88_usb` never sends a receive request again that ended with a USB error (-71). It has four of them. After four errors the adapter
still sends beacons, but hears nobody until its driver is loaded again. No kernel had a repair when this was written (30 December 2026: 6.18.71,
6.12.124). `segap-rtw88-usb` tells whether a device is affected, builds a repaired module on it, and takes it away again. For the built-in RTL8723DS
see `../rtw88-sdio`.

```
segap-rtw88-usb status [--short]      is this kernel's driver good?
sudo segap-rtw88-usb install [--yes]
sudo segap-rtw88-usb remove
```

Nothing happens by itself: SegAP's package only names the fault. Without the repair SegAP notices a deaf adapter and loads its driver again.

`status --short` answers with one word, for SegAP's page. Exit code 0 for the first three:

| Word | Meaning |
|---|---|
| `not-affected` | no adapter plugged in that runs with `rtw88_usb` |
| `good` | the kernel's own driver isn't the one with the known fault: it treats USB errors in another way |
| `repaired` | our module runs, or waits for an adapter |
| `faulty` | the kernel's own driver runs and has the fault: offer `install` |
| `restart-needed` | our module is there, or will be built, but the device has to be restarted |
| `unknown` | it can't tell |

## Which kernels

| Kernel | Source here | Repair | Seen |
|---|---|---|---|
| 6.18.68 to 71 | `6.18.71` | `resubmit-rx`, `reject-oversized-rx` | not with such a kernel: neither Raspberry Pi OS nor Debian had one. The code was built and tested in 6.18.65 |
| 6.18.64 to 67 (Raspberry Pi OS: 6.18.65) | `6.18.71` with three files of `6.18.65` | the same, and `check-rx-descriptor-6.18` | in Raspberry Pi OS's own kernels for the Zero 2 W to the 4 and for the 5, in a virtual machine. On hardware: see below |
| 6.12.118 to 124 (Debian 13) | `6.12.124` | `6.12`: all of it, for the older code | in Debian's own kernels for both processors, in a virtual machine: `install` says that and asks |

- **Older ones of the two series:** the command says how to update. Raspberry Pi OS and Debian have newer ones.
- **Newer ones of the two series:** built only if the kernel's own module still has exactly the machine code of the source here. Otherwise the
  driver has changed, perhaps because it has the repair, and nothing is touched.
- **Other series, and kernels without version marks for modules** (`CONFIG_MODVERSIONS`; Armbian's): not built, and the command says so.

**What ran on real hardware:** the same repair in a full set of rtw88 modules on a Raspberry Pi Zero 2 W with 6.18.65 survived 1040 real errors in
28.6 minutes, where the kernel's own driver stopped after 4. There the descriptor checks were in `rtw88_core`, as in newer kernels. Here they are in
`rtw88_usb`, so that only this one module is replaced. **This form has run on a real adapter since 1 January 2027** (RTL8812CU, the same Pi and kernel): installed and
removed several times, 10 minutes of traffic, restarts, upgrades of SegAP, dozens of starts as an access point. No USB error was seen in that time, so what it does then on a
real adapter is known from the earlier form only. Some starts were silent, cause unknown. Results: `../../../PI-DESIGN.md`, 17.9 to 17.11; the steps are below.

**Not cured:** on a badly disturbed USB bus the adapter can also stop sending, or drop off the bus.

## Where the source comes from

It is in the package: 29 files in `files/usr/lib/segap/rtw88-usb`, 400 KB, 42 KB compressed. They are kernel.org's, unchanged, by version; their
licence is GPL-2.0 or BSD-3-Clause, the patches have the same (`../debian/copyright`). `test.sh` compares them with git.kernel.org's. A download from the
device would be 156 MB for these few files, and a build after a kernel update must also work without internet.

## What `install` does

1. **Looks at the kernel's own module.** `../rtw88-sdio/.../module.pl` lists the functions that `rtw_usb_read_port_complete()` calls. The file `calls`
   has the lists of the drivers with the fault. A repair has to call something more there.
2. **Says what is missing:** `make`, `patch`, `binutils` and the kernel's headers, which bring the compiler (Raspberry Pi OS's without `binutils`). The line names `linux-headers-rpi-v8` and not the headers of one
   version, so that the next kernel brings its own. The headers themselves are 58 MB on the card.
3. **Checks memory and disk:** 250 MB of memory with the swap, 60 MB on the disk. One job, with the lowest priority, and the first to be ended if the memory runs out.
4. **Checks that the source is this kernel's.** `rtw88_usb` shares structures with the kernel's `rtw88_core`. The kernel has a mark (CRC) for each function that
   another module may call, made from the declarations down to the last member of every structure. `rx.c`, compiled from the source here, must get the same
   marks. One more member in one structure, also in the kernel's headers, and nothing is built.
5. **Builds and checks the module:** the repair is in it, the kernel's version fits, and so does the mark of every function that it takes or gives.
6. **Tries it before it stays.** The module is loaded by hand. Only if every adapter comes back with it, it goes to `/lib/modules/VERSION/updates/segap`, where
   `modprobe` finds it before the kernel's own. Otherwise the kernel's own is loaded again and all is as before. If the device crashes at that
   moment, the next start uses the kernel's own, and doesn't try again until the user asks for it.

An adapter that carries a network isn't touched: then step 6 follows at the next start. SegAP's access point counts as that.

**After a kernel update** the unit builds it again at the first start, before SegAP, so the Wi-Fi comes some minutes later that once. If it can't be built, the
kernel's own driver stays and `status` says why. It isn't tried again at every start; a build that didn't come to its end (the plug was pulled, or systemd
ended it after 20 minutes) is begun once more, not a third time. Two links in `/etc/kernel` take the module away as soon as its
kernel is replaced under the same version.

**If the device doesn't start any more with the adapter plugged in** (never seen): pull the adapter out, start it, `sudo segap-rtw88-usb remove`, plug it in again.
Without the adapter nothing loads the module.

**Not on kernels that take only signed modules** (Secure Boot): the module isn't signed. The command says so and builds nothing.

**Why not DKMS?** It would build it while the old kernel runs, and nothing would be tried before it stays.

**Time and memory:** the compiler needs 134 MB at its peak (gcc 14, measured on a PC; 160 with debug information, which is therefore left out). Two files are compiled, one after
the other: 3 to 4 seconds on the PC, 131 for the whole build with an emulated ARM processor. **On a Zero 2 W `install` took 48 to 62 seconds,** with SegAP running and
at least 93 MB of memory left.

## For SegAP's package

`files/` is the tree as it is installed. Shared with `../rtw88-sdio`: `module.pl` and `rtw88-kernel-hook`. The two commands themselves are apart: that one
downloads, compares type information and works on one built-in chip; and it was tested on its board as it is.

- Depends: nothing more; `perl-base`, `util-linux` and `kmod` are there.
- `postinst` prints `status` where it says `faulty`. `prerm` calls `remove`, at a removal only. `postrm` deletes what is left if that failed.

| Place | What |
|---|---|
| `/lib/modules/VERSION/updates/segap/rtw88_usb.ko` | Our module. The kernel's own file stays as it is |
| `/etc/kernel/postinst.d/segap-rtw88-usb`, `/etc/kernel/postrm.d/segap-rtw88-usb` | Links to `/usr/lib/segap/rtw88-kernel-hook`, from `install` until `remove` |
| `/var/lib/segap-rtw88-usb` | `wanted`, `built` (which kernel files it belongs to), `built-from`, `build.log`, `failed` (what to tell the user), `given-up` (for what it isn't tried again); for a while `building`, `ready-VERSION.ko` and `trying` |
| `/run/segap-rtw88-usb.removed` | Removed while the adapter was in use: our module runs until the restart |

## Tests

```sh
cd openwrt/package/linux
docker run --rm -v "$PWD:/p:ro" debian:trixie sh /p/rtw88-usb/test.sh debian                                  # Debian's kernel
docker run --rm --platform linux/arm64 -v "$PWD:/p:ro" arm64v8/debian:trixie sh /p/rtw88-usb/test.sh rpi      # Raspberry Pi OS's, both
```

`test.sh` goes the whole way with the real headers and modules of the current kernels: install, starts, updates of the kernel and of SegAP, crash, remove. Only the
adapter and the loading are played. `kernel-test.sh` then loads the module into the real kernels in a virtual machine, Raspberry Pi OS's on QEMU's
Raspberry Pi 3, and runs the repaired code there against a played USB bus (`rx-retry-test.c`): errors, damaged frames, unplugging. The kernel's own code
fails there: after four errors no request is left. Its head says how to start it.

## On a real device

Any SegAP with this command; an adapter of this family; `sudo journalctl -kf` in a second window.

1. `segap-rtw88-usb status` says that the driver has the fault. `sudo segap-rtw88-usb install`, do what it says about packages, and once more. Note the time and,
   from `free -m` in the other window, the least free memory. SegAP's page must answer meanwhile.
2. If the adapter was in use: `sudo reboot`. `status` says `runs with SegAP's repaired driver`; `modinfo -F filename rtw88_usb` names the file in `updates`.
3. Two devices on the adapter's network, half an hour of traffic. USB errors are counted by
   `cat /sys/bus/usb/devices/*/urbnum` only as requests; the errors themselves show with `sudo cat /sys/kernel/debug/usb/usbmon/0u | grep ' -71 '` (`modprobe usbmon`).
   More than four of them on the adapter and it still hears: that is the proof.
4. Pull the adapter out during traffic and plug it in again, five times. The kernel's log has no `WARNING`, `BUG` or `Oops`, and SegAP brings the network back.
5. `sudo segap-rtw88-usb remove` (after `sudo systemctl stop segap`, or restart): the adapter runs with the kernel's own again.
