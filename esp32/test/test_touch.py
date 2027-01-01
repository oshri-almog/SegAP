# test/run.sh touch: touch.py with played serial ports
import importlib.util, sys, time, types
from types import SimpleNamespace as P

ports, opened = [], []
serial, tools, lp = types.ModuleType("serial"), types.ModuleType("serial.tools"), types.ModuleType("serial.tools.list_ports")
class Serial:
    def __init__(self, port, baud): self.__dict__["port"] = port; opened.append((port, baud))
    def __setattr__(self, k, v):
        opened.append((k, v))
        if (k, v) == ("dtr", False): ports[:] = [p for p in ports if p.device != self.port.upper()] + [later]
    def close(self): raise OSError("gone")
serial.Serial, serial.tools, tools.list_ports, lp.comports = Serial, tools, lp, lambda: list(ports)
sys.modules.update({"serial": serial, "serial.tools": tools, "serial.tools.list_ports": lp})
time.sleep = lambda s: None
spec = importlib.util.spec_from_file_location("touch", sys.argv[1])
touch = importlib.util.module_from_spec(spec); spec.loader.exec_module(touch)

other = P(device="COM4", vid=0x303A, pid=0x1001, serial_number="02:00:00:00:00:01")
ours = P(device="COM7", vid=0x303A, pid=0x4072, serial_number="02000000ABCD")
later = P(device="COM10", vid=0x303A, pid=0x1001, serial_number="02:00:00:00:AB:CD")
ports[:] = [P(device="COM1", vid=None, pid=None, serial_number=None), other, ours]
assert touch.main("COM4") == "COM4" and touch.main("COM99") == "COM99" and not opened
assert touch.main("com7") == "COM10" and opened == [("com7", 1200), ("dtr", True), ("dtr", False)]
ports[:] = [other, ours]
later = other
try: touch.main("COM7"); assert False
except SystemExit as e: assert "hold BOOT" in str(e)
print("touch: console, network adapter, one that doesn't come back fine")
