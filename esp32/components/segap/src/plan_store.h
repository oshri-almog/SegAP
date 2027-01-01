// What the configuration store (config.c) asks of plan.c: the plan in force, the abilities of the device and its boards, remembered
// subnets. All but core_warn_config() with the store's `editing` held.
#pragma once
#include "config_rules.h"
#include "core_int.h"

void core_plan_start(void);                             // reads NVS; before the first document
const cfg_ability_t *core_plan_able(void);              // static; filled anew by every call
// A new plan from this document, in force when it returns. Its number; 0: no memory, the old one stays. same: the plan is the same but
// for its number (then the old one stays too, and its number comes back), asked for only when same isn't NULL.
uint32_t core_plan_make(const cJSON *doc, const cJSON *pw, const char *rev, bool *same);
// Something else than the document has changed: the radio told what it can, or a segment has to move. True once for each.
bool core_plan_due(void);

// config.c: for segap_warnings(): what the configuration asks for in vain, and why the last change was taken back.
void core_warn_config(cJSON *list);
