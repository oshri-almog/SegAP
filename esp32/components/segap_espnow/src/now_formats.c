#include "now_formats.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define NAME_LEN (sizeof((segap_value_t *)0)->name - 1)

// ---------------------------------------------------------------- a list of fields

typedef enum { U8, I8, U16, I16, U32, I32, F32, BOOL, TYPES } type_t;
static const struct { char name[5]; uint8_t size; } types[TYPES] = { { "u8", 1 }, { "i8", 1 }, { "u16", 2 }, { "i16", 2 }, { "u32", 4 }, { "i32", 4 }, { "f32", 4 }, { "bool", 1 } };
typedef struct { char name[NAME_LEN + 1]; type_t type; uint32_t divisor; size_t at; } field_t;

static bool name_char(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.'; }

static bool number(const char **p, uint32_t max, uint32_t *out) {
    uint64_t v = 0;
    const char *s = *p;
    while (*s >= '0' && *s <= '9' && v <= max) v = v * 10 + (uint64_t)(*s++ - '0');
    bool ok = s != *p && v <= max;
    *p = s;
    *out = (uint32_t)v;
    return ok;
}

// The field at *p, and moves on behind its comma. next: the place behind the field before
static const char *field(const char **p, field_t *f, size_t *next) {
    const char *s = *p;
    size_t n = 0;
    uint32_t v;
    while (*s == ' ') s++;
    while (name_char(s[n])) n++;
    if (!n || n > NAME_LEN) return "a name has 1-23 letters, digits, _ - .";
    memcpy(f->name, s, n);
    f->name[n] = 0;
    s += n;
    if (*s++ != ':') return "after the name comes a colon and a type: temp:f32";
    for (n = 0; name_char(s[n]); n++) {}
    for (f->type = 0; f->type < TYPES && (strlen(types[f->type].name) != n || strncmp(types[f->type].name, s, n)); f->type++) {}
    if (f->type == TYPES) return "a type is one of u8 i8 u16 i16 u32 i32 f32 bool";
    s += n;
    f->divisor = 1;
    f->at = *next;
    if (*s == '/') {
        s++;
        if (!number(&s, 1000000000, &f->divisor) || !f->divisor) return "behind / comes a whole number: bat:u16/1000";
    }
    if (*s == '@') {
        s++;
        if (!number(&s, 1469, &v)) return "behind @ comes the place in the message, 0-1469: bat:u16@8";
        f->at = v;
    }
    while (*s == ' ') s++;
    if (*s && *s != ',') return "between two fields comes a comma";
    *next = f->at + types[f->type].size;
    *p = *s ? s + 1 : s;
    return *s && !s[1] ? "a field is missing behind the last comma" : NULL;
}

bool now_fields_ok(const char *fields, segap_why_t *why) {
    char seen[SEGAP_THING_VALUES][NAME_LEN + 1];
    size_t next = 0;
    int n = 0;
    for (const char *p = fields; *p; n++) {
        field_t f;
        const char *wrong = n == SEGAP_THING_VALUES ? "at most 16 fields" : field(&p, &f, &next);
        for (int i = 0; i < n && !wrong; i++) if (!strcmp(seen[i], f.name)) wrong = "two fields have the same name";
        if (wrong) { segap_fail(why, ESP_ERR_INVALID_ARG, "Field %d: %s", n + 1, wrong); return false; }
        strcpy(seen[n], f.name);
    }
    return true;
}

// 21.3 was sent, not 21.299999237060547
static double shorter(float f) {
    char t[24];
    if (!isfinite(f)) return f;
    snprintf(t, sizeof t, "%.7g", (double)f);
    return strtod(t, NULL);
}

static double read_field(type_t type, const uint8_t *p) {
    uint32_t w = 0;
    float f;
    for (int i = types[type].size - 1; i >= 0; i--) w = w << 8 | p[i];
    switch (type) {
    case I8: return (int8_t)w;
    case I16: return (int16_t)w;
    case I32: return (int32_t)w;
    case F32: memcpy(&f, &w, 4); return shorter(f);
    default: return w;
    }
}

int now_raw(const char *fields, const uint8_t *m, size_t n, segap_value_t v[SEGAP_THING_VALUES], segap_why_t *why) {
    size_t next = 0, need = 0;
    int count = 0;
    for (const char *p = fields; *p && count < SEGAP_THING_VALUES;) {
        field_t f;
        bool last = field(&p, &f, &next) != NULL;
        if (last) break;
        if (next > need) need = next;
        if (next > n) continue;
        segap_value_t *o = &v[count];
        memset(o, 0, sizeof *o);
        strcpy(o->name, f.name);
        o->kind = f.type == BOOL ? SEGAP_VALUE_BOOL : SEGAP_VALUE_NUMBER;
        o->number = read_field(f.type, m + f.at) / f.divisor;
        count += isfinite(o->number);
    }
    if (need > n) segap_fail(why, ESP_ERR_INVALID_SIZE, "The message has %u bytes, but its fields need %u", (unsigned)n, (unsigned)need);
    return count;
}

// ---------------------------------------------------------------- JSON

// cJSON calls itself for each level, and the task's stack is small: a message of 1470 brackets would end it
static bool flat(const uint8_t *m, size_t n) {
    int depth = 0;
    bool text = false;
    for (size_t i = 0; i < n; i++) {
        if (text) {
            if (m[i] == '\\') i++;
            else if (m[i] == '"') text = false;
        } else if (m[i] == '"') text = true;
        else if (m[i] == '{' || m[i] == '[') { if (++depth > 4) return false; }
        else if (m[i] == '}' || m[i] == ']') depth--;
    }
    return true;
}

static void set_name(char *out, const char *before, const char *name) { snprintf(out, NAME_LEN + 1, "%s%s%s", before, *before ? "." : "", name); }

static int take_object(const cJSON *o, const char *before, segap_value_t *v, int n) {
    const cJSON *e;
    cJSON_ArrayForEach(e, o) {
        if (cJSON_IsObject(e) && !*before) { n = take_object(e, e->string, v, n); continue; }
        if (n == SEGAP_THING_VALUES) break;
        segap_value_t *x = &v[n];
        memset(x, 0, sizeof *x);
        set_name(x->name, before, e->string);
        if (cJSON_IsBool(e)) { x->kind = SEGAP_VALUE_BOOL; x->number = cJSON_IsTrue(e); }
        else if (cJSON_IsNumber(e) && isfinite(e->valuedouble)) { x->kind = SEGAP_VALUE_NUMBER; x->number = e->valuedouble; }
        else if (cJSON_IsString(e)) {
            size_t k = strlen(e->valuestring);
            if (k >= sizeof x->text) for (k = sizeof x->text - 1; k && ((uint8_t)e->valuestring[k] & 0xC0) == 0x80;) k--;     // not in the middle of a letter
            x->kind = SEGAP_VALUE_TEXT;
            memcpy(x->text, e->valuestring, k);
        } else continue;
        n++;
    }
    return n;
}

int now_json(const uint8_t *m, size_t n, segap_value_t v[SEGAP_THING_VALUES]) {
    while (n && (!m[n - 1] || m[n - 1] == '\n' || m[n - 1] == '\r' || m[n - 1] == ' ')) n--;       // many send the final 0 of a C string too
    if (n < 2 || m[0] != '{' || m[n - 1] != '}' || !flat(m, n)) return -1;
    const char *end = NULL;
    cJSON *o = cJSON_ParseWithLengthOpts((const char *)m, n, &end, 0);
    int count = o && end == (const char *)m + n ? take_object(o, "", v, 0) : -1;
    cJSON_Delete(o);
    return count;
}

// ---------------------------------------------------------------- the format "segap"

int now_sealed(const uint8_t *inside, size_t n, segap_value_t v[SEGAP_THING_VALUES]) {
    int count = 0;
    for (size_t at = 0, k; at < n; at += k) {
        seal_value_t x;
        if (!(k = seal_get(inside + at, n - at, &x))) return -1;
        if (count == SEGAP_THING_VALUES) continue;
        segap_value_t *o = &v[count++];
        memset(o, 0, sizeof *o);
        memcpy(o->name, x.name, sizeof o->name);
        memcpy(o->unit, x.unit, sizeof o->unit);
        memcpy(o->text, x.text, sizeof o->text);
        o->kind = x.kind == SEAL_TEXT ? SEGAP_VALUE_TEXT : x.kind == SEAL_BOOL ? SEGAP_VALUE_BOOL : SEGAP_VALUE_NUMBER;
        o->number = x.kind == SEAL_BOOL ? x.yes : x.kind == SEAL_I32 ? x.i32 : x.kind == SEAL_F32 ? shorter(x.f32) : 0;
    }
    return count;
}

size_t now_pack_sealed(const segap_value_t *v, int n, int *at, uint8_t out[SEAL_INSIDE]) {
    size_t used = 0;
    for (; *at < n; ++*at) {
        const segap_value_t *i = &v[*at];
        bool whole = i->kind == SEGAP_VALUE_NUMBER && i->number == floor(i->number) && fabs(i->number) < 2147483648.0;
        seal_value_t x = { .kind = i->kind == SEGAP_VALUE_TEXT ? SEAL_TEXT : i->kind == SEGAP_VALUE_BOOL ? SEAL_BOOL : whole ? SEAL_I32 : SEAL_F32,
                           .f32 = (float)i->number, .i32 = whole ? (int32_t)i->number : 0, .yes = i->number != 0 };
        memcpy(x.name, i->name, sizeof x.name);
        memcpy(x.unit, i->unit, sizeof x.unit);
        memcpy(x.text, i->text, sizeof x.text);
        size_t k = seal_put(out + used, SEAL_INSIDE - used, &x);
        if (!k) break;                  // into the next message: one value alone always has room
        used += k;
    }
    return used;
}

size_t now_pack_json(const segap_value_t *v, int n, int *at, char out[SEAL_MAX]) {
    size_t used = 0;
    for (; *at < n; ++*at) {
        const segap_value_t *i = &v[*at];
        cJSON *o = i->kind == SEGAP_VALUE_TEXT ? cJSON_CreateString(i->text) : i->kind == SEGAP_VALUE_BOOL ? cJSON_CreateBool(i->number != 0) : cJSON_CreateNumber(i->number);
        char *text = cJSON_PrintUnformatted(o);
        cJSON_Delete(o);
        if (!text) return 0;
        size_t k = strlen(i->name) + strlen(text) + 4;      // {"name":value, and the } takes the place of the next comma
        bool fits = used + k + 1 <= SEAL_MAX;
        if (fits) used += (size_t)sprintf(out + used, "%c\"%s\":%s", used ? ',' : '{', i->name, text);
        cJSON_free(text);
        if (!fits) break;
    }
    if (used) out[used++] = '}';
    return used;
}
