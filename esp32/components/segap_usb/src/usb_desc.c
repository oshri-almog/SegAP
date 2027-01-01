#include "usb_desc.h"
#include <string.h>

static uint16_t r16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }

bool usb_board_find(const uint8_t *c, size_t len, usb_board_itf_t *o) {
    memset(o, 0, sizeof *o);
    int ctrl = 0;                   // 1: in the network's control interface, 2: in the console's
    bool net_data = false, con_data = false, have_net = false, have_con = false;
    for (size_t i = 0; i + 2 <= len && c[i] >= 2 && i + c[i] <= len; i += c[i]) {
        const uint8_t *d = c + i;
        if (d[1] == 4 && d[0] >= 9) {                       // interface
            ctrl = 0; net_data = con_data = false;
            if (d[5] == 2 && d[6] == 0x0D && !have_net) { ctrl = 1; have_net = true; o->net_ctrl = d[2]; }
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
            if (ctrl == 1 && in && !bulk) { o->net_notif = d[2]; o->net_notif_mps = mps; }
            if (net_data && bulk) { if (in) { o->net_in = d[2]; o->net_in_mps = mps; } else { o->net_out = d[2]; o->net_out_mps = mps; } o->net = o->net_in && o->net_out; }
            if (con_data && bulk) { if (in) { o->con_in = d[2]; o->con_in_mps = mps; } else { o->con_out = d[2]; o->con_out_mps = mps; } o->console = o->con_in && o->con_out; }
        }
    }
    return o->net || o->console;
}
