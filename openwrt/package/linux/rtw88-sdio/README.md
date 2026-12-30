# Repaired driver for the built-in Wi-Fi RTL8723DS (rtw88, SDIO)

Armbian's kernels carry a change ("wifi: rtw88: sdio: Fix RCU stalls / interrupt storm by clearing RX_REQUEST interrupt") that makes the
RTL8723DS go deaf as an access point: it still sends beacons, but after 6 to 45 seconds it hears nobody. `segap-rtw88-sdio` tells whether a
board has that driver, builds a repaired module on the board from kernel.org's own source, and takes it away again. For USB adapters see
`../rtw88-usb`, which shares `module.pl` and the kernel hook.

```
segap-rtw88-sdio status [--short]                             is this board's driver good?
sudo segap-rtw88-sdio install [--yes] [--from linux-6.18.71.tar.xz]
sudo segap-rtw88-sdio remove
```

`status --short` answers with one word, for SegAP's page. Exit code 0 for the first three:

| Word | Meaning |
|---|---|
| `not-affected` | no RTL8723DS or RTL8723CS on this board, or another driver runs it |
| `good` | the kernel's own driver doesn't have the fault |
| `repaired` | our module runs |
| `faulty` | the kernel's own driver runs and has the fault: offer `install`, or a USB adapter |
| `restart-needed` | our module is there, or will be built, but the board has to be restarted |
| `unknown` | it can't tell: another processor than 64-bit ARM, or code it doesn't recognise |

## For SegAP's package

`files/` is the tree as it is installed. `usr/sbin/segap-rtw88-sdio` and `usr/lib/segap/rtw88-kernel-hook` have mode 0755, everything else 0644.

- Depends: `kmod`; `perl-base`, `util-linux` and `coreutils` are on every Debian. Not a dependency: `gcc make binutils pahole xz-utils curl` and the
  kernel's headers (about 316 MB together). `install` names those that are missing, with the `apt install` line.
- `postinst`: `systemctl daemon-reload`, and where `status --short` says `faulty`, the text of `status`, which has the command. Nothing else: the module
  is only built when the user asks for it, and `install` enables the unit.
- `prerm` (removal only): `segap-rtw88-sdio remove`. Not at an upgrade.
- `postrm`: deletes the two links below, `/run/segap-rtw88-sdio.lock`, and at a purge `/var/lib/segap-rtw88-sdio`, in case `remove` couldn't.
- SegAP must stop its access point on the built-in radio before `install` and `remove`. If the radio is in use they change the files, and the
  driver changes at the next restart.

| Place | What |
|---|---|
| `/lib/modules/VERSION/updates/segap/rtw88_sdio.ko` | Our module. `modprobe` prefers `updates`; the kernel's own file stays as it is |
| `/etc/kernel/postinst.d/segap-rtw88-sdio`, `/etc/kernel/postrm.d/segap-rtw88-sdio` | Links to `/usr/lib/segap/rtw88-kernel-hook`, from `install` until `remove`. Not files of the package: those would be conffiles, and one that somebody changed would make SegAP's upgrade take the package for damaged |
| `/var/lib/segap-rtw88-sdio` | `source-6.18.71` (12 files, 200 KB), `last.source` and `built-from` (what the module was built from), `wanted`, `built` (which kernel files it belongs to), `build.log`, `failed` (what to tell the user) |
| `/run/segap-rtw88-sdio.removed` | Removed while the radio was in use: our module runs until the restart. `status` says `restart-needed`, `install` waits for it |

## What it does

**Is the driver faulty?** `module.pl` reads the machine code of the kernel's own `rtw88_sdio`. The good interrupt function takes "frames are waiting"
(bit 0) out of the status before it writes it back. The faulty one confirms it, and with it the frames that came in meanwhile. No name and no
version is asked: a kernel without the change counts as good, whoever made it, and so does a newer one that treats this family of chips apart,
as kernel.org's does since a468dc94161a. The code on the test board (Armbian 27.2.0-trunk.2) is a third variant, a later one than the known patch
file: it treats the chips apart but still confirms the bit for this family.

**The source** is `linux-6.18.71.tar.xz` from cdn.kernel.org. `install` says so and asks before it downloads; without a terminal it needs `--yes`. It stops as soon
as it has its 12 files and compares each with the SHA-256 in `6.18.source`. Nothing is patched in `sdio.c`: kernel.org's code is the repair. One
line is added to `main.h` if this kernel has it: Armbian's "Implement CFO tracking" (Fiona Klute) puts `atc_enable` into a structure.

**The headers must be from the kernel's own build.** Armbian builds one version again and again, with the same name and the same folders, and its
package source offers only the last builds. On a fresh image a plain `apt install linux-headers-...` can bring headers from a later build than the
kernel. `install` compares the versions of the two packages. It names the exact headers if they are on offer, otherwise the line that updates kernel and headers together.

**The check before it is installed.** The module shares structures with the kernel and its modules, and these kernels have no version checks for modules: with a
wrong structure it would write to wrong places in memory. `types.pl` compares its type information (BTF) with the running kernel's. `pahole` leaves out
what is exactly as in the kernel, so everything that is left must be in the kernel's own `rtw88_core` or `rtw88_sdio`, the same to the last
offset (216 types on the test board). With two words more in the headers' `sk_buff`, hundreds of structures fail and the module is refused. It must also need exactly the
functions the original needs, and pass `module.pl`. Otherwise it isn't installed, and what was there stays.

**After a kernel update** the unit builds it again at the next start, before SegAP (43 seconds during the start of the H616, 20 later). If the new kernel is good, it leaves it at that. If
it can't be built, the kernel's own driver stays and `status` says why. The two links in `/etc/kernel` remove the module as soon as its kernel is
replaced: Armbian replaces kernels under the same version number.

**After an update of SegAP** the module stays as it is, also when the new SegAP has a newer source for it. `status` says so, and `install` builds it; the old
module stays until the new one has passed the checks. If the kernel is updated too, the start builds from the source that is on the board: it never downloads.

**Why not DKMS?** It builds while the old kernel still runs. Then the new kernel's type information isn't there, and the one check that matters can't be made.

## Limits

- Only for the RTL8723DS and the RTL8723CS (same family; not tested). The newer chips of this driver (RTL8821CS, RTL8822BS, RTL8822CS) need the bit confirmed, in the
  way of a468dc94161a: they never get this module.
- Only for kernels 6.18.x, 64-bit ARM. Another series needs its own `X.Y.source` file and a test on a board.
- Only a kernel with `CONFIG_DEBUG_INFO_BTF_MODULES`; Armbian's has it.
- The clean solution is a correction in Armbian. `status` then says `good` and the unit has nothing to do.

## Left out: sending again when the chip is full

The driver gives up when the chip has no free pages and waits for the next frame to try again. Under overload little gets through (60 Mbit/s of UDP offered: 0.5 to 2.9 arrive).
Kernel.org has 28eaf7971a20 against that, for the RTL8723BS only. A port to this chip exists and brought 30 Mbit/s in that test. It isn't in here:

- It isn't correct as it stands. Kernel.org had to correct the original itself, in 07eb79021ca5 ("Track running state and cancel TX worker on stop", marked as a fix of
  28eaf7971a20), and the port doesn't have that part. If the interface goes down with frames waiting, the sender starts itself again every millisecond, on a chip that is
  switched off, and a stopped queue isn't reset.
- The original restricts all of it to the RTL8723BS. The port limits only the stopping: sending again changes for every chip of the driver.
- After a failure it goes on with the less important queues, which can take the pages that the more important one waits for. The original starts again from the top.
- It has a writable module parameter and counters from testing.
- The gain in ordinary use isn't shown: two clients over 10 minutes got 2.6 and 3.3 Mbit/s with it. With 5 Mbit/s per network both run steadily without it.

A complete port would be some 200 lines of driver of our own, not tested by anybody else on this chip, instead of kernel.org's file.

## Tests

On the MangoPi MQ-Quad (kernel 6.18.71, a USB adapter as client, 3 Mbit/s up and down at once and five pings a second): Armbian's driver went deaf in 3 of 3
starts, after 6 seconds or before the client was in; ours ran 600 seconds without losing one of 2547 pings, and two more starts of 60; after `remove` the original was
back, and deaf in 2 of 2. The type information of our module was byte for
byte the original's.

```sh
docker run --rm -v "$PWD:/p:ro" debian:trixie sh /p/test.sh     # in this folder; machine code, types, checksums, updates and removal with stand-ins
sudo sh deaf-test.sh wlan0 wlan1 60 3                            # on a board: wlan0 the built-in radio, wlan1 a USB adapter as client
```
