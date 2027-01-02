#!/usr/bin/env python3
"""mkradio.py <network_adapter.bin> <version> <build> <out.bin>: a file for the radio (radio/radio_image.h), as the partition "radiofw", a release
and the setup page take it. network_adapter.bin is ESP-Hosted's "slave" project built for the chip of the board's radio (radio/build.ps1): it is sent to
no other chip. version: ESP-Hosted's own, "2.13.1"; build: LANE_RADIO_BUILD of radio/lane_wire.h."""
import hashlib, re, struct, sys
if len(sys.argv) != 5: sys.exit(__doc__)
img = open(sys.argv[1], 'rb').read(); ver = sys.argv[2]; build = int(sys.argv[3]) if sys.argv[3].isdigit() else 0
if len(img) < 65536 or len(img) > 0x200000 - 4096 or img[0] != 0xE9: sys.exit(f'{sys.argv[1]} is no firmware of a fitting size')
if not re.fullmatch(r'\d+\.\d+\.\d+', ver) or len(ver) > 19: sys.exit(f'{ver}: the version is ESP-Hosted\'s and nothing else, like 2.13.1')
if not 1 <= build <= 65535: sys.exit(f'{sys.argv[3]}: the build number is 1 to 65535')
own = img[48:80].split(b'\0')[0].decode('latin-1')      # esp_app_desc_t
if img[32:36] != b'\x32\x54\xcd\xab' or own != ver: sys.exit(f'{sys.argv[1]} is version {own!r}, not {ver}')
chip = struct.unpack('<H', img[12:14])[0]
names = {0: 'ESP32', 13: 'ESP32-C6', 20: 'ESP32-C61', 23: 'ESP32-C5'}      # radio_chip.c: those that can be a radio
if chip not in names: sys.exit(f'chip {chip} of {sys.argv[1]} is no radio SegAP can use: build it for an ESP32-C6, C5 or C61')
h = b'SGRADIO1' + struct.pack('<II', len(img), chip) + hashlib.sha256(img).digest() + ver.encode().ljust(20, b'\0') + struct.pack('<I', build)
open(sys.argv[4], 'wb').write(h.ljust(4096, b'\xff') + img)
print('chip', names[chip], 'size', len(img), 'version', ver, 'build', build)
