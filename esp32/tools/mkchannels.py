#!/usr/bin/env python3
"""mkchannels.py [ESP-IDF's folder]: writes components/segap/src/channels_table.h from the radio's own table of countries
(esp_wifi/regulatory/esp_wifi_regulatory.c): which channels a hotspot may open there, without those for radar."""
import os, re, sys

idf = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("IDF_PATH", "C:/esp/v5.5.5/esp-idf")
here = os.path.dirname(os.path.abspath(__file__))
text = open(idf + "/components/esp_wifi/regulatory/esp_wifi_regulatory.c", encoding="utf-8").read()
text = text[:text.index("regdomain_table[]", text.index("regdomain_table[]") + 20)]     # the part for chips with 5 GHz
T = "ESP_WIFI_REGULATORY_TYPE_"
rules = {name: [tuple(map(int, r)) for r in re.findall(r"\{ (\d+), (\d+), \d+, \d+, (\d), \d \}", body)]
         for name, body in re.findall(r"/\* " + T + r"(\w+) \*/(.*?)\n    \}", text, re.S)}
FIVE = [36, 40, 44, 48, 149, 153, 157, 161, 165]

def mask(name):                             # bits 0-8: FIVE, bit 9: 2.4 GHz up to 13
    ok = lambda c: any(a <= c <= z and not dfs for a, z, dfs in rules[name])
    return sum(1 << i for i, c in enumerate(FIVE) if ok(c)) | (ok(12) and ok(13)) << 9

countries = re.findall(r'\{"([A-Z]{2})", ' + T + r"(\w+)\}", text)
assert len(countries) > 150 and mask("DEFAULT") == 0x00F
items = ['{ "%s", 0x%03X }' % (c, mask(t)) for c, t in sorted(countries)]
with open(here + "/../components/segap/src/channels_table.h", "w", encoding="utf-8", newline="\n") as f:
    f.write("// Made by tools/mkchannels.py from ESP-IDF's esp_wifi_regulatory.c (Espressif, Apache-2.0; after wireless-regdb). Don't edit.\n"
            "// Bits 0-8: 36 40 44 48 149 153 157 161 165, bit 9: 2.4 GHz up to channel 13.\n"
            "static const struct { char country[3]; uint16_t channels; } table[] = {\n")
    for i in range(0, len(items), 7):
        f.write("    " + ", ".join(items[i:i + 7]) + ",\n")
    f.write("};\n")
