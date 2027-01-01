# segap_usbport: the main USB-C port

Contract: `segap/usbport.h`. The port has one job per start, by `esp32.usbPort.use`; for another one the config store restarts the device.

| `use` | The port is | |
|---|---|---|
| `console` | console and flashing (303A:1001) | the default |
| `boards` | a USB host for a HaLow board, with an adapter that supplies 5 V | `segap_usb` runs the board |
| `network` | a network adapter (CDC-NCM) and a serial port for a computer, phone or router (303A:4072) | LAN when `usbport` is in a network's `on`, WAN when it is in `esp32.uplinks` |

| File | |
|---|---|
| `src/usbport.c` | the start: 4 s console, decision, the step RESTART |
| `src/port_rules.[ch]` | what it decides, the serial port's lines, a stuck computer, the console's ring; plain C |
| `src/usbnet.c` | task `sg_port`: TinyUSB, frames, the console's text |
| `src/port_desc.[ch]` | descriptors |
| `tinyusb/` | our copy, `README.segap.md` |
| `touch.py` | asks a device in `network` for the console and prints its new port |

## Never locked out
- Every start begins with the console for 4 s. **Plug a computer in and press RST:** a port set to `boards` then stays the console
  (state HELD). In `network` the serial port beside the adapter is the console.
- **BOOT held, RST pressed:** the chip's own loader, in every mode.
- Flashing in `network`: esptool's reset, or opening the serial port at 1200 baud, restarts the device with the console on the port for
  one start. The COM port gets another number, so start the tool once more on the new one; `touch.py` does it for scripts.
- Three crashes with it leave the port's job off, and safe mode leaves it off unless the server was last reached over it.
- The port goes back to the console in every restart, and the computer sees it unplugged for 0.1 s.

## As a network adapter
- About 5 Mbit/s. The adapter's address on the computer's side is a universal one, so that Android calls it an Ethernet adapter.
- It reports 12 Mbit/s: Windows then prefers its own Wi-Fi or Ethernet. With `offerGateway` false a computer gets no gateway at all.
- When the addresses change, the adapter reports "cable out" for 2 s, and the computer asks again.
- Memory: about 2 KB internal always, 6 KB more in `network`; 24 KB of buffers and up to 36 KB of waiting frames in PSRAM. It doesn't start
  below 40 KB of free internal memory.
- `CONFIG_SEGAP_USBPORT_NETWORK` off leaves the adapter out, for a project with a TinyUSB of its own (Arduino).

## Untested
Nothing here has run on a board yet: the PC tests play the controller. Open: the device role on GPIO24/25 beside the busy host; a second
host controller on these pins; whether a USB-C phone or laptop connects to a device that already has power (a USB-A cable works in any
case); hosts other than Windows 11 and Android; whether each asks for a new address after "cable out" (else: pull the cable once).
5 V: both USB-C ports and the header share one rail. Measure before two supplies are on it.
