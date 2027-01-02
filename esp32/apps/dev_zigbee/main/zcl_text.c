#include "zcl_text.h"
#include <inttypes.h>
#include <stdio.h>
#include <string.h>

static int width(uint8_t t) {       // bytes, -1 = not of a fixed width or unknown
    if (t == 0) return 0;
    if (t >= 0x08 && t <= 0x0F) return t - 0x07;        // data
    if (t == 0x10) return 1;                            // yes/no
    if (t >= 0x18 && t <= 0x1F) return t - 0x17;        // bits
    if (t >= 0x20 && t <= 0x27) return t - 0x1F;        // unsigned
    if (t >= 0x28 && t <= 0x2F) return t - 0x27;        // signed
    switch (t) {
    case 0x30: return 1;                                // enumerations
    case 0x31: case 0x38: case 0xE8: case 0xE9: return 2;
    case 0x39: case 0xE0: case 0xE1: case 0xE2: case 0xEA: return 4;
    case 0x3A: case 0xF0: return 8;
    case 0xF1: return 16;
    default: return -1;
    }
}

static uint64_t little(const uint8_t *p, int n) { uint64_t v = 0; while (n--) v = v << 8 | p[n]; return v; }

static void hex(const uint8_t *p, size_t n, char *out, size_t size) {
    *out = 0;
    for (size_t i = 0; i < n && 2 * i + 3 <= size; i++) sprintf(out + 2 * i, "%02x", p[i]);
}

static int text(uint8_t type, const uint8_t *p, size_t n, char *out, size_t size) {
    size_t head = type >= 0x43 ? 2 : 1;
    if (n < head) return -1;
    size_t len = little(p, head), none = head == 2 ? 0xFFFF : 0xFF;
    if (len == none) { snprintf(out, size, "(no value)"); return head; }
    if (len > n - head) return -1;
    p += head;
    if (type == 0x41 || type == 0x43) { hex(p, len, out, size); return head + len; }
    size_t k = 0;
    out[k++] = '"';
    for (size_t i = 0; i < len && k + 2 < size; i++) out[k++] = p[i] >= 32 && p[i] < 127 ? p[i] : '.';
    out[k++] = '"';
    out[k] = 0;
    return head + len;
}

int zcl_value(uint8_t type, const uint8_t *p, size_t n, char *out, size_t size) {
    *out = 0;
    if (type >= 0x41 && type <= 0x44) return text(type, p, n, out, size);
    int w = width(type);
    if (w < 0 || (size_t)w > n) return -1;
    uint64_t v = w <= 8 ? little(p, w) : 0;
    if (type == 0x10) snprintf(out, size, "%s", v == 0 ? "no" : v == 1 ? "yes" : "(no value)");
    else if (type >= 0x20 && type <= 0x27) snprintf(out, size, "%" PRIu64, v);
    else if (type >= 0x28 && type <= 0x2F) snprintf(out, size, "%" PRId64, (int64_t)(v << (64 - 8 * w)) >> (64 - 8 * w));
    else if (type == 0x39) { float f; memcpy(&f, p, 4); snprintf(out, size, "%g", (double)f); }
    else if (type == 0x3A) { double d; memcpy(&d, p, 8); snprintf(out, size, "%g", d); }
    else if (w > 8) hex(p, w, out, size);
    else if (w) snprintf(out, size, "0x%0*" PRIx64, 2 * w, v);
    return w;
}

bool zcl_attrs(const uint8_t *p, size_t n, bool report, zcl_attr_fn fn, void *arg) {
    while (n >= 3) {
        uint16_t attr = little(p, 2);
        uint8_t status = report ? 0 : p[2];
        size_t head = report ? 2 : 3;
        p += head;
        n -= head;
        if (status) { fn(attr, status, 0, "", arg); continue; }
        if (!n) return false;
        uint8_t type = *p++;
        n--;
        char t[100];
        int w = zcl_value(type, p, n, t, sizeof t);
        if (w < 0) {                // where the next one begins isn't known: the rest as it is
            hex(p, n, t, sizeof t);
            fn(attr, 0, type, t, arg);
            return false;
        }
        fn(attr, 0, type, t, arg);
        p += w;
        n -= w;
    }
    return !n;
}

static const struct { uint16_t id; const char *name; } clusters[] = {
    { 0x0000, "basic" }, { 0x0001, "battery" }, { 0x0003, "identify" }, { 0x0004, "groups" }, { 0x0005, "scenes" }, { 0x0006, "on/off" },
    { 0x0008, "level" }, { 0x000A, "time" }, { 0x000C, "analog input" }, { 0x000F, "binary input" }, { 0x0019, "update" }, { 0x0020, "poll" },
    { 0x0021, "green power" }, { 0x0101, "door lock" }, { 0x0102, "blinds" }, { 0x0201, "thermostat" }, { 0x0300, "colour" }, { 0x0400, "light" },
    { 0x0402, "temperature" }, { 0x0403, "pressure" }, { 0x0405, "humidity" }, { 0x0406, "occupancy" }, { 0x0500, "alarm zone" },
    { 0x0702, "energy" }, { 0x0B04, "electrical" }, { 0x1000, "touchlink" }, { 0xEF00, "Tuya" },
};

const char *zcl_cluster(uint16_t id) {
    for (size_t i = 0; i < sizeof clusters / sizeof *clusters; i++) if (clusters[i].id == id) return clusters[i].name;
    return "";
}

const char *zcl_status(uint8_t s) {
    switch (s) {
    case 0x00: return "done";
    case 0x01: return "failed";
    case 0x7E: return "not authorized";
    case 0x80: return "malformed";
    case 0x81: return "unsupported command";
    case 0x86: return "unsupported attribute";
    case 0x87: return "invalid value";
    case 0xC3: return "unsupported cluster";
    default: return "";
    }
}
