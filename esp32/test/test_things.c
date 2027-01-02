// test/run.sh things: the list of sensors and switches: things.c and things_list.c with a pretended service and file system
#include <assert.h>
#include <math.h>
#include <setjmp.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static const char *here(const char *p) { assert(!strncmp(p, "/sg/", 4)); return p + 4; }
static bool disk_full;
static FILE *pc_fopen(const char *p, const char *mode) { return disk_full && *mode == 'w' ? NULL : fopen(here(p), mode); }
static int pc_rename(const char *a, const char *b) { char x[40]; snprintf(x, sizeof x, "%s", here(a)); return rename(x, here(b)); }
#define fopen pc_fopen
#define rename pc_rename
#include "things.c"
#undef fopen
#undef rename

static int64_t clock_us = 1000000, limit_us;
static jmp_buf back;
static bool in_flash;
static uint32_t notified;
static void (*body)(void *);
static char log_text[2000], reset_name[40];
static int writes;

int64_t esp_timer_get_time(void) { return clock_us; }
SemaphoreHandle_t xSemaphoreCreateMutex(void) { static struct pc_sem m; m = (struct pc_sem){ true, 1 }; return &m; }
int xSemaphoreTake(SemaphoreHandle_t s, uint32_t ms) { (void)ms; assert(s->free == 1); s->free = 0; return 1; }
int xSemaphoreGive(SemaphoreHandle_t s) { assert(!s->free); s->free = 1; return 1; }
static void open_lock(void) { assert(!lock || lock->free); }         // nothing is called with the lock held
void xTaskNotifyGive(TaskHandle_t t) { assert(t); open_lock(); notified++; }
static void pass(uint32_t ms) {
    clock_us += ms == portMAX_DELAY ? 1000000000LL : ms * 1000LL;
    if (clock_us >= limit_us) { clock_us = limit_us; longjmp(back, 1); }
}
uint32_t ulTaskNotifyTake(int clear, uint32_t ms) {
    (void)clear;
    uint32_t n = notified;
    notified = 0;
    if (!n) pass(ms);
    return n;
}
void vTaskDelay(uint32_t ms) { pass(ms); }
int xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *t, int caps) {
    (void)stack; (void)arg; (void)prio; (void)caps;
    assert(!strcmp(name, "sg_things") && !body);
    body = fn;
    *t = (TaskHandle_t)&body;
    return 1;
}
static void run(int s) { limit_us = clock_us + s * 1000000LL; if (body && !setjmp(back)) body(NULL); clock_us = limit_us; }
esp_err_t segap_flash_run(esp_err_t (*fn)(void *), void *arg) { open_lock(); in_flash = true; writes += fn == write_file; esp_err_t e = fn(arg); in_flash = false; return e; }
esp_err_t segap_on_reset(const char *name) { strcpy(reset_name, name); return ESP_OK; }
void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) {
    va_list a;
    (void)level; (void)tag;
    open_lock();
    va_start(a, format);
    size_t n = strlen(log_text);
    vsnprintf(log_text + n, sizeof log_text - n, format, a);
    va_end(a);
}
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *format, ...) {
    va_list a;
    va_start(a, format);
    vsnprintf(why->text, sizeof why->text, format, a);
    va_end(a);
    return e;
}

// ---------------------------------------------------------------- a service

static int paired = -1, changes, n_keys;
static char keys[4][20], sent[160];
static uint8_t last_key[16];
static esp_err_t send_result, key_result;
static esp_err_t t_pair(uint32_t s, segap_why_t *why) { (void)why; open_lock(); paired = (int)s; return ESP_OK; }
static esp_err_t t_send(const segap_thing_t *t, const segap_value_t *v, segap_why_t *why) {
    (void)why;
    open_lock();
    snprintf(sent, sizeof sent, "%s %s %d %g %s", t->name, v->name, v->kind, v->number, v->text);
    return send_result;
}
static bool t_has_key(const char *id) { open_lock(); for (int i = 0; i < n_keys; i++) if (!strcmp(keys[i], id)) return true; return false; }
static esp_err_t t_key(const char *id, const uint8_t key[16], segap_why_t *why) {
    (void)why;
    open_lock();
    if (key_result) return key_result;
    for (int i = 0; i < n_keys; i++) if (!strcmp(keys[i], id)) memmove(keys[i], keys[--n_keys], 20);
    if (key) { strcpy(keys[n_keys++], id); memcpy(last_key, key, 16); }
    return ESP_OK;
}
static bool t_check(const segap_thing_t *t, segap_why_t *why) {
    open_lock();
    if (strlen(t->id) != 14) { segap_fail(why, ESP_ERR_INVALID_ARG, "address"); return false; }
    if (strcmp(t->format, "raw") && strcmp(t->format, "segap")) { segap_fail(why, ESP_ERR_INVALID_ARG, "format"); return false; }
    return true;
}
static void t_changed(void) { open_lock(); changes++; }
static cJSON *t_status(void) { open_lock(); cJSON *o = cJSON_CreateObject(); cJSON_AddStringToObject(o, "via", "espnow"); return o; }
static const segap_things_service_t svc = { "espnow", "ESP-NOW", 'n', t_pair, t_send, t_key, t_has_key, t_check, t_changed, t_status };

static segap_why_t why;
static esp_err_t ask(const char *what, const char *args, bool by_server) {
    cJSON *a = cJSON_Parse(args);
    assert(a);
    why.text[0] = 0;
    esp_err_t e = segap_things_do(what, a, by_server, &why);
    assert(!e == !*why.text || e == send_result || e == key_result);
    cJSON_Delete(a);
    return e;
}
static cJSON *all(size_t max, bool values) { return segap_things_json(max, values); }
static const cJSON *dev(const cJSON *o, int i) { return cJSON_GetArrayItem(cJSON_GetObjectItem(o, "devices"), i); }
static const cJSON *of(const cJSON *o, const char *k) { const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k); assert(v); return v; }
static bool is(const cJSON *o, const char *k, const char *s) { const cJSON *v = of(o, k); return s ? cJSON_IsString(v) && !strcmp(v->valuestring, s) : cJSON_IsNull(v); }
static double num(const cJSON *o, const char *k) { const cJSON *v = of(o, k); assert(cJSON_IsNumber(v)); return v->valuedouble; }

static segap_thing_report_t rep(int n, double value) {
    segap_thing_report_t r = { .via = "espnow", .format = "raw", .rssi = -60, .battery = -1, .n = 1, .raw = (const uint8_t *)"\1\xff", .raw_n = 2 };
    sprintf(r.id, "n:0e5ea100%04x", n);
    strcpy(r.v[0].name, "temp");
    strcpy(r.v[0].unit, "°C");
    r.v[0].number = value;
    return r;
}

static void test_words(void) {
    char id[20];
    assert(things_id("n:0E5EA1000051", 0, id) && !strcmp(id, "n:0e5ea1000051"));
    assert(things_id("0e:5E:a1:00-00:51", 'n', id) && !strcmp(id, "n:0e5ea1000051"));
    assert(things_id("z:0011223344556677", 0, id) && things_id("0e5ea1000051", 'n', id));
    assert(!things_id("0e5ea1000051", 0, id) && !things_id("n:0e5ea100005", 'n', id) && !things_id("", 'n', id) && !things_id("n:", 0, id) && !things_id("n:0e5ea10000512", 0, id)
           && !things_id("n:00112233445566778899aabbccddeeff", 0, id) && !things_id("../../etc", 'n', id) && !things_id("7:0e5ea1000051", 'n', id));
    assert(things_text_ok("Gärten 1 \xF0\x9F\x8C\xB1", 32) && !things_text_ok("", 32) && !things_text_ok("a\nb", 32) && !things_text_ok("\xC3", 32) && !things_text_ok("\xC0\x80", 32)
           && !things_text_ok("\xED\xA0\x80", 32) && !things_text_ok("\xC2\x85", 32) && !things_text_ok("\x7f", 32) && !things_text_ok("abcd", 3) && things_text_ok("abc", 3) && !things_text_ok("\xF4\x90\x80\x80", 9));
    assert(things_name_ok("a.b_c-9") && !things_name_ok("") && !things_name_ok("a b") && !things_name_ok("123456789012345678901234"));
}

static void test_seen(void) {
    segap_thing_report_t r = rep(1, 21.5);
    segap_things_seen(&r);
    clock_us += 12000000;
    cJSON *o = all(128, true);
    const cJSON *d = dev(o, 0), *v = cJSON_GetArrayItem(of(d, "values"), 0);
    assert(is(d, "id", "n:0e5ea1000001") && is(d, "via", "espnow") && is(d, "name", "") && cJSON_IsFalse(of(d, "listed")) && is(d, "format", "raw") && is(d, "why", NULL) && is(d, "battery", NULL)
           && num(d, "rssi") == -60 && num(d, "lastS") == 12 && num(d, "heard") == 1 && is(d, "raw", "01ff") && is(v, "name", "temp") && is(v, "unit", "°C") && num(v, "value") == 21.5 && num(v, "ageS") == 12);
    assert(cJSON_IsFalse(of(o, "more")) && cJSON_GetArraySize(of(o, "services")) == 1);
    cJSON_Delete(o);
    o = all(128, false);
    assert(!cJSON_GetObjectItem(dev(o, 0), "values") && !cJSON_GetObjectItem(dev(o, 0), "raw"));
    cJSON_Delete(o);

    // what comes over the air is cleaned
    r = rep(1, 0);
    r.n = 6;
    strcpy(r.v[0].name, "a b<script>");
    r.v[0].kind = SEGAP_VALUE_BOOL;
    r.v[0].number = 7;
    strcpy(r.v[0].unit, "\xC3");
    r.v[1] = (segap_value_t){ .name = "nan", .number = NAN };
    r.v[2] = (segap_value_t){ .name = "inf", .number = INFINITY };
    r.v[3] = (segap_value_t){ .name = "bad", .kind = SEGAP_VALUE_TEXT, .text = "x\ny" };
    r.v[4] = (segap_value_t){ .name = "", .number = 1 };
    r.v[5] = (segap_value_t){ .name = "good", .kind = SEGAP_VALUE_TEXT, .text = "ok" };
    memset(r.v[5].name + 4, 0, 1);
    r.lost = 3;
    r.battery = 88;
    segap_things_seen(&r);
    o = all(1, true);
    d = dev(o, 0);
    const cJSON *a = of(d, "values");
    assert(cJSON_GetArraySize(a) == 3 && num(d, "lost") == 3 && num(d, "battery") == 88);
    assert(is(cJSON_GetArrayItem(a, 1), "name", "a_b_script_") && cJSON_IsTrue(of(cJSON_GetArrayItem(a, 1), "value")) && is(cJSON_GetArrayItem(a, 1), "unit", "") && is(cJSON_GetArrayItem(a, 2), "value", "ok"));
    cJSON_Delete(o);

    // more names than places: the oldest goes
    for (int i = 0; i < 20; i++) {
        r = rep(1, i);
        sprintf(r.v[0].name, "v%d", i);
        clock_us += 1000;
        segap_things_seen(&r);
    }
    o = all(1, true);
    a = of(dev(o, 0), "values");
    assert(cJSON_GetArraySize(a) == 16);
    int there = 0;
    for (int i = 0; i < 16; i++) there += is(cJSON_GetArrayItem(a, i), "name", "temp") || is(cJSON_GetArrayItem(a, i), "name", "v19");
    assert(there == 1);
    cJSON_Delete(o);

    r = rep(2, 1);
    r.doubtful = true;
    segap_things_seen(&r);              // nobody listed: no trace
    assert(list.n == 1);
}

static void test_do(void) {
    segap_thing_t t;
    assert(ask("dance", "{}", false) == ESP_ERR_NOT_SUPPORTED);
    assert(ask("pair", "{\"via\":\"espnow\",\"seconds\":120}", true) == ESP_OK && paired == 120);
    assert(ask("pair", "{\"via\":\"espnow\",\"seconds\":121}", false) == ESP_ERR_INVALID_ARG && ask("pair", "{\"via\":\"espnow\"}", false) == ESP_ERR_INVALID_ARG && ask("pair", "{\"via\":\"x\",\"seconds\":1}", false) == ESP_ERR_NOT_FOUND
           && ask("pair", "{\"seconds\":1}", false) == ESP_ERR_NOT_FOUND);

    assert(ask("add", "{\"id\":\"n:0e5ea1000001\"}", false) == ESP_ERR_INVALID_ARG);        // no name
    assert(ask("add", "{\"id\":\"n:0e5ea1000001\",\"name\":\"a\\nb\"}", false) == ESP_ERR_INVALID_ARG);
    assert(ask("add", "{\"id\":\"n:0e5ea1000001\",\"name\":\"Garden\",\"format\":\"xml\"}", false) == ESP_ERR_INVALID_ARG && !strcmp(why.text, "format"));
    assert(ask("add", "{\"id\":\"q:0e5ea1000001\",\"name\":\"Garden\"}", false) == ESP_ERR_NOT_FOUND);
    assert(ask("add", "{\"id\":\"n:0011223344556677\",\"name\":\"Garden\"}", false) == ESP_ERR_INVALID_ARG);
    assert(!changes && !segap_things_find("n:0e5ea1000001", &t));
    assert(ask("add", "{\"id\":\"n:0e5ea1000001\",\"name\":\"Garden\",\"fields\":\"temp:f32\"}", true) == ESP_OK && changes == 1);
    assert(segap_things_find("n:0e5ea1000001", &t) && !strcmp(t.name, "Garden") && !strcmp(t.format, "raw") && !strcmp(t.fields, "temp:f32") && !t.send && !t.every_min);
    assert(ask("add", "{\"id\":\"n:0e5ea1000001\",\"name\":\"Again\"}", false) == ESP_ERR_INVALID_STATE);
    assert(ask("add", "{\"id\":\"0E:5E:A1:00:00:51\",\"name\":\"Door\",\"format\":\"segap\"}", false) == ESP_OK && segap_things_find("n:0e5ea1000051", &t));
    segap_thing_t l[4];
    assert(segap_things_listed("espnow", l, 4) == 2 && segap_things_listed("zigbee", l, 4) == 0 && segap_things_listed("espnow", l, 1) == 1);

    assert(ask("set", "{\"id\":\"n:0e5ea1000051\",\"send\":true}", true) == ESP_ERR_NOT_ALLOWED);
    assert(ask("set", "{\"id\":\"n:0e5ea1000051\",\"everyMin\":10,\"name\":\"Gate\"}", true) == ESP_OK && segap_things_find("n:0e5ea1000051", &t) && t.every_min == 10 && !strcmp(t.name, "Gate"));
    assert(ask("set", "{\"id\":\"n:0e5ea1000051\",\"everyMin\":-1}", false) == ESP_ERR_INVALID_ARG && ask("set", "{\"id\":\"n:0e5ea1000051\",\"send\":1}", false) == ESP_ERR_INVALID_ARG
           && ask("set", "{\"id\":\"n:0e5ea1000051\",\"name\":\"123456789012345678901234567890123\"}", false) == ESP_ERR_INVALID_ARG && ask("set", "{\"id\":\"n:0e5ea1000099\"}", false) == ESP_ERR_NOT_FOUND);

    assert(ask("send", "{\"id\":\"n:0e5ea1000051\",\"name\":\"relay\",\"value\":true}", true) == ESP_ERR_NOT_ALLOWED && !*sent);
    assert(ask("send", "{\"id\":\"n:0e5ea1000051\",\"name\":\"relay\",\"value\":true}", false) == ESP_OK && !strcmp(sent, "Gate relay 1 1 "));
    assert(ask("set", "{\"id\":\"n:0e5ea1000051\",\"send\":true}", false) == ESP_OK);
    assert(ask("send", "{\"id\":\"n:0e5ea1000051\",\"name\":\"level\",\"value\":2.5}", true) == ESP_OK && !strcmp(sent, "Gate level 0 2.5 "));
    assert(ask("send", "{\"id\":\"n:0e5ea1000051\",\"name\":\"text\",\"value\":\"on\"}", true) == ESP_OK && !strcmp(sent, "Gate text 2 0 on"));
    assert(ask("send", "{\"id\":\"n:0e5ea1000051\",\"name\":\"text\",\"value\":null}", false) == ESP_ERR_INVALID_ARG && ask("send", "{\"id\":\"n:0e5ea1000051\",\"name\":\"a b\",\"value\":1}", false) == ESP_ERR_INVALID_ARG
           && ask("send", "{\"id\":\"n:0e5ea1000077\",\"name\":\"a\",\"value\":1}", false) == ESP_ERR_NOT_FOUND);
    assert(ask("send", "{\"id\":\"n:0e5ea1000051\",\"name\":\"a\",\"value\":1e999}", false) == ESP_ERR_INVALID_ARG);

    assert(ask("key", "{\"id\":\"n:0e5ea1000051\",\"key\":\"000102030405060708090a0b0c0d0eFF\"}", true) == ESP_ERR_NOT_ALLOWED && !n_keys);
    assert(ask("key", "{\"id\":\"n:0e5ea1000051\",\"key\":\"000102030405060708090a0b0c0d0eFF\"}", false) == ESP_OK && last_key[0] == 0 && last_key[1] == 1 && last_key[15] == 255);
    assert(ask("key", "{\"id\":\"n:0e5ea1000051\",\"key\":\"00010203\"}", false) == ESP_ERR_INVALID_ARG && ask("key", "{\"id\":\"n:0e5ea1000051\",\"key\":\" +0102030405060708090a0b0c0d0eFF\"}", false) == ESP_ERR_INVALID_ARG
           && ask("key", "{\"id\":\"n:0e5ea1000051\"}", false) == ESP_ERR_INVALID_ARG && ask("key", "{\"id\":\"n:0e5ea1000077\",\"key\":\"\"}", false) == ESP_ERR_NOT_FOUND);
    assert(ask("key", "{\"id\":\"client\",\"via\":\"espnow\",\"key\":\"000102030405060708090a0b0c0d0e0f\"}", false) == ESP_OK && !strcmp(keys[1], "client"));
    assert(ask("key", "{\"id\":\"client\",\"via\":\"espnow\",\"key\":\"\"}", false) == ESP_OK && n_keys == 1);
    assert(ask("key", "{\"id\":\"client\",\"key\":\"\"}", false) == ESP_ERR_NOT_FOUND);

    cJSON *o = all(128, false);
    assert(is(dev(o, 0), "name", "Garden") && is(dev(o, 1), "name", "Gate") && cJSON_IsTrue(of(dev(o, 1), "key")) && cJSON_IsTrue(of(dev(o, 1), "send")) && cJSON_IsFalse(of(dev(o, 0), "key")) && is(dev(o, 1), "lastS", NULL));
    char *text = cJSON_PrintUnformatted(o);
    assert(!strstr(text, "000102"));
    cJSON_free(text);
    cJSON_Delete(o);

    // a doubtful frame changes only `why`
    segap_thing_report_t r = rep(0x51, 99);
    r.doubtful = true;
    r.why = "The key is wrong";
    segap_things_seen(&r);
    o = all(128, true);
    assert(is(dev(o, 1), "why", "The key is wrong") && num(dev(o, 1), "heard") == 0 && is(dev(o, 1), "lastS", NULL) && !cJSON_GetArraySize(of(dev(o, 1), "values")));
    cJSON_Delete(o);

    // silent: twice the time that was expected
    clock_us += 19 * 60000000LL;
    o = all(128, false);
    assert(cJSON_IsFalse(of(dev(o, 1), "silent")) && cJSON_IsFalse(of(dev(o, 0), "silent")));
    cJSON_Delete(o);
    clock_us += 2 * 60000000LL;
    o = all(128, false);
    assert(cJSON_IsTrue(of(dev(o, 1), "silent")) && cJSON_IsFalse(of(dev(o, 0), "silent")));
    cJSON_Delete(o);
}

static void test_file(void) {
    assert(!strcmp(reset_name, "/sg/things.json") && !writes);
    run(1);
    assert(writes == 1);
    ask("set", "{\"id\":\"n:0e5ea1000051\",\"name\":\"Gate 2\"}", false);
    run(5);
    ask("set", "{\"id\":\"n:0e5ea1000051\",\"name\":\"Gate 3\"}", false);
    run(5);
    // the task starts anew with each run() here, so at most one more
    assert(writes <= 3);
    run(30);
    things_list_t l = { .alloc = psram };
    char *text = NULL;
    assert(segap_flash_run(read_file, &text) == ESP_OK && strstr(text, "Gate 3") && !strstr(text, "0001020304"));
    assert(things_load(&l, text, 5) == 2 && l.n == 2 && !strcmp(l.item[0]->t.name, "Garden") && !strcmp(l.item[0]->t.fields, "temp:f32") && l.item[1]->t.send && l.item[1]->t.every_min == 10 && l.item[1]->listed);
    free(text);
    while (l.n) things_remove(&l, l.item[0]->t.id);
    assert(things_load(&l, "{\"devices\":[1,{\"id\":\"n:1\"},{\"id\":\"n:0e5ea1000001\",\"via\":\"espnow\",\"name\":\"\",\"format\":\"raw\"},"
        "{\"id\":\"n:0e5ea1000002\",\"via\":\"espnow\",\"name\":\"x\",\"format\":\"raw\",\"everyMin\":1e9},{\"id\":\"n:0e5ea1000002\",\"via\":\"espnow\",\"name\":\"y\",\"format\":\"raw\"}]}", 5) == 1 && !l.item[0]->t.every_min);
    assert(things_load(&l, "{\"devi", 5) == -1 && things_load(&l, "", 5) == -1 && things_load(&l, "[]", 5) == -1);
    things_remove(&l, "n:0e5ea1000002");

    disk_full = true;
    int w = writes;
    log_text[0] = 0;
    ask("set", "{\"id\":\"n:0e5ea1000051\",\"name\":\"Gate 4\"}", false);
    run(150);
    assert(writes == w + 3);
    char *first = strstr(log_text, "can't be stored");
    assert(first && !strstr(first + 1, "can't be stored"));         // said once, not every minute
    disk_full = false;
    run(70);
}

static void test_many(void) {
    char args[100];
    for (int i = 0; i < 300; i++) {     // pairing in a street full of sensors
        segap_thing_report_t r = rep(0x1000 + i, i);
        clock_us += 1000;
        segap_things_seen(&r);
    }
    assert(list.n == 128 && things_count(&list) == 2);
    cJSON *o = all(64, true);
    assert(cJSON_IsTrue(of(o, "more")) && cJSON_GetArraySize(of(o, "devices")) == 64 && is(dev(o, 2), "id", "n:0e5ea100112b") && is(dev(o, 0), "name", "Garden"));
    cJSON_Delete(o);
    for (int i = 0; i < 70; i++) {
        sprintf(args, "{\"id\":\"n:0e5ea1002%03x\",\"name\":\"S%d\"}", i, i);
        assert(ask("add", args, false) == (i < 62 ? ESP_OK : ESP_ERR_INVALID_STATE));
    }
    assert(list.n == 128 && things_count(&list) == 64);
    key_result = ESP_FAIL;
    assert(ask("forget", "{\"id\":\"n:0e5ea1000051\"}", false) == ESP_FAIL && things_count(&list) == 64);      // its key is still there
    key_result = ESP_OK;
    assert(ask("forget", "{\"id\":\"n:0e5ea1000051\"}", false) == ESP_OK && !n_keys && things_count(&list) == 63 && ask("forget", "{\"id\":\"n:0e5ea1000051\"}", false) == ESP_ERR_NOT_FOUND);
    while (list.n) { snprintf(args, sizeof args, "{\"id\":\"%s\"}", list.item[list.n / 2]->t.id); assert(ask("forget", args, false) == ESP_OK); }
}

int main(void) {
    unlink("things.json");
    cJSON *o = segap_things_json(5, true);      // the page may ask before the start
    assert(cJSON_IsFalse(of(o, "more")));
    cJSON_Delete(o);
    assert(ask("pair", "{\"via\":\"espnow\",\"seconds\":1}", false) == ESP_ERR_NOT_SUPPORTED && segap_things_register(&svc) == ESP_ERR_INVALID_STATE);
    assert(segap_things_start() == ESP_OK && segap_things_register(&svc) == ESP_OK);
    test_words();
    test_seen();
    test_do();
    test_file();
    test_many();
    printf("the list of devices: fine\n");
}
