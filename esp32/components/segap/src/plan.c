// The plan in force, the abilities of this device and its boards (NVS), remembered subnets (package CFG). plan_build.c makes the plan.
#include <string.h>
#include "core_int.h"
#include "channels.h"
#include "plan_build.h"
#include "text.h"

// stub: CFG
segap_plan_t *segap_plan_get(void) { return NULL; }

void segap_plan_free(segap_plan_t *p) {
    if (p) sg_wipe(p, sizeof *p);
    free(p);
}

int segap_plan_net_by_id(const segap_plan_t *p, const char *id) {
    for (int i = 0; id && i < p->n_net; i++) if (!strcmp(p->net[i].id, id)) return i;
    return -1;
}

int segap_plan_seg_by_name(const segap_plan_t *p, const char *on) {
    for (int i = 0; on && i < p->n_seg; i++) if (!strcmp(p->seg[i].name, on)) return i;
    return -1;
}

int segap_plan_link_by_serial(const segap_plan_t *p, const char *serial) {
    for (int i = 0; serial && *serial && i < p->n_link; i++) if (!strcmp(p->link[i].serial, serial)) return i;
    return -1;
}

// stub: CFG
void segap_ability_set(const segap_ability_t *a) { }
void segap_ability_get(segap_ability_t *out) { *out = (segap_ability_t){ .radio_nets = 1 }; }
void segap_ability_board_set(const segap_ability_board_t *b) { }
bool segap_ability_board_get(const char *serial, segap_ability_board_t *out) { memset(out, 0, sizeof *out); return false; }

// stub: CFG
void segap_plan_move(const char *on, const char *net_id) { }
