// What ESP-NOW messages say: a list of fields, JSON, and the values of the format "segap". Everything here comes from strangers.
// Tested on a PC: test/test_now.c.
#pragma once
#include "now_seal.h"
#include "segap/things.h"

// "temp:f32, hum:f32, bat:u16/1000@8": name, type, divisor, place. false: why says what is wrong with it
bool now_fields_ok(const char *fields, segap_why_t *why);
// Returns the number of values. Those behind the message's end are left out, then why says so. fields must be right, "" = none
int now_raw(const char *fields, const uint8_t *m, size_t n, segap_value_t v[SEGAP_THING_VALUES], segap_why_t *why);
int now_json(const uint8_t *m, size_t n, segap_value_t v[SEGAP_THING_VALUES]);      // -1: not a JSON object
int now_sealed(const uint8_t *inside, size_t n, segap_value_t v[SEGAP_THING_VALUES]);       // -1: damaged

// The other way round. Packs values from *at on into one message and moves *at on. Returns its length, 0 = nothing left.
size_t now_pack_sealed(const segap_value_t *v, int n, int *at, uint8_t out[SEAL_INSIDE]);
size_t now_pack_json(const segap_value_t *v, int n, int *at, char out[SEAL_MAX]);
