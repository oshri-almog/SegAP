# Drivers for USB Wi-Fi adapters

Some devices have no driver for USB Wi-Fi adapters, for example car head units. SegAP brings drivers for some of them, in
[`app/src/main/assets/drivers/`](../../app/src/main/assets/drivers/). They are Linux kernel modules (`.ko` files), licensed
under the **GPL-2.0** (not under this project's own terms), and built separately from the app: the app's build only packs
the files. The app copies the ones for the device's kernel to `/data/adb/multihotspot/drivers`, and the engine
(`mh_engine.sh`, "drivers for USB adapters") loads one when a hotspot starts that needs it.

## Sources

Every module in the assets folder has a row here, with what is needed to build the same file again.

| Module | Chip | Source (repository, commit) | Changes and build options | Kernel release |
|---|---|---|---|---|
| *(filled in by the build step)* | | | | |

Kernel source and configuration they are built against:

| Kernel release | Device | Kernel source (repository, commit) | Configuration and `Module.symvers` from | Compiler |
|---|---|---|---|---|
| *(filled in by the build step)* | | | | |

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

    <kernel release> <module> <file> <sha256> <needs> <usb ids> <chip>

| Field | |
|---|---|
| kernel release | as `uname -r` says it |
| module | the name inside the file, as `/proc/modules` shows it: SegAP unloads it by this name |
| file | the `.ko` file in the same folder (letters, digits, `.`, `_`, `+` and `-`) |
| sha256 | of the file; checked when it is copied and again right before it is loaded |
| needs | other modules of the index that have to be loaded first, separated by commas, or `-` |
| usb ids | `vid:pid` in lower case, separated by commas; `-` for a module that others need |
| chip | shown to the user, for example `RTL8812BU`; no spaces |

The test `UsbDriverEngineTest.theAppsIndex` checks each line against its file (checksum, name, kernel release, needs). It
can't check the symbol checksums.
