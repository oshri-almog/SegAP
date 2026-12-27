# Drivers for USB Wi-Fi adapters

Some devices have no driver for USB Wi-Fi adapters, for example car head units. SegAP brings drivers for some of them, in
[`app/src/main/assets/drivers/`](../../app/src/main/assets/drivers/). They are Linux kernel modules (`.ko` files), licensed
under the **GPL-2.0** (not under this project's own terms), and built separately from the app: the app's build only packs
the files. The app copies the ones for the device's kernel to `/data/adb/multihotspot/drivers`, and the engine
(`mh_engine.sh`, "drivers for USB adapters") loads one when a hotspot starts that needs it.

## Sources

[`pack.sh`](pack.sh) puts the finished drivers into the app and their sources into this folder: for each package the changes
(`0001.patch`), the build script and notes, and `SOURCES.md` with the repository, commit and licence of each module. The
licence text is in [`COPYING`](COPYING). *(Not run yet: no drivers are included.)*

The kernel they are built against:

| Kernel release | Device | Kernel source | Configuration | Compiler |
|---|---|---|---|---|
| 4.14.133 | car head units with a Unisoc UMS512, Android 10 | <https://github.com/Iscle/android_kernel_unisoc_ums512>, commit `9d88b309b1eaf38f7bdf910f094af530d3178fe7` | `car.config`: the kernel's own, from `/proc/config.gz` | clang 9.0.3 (Android, r353983c), GNU binutils |

The build scripts expect a work folder `~/usbwifi`: `src/` with clones of the repositories in `SOURCES.md` (each script names
its folder), `out/` with the kernel built from that source and configuration, `clang/` with the compiler, `tc/` with links to
it, and the packages in `pkg/`. `chk.py` compares a module with the target's kernel; for that it needs the symbol checksums
of that kernel (`car.symvers`, in the form of a `Module.symvers`) and one of the modules that came with the device.

## Which modules may be added

Only modules made for exactly the target's kernel:

- the `vermagic` starts with the kernel release that `uname -r` says on the device;
- the checksum of **every** symbol the module uses (`modprobe --dump-modversions <file>`) is the one the target's kernel
  has. Take the kernel's checksums from the device itself, for example from the modules it came with. A module with other
  checksums is refused by the kernel, and must not be forced (`insmod -f`) or patched to pass: a driver that doesn't fit
  can crash the kernel, and the device restarts.

Kernels that only load modules signed by their maker, such as Samsung's, can't use these drivers.

## The index

`app/src/main/assets/drivers/index` has one line per module, the fields separated by spaces; lines with `#` are comments:

    <kernel release> <module> <file> <sha256> <needs> <usb ids> <chip> [<firmware>]

| Field | |
|---|---|
| kernel release | as `uname -r` says it |
| module | the name inside the file, as `/proc/modules` shows it: SegAP unloads it by this name |
| file | the `.ko` file in the same folder (letters, digits, `.`, `_`, `+` and `-`) |
| sha256 | of the file; checked when it is copied and again right before it is loaded |
| needs | other modules of the index that have to be loaded first, separated by commas, or `-` |
| usb ids | `vid:pid` in lower case, separated by commas; `-` for a module that others need |
| chip | shown to the user, for example `RTL8812BU`; no spaces |
| firmware | only for a module that has the kernel read files for its chip: `<path>=<sha256>`, separated by commas; the path is the one the driver asks for, below the folder `fw` |

### Firmware files

They are installed and checked like the modules, in `fw/` below them. The kernel finds them because the engine puts that folder
into `/sys/module/firmware_class/parameters/path` right before it loads the module, and puts the old value back as soon as the
adapter has its interface or the start fails, whatever the reason; a start that was killed is cleaned up by the next command.
`/vendor/firmware` always comes first, and if the parameter had another folder, its files are still found meanwhile.

So a driver must ask for its firmware when it starts the adapter, not later (`request_firmware_direct` in the probe), and keep
it in memory for everything after that. An adapter that is plugged in again gets its firmware at the next start, which loads
the driver anew.

## Packing

On Linux or WSL, with the packages (`.ko` files, `build.sh`, `0001.patch`, `NOTES.md`, `SHA256SUMS`, and `firmware/` where one is
needed) in one folder and the kernel's symbol checksums beside it:

    native/usbwifi/pack.sh ~/usbwifi/pkg

It writes nothing if a checksum doesn't match, a symbol differs from the kernel's, a needed module is missing, two drivers
claim the same USB id, or private data would get out. The tables at its top say what is packed, which ids a driver doesn't get,
and why. A second argument is another folder to write to, for a trial; the tests check that one with
`SEGAP_DRIVERS=<folder>/app/src/main/assets/drivers`.

The test `UsbDriverEngineTest.theAppsIndex` checks each line against its file (checksum, name, kernel release, needs,
firmware) and that no two
drivers claim the same USB id, and looks drivers up with the engine. It can't check the symbol checksums; `pack.sh` does.
