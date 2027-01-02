#!/usr/bin/python3 -I
"""Sends what a device's own kernel would send, through a monitor interface of its radio.

  frames.py <interface> <the device's MAC> <the access point's MAC> goodbye <reason>
  frames.py <interface> <the device's MAC> <the access point's MAC> begin <network name>     joins, and is silent in the password exchange
"""
import socket, struct, sys, time

OPEN = struct.pack("<HHH", 0, 1, 0)
RATES = bytes([1, 8, 0x82, 0x84, 0x8B, 0x96, 12, 18, 24, 36, 50, 4, 48, 72, 96, 108])
CCMP_PSK = bytes([48, 20, 1, 0, 0, 15, 172, 4, 1, 0, 0, 15, 172, 4, 1, 0, 0, 15, 172, 2, 0, 0])

interface, own, ap, what, word = sys.argv[1:]
own, ap = (bytes.fromhex(m.replace(":", "")) for m in (own, ap))
s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW)
s.bind((interface, 0))


def send(kind, body):
    s.send(struct.pack("<BBHI", 0, 0, 8, 0) + struct.pack("<BBH", kind, 0, 0) + ap + own + ap + b"\0\0" + body)


if what == "goodbye":
    send(0xC0, struct.pack("<H", int(word)))
else:
    send(0xB0, OPEN)
    time.sleep(0.2)
    send(0x00, struct.pack("<HH", 0x0431, 10) + bytes([0, len(word)]) + word.encode() + RATES + CCMP_PSK)
