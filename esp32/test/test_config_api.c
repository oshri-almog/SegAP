// The store on the device (config.c, plan.c) with a clock, flash, network and restart of our own: trials, steps, the planned restart,
// plans and events. Built by test/suites/cfg.sh: both files are included here, so that a restart can begin with empty memory.
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "config.inc"
#undef SPACE
#define guard plan_guard
#define lock plan_lock
#define load plan_load
#define save plan_save
#include "plan.inc"
#undef guard
#undef lock
#undef load
#undef save

// ---------------------------------------------------------------- the rest of the device
static int64_t clock_ms = 1000;
int64_t core_ms(void) { return clock_ms; }
void *core_psram(size_t n) { return malloc(n); }
static bool logs;
void segap_log(esp_log_level_t level, const char *tag, const char *format, ...) {
    va_list a;
    char t[400];
    va_start(a, format);
    vsnprintf(t, sizeof t, format, a);
    va_end(a);
    assert(!strstr(t, "secret") && !strstr(t, "field-pass"));
    if (logs) printf("%d %s: %s\n", level, tag, t);
}
static int flash_calls;
esp_err_t segap_flash_run(esp_err_t (*fn)(void *arg), void *arg) { assert(!*lock); flash_calls++; return fn(arg); }
static struct { int n; uint32_t flags; bool local; } event;
void segap_emit(segap_event_t id, const char *text, uint32_t flags, bool local) {
    assert(id == SEGAP_EVENT_CONFIG && strlen(text) == 64);
    event.n++;
    event.flags = flags;
    event.local = local;
}
static int restarts;
void segap_restart(const char *why, uint32_t delay_ms) { (void)why; (void)delay_ms; restarts++; }
static segap_ident_t ident = { .mac = { 0x0E, 0x5E, 0xA1, 0, 0, 2 }, .suffix = "0002" };
const segap_ident_t *segap_ident(void) { return &ident; }
static const segap_board_t the_board = { .id = "test", .radio = true, .usb_main = true, .eth_spi = { 20, 21, 22, 23, 51, -1 }, .gps = { 32, 33, NULL }, .sd = { .clk = -1 } };
const segap_board_t *segap_board(void) { return &the_board; }
bool segap_pin_ok(int gpio, bool output, segap_why_t *why) { (void)output; if (gpio == 24) snprintf(why->text, sizeof why->text, "it is wired to the USB port"); return gpio != 24; }
static segap_uplink_t uplink;
size_t segap_net_uplinks(segap_uplink_t *out, size_t max) { assert(max == SEGAP_UPLINKS); *out = uplink; return uplink.ip.addr ? 1 : 0; }
static char secrets[2][100];        // "srv.token", "wifi.last"
esp_err_t segap_secret_get(const char *name, char *buf, size_t size) { const char *s = secrets[name[0] == 'w']; snprintf(buf, size, "%s", s); return *s ? ESP_OK : ESP_ERR_NOT_FOUND; }
esp_err_t segap_secret_set(const char *name, const char *value) { snprintf(secrets[name[0] == 'w'], 100, "%s", value); return ESP_OK; }
static segap_safe_t safe;
static bool fw_trial;
void segap_update_status(segap_update_status_t *u) { memset(u, 0, sizeof *u); u->trial = fw_trial; }
static bool linked;                 // segap_usb's note is there
segap_safe_t segap_safe_mode(void) { return safe; }
esp_err_t segap_on_reset(const char *name) { assert(!strcmp(name, "segap_plan")); return ESP_OK; }
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *format, ...) { va_list a; va_start(a, format); vsnprintf(why->text, sizeof why->text, format, a); va_end(a); return e; }
uint32_t esp_random(void) { return (uint32_t)rand() << 8; }
int mbedtls_sha256(const unsigned char *in, size_t n, unsigned char out[32], int is224) {      // not one, but it tells texts apart
    (void)is224;
    uint64_t h = 1469598103934665603u;
    for (size_t i = 0; i < n; i++) h = (h ^ in[i]) * 1099511628211u;
    for (int i = 0; i < 32; i++) { out[i] = (unsigned char)(h >> 56); h = (h ^ (uint64_t)i) * 1099511628211u; }
    return 0;
}
static struct { char key[16]; uint8_t data[4000]; size_t n; } blobs[4];
esp_err_t nvs_open(const char *space, int mode, nvs_handle_t *h) { (void)mode; *h = strcmp(space, "segap_plan") ? 2 : 1; return *h == 1 || !strcmp(space, "segap_usb") ? ESP_OK : ESP_FAIL; }
esp_err_t nvs_erase_key(nvs_handle_t h, const char *key) { assert(h == 2 && !strcmp(key, "linked")); if (!linked) return ESP_ERR_NOT_FOUND; linked = false; return ESP_OK; }
void nvs_close(nvs_handle_t h) { (void)h; }
esp_err_t nvs_commit(nvs_handle_t h) { (void)h; return ESP_OK; }
static int blob(const char *key) { int i = 0; while (i < 3 && blobs[i].key[0] && strcmp(blobs[i].key, key)) i++; return i; }
esp_err_t nvs_get_blob(nvs_handle_t h, const char *key, void *out, size_t *n) { (void)h; int i = blob(key); if (!blobs[i].key[0] || blobs[i].n > *n) return ESP_ERR_NOT_FOUND; memcpy(out, blobs[i].data, *n = blobs[i].n); return ESP_OK; }
esp_err_t nvs_set_blob(nvs_handle_t h, const char *key, const void *in, size_t n) { (void)h; int i = blob(key); assert(n <= sizeof blobs[i].data); strcpy(blobs[i].key, key); memcpy(blobs[i].data, in, blobs[i].n = n); return ESP_OK; }

// ---------------------------------------------------------------- helpers
static void boot(void) {                // the memory is new, flash and NVS are what they were
    cfg_rules_wipe(store.doc); cfg_rules_wipe(store.pw); cfg_rules_wipe(store.back); cfg_rules_wipe(store.back_pw); cJSON_Delete(store.later);
    cfg_rules_wipe(store.next.doc); cfg_rules_wipe(store.next.pw); cJSON_Delete(store.next.later);
    memset(&store, 0, sizeof store);
    lock = editing = plan_lock = NULL;
    resumed = running = due = dirty = false;
    segap_plan_free(now);
    free(mem);
    now = NULL; mem = NULL; n_moves = 0; restarts = 0;
    memset(boards, 0, sizeof boards);
    ability = (segap_ability_t){ .radio_nets = 1 };
    assert(segap_cfg_start("SegAP-TEST") == ESP_OK);
    if (segap_safe_mode() == SEGAP_SAFE_2) segap_cfg_previous();
}
static void followers(void) { segap_cfg_follower(SEGAP_STEP_NET); segap_cfg_follower(SEGAP_STEP_BOARDS); segap_cfg_follower(SEGAP_STEP_TAILNET); }
static void fresh(void) {
    unlink(paths[0]); unlink(paths[1]);
    memset(blobs, 0, sizeof blobs);
    boot();
    followers();
    segap_cfg_tick();
}
static void seconds(int n) { while (n-- > 0) { clock_ms += 1000; segap_cfg_tick(); } }
static uint32_t number(void) { segap_plan_t *p = segap_plan_get(); uint32_t n = p->number; assert(!strcmp(p->rev, store.rev)); segap_plan_free(p); return n; }
#define NET3 (SEGAP_STEP_NET | SEGAP_STEP_BOARDS | SEGAP_STEP_TAILNET)
static void follow(uint32_t steps) { segap_cfg_step_done(steps, number()); }

typedef struct { const char *path, *json; } set_t;
static esp_err_t setter(cJSON *d, void *arg, segap_why_t *why) {        // one key, at most two levels deep: "esp32.usbPort"
    (void)why;
    const set_t *s = arg;
    char p[60];
    snprintf(p, sizeof p, "%s", s->path);
    char *dot = strchr(p, '.');
    cJSON *o = d;
    if (dot) { *dot = 0; o = cJSON_GetObjectItem(d, p); }
    cJSON_DeleteItemFromObject(o, dot ? dot + 1 : p);
    cJSON_AddItemToObject(o, dot ? dot + 1 : p, cJSON_Parse(s->json));
    return ESP_OK;
}
static char problem[200];
static esp_err_t change(const char *path, const char *json, segap_by_t by) {
    segap_cfg_result_t r;
    esp_err_t e = segap_cfg_edit(setter, &(set_t){ path, json }, by, &r);
    assert(!strcmp(r.rev, stored_rev()) && (e != ESP_OK || r.later == (store.next.doc != NULL)));
    if (e != ESP_ERR_INVALID_ARG && e != ESP_ERR_INVALID_STATE) assert(!r.problems);
    snprintf(problem, sizeof problem, "%s", r.problems ? r.problems->child->valuestring : "");
    cJSON_Delete(r.problems);
    return e;
}
static const char *name(void) { return cJSON_GetObjectItem(store.doc, "ssid")->valuestring; }
static const char *use(void) {
    const cJSON *u = cJSON_GetObjectItem(cJSON_GetObjectItem(cJSON_GetObjectItem(store.doc, "esp32"), "usbPort"), "use");
    return u ? u->valuestring : "console";
}
static bool warned(const char *text) {
    cJSON *list = cJSON_CreateArray();
    core_warn_config(list);
    const cJSON *w;
    bool yes = false;
    cJSON_ArrayForEach(w, list) yes |= strstr(w->valuestring, text) != NULL;
    cJSON_Delete(list);
    return yes;
}

// ---------------------------------------------------------------- tests
static void test_server(void) {
    fresh();
    assert(number() == 1 && !segap_cfg_trial_left() && !strcmp(name(), "SegAP-TEST"));
    event.n = 0;
    assert(change("ssid", "\"A\"", SEGAP_BY_SERVER) == ESP_OK && event.n == 1 && event.flags == SEGAP_CFG_HOTSPOT && !event.local && number() == 2);
    assert(segap_cfg_trial_left() == 120 && segap_cfg_trial_by() == SEGAP_BY_SERVER && segap_cfg_steps() == NET3);
    // while steps are open the time stands still, and nothing confirms
    segap_cfg_confirm(); seconds(200);
    assert(segap_cfg_trial_left() == 120);
    segap_cfg_step_done(NET3, 1);                       // of an older plan
    assert(segap_cfg_steps() == NET3);
    follow(SEGAP_STEP_NET | SEGAP_STEP_BOARDS); segap_cfg_confirm(); seconds(5);
    assert(segap_cfg_trial_left() == 120 && segap_cfg_steps() == SEGAP_STEP_TAILNET);
    follow(SEGAP_STEP_TAILNET); seconds(20);
    assert(segap_cfg_trial_left() == 100 && segap_cfg_keep() == ESP_ERR_INVALID_STATE);      // the page doesn't keep the server's
    segap_cfg_confirm(); seconds(1);
    assert(!segap_cfg_trial_left() && !strcmp(name(), "A"));
    boot();
    assert(!strcmp(name(), "A"));
    // nobody confirms: back, with its own plan and event
    followers(); segap_cfg_tick();
    event.n = 0;
    assert(change("ssid", "\"B\"", SEGAP_BY_SERVER) == ESP_OK);
    follow(NET3); seconds(119);
    assert(!strcmp(name(), "B") && segap_cfg_trial_left() == 1);
    seconds(1);
    assert(!strcmp(name(), "A") && event.n == 2 && event.local && event.flags == SEGAP_CFG_HOTSPOT && !segap_cfg_trial_left() && warned("no contact with the management server") && segap_cfg_steps() == NET3);
    follow(NET3);
    // a step that never closes: back after 15 minutes, no sooner
    assert(change("ssid", "\"C\"", SEGAP_BY_SERVER) == ESP_OK && !warned("taken back"));
    follow(SEGAP_STEP_NET | SEGAP_STEP_TAILNET); seconds(899);
    assert(!strcmp(name(), "C"));
    seconds(1);
    assert(!strcmp(name(), "A") && warned("the HaLow boards didn't follow"));
    // without a trial such a step is forgotten, and nothing happens
    seconds(901);
    assert(!segap_cfg_steps() && !strcmp(name(), "A"));
    // a restart that nobody planned
    assert(change("ssid", "\"D\"", SEGAP_BY_SERVER) == ESP_OK);
    boot();
    assert(!strcmp(name(), "A") && !segap_cfg_trial_left() && warned("the device restarted before"));
    // what can't cut anything off goes on no trial and opens no step
    followers(); segap_cfg_tick();
    assert(change("location", "{\"lat\":1,\"lon\":2}", SEGAP_BY_SERVER) == ESP_OK && !segap_cfg_trial_left() && !segap_cfg_steps());
    assert(change("esp32.gps", "{\"mode\":\"auto\"}", SEGAP_BY_SERVER) == ESP_OK && segap_cfg_trial_left() == 120 && !segap_cfg_steps());       // GPS: on trial, nobody to wait for
    segap_cfg_confirm(); seconds(1);
    assert(!segap_cfg_trial_left());
    // ESP-NOW: on trial, and the time stands still until it runs or has said why not. When updates come: no trial
    segap_cfg_follower(SEGAP_STEP_RADIO);
    assert(change("esp32.espnow", "{\"mode\":\"gateway\"}", SEGAP_BY_SERVER) == ESP_OK && segap_cfg_steps() == SEGAP_STEP_RADIO);
    seconds(60);
    assert(segap_cfg_trial_left() == 120);
    segap_cfg_step_done(SEGAP_STEP_RADIO, number() - 1);
    assert(segap_cfg_steps() == SEGAP_STEP_RADIO);
    follow(SEGAP_STEP_RADIO); segap_cfg_confirm(); seconds(1);
    assert(!segap_cfg_steps() && !segap_cfg_trial_left());
    assert(change("esp32.update", "{\"auto\":\"github\"}", SEGAP_BY_SERVER) == ESP_OK && !segap_cfg_trial_left() && !segap_cfg_steps());
    segap_plan_t *p = segap_plan_get();
    assert(p->espnow.mode == SEGAP_NOW_GATEWAY && p->update.mode == SEGAP_UPDATE_FROM_GITHUB && p->update.hour == 4);
    segap_plan_free(p);
}

static void test_page(void) {
    fresh();
    segap_cfg_result_t r;
    assert(change("ssid", "\"A\"", SEGAP_BY_PAGE_TRIAL) == ESP_OK && segap_cfg_trial_left() == 300 && segap_cfg_trial_by() == SEGAP_BY_PAGE_TRIAL && segap_cfg_keep() == ESP_ERR_INVALID_STATE);
    follow(NET3);
    segap_cfg_confirm(); seconds(2);                    // the agent's isn't the user's
    assert(segap_cfg_trial_left() == 298);
    assert(change("ssid", "\"X\"", SEGAP_BY_SERVER) == ESP_ERR_INVALID_STATE && change("ssid", "\"X\"", SEGAP_BY_BOARD) == ESP_ERR_INVALID_STATE && !strcmp(name(), "A"));
    assert(change("ssid", "\"B\"", SEGAP_BY_PAGE) == ESP_OK && segap_cfg_trial_left() == 300);         // one more: the same way back
    follow(NET3); seconds(300);
    assert(!strcmp(name(), "SegAP-TEST") && warned("nobody kept the change"));
    follow(NET3);
    assert(change("ssid", "\"A\"", SEGAP_BY_PAGE_TRIAL) == ESP_OK);
    follow(NET3);
    assert(segap_cfg_keep() == ESP_OK && !segap_cfg_trial_left());
    seconds(1);
    assert(change("ssid", "\"B\"", SEGAP_BY_SERVER) == ESP_OK && change("ssid", "\"C\"", SEGAP_BY_PAGE) == ESP_ERR_INVALID_STATE && change("ssid", "\"C\"", SEGAP_BY_PAGE_TRIAL) == ESP_ERR_INVALID_STATE);
    segap_cfg_undo("asked for on the setup page"); seconds(1);
    assert(!strcmp(name(), "A") && warned("asked for on the setup page"));
    follow(NET3);
    // the console ends any trial and keeps what is there
    assert(change("ssid", "\"B\"", SEGAP_BY_SERVER) == ESP_OK && change("channel", "1", SEGAP_BY_CONSOLE) == ESP_OK && !segap_cfg_trial_left() && !strcmp(name(), "B"));
    // the page without a trial, as in 0.2
    assert(change("ssid", "\"C\"", SEGAP_BY_PAGE) == ESP_OK && !segap_cfg_trial_left());
    boot();
    assert(!strcmp(name(), "C"));
    assert(segap_cfg_put(store.doc, "0", SEGAP_BY_PAGE, &r) == ESP_ERR_INVALID_VERSION);
}

#define JOB(j) "esp32.usbPort", "{\"use\":\"" j "\"}"
static void test_port(void) {
    fresh();
    // the page gives the port another job: the others follow, then the restart, which the trial survives once
    assert(change(JOB("boards"), SEGAP_BY_PAGE_TRIAL) == ESP_OK && segap_cfg_steps() == (SEGAP_STEP_NET | SEGAP_STEP_RESTART));
    seconds(30);
    assert(!restarts);
    follow(SEGAP_STEP_NET | SEGAP_STEP_RESTART); seconds(3);        // RESTART can't be closed before it happened
    assert(!restarts);
    seconds(1);
    assert(restarts == 1);
    seconds(5);
    assert(restarts == 1);
    boot();
    assert(!strcmp(use(), "boards") && segap_cfg_trial_left() == 300 && segap_cfg_trial_by() == SEGAP_BY_PAGE_TRIAL && segap_cfg_steps() == SEGAP_STEP_RESTART);
    followers();
    event.n = 0;
    seconds(1);
    assert(event.n == 1 && event.flags == SEGAP_CFG_PORTS && segap_cfg_steps() == (SEGAP_STEP_NET | SEGAP_STEP_RESTART) && segap_cfg_keep() == ESP_ERR_INVALID_STATE);
    follow(SEGAP_STEP_NET | SEGAP_STEP_RESTART);
    assert(!restarts && segap_cfg_keep() == ESP_OK);
    seconds(2);
    boot(); followers(); segap_cfg_tick();
    assert(!strcmp(use(), "boards") && !segap_cfg_trial_left() && !segap_cfg_steps());
    // a second restart, which nobody planned: back; and that needs a restart of its own, without a trial
    assert(change(JOB("network"), SEGAP_BY_SERVER) == ESP_OK);
    follow(SEGAP_STEP_NET); seconds(4);
    assert(restarts == 1);
    boot();
    assert(segap_cfg_trial_left() == 120 && segap_cfg_trial_by() == SEGAP_BY_SERVER);
    boot();
    assert(!strcmp(use(), "boards") && !segap_cfg_trial_left());
    followers(); segap_cfg_tick();
    assert(!segap_cfg_steps());                         // it starts with the old job at once
    // 0.2.1 reads the same file: bit 0 only, so it takes the way back. Here: the planned mark is there, and the other file is the old document
    assert(change(JOB("console"), SEGAP_BY_PAGE_TRIAL) == ESP_OK);
    follow(SEGAP_STEP_NET); seconds(4);
    uint8_t *data;
    size_t len;
    cfg_file_t f;
    assert(restarts == 1 && load_file(store.slot, &data, &len) && cfg_file_decode(data, len, &f) && f.trial && f.planned && (data[4] & 1));
    free(data);
    assert(load_file(!store.slot, &data, &len) && cfg_file_decode(data, len, &f) && !f.trial && strstr(f.doc, "boards"));
    free(data);
    // held: a computer is plugged in. The port says so, and everything goes back; the port stays what it is now, a console
    boot(); followers(); segap_cfg_tick();
    follow(NET3 | SEGAP_STEP_RESTART); segap_cfg_keep(); seconds(1);
    assert(!strcmp(use(), "console") && !segap_cfg_trial_left());
    assert(change(JOB("boards"), SEGAP_BY_CONSOLE) == ESP_OK && segap_cfg_trial_by() == SEGAP_BY_CONSOLE && segap_cfg_trial_left());     // also the console's: the port decides
    assert(change("ssid", "\"X\"", SEGAP_BY_PAGE) == ESP_ERR_INVALID_STATE);
    follow(SEGAP_STEP_NET); seconds(4);
    assert(restarts == 1);
    boot();
    segap_cfg_step_failed(SEGAP_STEP_RESTART, "A computer is plugged into the main USB port: unplug it, then switch again");      // before the first tick
    followers(); seconds(1);
    assert(!strcmp(use(), "console") && !segap_cfg_trial_left() && warned("A computer is plugged into the main USB port") && !(segap_cfg_steps() & SEGAP_STEP_RESTART));
    seconds(100);
    assert(!restarts);
    // the console's change, when the port does its job: kept without anybody
    assert(change(JOB("boards"), SEGAP_BY_CONSOLE) == ESP_OK);
    follow(SEGAP_STEP_NET); seconds(4); boot(); followers(); segap_cfg_tick();
    follow(SEGAP_STEP_NET | SEGAP_STEP_RESTART); seconds(1);
    assert(!segap_cfg_trial_left() && !strcmp(use(), "boards"));
    boot();
    assert(!strcmp(use(), "boards"));
    // taken back before the restart: none is needed
    followers(); segap_cfg_tick();
    assert(change(JOB("console"), SEGAP_BY_PAGE_TRIAL) == ESP_OK);
    segap_cfg_undo(""); seconds(1);
    assert(!strcmp(use(), "boards") && !(segap_cfg_steps() & SEGAP_STEP_RESTART));
    assert(change(JOB("console"), SEGAP_BY_PAGE_TRIAL) == ESP_OK);      // and the port may refuse before it
    segap_cfg_step_failed(SEGAP_STEP_RESTART, "not with this cable"); seconds(1);
    assert(!strcmp(use(), "boards") && !(segap_cfg_steps() & SEGAP_STEP_RESTART) && warned("not with this cable") && !restarts);
    // a failed job whose way back is a job too: the port is a console now, so one more restart
    assert(change(JOB("network"), SEGAP_BY_PAGE_TRIAL) == ESP_OK);
    follow(NET3); seconds(4); boot(); followers(); segap_cfg_tick();
    segap_cfg_step_failed(SEGAP_STEP_RESTART, "no memory"); seconds(1);
    assert(!strcmp(use(), "boards") && segap_cfg_steps() & SEGAP_STEP_RESTART && !segap_cfg_trial_left());
    seconds(60);                                        // the network doesn't follow: nobody waits for it for ever
    assert(restarts == 1);
    boot(); followers(); segap_cfg_tick();
    assert(!strcmp(use(), "boards") && !segap_cfg_steps() && !segap_cfg_trial_left());
    // the port never says anything
    assert(change(JOB("network"), SEGAP_BY_SERVER) == ESP_OK);
    follow(NET3); seconds(4); boot(); followers(); segap_cfg_tick(); follow(NET3); segap_cfg_confirm(); seconds(899);
    assert(!strcmp(use(), "network"));
    seconds(1);
    assert(!strcmp(use(), "boards") && warned("the main USB port didn't take its new job"));
    // with a new firmware on trial the restart would bring the old one back: not now, whoever asks. Everything else is changed as ever
    boot(); followers(); segap_cfg_tick();
    fw_trial = true;
    for (int by = SEGAP_BY_SERVER; by <= SEGAP_BY_CONSOLE; by++)
        assert(change(JOB("console"), (segap_by_t)by) == ESP_ERR_INVALID_STATE && strstr(problem, "firmware is still on trial") && !strcmp(use(), "boards") && !segap_cfg_steps());
    assert(change("ssid", "\"DURING\"", SEGAP_BY_SERVER) == ESP_OK && change("esp32.usbPort", "{\"use\":\"boards\",\"offerGateway\":true}", SEGAP_BY_SERVER) == ESP_OK);
    follow(NET3); segap_cfg_confirm(); seconds(60);
    assert(!restarts && !segap_cfg_trial_left());
    fw_trial = false;
    // in safe mode no job changes; it counts afterwards
    boot();
    safe = SEGAP_SAFE_1;
    boot(); followers(); segap_cfg_tick();
    assert(change(JOB("console"), SEGAP_BY_CONSOLE) == ESP_OK && !(segap_cfg_steps() & SEGAP_STEP_RESTART) && !segap_cfg_trial_left());
    safe = SEGAP_SAFE_NO;
    // safe mode 2: the document before the last change, in memory only
    assert(change("ssid", "\"OLD\"", SEGAP_BY_CONSOLE) == ESP_OK && change("ssid", "\"NEW\"", SEGAP_BY_CONSOLE) == ESP_OK);
    safe = SEGAP_SAFE_2;
    boot();
    segap_plan_t *p = segap_plan_get();
    assert(!strcmp(name(), "OLD") && !strcmp(p->seg[0].ssid, "OLD"));
    segap_plan_free(p);
    // the last one stays what is stored, and what is changed: by the server too. Nothing of it runs before safe mode is over
    cJSON *shown = segap_cfg_stored(NULL);
    assert(!strcmp(cJSON_GetObjectItem(shown, "ssid")->valuestring, "NEW"));
    cJSON_Delete(shown);
    uint32_t n = number();
    assert(change("channel", "1", SEGAP_BY_SERVER) == ESP_OK && change("channel", "3", SEGAP_BY_BOARD) == ESP_ERR_INVALID_STATE && !segap_cfg_trial_left() && !segap_cfg_steps());
    seconds(200);
    assert(number() == n && !strcmp(name(), "OLD") && !restarts);
    boot();                                             // it crashes again: still the old one
    assert(!strcmp(name(), "OLD"));
    safe = SEGAP_SAFE_NO;
    boot();
    assert(!strcmp(name(), "NEW") && cJSON_GetObjectItem(store.doc, "channel")->valueint == 1);
}

static void test_plan(void) {
    fresh();
    assert(change("usbLinks", "[{\"id\":\"u1\",\"serial\":\"0E5EA1000001\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"10.48.1.1\",\"peerIp\":\"10.48.1.2\"}]", SEGAP_BY_CONSOLE) == ESP_OK);
    cJSON *groups = cJSON_Duplicate(cJSON_GetObjectItem(store.doc, "groups"), true);
    cJSON_AddItemToObject(cJSON_GetArrayItem(groups, 0), "on", cJSON_Parse("[\"radio0\",\"wifi:u1\"]"));
    char *t = cJSON_PrintUnformatted(groups);
    assert(change("groups", t, SEGAP_BY_CONSOLE) == ESP_OK);
    cJSON_free(t); cJSON_Delete(groups);
    follow(NET3);
    segap_plan_t *p = segap_plan_get();
    assert(p->n_seg == 2 && p->seg[1].ip.addr == __builtin_bswap32(0x0A3182C1));     // 10.49.130.193
    uint32_t n = p->number;
    segap_plan_free(p);
    // the radio tells what it can: a plan only when something is different, and the rules know it from then on, also after a restart
    segap_ability_set(&(segap_ability_t){ .chip = 0x0D, .has_radio = true, .radio_nets = 1 });
    event.n = 0;
    flash_calls = 0;
    seconds(1);
    assert(event.n == 0 && flash_calls == 2 && number() == n);
    seconds(3);
    assert(flash_calls == 2);                           // once
    assert(change("bands", "[\"5g\"]", SEGAP_BY_PAGE) == ESP_ERR_INVALID_ARG);
    segap_ability_set(&(segap_ability_t){ .chip = 0x17, .has_radio = true, .band5 = true, .radio_nets = 1 });
    seconds(1);
    assert(change("bands", "[\"5g\"]", SEGAP_BY_PAGE) == ESP_OK);
    boot();
    p = segap_plan_get();
    assert(p->seg[0].band5);
    segap_plan_free(p);
    segap_ability_t a;
    segap_ability_get(&a);
    assert(a.chip == 0x17 && a.band5);
    followers(); segap_cfg_tick();
    // another radio is put in: the band isn't there any more. The document stays, and can be changed
    segap_ability_set(&(segap_ability_t){ .chip = 0x0D, .has_radio = true, .radio_nets = 1 });
    event.n = 0;
    n = number();
    seconds(1);
    assert(event.n == 1 && event.flags == (SEGAP_CFG_HOTSPOT | SEGAP_CFG_USB) && number() == n + 1 && segap_cfg_newer() && warned("The own radio (ESP32-C6) has 2.4 GHz only"));
    follow(NET3);
    assert(change("channel5", "40", SEGAP_BY_PAGE) == ESP_OK && change("bands", "[\"2g\"]", SEGAP_BY_PAGE) == ESP_OK && !segap_cfg_newer());
    follow(NET3);
    // a segment moves: another plan for the same revision, in its event the flags of the networks; no trial
    char rev[65];
    segap_cfg_rev(rev);
    uplink.ip.addr = __builtin_bswap32(0x0A318205); uplink.mask.addr = __builtin_bswap32(0xFFFFFF00);
    segap_plan_move("wifi:u1", "g1"); segap_plan_move("wifi:u1", "g1"); segap_plan_move("radio0", "g1");
    event.n = 0;
    seconds(1);
    p = segap_plan_get();
    assert(event.n == 1 && !strcmp(rev, store.rev) && !segap_cfg_trial_left() && p->seg[1].ip.addr == __builtin_bswap32(0x0A3181C1) && segap_cfg_steps() == NET3);
    segap_plan_free(p);
    boot();
    p = segap_plan_get();
    assert(p->seg[1].ip.addr == __builtin_bswap32(0x0A3181C1));          // remembered
    segap_plan_free(p);
    uplink.ip.addr = 0;
    // boards: the last eight
    segap_ability_board_t b = { .kind = "xiao", .client = true }, got;
    for (int i = 1; i <= 9; i++) { snprintf(b.serial, sizeof b.serial, "0E5EA100000%d", i); segap_ability_board_set(&b); }
    assert(!segap_ability_board_get("0E5EA1000001", &got) && segap_ability_board_get("0E5EA1000002", &got) && !strcmp(got.kind, "xiao"));
    seconds(1);
    boot();
    assert(segap_ability_board_get("0E5EA1000009", &got) && got.client && !got.halow_ap && !segap_ability_board_get(NULL, &got));
    // pins
    assert(change("esp32.gps", "{\"mode\":\"uart\",\"rx\":24}", SEGAP_BY_PAGE) == ESP_ERR_INVALID_ARG && change("esp32.gps", "{\"mode\":\"uart\",\"rx\":32}", SEGAP_BY_PAGE) == ESP_OK);
}

static void test_lost(void) {
    fresh();
    segap_cfg_result_t r;
    char ssid[33], password[65];
    assert(segap_cfg_set_wifi("Office", "secret-1", SEGAP_BY_CONSOLE, &r) == ESP_OK && !segap_cfg_last_wifi(ssid, password));
    segap_cfg_note_wifi("Office");
    strcpy(secrets[0], "token");
    unlink(paths[0]); unlink(paths[1]);
    linked = true;
    boot();                                             // the files are gone, but the device belongs to a server
    assert(!linked);                                    // and its HaLow boards get their links again
    segap_plan_t *p = segap_plan_get();
    assert(p->n_wifi == 1 && !strcmp(p->wifi[0].ssid, "Office") && !strcmp(p->wifi[0].password, "secret-1") && segap_cfg_wifi_password("Office", password) == ESP_OK);
    segap_plan_free(p);
    cJSON *shown = segap_cfg_get(NULL);
    char *t = cJSON_PrintUnformatted(shown);
    assert(!strstr(t, "secret-1"));
    cJSON_free(t); cJSON_Delete(shown);
    secrets[0][0] = secrets[1][0] = 0;
}

int main(int argc, char **argv) {
    (void)argv;
    setbuf(stdout, NULL);
    logs = argc > 1;
    test_server(); test_page(); test_port(); test_plan(); test_lost();
    boot();
    puts("config_api: all good");
}
