// Makes the plan (segap/plan.h) from the document: which network is on which radio, the subnets of further ones, links, uplinks with the
// defaults filled in (package CFG; DESIGN 2.2, 2.3). Plain C with cJSON, tested on a PC (test/test_plan.c).
#pragma once
#include "config_rules.h"
#include "segap/plan.h"

// Which subnet a network got on a further radio. Kept in NVS as it is, so its form may only change together with PLAN_MEM_MARK.
#define PLAN_MEM_MARK 0x50A10001u
#define PLAN_MEM_MAX  40
typedef struct {
    uint32_t mark;
    uint32_t block;             // addressing.block it was made with: its address and, in the free bits, its size; 0 = none
    uint32_t n;
    struct {
        char net[17], on[SEGAP_NAME];
        uint8_t moved;          // it had to give way: it may stay outside the block
        uint32_t ip;            // the /26, host order; 0 = needs another one
        uint32_t not_here;      // a /26 it was driven away from, 0 = none
    } e[PLAN_MEM_MAX];
} plan_mem_t;

typedef struct {
    const cfg_ability_t *able;  // may be NULL
    uint8_t mac_last;           // last byte of the MAC: where the subnets begin without a block
    struct { uint32_t ip, mask; } taken[SEGAP_UPLINKS];     // the uplinks' subnets now, host order; a new subnet avoids them
    size_t n_taken;
} plan_env_t;

// Fills p (zeroed first; number and rev stay 0). mem is read and brought up to date. Any document that cJSON can read is fine: what the
// rules would refuse is left out.
void plan_build(segap_plan_t *p, const cJSON *doc, const cJSON *pw, const plan_env_t *env, plan_mem_t *mem);
// This segment needs another subnet at the next plan_build(). False: it isn't one of mem's.
bool plan_move(plan_mem_t *mem, const char *on, const char *net_id);
