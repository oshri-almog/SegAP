#include "port_rules.h"
#include <string.h>

// ---------------------------------------------------------------- the port's job

port_out_t port_decide(const port_in_t *in) {
#define STAYS(job_, why_) return (port_out_t){ job_, why_, why_ }
    if (in->want == PORT_CONSOLE) return (port_out_t){ PORT_CONSOLE, NULL, NULL };
    if (!in->connector) STAYS(PORT_ERROR, "This device's main USB port can only be the console");
    if (in->want == PORT_NETWORK && !in->built)
        STAYS(PORT_ERROR, "This firmware was built without the network adapter for the main USB port (CONFIG_SEGAP_USBPORT_NETWORK)");
    if (!in->allowed && in->safe_mode) STAYS(PORT_CONSOLE, "Safe mode: the main USB port stays the console");
    if (!in->allowed)
        STAYS(PORT_ERROR, "The device crashed three times with this use of the main USB port, so the port stays the console. "
                          "A new firmware tries it again, or the command \"safe off\" on the console");
    // Nothing failed: the configuration counts again with the next start
    if (in->flashing) return (port_out_t){ PORT_CONSOLE, "Ready for flashing: the port is the console until the next restart", NULL };
    if (in->want == PORT_BOARDS) {
        if (!in->computer) return (port_out_t){ PORT_BOARDS, NULL, NULL };
        return (port_out_t){ PORT_HELD, "A computer is plugged into the main USB port, so it stays the console: unplug it, then restart the device",
                             "A computer is plugged into the main USB port: unplug it, then switch again" };
    }
    if (in->free < PORT_MIN_FREE)
        STAYS(PORT_ERROR, "Not enough free memory for the network adapter on the main USB port: switch off something else, then restart the device");
    return (port_out_t){ PORT_NETWORK, NULL, NULL };
#undef STAYS
}

#define NOTE_MAGIC 0x53475055u
#define NOTE_MARK  0x666c6173u
static uint32_t note_sum(const port_note_t *n) { return (n->magic ^ (n->mark << 1)) * 2654435761u + 7; }

void port_note_set(port_note_t *n) {
    n->magic = NOTE_MAGIC;
    n->mark = NOTE_MARK;
    n->sum = note_sum(n);
}

bool port_note_take(port_note_t *n) {
    bool yes = n->magic == NOTE_MAGIC && n->mark == NOTE_MARK && n->sum == note_sum(n);
    memset(n, 0, sizeof *n);
    return yes;
}

// ---------------------------------------------------------------- lines, stall

bool port_lines(port_lines_t *l, bool dtr, bool rts, uint32_t now) {
    bool touch = l->dtr && !dtr && l->baud == 1200;
    uint8_t state = (uint8_t)(dtr << 1 | rts);
    l->dtr = dtr;
    if (touch) return true;
    if (state == l->last) return false;         // pyserial on Windows sends RTS again with every change of DTR
    l->last = state;
    if (now - l->at > 1000) l->step = 0;
    switch (state) {
    case 1: l->step = 1; l->at = now; break;    // held in reset
    case 3: if (l->step != 1) l->step = 0; break;       // on the way, when the tool can't move both at once
    case 2: l->step = l->step == 1 ? 2 : 0; break;      // runs again, into the loader
    default: if (l->step == 2) { l->step = 0; return true; } l->step = 0; break;
    }
    return false;
}

bool port_stall(port_stall_t *s, bool waiting, bool moved, uint32_t now) {
    if (!s->limit) s->limit = PORT_STALL_MS;
    if (!waiting || moved) {
        s->moved = now;
        if (s->limit > PORT_STALL_MS && now - s->last > 120000) s->limit = PORT_STALL_MS;
        return false;
    }
    if (now - s->moved <= s->limit) return false;
    s->last = s->moved = now;
    s->limit = s->limit * 4 > 60000 ? 60000 : s->limit * 4;
    return true;
}

// ---------------------------------------------------------------- ring

static void copy_in(port_ring_t *r, const uint8_t *p, size_t n) {
    size_t at = r->head % r->size, first = r->size - at < n ? r->size - at : n;
    memcpy(r->buf + at, p, first);
    memcpy(r->buf, p + first, n - first);
    r->head += n;
}

size_t port_ring_put(port_ring_t *r, const uint8_t *p, size_t n) {
    size_t room = r->size - port_ring_count(r);
    if (n > room) n = room;
    if (n) copy_in(r, p, n);
    return n;
}

void port_ring_push(port_ring_t *r, const uint8_t *p, size_t n) {
    if (!r->size) return;
    if (n > r->size) { p += n - r->size; n = r->size; }
    size_t room = r->size - port_ring_count(r);
    if (n > room) r->tail += n - room;
    if (n) copy_in(r, p, n);
}

size_t port_ring_get(port_ring_t *r, uint8_t *p, size_t n) {
    if (n > port_ring_count(r)) n = port_ring_count(r);
    if (!n) return 0;
    size_t at = r->tail % r->size, first = r->size - at < n ? r->size - at : n;
    memcpy(p, r->buf + at, first);
    memcpy(p + first, r->buf, n - first);
    r->tail += n;
    return n;
}
