// The list of devices: what they say, what the user has set. See things_list.h.
#include "things_list.h"
#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// ---------------------------------------------------------------- texts from outside

// Length of the UTF-8 character at s; 0 = none that is allowed here
static size_t rune(const uint8_t *s) {
    if (s[0] < 0x80) return s[0] >= 0x20 && s[0] != 0x7F;
    size_t n = s[0] >= 0xC2 && s[0] < 0xE0 ? 2 : s[0] >= 0xE0 && s[0] < 0xF0 ? 3 : s[0] >= 0xF0 && s[0] < 0xF5 ? 4 : 0;
    for (size_t i = 1; i < n; i++) if ((s[i] & 0xC0) != 0x80) return 0;         // stops at the final 0 too
    if ((s[0] == 0xC2 && s[1] < 0xA0) || (s[0] == 0xE0 && s[1] < 0xA0) || (s[0] == 0xED && s[1] > 0x9F) || (s[0] == 0xF0 && s[1] < 0x90) ||
        (s[0] == 0xF4 && s[1] > 0x8F)) return 0;
    return n;
}

bool things_text_ok(const char *s, size_t max) {
    size_t n = 0;
    for (size_t k; s[n]; n += k) if (!(k = rune((const uint8_t *)s + n))) return false;
    return n && n <= max;
}

static bool name_char(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.'; }

bool things_name_ok(const char *s) {
    size_t n = 0;
    while (name_char(s[n])) n++;
    return n && !s[n] && n < sizeof((segap_value_t *)0)->name;
}

bool things_id(const char *in, char letter, char out[20]) {
    if (in[0] && in[1] == ':') {
        letter = tolower((uint8_t)in[0]);
        in += 2;
    }
    size_t n = 2;
    for (; *in; in++) {
        if (*in == ':' || *in == '-') continue;
        if (!isxdigit((uint8_t)*in) || n == 18) return false;       // 16 digits: an address of 8 bytes
        out[n++] = tolower((uint8_t)*in);
    }
    out[0] = letter;
    out[1] = ':';
    out[n] = 0;
    return letter >= 'a' && letter <= 'z' && (n == 14 || n == 18);
}

static bool clean(segap_value_t *v) {
    v->name[sizeof v->name - 1] = v->unit[sizeof v->unit - 1] = v->text[sizeof v->text - 1] = 0;
    for (char *p = v->name; *p; p++) if (!name_char(*p)) *p = '_';
    if (*v->unit && !things_text_ok(v->unit, sizeof v->unit - 1)) v->unit[0] = 0;
    if (v->kind == SEGAP_VALUE_BOOL) v->number = v->number != 0;
    if (v->kind == SEGAP_VALUE_TEXT) return v->name[0] && (!*v->text || things_text_ok(v->text, sizeof v->text - 1));
    return v->name[0] && isfinite(v->number);
}

// ---------------------------------------------------------------- the list

things_item_t *things_find(things_list_t *l, const char *id) {
    for (int i = 0; i < l->n; i++) if (!strcmp(l->item[i]->t.id, id)) return l->item[i];
    return NULL;
}

int things_count(const things_list_t *l) {
    int n = 0;
    for (int i = 0; i < l->n; i++) n += l->item[i]->listed;
    return n;
}

static void take_out(things_list_t *l, int i) {
    free(l->item[i]);
    memmove(l->item + i, l->item + i + 1, (size_t)(--l->n - i) * sizeof l->item[0]);
}

void things_remove(things_list_t *l, const char *id) {
    for (int i = 0; i < l->n; i++) if (!strcmp(l->item[i]->t.id, id)) { take_out(l, i); return; }
}

static things_item_t *fresh(things_list_t *l, const char *id, const char *via, int64_t now) {
    if (l->n == SEGAP_THINGS) {         // at most half of them are listed: there is always one to go
        int old = -1;
        for (int i = 0; i < l->n; i++) if (!l->item[i]->listed && (old < 0 || l->item[i]->last < l->item[old]->last)) old = i;
        take_out(l, old);
    }
    things_item_t *i = l->alloc(sizeof *i);
    if (!i) return NULL;
    memset(i, 0, sizeof *i);
    snprintf(i->t.id, sizeof i->t.id, "%s", id);
    snprintf(i->via, sizeof i->via, "%s", via);
    i->battery = -1;
    i->since = now;
    return l->item[l->n++] = i;
}

static void keep_value(things_item_t *i, const segap_value_t *from, int64_t now) {
    segap_value_t v = *from;
    if (!clean(&v)) return;
    int k = 0, old = 0;
    while (k < i->n && strcmp(i->v[k].name, v.name)) k++;
    if (k == SEGAP_THING_VALUES) {      // a name that isn't sent any more makes room
        for (int j = 1; j < k; j++) if (i->at[j] < i->at[old]) old = j;
        k = old;
    } else if (k == i->n) i->n++;
    i->v[k] = v;
    i->at[k] = now;
}

void things_seen(things_list_t *l, const segap_thing_report_t *r, int64_t now) {
    things_item_t *i = things_find(l, r->id);
    if (r->doubtful && !(i && i->listed)) return;
    if (!i && !(i = fresh(l, r->id, r->via, now))) return;
    snprintf(i->why, sizeof i->why, "%s", r->why ? r->why : "");
    if (r->doubtful) return;
    if (!i->listed) snprintf(i->t.format, sizeof i->t.format, "%s", r->format ? r->format : "");
    i->last = now;
    i->heard++;
    i->lost += r->lost;
    i->rssi = r->rssi;
    i->secure = r->secure;
    if (r->battery >= 0 && r->battery <= 100) i->battery = r->battery;
    i->n_raw = !r->raw ? 0 : r->raw_n < THINGS_RAW ? r->raw_n : THINGS_RAW;
    if (i->n_raw) memcpy(i->raw, r->raw, i->n_raw);
    for (int k = 0; k < r->n && k < SEGAP_THING_VALUES; k++) keep_value(i, &r->v[k], now);
}

void things_set(things_item_t *i, const segap_thing_t *t) {
    if (strcmp(i->t.format, t->format) || strcmp(i->t.fields, t->fields)) {
        i->n = 0;
        i->battery = -1;
        i->why[0] = 0;
    }
    i->t = *t;
}

things_item_t *things_add(things_list_t *l, const segap_thing_t *t, const char *via, int64_t now) {
    if (things_count(l) >= SEGAP_THINGS_LISTED) return NULL;
    things_item_t *i = things_find(l, t->id);
    if (!i && !(i = fresh(l, t->id, via, now))) return NULL;
    things_set(i, t);
    i->listed = true;
    i->order = ++l->order;
    i->since = now;
    return i;
}

bool things_silent(const things_item_t *i, int64_t now) {
    int64_t limit = i->t.every_min * 2 * 60000LL;       // at least two minutes: every_min is at least 1
    return i->listed && i->t.every_min && now - (i->last > i->since ? i->last : i->since) > limit;
}

// ---------------------------------------------------------------- for others

static bool before(const things_item_t *a, const things_item_t *b) {
    if (a->listed != b->listed) return a->listed;
    return a->listed ? a->order < b->order : a->last > b->last;
}

int things_copy(const things_list_t *l, things_item_t *out, int max, bool *more) {
    const things_item_t *by[SEGAP_THINGS];
    int n = 0;
    for (; n < l->n; n++) {
        int k = n;
        for (; k && before(l->item[n], by[k - 1]); k--) by[k] = by[k - 1];
        by[k] = l->item[n];
    }
    *more = n > max;
    if (n > max) n = max;
    for (int i = 0; i < n; i++) out[i] = *by[i];
    return n;
}

static void text_or_null(cJSON *o, const char *key, const char *s) {
    if (*s) cJSON_AddStringToObject(o, key, s);
    else cJSON_AddNullToObject(o, key);
}

static void number_or_null(cJSON *o, const char *key, bool known, double v) {
    if (known) cJSON_AddNumberToObject(o, key, v);
    else cJSON_AddNullToObject(o, key);
}

static double age_s(int64_t at, int64_t now) { return now > at ? (double)((now - at) / 1000) : 0; }

static cJSON *value_json(const segap_value_t *v) {
    return v->kind == SEGAP_VALUE_TEXT ? cJSON_CreateString(v->text) : v->kind == SEGAP_VALUE_BOOL ? cJSON_CreateBool(v->number != 0) : cJSON_CreateNumber(v->number);
}

cJSON *things_item_json(const things_item_t *i, bool key, bool values, int64_t now) {
    cJSON *o = cJSON_CreateObject(), *a, *e;
    char raw[2 * THINGS_RAW + 1] = "";
    cJSON_AddStringToObject(o, "id", i->t.id);
    cJSON_AddStringToObject(o, "via", i->via);
    cJSON_AddStringToObject(o, "name", i->t.name);
    cJSON_AddBoolToObject(o, "listed", i->listed);
    cJSON_AddStringToObject(o, "format", i->t.format);
    cJSON_AddStringToObject(o, "fields", i->t.fields);
    cJSON_AddBoolToObject(o, "secure", i->secure);
    cJSON_AddBoolToObject(o, "key", key);
    cJSON_AddBoolToObject(o, "send", i->t.send);
    cJSON_AddNumberToObject(o, "everyMin", i->t.every_min);
    cJSON_AddBoolToObject(o, "silent", things_silent(i, now));
    text_or_null(o, "why", i->why);
    number_or_null(o, "rssi", i->rssi != 0, i->rssi);
    number_or_null(o, "battery", i->battery >= 0, i->battery);
    number_or_null(o, "lastS", i->last != 0, age_s(i->last, now));
    cJSON_AddNumberToObject(o, "heard", i->heard);
    cJSON_AddNumberToObject(o, "lost", i->lost);
    if (!values) return o;
    a = cJSON_AddArrayToObject(o, "values");
    for (int k = 0; k < i->n; k++) {
        cJSON_AddItemToArray(a, e = cJSON_CreateObject());
        cJSON_AddStringToObject(e, "name", i->v[k].name);
        cJSON_AddItemToObject(e, "value", value_json(&i->v[k]));
        cJSON_AddStringToObject(e, "unit", i->v[k].unit);
        cJSON_AddNumberToObject(e, "ageS", age_s(i->at[k], now));
    }
    for (int k = 0; k < i->n_raw; k++) sprintf(raw + 2 * k, "%02x", i->raw[k]);
    cJSON_AddStringToObject(o, "raw", raw);
    return o;
}

// ---------------------------------------------------------------- the file

char *things_save(const things_list_t *l) {
    cJSON *o = cJSON_CreateObject(), *a = cJSON_AddArrayToObject(o, "devices");
    uint32_t order = 0;
    for (;;) {                          // in their order, so that it stays after a restart
        const things_item_t *i = NULL;
        for (int k = 0; k < l->n; k++) if (l->item[k]->listed && l->item[k]->order > order && (!i || l->item[k]->order < i->order)) i = l->item[k];
        if (!i) break;
        order = i->order;
        cJSON *e = cJSON_CreateObject();
        cJSON_AddItemToArray(a, e);
        cJSON_AddStringToObject(e, "id", i->t.id);
        cJSON_AddStringToObject(e, "via", i->via);
        cJSON_AddStringToObject(e, "name", i->t.name);
        cJSON_AddStringToObject(e, "format", i->t.format);
        if (*i->t.fields) cJSON_AddStringToObject(e, "fields", i->t.fields);
        if (i->t.send) cJSON_AddBoolToObject(e, "send", true);
        if (i->t.every_min) cJSON_AddNumberToObject(e, "everyMin", i->t.every_min);
    }
    char *text = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    return text;
}

static bool get_text(const cJSON *o, const char *key, char *out, size_t size) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, key);
    out[0] = 0;
    return cJSON_IsString(v) && snprintf(out, size, "%s", v->valuestring) < (int)size;
}

int things_load(things_list_t *l, const char *text, int64_t now) {
    cJSON *o = cJSON_Parse(text), *e;
    const cJSON *a = cJSON_GetObjectItemCaseSensitive(o, "devices");
    int n = cJSON_IsArray(a) ? 0 : -1;
    cJSON_ArrayForEach(e, a) {
        segap_thing_t t = { 0 };
        char id[40], via[12];
        if (!get_text(e, "id", id, sizeof id) || !things_id(id, 0, t.id) || !get_text(e, "via", via, sizeof via) || !get_text(e, "name", t.name, sizeof t.name) ||
            !things_text_ok(t.name, sizeof t.name - 1) || !get_text(e, "format", t.format, sizeof t.format) || things_find(l, t.id)) continue;
        get_text(e, "fields", t.fields, sizeof t.fields);
        t.send = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(e, "send"));
        const cJSON *every = cJSON_GetObjectItemCaseSensitive(e, "everyMin");
        if (cJSON_IsNumber(every) && every->valuedouble >= 0 && every->valuedouble <= THINGS_EVERY_MAX) t.every_min = every->valueint;
        n += things_add(l, &t, via, now) != NULL;
    }
    cJSON_Delete(o);
    return n;
}
