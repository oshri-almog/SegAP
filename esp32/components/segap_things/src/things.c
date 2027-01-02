// The list of sensors and switches around this device: for the services that hear them, and for page, server and console that show and
// set them. See segap/things.h; the list itself is in things_list.c.
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "segap_int.h"
#include "things_list.h"

#define TAG       SEGAP_LOG_CORE
#define FILE_NAME "/sg/things.json"
#define FILE_NEW  "/sg/things.new"
#define FILE_MAX  (64 * 1024)
#define STORE_MS  10000         // not more often: somebody may add one device after the other
#define AGAIN_MS  60000         // after the file couldn't be written
#define PAIR_MAX  120
#define SERVICES  4

static SemaphoreHandle_t lock;          // for the list and what follows
static things_list_t list;
static const segap_things_service_t *services[SERVICES];
static int n_services;
static TaskHandle_t writer;             // only once something was changed

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }
static void take(void) { xSemaphoreTake(lock, portMAX_DELAY); }
static void give(void) { xSemaphoreGive(lock); }
static void *psram(size_t n) { return heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }

// ---------------------------------------------------------------- the file

static esp_err_t write_file(void *arg) {
    const char *text = arg;
    size_t n = strlen(text);
    FILE *f = fopen(FILE_NEW, "w");
    if (!f) return ESP_FAIL;
    bool ok = fwrite(text, 1, n, f) == n;
    ok = fclose(f) == 0 && ok;          // the old file stays until the new one is whole
    return ok && rename(FILE_NEW, FILE_NAME) == 0 ? ESP_OK : ESP_FAIL;
}

static esp_err_t read_file(void *arg) {
    FILE *f = fopen(FILE_NAME, "r");
    if (!f) return ESP_ERR_NOT_FOUND;
    char *text = psram(FILE_MAX + 1);
    size_t n = text ? fread(text, 1, FILE_MAX, f) : 0;
    fclose(f);
    if (!text) return ESP_ERR_NO_MEM;
    text[n] = 0;
    *(char **)arg = text;
    return ESP_OK;
}

static esp_err_t store(void) {
    take();
    char *text = things_save(&list);
    give();
    esp_err_t e = text ? segap_flash_run(write_file, text) : ESP_ERR_NO_MEM;
    cJSON_free(text);
    return e;
}

static void write_task(void *arg) {
    for (bool failed = false;;) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        while (store() != ESP_OK) {
            if (!failed) segap_log(ESP_LOG_ERROR, TAG, "the list of devices can't be stored: trying again every minute");
            failed = true;
            vTaskDelay(pdMS_TO_TICKS(AGAIN_MS));
        }
        failed = false;
        vTaskDelay(pdMS_TO_TICKS(STORE_MS));
    }
}

// After every change that the file holds. The first one is written at once.
static void changed(const char *via) {
    take();
    if (!writer && xTaskCreateWithCaps(write_task, "sg_things", 4096, NULL, 3, &writer, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) writer = NULL;
    TaskHandle_t t = writer;
    const segap_things_service_t *s[SERVICES];
    int n = n_services;
    memcpy(s, services, sizeof s);
    give();
    if (t) xTaskNotifyGive(t);
    else segap_log(ESP_LOG_ERROR, TAG, "the list of devices isn't stored: not enough memory");
    for (int i = 0; i < n; i++) if (!strcmp(s[i]->via, via) && s[i]->changed) s[i]->changed();
}

esp_err_t segap_things_start(void) {
    SemaphoreHandle_t m = xSemaphoreCreateMutex();
    if (!m) return ESP_ERR_NO_MEM;
    list.alloc = psram;
    char *text = NULL;
    esp_err_t e = segap_flash_run(read_file, &text);
    int n = e == ESP_OK ? things_load(&list, text, now_ms()) : 0;
    free(text);
    if (n < 0) segap_log(ESP_LOG_ERROR, TAG, "the list of devices is damaged: it starts empty");
    else if (n) segap_log(ESP_LOG_INFO, TAG, "%d sensors and switches in the list", n);
    lock = m;                           // from here on the others may look
    return segap_on_reset(FILE_NAME);
}

// ---------------------------------------------------------------- for the services

void segap_things_seen(const segap_thing_report_t *r) {
    if (!lock) return;
    take();
    things_seen(&list, r, now_ms());
    give();
}

bool segap_things_find(const char *id, segap_thing_t *out) {
    if (!lock) return false;
    take();
    const things_item_t *i = things_find(&list, id);
    bool listed = i && i->listed;
    if (listed) *out = i->t;
    give();
    return listed;
}

size_t segap_things_listed(const char *via, segap_thing_t *out, size_t max) {
    size_t n = 0;
    if (!lock) return 0;
    take();
    for (int i = 0; i < list.n && n < max; i++) if (list.item[i]->listed && !strcmp(list.item[i]->via, via)) out[n++] = list.item[i]->t;
    give();
    return n;
}

esp_err_t segap_things_register(const segap_things_service_t *s) {
    if (!lock) return ESP_ERR_INVALID_STATE;
    take();
    bool room = n_services < SERVICES;
    if (room) services[n_services++] = s;
    give();
    return room ? ESP_OK : ESP_ERR_NO_MEM;
}

// By its name, or by the letter of an id
static const segap_things_service_t *service(const char *via, char letter) {
    const segap_things_service_t *s = NULL;
    take();
    for (int i = 0; i < n_services && !s; i++) if (via ? !strcmp(services[i]->via, via) : services[i]->letter == letter) s = services[i];
    give();
    return s;
}

// ---------------------------------------------------------------- what is shown

cJSON *segap_things_json(size_t max, bool values) {
    cJSON *o = cJSON_CreateObject(), *a = cJSON_AddArrayToObject(o, "services"), *d = cJSON_AddArrayToObject(o, "devices");
    const segap_things_service_t *s[SERVICES];
    bool more = false;
    int n = 0, n_s = 0;
    things_item_t *copy = NULL;
    if (lock) {
        take();
        n_s = n_services;
        memcpy(s, services, sizeof s);
        n = (int)(max < (size_t)list.n ? max : (size_t)list.n);
        if (n) copy = psram((size_t)n * sizeof *copy);
        if (copy || !n) n = things_copy(&list, copy, n, &more);
        else n = 0, more = true;
        give();
    }
    for (int i = 0; i < n_s; i++) if (s[i]->status) cJSON_AddItemToArray(a, s[i]->status());
    for (int i = 0; i < n; i++) {
        bool key = false;
        for (int k = 0; k < n_s; k++) if (!strcmp(s[k]->via, copy[i].via) && s[k]->has_key) key = s[k]->has_key(copy[i].t.id);
        cJSON_AddItemToArray(d, things_item_json(&copy[i], key, values, now_ms()));
    }
    free(copy);
    cJSON_AddBoolToObject(o, "more", more);
    return o;
}

// ---------------------------------------------------------------- what is asked for

static const cJSON *get(const cJSON *o, const char *key) { return cJSON_GetObjectItemCaseSensitive(o, key); }
static const char *text_of(const cJSON *o, const char *key) { const cJSON *v = get(o, key); return cJSON_IsString(v) ? v->valuestring : NULL; }

// A text of the arguments. Absent: as it was
static esp_err_t take_text(const cJSON *args, const char *key, char *out, size_t size, segap_why_t *why) {
    const cJSON *v = get(args, key);
    if (!v) return ESP_OK;
    if (!cJSON_IsString(v) || strlen(v->valuestring) >= size) return segap_fail(why, ESP_ERR_INVALID_ARG, "%s must be a text of at most %u characters", key, (unsigned)size - 1);
    strcpy(out, v->valuestring);
    return ESP_OK;
}

// The name, format and fields of args over what t has; then the service looks at the whole
static esp_err_t take_settings(const cJSON *args, segap_thing_t *t, const segap_things_service_t *s, segap_why_t *why) {
    esp_err_t e = take_text(args, "name", t->name, sizeof t->name, why);
    if (e == ESP_OK) e = take_text(args, "format", t->format, sizeof t->format, why);
    if (e == ESP_OK) e = take_text(args, "fields", t->fields, sizeof t->fields, why);
    if (e != ESP_OK) return e;
    if (!things_text_ok(t->name, sizeof t->name - 1)) return segap_fail(why, ESP_ERR_INVALID_ARG, "Give the device a name");
    return !s->check || s->check(t, why) ? ESP_OK : ESP_ERR_INVALID_ARG;
}

static esp_err_t do_pair(const cJSON *args, segap_why_t *why) {
    const char *via = text_of(args, "via");
    const cJSON *seconds = get(args, "seconds");
    const segap_things_service_t *s = service(via ? via : "", 0);
    if (!s) return segap_fail(why, ESP_ERR_NOT_FOUND, "There is no such service on this device");
    if (!cJSON_IsNumber(seconds) || !(seconds->valuedouble >= 0 && seconds->valuedouble <= PAIR_MAX)) return segap_fail(why, ESP_ERR_INVALID_ARG, "seconds must be 0-%d", PAIR_MAX);
    return s->pair ? s->pair(seconds->valueint, why) : segap_fail(why, ESP_ERR_NOT_SUPPORTED, "%s can't do that", s->title);
}

static esp_err_t do_add(const char *id, const segap_things_service_t *s, const cJSON *args, segap_why_t *why) {
    segap_thing_t t = { 0 };
    strcpy(t.id, id);
    strcpy(t.format, "raw");
    take();
    const things_item_t *i = things_find(&list, id);
    bool listed = i && i->listed;
    if (i && *i->t.format) strcpy(t.format, i->t.format);
    give();
    if (listed) return segap_fail(why, ESP_ERR_INVALID_STATE, "This device is in the list already");
    esp_err_t e = take_settings(args, &t, s, why);
    if (e != ESP_OK) return e;
    take();
    bool full = things_count(&list) >= SEGAP_THINGS_LISTED, ok = !full && things_add(&list, &t, s->via, now_ms());
    give();
    if (full) return segap_fail(why, ESP_ERR_INVALID_STATE, "The list is full: %d devices. Remove one first", SEGAP_THINGS_LISTED);
    return ok ? ESP_OK : segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
}

static esp_err_t do_set(const char *id, const segap_things_service_t *s, const cJSON *args, bool by_server, segap_why_t *why) {
    const cJSON *send = get(args, "send"), *every = get(args, "everyMin");
    if (send && !cJSON_IsBool(send)) return segap_fail(why, ESP_ERR_INVALID_ARG, "send must be yes or no");
    if (every && !(cJSON_IsNumber(every) && every->valuedouble >= 0 && every->valuedouble <= THINGS_EVERY_MAX))
        return segap_fail(why, ESP_ERR_INVALID_ARG, "everyMin must be 0-%d", THINGS_EVERY_MAX);
    if (by_server && cJSON_IsTrue(send)) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "Switching can be allowed only on the device's own page");
    segap_thing_t t;
    if (!segap_things_find(id, &t)) return segap_fail(why, ESP_ERR_NOT_FOUND, "This device isn't in the list");
    esp_err_t e = take_settings(args, &t, s, why);
    if (e != ESP_OK) return e;
    if (send) t.send = cJSON_IsTrue(send);
    if (every) t.every_min = every->valueint;
    take();
    things_item_t *i = things_find(&list, id);
    bool there = i && i->listed;        // somebody may have removed it meanwhile
    if (there) things_set(i, &t);
    give();
    return there ? ESP_OK : segap_fail(why, ESP_ERR_NOT_FOUND, "This device isn't in the list");
}

static esp_err_t do_forget(const char *id, const segap_things_service_t *s, segap_why_t *why) {
    take();
    bool there = things_find(&list, id);
    give();
    if (!there) return segap_fail(why, ESP_ERR_NOT_FOUND, "This device isn't in the list");
    // The key first: a device that is gone from the list can't be forgotten a second time
    esp_err_t e = s->key && (!s->has_key || s->has_key(id)) ? s->key(id, NULL, why) : ESP_OK;
    if (e != ESP_OK) return e;
    take();
    things_remove(&list, id);
    give();
    return ESP_OK;
}

static esp_err_t do_send(const char *id, const segap_things_service_t *s, const cJSON *args, bool by_server, segap_why_t *why) {
    const char *name = text_of(args, "name");
    const cJSON *value = get(args, "value");
    segap_thing_t t;
    segap_value_t v = { 0 };
    if (!segap_things_find(id, &t)) return segap_fail(why, ESP_ERR_NOT_FOUND, "This device isn't in the list");
    if (by_server && !t.send) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "Switching this device from a distance isn't allowed: allow it on the device's own page");
    if (!name || !things_name_ok(name)) return segap_fail(why, ESP_ERR_INVALID_ARG, "name must be 1-23 letters, digits, _ - .");
    strcpy(v.name, name);
    if (cJSON_IsBool(value)) { v.kind = SEGAP_VALUE_BOOL; v.number = cJSON_IsTrue(value); }
    else if (cJSON_IsNumber(value) && isfinite(value->valuedouble)) { v.kind = SEGAP_VALUE_NUMBER; v.number = value->valuedouble; }
    else if (cJSON_IsString(value) && things_text_ok(value->valuestring, sizeof v.text - 1)) { v.kind = SEGAP_VALUE_TEXT; strcpy(v.text, value->valuestring); }
    else return segap_fail(why, ESP_ERR_INVALID_ARG, "value must be a number, yes or no, or a text of at most %u characters", (unsigned)sizeof v.text - 1);
    return s->send ? s->send(&t, &v, why) : segap_fail(why, ESP_ERR_NOT_SUPPORTED, "%s can't switch devices", s->title);
}

static esp_err_t do_key(const char *id, const segap_things_service_t *s, const cJSON *args, segap_why_t *why) {
    const char *hex = text_of(args, "key");
    size_t n = hex ? strlen(hex) : 1;
    uint8_t key[16];
    if (!s->key) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "%s has no keys", s->title);
    if (n && (n != 32 || strspn(hex, "0123456789abcdefABCDEF") != 32)) return segap_fail(why, ESP_ERR_INVALID_ARG, "A key has 32 digits 0-9 and a-f");
    for (size_t i = 0; i < n / 2; i++) key[i] = strtoul((char[3]){ hex[2 * i], hex[2 * i + 1], 0 }, NULL, 16);
    esp_err_t e = s->key(id, n ? key : NULL, why);
    memset(key, 0, sizeof key);
    __asm__ volatile("" : : "r"(key) : "memory");       // the compiler may not leave the wiping out
    return e;
}

esp_err_t segap_things_do(const char *what, const cJSON *args, bool by_server, segap_why_t *why) {
    static const char *const known[] = { "pair", "add", "set", "forget", "send", "key" };
    size_t k = 0;
    while (k < 6 && strcmp(known[k], what)) k++;
    if (!lock || k == 6) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device can't do that");
    if (k == 5 && by_server) return segap_fail(why, ESP_ERR_NOT_ALLOWED, "Keys can be set only on the device's own page");
    if (k == 0) return do_pair(args, why);
    const char *in = text_of(args, "id"), *via = text_of(args, "via");
    bool client = k == 5 && in && !strcmp(in, "client");
    const segap_things_service_t *s = via ? service(via, 0) : NULL;
    char id[20] = "client";
    if (!in || (!client && !things_id(in, s ? s->letter : n_services ? services[0]->letter : 'n', id)))
        return segap_fail(why, ESP_ERR_INVALID_ARG, "id must be a device's address, like 0e:5e:a1:00:00:51");
    if (!client) s = service(NULL, id[0]);
    if (!s) return segap_fail(why, ESP_ERR_NOT_FOUND, "There is no such service on this device");
    segap_thing_t t;
    if (k == 5 && !client && !segap_things_find(id, &t)) return segap_fail(why, ESP_ERR_NOT_FOUND, "Add the device to the list first");
    esp_err_t e = k == 1 ? do_add(id, s, args, why) : k == 2 ? do_set(id, s, args, by_server, why) : k == 3 ? do_forget(id, s, why) :
        k == 4 ? do_send(id, s, args, by_server, why) : do_key(id, s, args, why);
    if (e == ESP_OK && k >= 1 && k <= 3) changed(s->via);
    return e;
}
