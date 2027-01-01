#!/usr/bin/env python3
"""touch.py <port>: prints the port to flash over. A device whose main USB port is a network adapter (303A:4072) is asked to restart as
the console (opening its serial port at 1200 baud and closing it), and its new port is waited for. Any other port is printed as it is."""
import sys, time
import serial
from serial.tools import list_ports

ADAPTER, CONSOLE = (0x303A, 0x4072), (0x303A, 0x1001)

def digits(p): return "".join(c for c in (p.serial_number or "").upper() if c in "0123456789ABCDEF")
def find(test): return next((p for p in list_ports.comports() if test(p)), None)

def main(port):
    p = find(lambda p: p.device.upper() == port.upper())
    if not p or (p.vid, p.pid) != ADAPTER: return port
    mac = digits(p)
    print(f"{port} is {mac}'s network adapter: asking for the console", file=sys.stderr)
    s = serial.Serial(port, 1200)
    s.dtr = True
    time.sleep(0.1)
    s.dtr = False
    time.sleep(0.1)
    try: s.close()
    except OSError: pass                # it may be gone already
    for _ in range(60):                 # the device saves its log first
        time.sleep(0.5)
        new = find(lambda p: (p.vid, p.pid) == CONSOLE and digits(p) == mac)
        if new:
            time.sleep(1)               # Windows names the port before it can be opened
            return new.device
    sys.exit(f"{mac} didn't come back as a console: hold BOOT, press RST, and flash its new port")

if __name__ == "__main__":
    if len(sys.argv) != 2: sys.exit(__doc__)
    print(main(sys.argv[1]))
