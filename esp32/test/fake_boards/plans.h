// Plans for the tests of the boards, as plan_build.c would make them.
#pragma once
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "segap/plan.h"

static esp_ip4_addr_t ip4(int a, int b, int c, int d) { return (esp_ip4_addr_t){ (uint32_t)a | (uint32_t)b << 8 | (uint32_t)c << 16 | (uint32_t)d << 24 }; }

static int add_net(segap_plan_t *p, const char *id, const char *name, const char *pass) {
    segap_plan_net_t *n = &p->net[p->n_net];
    *n = (segap_plan_net_t){ .internet = true, .lease_min = 120, .dns1 = ip4(1, 1, 1, 1), .dns2 = ip4(8, 8, 8, 8) };
    strcpy(n->id, id); strcpy(n->name, name); strcpy(n->password, pass);
    return p->n_net++;
}
// router: the board is the router
static segap_plan_link_t *add_link(segap_plan_t *p, const char *serial, const char *name, bool router, bool source) {
    const int i = p->n_link++;
    segap_plan_link_t *l = &p->link[i];
    *l = (segap_plan_link_t){ .enabled = true, .router = router, .source = source, .internet = true };
    snprintf(l->id, sizeof l->id, "u%d", i + 1);
    strcpy(l->name, name); strcpy(l->serial, serial);
    if (!router) { l->ip = ip4(10, 48, i + 1, 1); l->peer = ip4(10, 48, i + 1, 2); l->mask = ip4(255, 255, 255, 0); l->dns1 = ip4(9, 9, 9, 9); l->dns2 = ip4(1, 0, 0, 1); }
    return l;
}
static segap_plan_seg_t *add_seg(segap_plan_t *p, int net, int link, bool halow, const char *ssid) {
    const int i = p->n_seg++, at = 128 + (i % 2) * 64;
    segap_plan_seg_t *s = &p->seg[i];
    *s = (segap_plan_seg_t){ .on = halow ? SEGAP_ON_BOARD_HALOW : SEGAP_ON_BOARD_WIFI, .net = (uint8_t)net, .link = (int8_t)link, .max_clients = 10,
        .ip = ip4(10, 192, 15 - i / 2, at + 1), .mask = ip4(255, 255, 255, 192), .dhcp_first = ip4(10, 192, 15 - i / 2, at + 10), .dhcp_last = ip4(10, 192, 15 - i / 2, at + 60) };
    strcpy(s->name, halow ? "halow:" : "wifi:");
    strcat(s->name, p->link[link].id);
    strcpy(s->ssid, ssid);
    return s;
}
static void halow(segap_plan_link_t *l, segap_halow_mode_t m, const char *ssid, const char *pass) {
    l->halow.mode = m;
    strcpy(l->halow.ssid, ssid); strcpy(l->halow.password, pass);
}

int segap_plan_link_by_serial(const segap_plan_t *p, const char *serial) { for (int i = 0; i < p->n_link; i++) if (!strcmp(p->link[i].serial, serial)) return i; return -1; }

// one file of fixtures.mjs
static cJSON *fixture(const char *board, const char *version) {
    char name[80];
    snprintf(name, sizeof name, "fake_boards/%s-%s.json", board, version);
    FILE *f = fopen(name, "rb");
    assert(f);
    char *t = calloc(1, 100000);
    assert(fread(t, 1, 99999, f) > 1000);
    fclose(f);
    cJSON *j = cJSON_Parse(t);
    free(t);
    assert(j);
    return j;
}
// what a board makes of a partial configuration: objects are merged, everything else replaced
static void merge(cJSON *to, const cJSON *from) {
    const cJSON *x;
    cJSON_ArrayForEach(x, from) {
        cJSON *old = cJSON_GetObjectItemCaseSensitive(to, x->string);
        if (cJSON_IsObject(x) && cJSON_IsObject(old)) merge(old, x);
        else { cJSON_DeleteItemFromObjectCaseSensitive(to, x->string); cJSON_AddItemToObject(to, x->string, cJSON_Duplicate(x, true)); }
    }
}
static const cJSON *at(const cJSON *j, const char *path) {
    char t[80];
    strcpy(t, path);
    for (char *p = strtok(t, "."); p && j; p = strtok(NULL, ".")) j = cJSON_GetObjectItemCaseSensitive(j, p);
    return j;
}
static const char *text(const cJSON *j, const char *path) { const char *s = cJSON_GetStringValue(at(j, path)); return s ? s : ""; }
