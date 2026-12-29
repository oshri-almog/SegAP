#include "port_cycle.h"

static uint32_t stamp(uint32_t now) { return now ? now : 1; }

static uint32_t pause_ms(int tries) {
    uint32_t p = PORT_PAUSE_MS;
    while (--tries > 0 && p < PORT_PAUSE_MAX) p *= 2;
    return p < PORT_PAUSE_MAX ? p : PORT_PAUSE_MAX;
}

static port_act_t while_on(port_cycle_t *p, const port_input_t *in, uint32_t now) {
    if (in->good > 0) {
        p->silent = false;
        if (!p->good_since) p->good_since = stamp(now);
        if (now - p->good_since >= PORT_HEALTHY_MS) p->tries = 0;
    } else {
        p->good_since = 0;
    }
    if (in->devices == 0) {             // unplugged: a new one starts afresh
        if (!p->empty_since) p->empty_since = stamp(now);
        if (now - p->empty_since >= PORT_STUCK_MS) { p->tries = 0; p->silent = false; }
    } else {
        p->empty_since = 0;
    }
    bool failed = false;
    if (in->devices > in->ready) {
        if (!p->silent_since) p->silent_since = stamp(now);
        failed = now - p->silent_since >= PORT_ANSWER_MS;
        if (failed) p->silent = true;
        if (in->good > 0) failed = false;       // behind a hub: the cycle would cut off the one that works
    } else {
        p->silent_since = 0;
    }
    // without a device the port must not be touched: the library would wait for a disconnection that never comes
    if ((!in->wanted && !failed) || in->devices == 0) return PORT_NONE;
    p->state = PORT_FREEING;
    p->since = now;
    p->tries++;
    p->silent_since = p->good_since = p->empty_since = 0;
    return PORT_SWITCH_OFF;
}

port_act_t port_cycle_step(port_cycle_t *p, const port_input_t *in, uint32_t now) {
    switch (p->state) {
    case PORT_ON:
        return while_on(p, in, now);
    case PORT_FREEING:
        // all_free comes after the library put its port in order; the number alone is trusted only much later
        if (in->opened == 0 && (in->all_free || (in->devices == 0 && now - p->since >= PORT_ANSWER_MS))) {
            p->state = PORT_PAUSE;
            p->since = now;
            p->stuck = false;
        } else if (now - p->since >= PORT_STUCK_MS) {
            p->stuck = true;
        }
        return PORT_NONE;
    case PORT_PAUSE:
        if (now - p->since < pause_ms(p->tries)) return PORT_NONE;
        p->state = PORT_ON;
        p->since = now;
        return PORT_SWITCH_ON;
    }
    return PORT_NONE;
}

void port_cycle_failed(port_cycle_t *p, uint32_t now) {
    p->state = PORT_FREEING;
    p->since = now;
    p->tries++;
}
