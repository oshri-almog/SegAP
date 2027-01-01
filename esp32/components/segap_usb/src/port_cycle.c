#include "port_cycle.h"
#include <string.h>

static uint32_t stamp(uint32_t now) { return now ? now : 1; }

static const uint16_t pause_s[] = { 2, 5, 15, 30, 60, 120, 300, 600 };
#define PAUSES ((int)(sizeof pause_s / sizeof pause_s[0]))

static replug_t *place(replugs_t *r, uint32_t key, uint32_t now) {
    replug_t *old = &r->p[0];
    for (int i = 0; i < REPLUG_PLACES; i++) {
        replug_t *p = &r->p[i];
        if (p->key == key) { p->used_ms = now; return p; }
        if (!old->key) continue;
        if (!p->key || now - p->used_ms > now - old->used_ms) old = p;
    }
    memset(old, 0, sizeof *old);
    old->key = key;
    old->used_ms = now;
    return old;
}

bool replug_due(replugs_t *r, uint32_t key, uint32_t now) {
    replug_t *p = place(r, key, now);
    p->good_ms = 0;
    if (p->tries && (int32_t)(now - p->next_ms) < 0) return false;
    p->next_ms = now + 1000u * pause_s[p->tries < PAUSES ? p->tries : PAUSES - 1];
    p->tries++;
    return true;
}

void replug_good(replugs_t *r, uint32_t key, uint32_t now) {
    for (int i = 0; i < REPLUG_PLACES; i++) {       // only places that had trouble are kept
        replug_t *p = &r->p[i];
        if (p->key != key) continue;
        if (!p->good_ms) p->good_ms = stamp(now);
        if (now - p->good_ms >= REPLUG_GOOD_MS) memset(p, 0, sizeof *p);
    }
}

int replug_tries(const replugs_t *r, uint32_t key) {
    for (int i = 0; i < REPLUG_PLACES; i++) if (r->p[i].key == key) return r->p[i].tries;
    return 0;
}

uint32_t root_cycle_wait(const root_cycle_t *c, uint32_t now) {
    static const uint16_t hub_s[] = { 0, 5, 15, 60, 300, 600 };
    const uint32_t pause = c->dead ? 1000u * hub_s[c->tries < 5 ? c->tries : 5] : ROOT_PAUSE_MS, gone = now - c->cycled_ms;
    return !c->cycled || gone >= pause ? 0 : pause - gone;
}

bool root_cycle_step(root_cycle_t *c, const root_input_t *in, uint32_t now) {
    // A hub that lost everything at once
    if (in->behind > c->behind || (in->behind == c->behind && in->behind)) {
        if (in->behind > c->behind || now - c->fall_ms > HUB_FALL_MS) { c->before = in->behind; c->fall_ms = 0; }
        c->empty_ms = 0;
        c->lost = false;
    } else if (in->behind < c->behind) {
        if (!c->fall_ms) c->fall_ms = stamp(now);
        if (!in->behind && now - c->fall_ms <= HUB_FALL_MS) c->empty_ms = stamp(now);
    }
    c->behind = in->behind;
    if (!in->hub) { c->lost = false; c->empty_ms = c->fall_ms = 0; c->before = 0; }     // pulled out itself, or off
    if (c->empty_ms && now - c->empty_ms >= (c->before > 1 ? HUB_GONE_MS : HUB_GONE1_MS)) { c->lost = true; c->empty_ms = 0; }

    c->dead = in->hub_lost && !in->good;
    if (!in->good) c->good_ms = 0;
    else if (!c->good_ms) c->good_ms = stamp(now);
    else if (now - c->good_ms >= REPLUG_GOOD_MS) c->tries = 0;

    // A port that carries an uplink in use carries a device that works, so it is never cycled for the sake of another device
    bool want = in->hub_lost || c->lost || (in->stubborn && !in->good);
    if (!want || root_cycle_wait(c, now)) return false;
    c->cycled = true;
    c->cycled_ms = now;
    c->lost = false;
    if (c->dead) c->tries++;
    return true;
}
