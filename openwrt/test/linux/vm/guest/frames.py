#!/usr/bin/python3 -I
"""What a device's own kernel does, without its wpa_supplicant.

  frames.py goodbye <monitor interface of its radio> <its MAC> <the access point's MAC> <reason>
      sends its goodbye over the air. (wpa_supplicant's always has the reason 3.)
  frames.py begin <interface> <the access point's MAC> <network name> <MHz>
      joins the access point, which it must have seen in a scan, and then nobody answers in the password exchange.
"""
import socket, struct, sys, time

CCMP_PSK = bytes([48, 20, 1, 0, 0, 15, 172, 4, 1, 0, 0, 15, 172, 4, 1, 0, 0, 15, 172, 2, 0, 0])


def raw(mac):
    return bytes.fromhex(mac.replace(":", ""))


def goodbye(monitor, own, ap, reason):
    s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW)
    s.bind((monitor, 0))
    s.send(struct.pack("<BBHI", 0, 0, 8, 0) + struct.pack("<BBH", 0xC0, 0, 0) + raw(ap) + raw(own) + raw(ap) + b"\0\0" + struct.pack("<H", int(reason)))


def begin(interface, ap, name, mhz):
    s = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 16)
    s.bind((0, 0))

    def attr(kind, data):
        return struct.pack("HH", 4 + len(data), kind) + data + b"\0" * (-len(data) % 4)

    def ask(family, command, attrs):
        body = struct.pack("BBH", command, 0, 0) + attrs
        s.send(struct.pack("IHHII", 16 + len(body), family, 5, 1, 0) + body)  # REQUEST | ACK
        found = None
        while True:
            data = s.recv(65536)
            while data:
                n, kind = struct.unpack_from("IH", data)
                if kind == 2:
                    code = struct.unpack_from("i", data, 16)[0]
                    if code:
                        raise OSError(-code, "nl80211's command %d: error %d" % (command, -code))
                    return found
                at = 20
                while at < n:
                    size, what = struct.unpack_from("HH", data, at)
                    if what == 1:
                        found = struct.unpack_from("H", data, at + 4)[0]
                    at += (size + 3) & ~3
                data = data[(n + 3) & ~3:]
    family = ask(16, 3, attr(2, b"nl80211\0"))  # CTRL_CMD_GETFAMILY by name
    to = attr(3, struct.pack("I", socket.if_nametoindex(interface))) + attr(6, raw(ap)) + attr(38, struct.pack("I", int(mhz))) + attr(52, name.encode())
    ask(family, 37, to + attr(53, struct.pack("I", 0)))  # AUTHENTICATE, open
    time.sleep(0.3)
    ask(family, 38, to + attr(42, CCMP_PSK) + attr(70, b""))  # ASSOCIATE


{"goodbye": goodbye, "begin": begin}[sys.argv[1]](*sys.argv[2:])
