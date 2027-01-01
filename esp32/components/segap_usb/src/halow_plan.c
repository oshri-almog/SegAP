#include "halow_plan.h"
#include <stdlib.h>
#include <string.h>

#define APS 4

int halow_channels_read(const cJSON *j, halow_channel_t *out, int max) {
    const cJSON *c;
    int n = 0;
    cJSON_ArrayForEach(c, cJSON_GetObjectItemCaseSensitive(j, "channels")) {
        const cJSON *ch = cJSON_GetObjectItemCaseSensitive(c, "ch"), *bw = cJSON_GetObjectItemCaseSensitive(c, "bw"), *khz = cJSON_GetObjectItemCaseSensitive(c, "freq_khz");
        if (!cJSON_IsNumber(ch) || !cJSON_IsNumber(bw) || !cJSON_IsNumber(khz) || n == max) continue;
        if (ch->valueint < 1 || ch->valueint > 255 || bw->valueint < 1 || bw->valueint > 8 || khz->valueint < 1) continue;
        out[n++] = (halow_channel_t){ (uint8_t)ch->valueint, (uint8_t)bw->valueint, (uint32_t)khz->valueint };
    }
    return n;
}

typedef struct {
    const halow_ap_t *ap;
    int n;
    const halow_air_t *used;
    int n_used;
    uint8_t width;                      // for those that leave it open
    const halow_channel_t *now[APS], *best[APS];
    int shared, score;                  // of the best: fewer shared pairs first, then more room
    int most;                           // the score when everybody has a free channel beside him
} search_t;

static int gap_khz(uint32_t a, int abw, uint32_t b, int bbw) { return abs((int)a - (int)b) - 500 * (abw + bbw); }     // negative: they overlap

// The room between two channels, in MHz; more than one free channel counts no further.
static int room(int gap, int bw, int *shared) {
    if (gap < 0) { ++*shared; return 0; }
    return gap / 1000 < bw ? gap / 1000 : bw;
}

static void place(search_t *s, int i, int shared, int score) {
    if (shared > s->shared || (s->shared == 0 && s->score == s->most)) return;
    if (i == s->n) {
        if (shared == s->shared && score <= s->score) return;
        s->shared = shared;
        s->score = score;
        memcpy(s->best, s->now, sizeof s->best);
        return;
    }
    const halow_ap_t *a = &s->ap[i];
    for (int k = 0; k < a->n; k++) {
        const halow_channel_t *c = &a->list[k];
        if (a->channel ? c->ch != a->channel || (a->bw && c->bw != a->bw) : c->bw != (a->bw ? a->bw : s->width)) continue;
        int sh = shared, sc = score;
        for (int o = 0; o < i; o++) sc += 2 * room(gap_khz(c->khz, c->bw, s->now[o]->khz, s->now[o]->bw), c->bw, &sh);    // our own stand closest
        for (int u = 0; u < s->n_used; u++) sc += room(gap_khz(c->khz, c->bw, s->used[u].khz, s->used[u].bw), c->bw, &sh);
        s->now[i] = c;
        place(s, i + 1, sh, sc);
    }
}

static bool has(const halow_ap_t *a, uint8_t width) {
    for (int k = 0; k < a->n; k++) if (a->channel ? a->list[k].ch == a->channel && (!a->bw || a->list[k].bw == a->bw) : a->list[k].bw == (a->bw ? a->bw : width)) return true;
    return false;
}

int halow_choose(halow_ap_t *ap, int n, const halow_air_t *used, int n_used, int *bad) {
    search_t best = { .shared = -1 };
    *bad = -1;
    if (n > APS) n = APS;
    for (int i = 0; i < n; i++) {       // a channel number has one width almost everywhere; else the widest
        if (ap[i].channel && !ap[i].bw) for (int k = 0; k < ap[i].n; k++) if (ap[i].list[k].ch == ap[i].channel && ap[i].list[k].bw > ap[i].bw) ap[i].bw = ap[i].list[k].bw;
        bool some = false;
        for (uint8_t w = 8; w; w /= 2) some |= has(&ap[i], w);
        if (!some) { *bad = i; return -1; }
    }
    for (uint8_t w = 8; w; w /= 2) {
        bool all = true;
        for (int i = 0; i < n; i++) all &= has(&ap[i], w);
        if (!all) continue;
        int most = 0;
        for (int i = 0; i < n; i++) most += (ap[i].bw ? ap[i].bw : w) * (2 * i + n_used);
        search_t s = { .ap = ap, .n = n, .used = used, .n_used = n_used, .width = w, .shared = 1 << 20, .score = -1, .most = most };
        place(&s, 0, 0, 0);
        if (best.shared < 0 || s.shared < best.shared) best = s;
        if (!best.shared) break;
    }
    if (best.shared < 0) { *bad = 0; return -1; }       // no width that all of them have
    for (int i = 0; i < n; i++) { ap[i].channel = best.best[i]->ch; ap[i].bw = best.best[i]->bw; }
    return best.shared;
}
