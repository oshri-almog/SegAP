"""Makes and removes simulated radios (mac80211_hwsim) one by one, each with a MAC of our own.

usage: hwsim.py add <mac>     prints the phy's name
       hwsim.py del <mac>     as when an adapter is unplugged
"""
import glob, socket, struct, sys, time

NEW_RADIO, DEL_RADIO = 4, 5                          # the kernel's hwsim_commands
CHANNELS, RADIO_ID, RADIO_NAME, PERM_ADDR = 9, 10, 17, 22  # and hwsim_attrs


def attr(kind, data):
    return struct.pack("HH", 4 + len(data), kind) + data + b"\0" * (-len(data) % 4)


class Genl:
    def __init__(self):
        self.s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 16)
        self.s.bind((0, 0))
        reply = self.ask(16, 3, attr(2, b"MAC80211_HWSIM\0"))  # CTRL_CMD_GETFAMILY by name
        self.family, at = None, 0
        while at < len(reply):
            n, kind = struct.unpack_from("HH", reply, at)
            if kind == 1:
                self.family = struct.unpack_from("H", reply, at + 4)[0]
            at += (n + 3) & ~3

    def ask(self, family, command, attrs):
        """Sends one command; gives the attributes of the answer. An answer above 0 in place of an error is hwsim's id."""
        body = struct.pack("BBH", command, 1, 0) + attrs
        self.s.send(struct.pack("IHHII", 16 + len(body), family, 5, 1, 0) + body)  # REQUEST | ACK
        out = b""
        while True:
            data = self.s.recv(65536)
            while data:
                n, kind = struct.unpack_from("IH", data)
                if kind == 2:  # an error, or the end
                    code = struct.unpack_from("i", data, 16)[0]
                    if code < 0:
                        raise OSError(-code, "hwsim: error %d" % -code)
                    return out
                out += data[20:n]
                data = data[(n + 3) & ~3:]


def phy(mac):
    for f in glob.glob("/sys/devices/virtual/mac80211_hwsim/*/ieee80211/*/macaddress"):
        if open(f).read().strip() == mac:
            return f.split("/")[-2]
    return None


what, mac = sys.argv[1], sys.argv[2].lower()
raw = bytes.fromhex(mac.replace(":", ""))
g = Genl()
if what == "add":
    g.ask(g.family, NEW_RADIO, attr(CHANNELS, struct.pack("I", 1)) + attr(PERM_ADDR, raw))
    for _ in range(50):
        if name := phy(mac):
            print(name)
            sys.exit(0)
        time.sleep(0.02)
    sys.exit("hwsim.py: the radio didn't appear")
elif what == "del":
    f = glob.glob("/sys/devices/virtual/mac80211_hwsim/*/ieee80211/%s" % phy(mac))
    if not f:
        sys.exit("hwsim.py: there is no such radio")
    # The device is called hwsim<id>.
    g.ask(g.family, DEL_RADIO, attr(RADIO_ID, struct.pack("I", int(f[0].split("/")[-3].removeprefix("hwsim")))))
