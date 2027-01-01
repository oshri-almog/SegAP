#include "usb_desc.h"
#include <string.h>

#define NCM 0x0D
#define ECM 0x06

static uint16_t r16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }

static void find(const uint8_t *c, size_t len, uint8_t subclass, usb_board_itf_t *o) {
    memset(o, 0, sizeof *o);
    if (len >= 6) o->config = c[5];
    o->ecm = subclass == ECM;
    int ctrl = 0;                   // 1: in the network's control interface, 2: in the console's
    bool net_data = false, con_data = false, have_net = false, have_con = false;
    for (size_t i = 0; i + 2 <= len && c[i] >= 2 && i + c[i] <= len; i += c[i]) {
        const uint8_t *d = c + i;
        if (d[1] == 4 && d[0] >= 9) {                       // interface
            ctrl = 0; net_data = con_data = false;
            if (d[5] == 2 && d[6] == subclass && !have_net) { ctrl = 1; have_net = true; o->net_ctrl = d[2]; }
            else if (d[5] == 2 && d[6] == 2 && !have_con) { ctrl = 2; have_con = true; o->con_ctrl = d[2]; }
            else if (d[5] == 0x0A) {
                if (have_net && d[4] >= 2 && !o->net && d[2] > o->net_ctrl) { net_data = true; o->net_data = d[2]; o->net_alt = d[3]; }
                else if (have_con && d[4] >= 2 && !o->console && d[2] > o->con_ctrl) { con_data = true; o->con_data = d[2]; }
            }
        } else if (d[1] == 0x24 && ctrl == 1 && d[0] >= 13 && d[2] == 0x0F) {
            o->mac_string = d[3];
        } else if (d[1] == 5 && d[0] >= 7) {                // endpoint
            uint16_t mps = (uint16_t)(r16(d + 4) & 0x7FF);
            bool in = d[2] & 0x80, bulk = (d[3] & 3) == 2;
            if (!mps) continue;
            if (ctrl == 1 && in && !bulk) { o->net_notif = d[2]; o->net_notif_mps = mps; }
            if (net_data && bulk) { if (in) { o->net_in = d[2]; o->net_in_mps = mps; } else { o->net_out = d[2]; o->net_out_mps = mps; } o->net = o->net_in && o->net_out; }
            if (con_data && bulk) { if (in) { o->con_in = d[2]; o->con_in_mps = mps; } else { o->con_out = d[2]; o->con_out_mps = mps; } o->console = o->con_in && o->con_out; }
        }
    }
}

bool usb_board_find(const uint8_t *c, size_t len, usb_board_itf_t *o) {
    find(c, len, NCM, o);
    if (!o->net) {
        usb_board_itf_t e;
        find(c, len, ECM, &e);
        if (e.net) *o = e;
        else o->ecm = false;
    }
    return o->net || o->console;
}

// cdc: the chip has a CDC configuration, and not as its first. The numbers: Linux's cdc_ether.c, cdc_ncm.c, ax88179_178a.c, asix_devices.c
// (facts only). bcd: the first version of the device that has it.
static const struct { uint16_t vid, pid, bcd; bool cdc; char model[12]; } chips[] = {
    { 0x0BDA, 0x8152, 0, true, "RTL8152" }, { 0x0BDA, 0x8153, 0, true, "RTL8153" }, { 0x0BDA, 0x8156, 0, true, "RTL8156" },
    { 0x0B95, 0x1790, 0x0300, true, "AX88772D" }, { 0x0B95, 0x1790, 0x0200, true, "AX88179A" }, { 0x0B95, 0x1790, 0, false, "AX88179" },
    { 0x0B95, 0x178A, 0, false, "AX88178A" }, { 0x0B95, 0x772A, 0, false, "AX88772A" }, { 0x0B95, 0x772B, 0, false, "AX88772B" },
    { 0x0B95, 0x7720, 0, false, "AX88772" }, { 0x0B95, 0x7E2B, 0, false, "AX88772B" },
    { 0x2EAB, 0x8153, 0, true, "RTL8153" }, { 0x17EF, 0x7205, 0, true, "RTL8153" }, { 0x2357, 0x0601, 0, true, "RTL8153" },
    { 0x0FE6, 0x9700, 0, false, "DM9601" }, { 0x0424, 0xEC00, 0, false, "LAN9512" }, { 0x0424, 0x7800, 0, false, "LAN7800" },
};

static int chip(uint16_t vid, uint16_t pid, uint16_t bcd) {
    for (size_t i = 0; i < sizeof chips / sizeof chips[0]; i++) if (chips[i].vid == vid && chips[i].pid == pid && bcd >= chips[i].bcd) return (int)i;
    return -1;
}

uint8_t usb_config_first(uint16_t vid, uint16_t pid, uint16_t bcd) {
    int i = chip(vid, pid, bcd);
    return i >= 0 && chips[i].cdc ? 2 : 1;
}

const char *usb_adapter_model(uint16_t vid, uint16_t pid, uint16_t bcd) {
    int i = chip(vid, pid, bcd);
    return i >= 0 ? chips[i].model : NULL;
}
