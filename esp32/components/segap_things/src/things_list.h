// The list of devices, without tasks, files and locks. Tested on a PC: test/test_things.c.
#pragma once
#include "segap/things.h"

#define THINGS_RAW 64
#define THINGS_EVERY_MAX 10080      // minutes: a week

typedef struct {
    segap_thing_t t;                // listed: what the user has set. Else only id and format, as it was heard
    char via[12], why[96];
    bool listed, secure;
    uint32_t order;                 // listed ones are shown in this order
    int64_t last, since;            // ms: heard last, 0 = never; in the list since
    uint32_t heard, lost;
    int8_t rssi, battery;
    uint8_t n, n_raw, raw[THINGS_RAW];
    segap_value_t v[SEGAP_THING_VALUES];
    int64_t at[SEGAP_THING_VALUES];
} things_item_t;                    // about 1.9 KB

typedef struct {
    void *(*alloc)(size_t n);       // for an item; free() gives it back
    things_item_t *item[SEGAP_THINGS];
    int n;
    uint32_t order;
} things_list_t;

bool things_text_ok(const char *s, size_t max);     // 1 to max bytes of valid UTF-8 without control characters
bool things_name_ok(const char *s);                 // a value's name as it must be
// "n:0E5EA1000051", "0e:5e:a1:00:00:51", "0e5ea1000051" -> "n:0e5ea1000051"; letter: of the service, for an address without one
bool things_id(const char *in, char letter, char out[20]);

things_item_t *things_find(things_list_t *l, const char *id);
void things_seen(things_list_t *l, const segap_thing_report_t *r, int64_t now);
int things_count(const things_list_t *l);           // listed ones
things_item_t *things_add(things_list_t *l, const segap_thing_t *t, const char *via, int64_t now);      // lists it. NULL: no memory, or SEGAP_THINGS_LISTED are
void things_set(things_item_t *i, const segap_thing_t *t);      // another format or other fields: the old values go
void things_remove(things_list_t *l, const char *id);
bool things_silent(const things_item_t *i, int64_t now);

// Copies of up to max devices: listed ones in their order, then the others, heard last first. Returns how many; *more: there are others
int things_copy(const things_list_t *l, things_item_t *out, int max, bool *more);
cJSON *things_item_json(const things_item_t *i, bool key, bool values, int64_t now);    // as in GET things

char *things_save(const things_list_t *l);          // cJSON_free() it
// Adds what the text names and what is right in it. Returns how many, -1 = the text is damaged
int things_load(things_list_t *l, const char *text, int64_t now);
