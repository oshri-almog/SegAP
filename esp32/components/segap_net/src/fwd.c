// See fwd.h. The table of chapter 3.3 of the design, as code.
#include "fwd.h"
#include <stddef.h>

typedef const fwd_route_t route_t;

static bool covers(route_t *r, uint32_t a) { return !((a ^ r->ip) & r->mask); }

// The narrowest subnet of ours that holds the address; ifx 255 = on any interface
static route_t *ours(const fwd_table_t *t, uint8_t ifx, uint32_t a) {
    route_t *best = NULL;
    for (int i = 0; i < t->n_route; i++) {
        route_t *r = &t->route[i];
        if (r->kind != FWD_IS_UPLINK && (ifx == 255 || r->ifx == ifx) && covers(r, a) && (!best || r->mask > best->mask)) best = r;
    }
    return best;
}

static route_t *uplinks_net(const fwd_table_t *t, uint8_t ifx, uint32_t a) {
    for (int i = 0; i < t->n_route; i++) if (t->route[i].kind == FWD_IS_UPLINK && (ifx == 255 || t->route[i].ifx == ifx) && covers(&t->route[i], a)) return &t->route[i];
    return NULL;
}

static int up_of(const fwd_table_t *t, uint8_t ifx) { for (int i = 0; i < t->n_up; i++) if (t->up[i].ifx == ifx) return i; return -1; }

static fwd_result_t to_internet(const fwd_table_t *t, const fwd_zone_t *z, uint32_t dst) {
    if (!z->internet) return (fwd_result_t){ .what = FWD_DROP };
    bool pinned = z->uplink >= 0 && z->uplink < t->n_up;
    int u = t->current;
    if (pinned && (z->strict || t->up[z->uplink].internet)) u = z->uplink;
    else if (z->strict && z->uplink != -1) u = -1;
    if (!z->strict) {           // an address in an uplink's own subnet is reached there only
        route_t *n = u >= 0 ? uplinks_net(t, t->up[u].ifx, dst) : NULL;
        if (!n) n = uplinks_net(t, 255, dst);
        if (n && up_of(t, n->ifx) >= 0) return (fwd_result_t){ .what = FWD_TRANSLATE, .out_ifx = n->ifx };
    }
    if (u < 0 || u >= t->n_up) return (fwd_result_t){ .what = FWD_DROP, .unreachable = true };
    return (fwd_result_t){ .what = FWD_TRANSLATE, .out_ifx = t->up[u].ifx, .may_stay = !z->strict };
}

// "Internet" includes the networks behind a board that is the router. The board itself is there too, and for it we are a device of its own
// network, which it lets into its page: only for who may reach the board.
static bool closed_board(const fwd_table_t *t, const fwd_zone_t *z, uint8_t ifx, uint32_t dst) {
    for (int i = 0; i < t->n_own; i++) if (t->own[i].ip == dst && t->own[i].ifx == ifx) return t->own[i].zone >= FWD_NETS || !(z->reach >> t->own[i].zone & 1);
    return false;
}

fwd_result_t fwd_decide(const fwd_table_t *t, uint8_t in_ifx, uint32_t src, uint32_t dst) {
    const fwd_result_t no = { .what = FWD_DROP };
    route_t *from = ours(t, in_ifx, src), *to = ours(t, 255, dst);
    if (!from || from->kind == FWD_IS_ROUTER_LINK || (from->kind != FWD_IS_BEHIND && src == from->ip)) return no;       // a forged sender, or outside
    if (from->kind != FWD_IS_TAILNET && (from->zone >= FWD_NETS || !t->zone[from->zone].on)) return no;
    if (to) {
        if (to->kind != FWD_IS_BEHIND && dst == to->ip) return (fwd_result_t){ .what = FWD_LOCAL };
        if (dst == (to->ip | ~to->mask) && to->mask < 0xFFFFFFFEu) return no;       // a broadcast to all of them
        if (to->kind != FWD_IS_TAILNET && (to->zone >= FWD_NETS || !t->zone[to->zone].on)) return no;
    }
    fwd_result_t r = { .what = FWD_ANSWER };
    if (to) { r.out_ifx = to->ifx; r.via = to->via; }
    if (from->kind == FWD_IS_TAILNET) {
        if (!to || to->kind == FWD_IS_TAILNET) return no;
        bool open = to->board && dst == to->board ? to->share_board : to->zone < 8 && t->zone[to->zone].share;
        r.what = open ? FWD_TRANSLATE : FWD_DROP;
        return r;
    }
    const fwd_zone_t *z = &t->zone[from->zone];
    if (!to) {
        r = to_internet(t, z, dst);
        return r.what == FWD_TRANSLATE && closed_board(t, z, r.out_ifx, dst) ? no : r;
    }
    if (to->kind == FWD_IS_TAILNET) r.what = z->tailscale ? FWD_TRANSLATE : FWD_DROP;
    else if (from->zone == to->zone) r.what = z->isolate || to->zone >= 8 ? FWD_DROP : FWD_PASS;
    else if (from->zone >= 8 && to->zone >= 8) r.what = FWD_DROP;                   // never between boards
    else if (!(z->reach >> to->zone & 1)) return r;
    // A board lets only the one on its USB cable into its page; and one that is the router knows no way back to our networks
    else r.what = to->zone >= 8 && (dst == to->board || to->kind == FWD_IS_ROUTER_LINK) ? FWD_TRANSLATE : FWD_PASS;
    return r;
}

bool fwd_may_report(const fwd_table_t *t, uint8_t in_ifx, uint32_t src, uint32_t dst, uint32_t q_src, uint32_t q_dst) {
    route_t *from = ours(t, in_ifx, src), *about = ours(t, in_ifx, q_dst);
    return q_src == dst && from && about && (about->zone == from->zone || (from->zone >= 8 && from->zone < FWD_NETS));
}

bool fwd_asks_for(const fwd_table_t *t, uint32_t device) {
    route_t *from = ours(t, 255, device);
    if (!from || from->zone >= FWD_NETS || !t->zone[from->zone].on || t->current < 0) return false;
    fwd_result_t r = to_internet(t, &t->zone[from->zone], 0);
    return r.what == FWD_TRANSLATE && r.out_ifx == t->up[t->current].ifx;
}

bool fwd_drop_in(const fwd_table_t *t, uint8_t in_ifx, uint32_t dst) {
    bool tailnet = false;
    for (int i = 0; i < t->n_route; i++) {
        route_t *r = &t->route[i];
        if (r->ifx != in_ifx) continue;
        if (r->kind <= FWD_IS_BEHIND || r->ip == dst) return false;     // from inside fwd_decide says it
        tailnet = r->kind == FWD_IS_TAILNET;
    }
    route_t *to = ours(t, 255, dst);
    if (!to) return false;              // the internet, or a broadcast: nothing from outside is forwarded there
    if (!tailnet || to->kind == FWD_IS_TAILNET) return true;
    if ((to->board && dst == to->board) || (to->zone >= 8 && dst == to->ip)) return !to->share_board;
    return to->zone >= 8 || !t->zone[to->zone].on || !t->zone[to->zone].share;
}

uint8_t fwd_route_own(const fwd_table_t *t, uint32_t dst) {
    route_t *r = ours(t, 255, dst), *u = uplinks_net(t, 255, dst);
    if (!r || (u && u->mask > r->mask)) return 255;         // an uplink inside Tailscale's range keeps its gateway
    // The uplink in use has the addresses of a board, or of what is behind it: its router goes first, for without it there are no names
    // and no server. Questions to boards are bound to their interface.
    u = t->current >= 0 ? uplinks_net(t, t->up[t->current].ifx, dst) : NULL;
    if (u && r->kind != FWD_IS_OWN_LAN && r->kind != FWD_IS_TAILNET && u->mask >= r->mask) return u->ifx;
    if (r->kind == FWD_IS_ROUTER_LINK)                      // two boards that hand out the same addresses: by our own one there
        for (int i = 0; i < t->n_route; i++) if (&t->route[i] != r && t->route[i].kind == FWD_IS_ROUTER_LINK && covers(&t->route[i], dst)) return 255;
    return r->ifx;
}
