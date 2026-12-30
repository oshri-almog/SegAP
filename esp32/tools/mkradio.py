#!/usr/bin/env python3
"""mkradio.py <network_adapter.bin> <version> <out.bin>: the image for the partition "radiofw" (segap_radio.c)"""
import hashlib, struct, sys
img = open(sys.argv[1], 'rb').read(); ver = sys.argv[2].encode()
assert img[0] == 0xE9 and len(ver) < 20 and 65536 <= len(img) <= 0x200000 - 4096
chip = struct.unpack('<H', img[12:14])[0]
h = b'SGRADIO1' + struct.pack('<II', len(img), chip) + hashlib.sha256(img).digest() + ver.ljust(20, b'\0')
open(sys.argv[3], 'wb').write(h.ljust(4096, b'\xff') + img)
print('chip', chip, 'size', len(img), 'version', ver.decode())
