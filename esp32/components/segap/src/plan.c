// The plan in force, the abilities of this device and its boards (NVS), remembered subnets. plan_build.c makes the plan.
#include <string.h>
#include "plan_store.h"
#include "freertos/semphr.h"
#include "nvs.h"
#include "plan_build.h"
#include "sdkconfig.h"
#include "segap/board.h"
#include "text.h"

#define SPACE "segap_plan"

static SemaphoreHandle_t lock;          // short: everything below but mem and able
static segap_plan_t *now;
static segap_ability_t ability = { .radio_nets = 1 };
static segap_ability_board_t boards[8]; // the last one asked for or told comes first
static bool due, dirty;                 // a new plan is needed; ability or boards aren't written yet
static struct { char on[SEGAP_NAME], net[17]; } moves[4];
static int n_moves;
static plan_mem_t *mem;                 // only with the store's `editing` held
static cfg_ability_t able;
static bool running;                    // everything has started: segap_net can be asked

static void guard(bool on) { if (on) xSemaphoreTake(lock, portMAX_DELAY); else xSemaphoreGive(lock); }

// ---------------------------------------------------------------- NVS

typedef struct { const char *key; void *data; size_t len; bool write; } blob_t;
static esp_err_t blob_run(void *arg) {
    blob_t *b = arg;
    nvs_handle_t h;
    size_t n = b->len;
    esp_err_t e = nvs_open(SPACE, b->write ? NVS_READWRITE : NVS_READONLY, &h);
    if (e != ESP_OK) return e;
    if (b->write) {
        e = nvs_set_blob(h, b->key, b->data, n);
        if (e == ESP_OK) e = nvs_commit(h);
    } else {
        e = nvs_get_blob(h, b->key, b->data, &n);
        if (e == ESP_OK && n != b->len) e = ESP_ERR_INVALID_SIZE;       // another version's
    }
    nvs_close(h);
    return e;
}
static bool load(const char *key, void *data, size_t len) {
    if (segap_flash_run(blob_run, &(blob_t){ key, data, len, false }) == ESP_OK) return true;
    memset(data, 0, len);
    return false;
}
static void save(const char *key, void *data, size_t len) {
    esp_err_t e = segap_flash_run(blob_run, &(blob_t){ key, data, len, true });
    if (e != ESP_OK) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "%s can't be noted down: %s", key, esp_err_to_name(e));
}

void core_plan_start(void) {
    lock = xSemaphoreCreateMutex();
    mem = core_psram(sizeof *mem);
    if (mem) load("segs", mem, sizeof *mem);
    if (!load("ability", &ability, sizeof ability) || !ability.radio_nets) ability.radio_nets = 1;
    load("boards", boards, sizeof boards);
    for (int i = 0; i < 8; i++) boards[i].serial[12] = boards[i].kind[7] = 0;
    segap_on_reset(SPACE);
}

// ---------------------------------------------------------------- the plan

segap_plan_t *segap_plan_get(void) {
    if (!lock) return NULL;
    segap_plan_t *p = core_psram(sizeof *p);
    guard(true);
    bool ok = p && now;
    if (ok) *p = *now;
    guard(false);
    if (ok) return p;
    free(p);
    return NULL;
}

void segap_plan_free(segap_plan_t *p) {
    if (p) sg_wipe(p, sizeof *p);
    free(p);
}

static uint32_t host(esp_ip4_addr_t a) { return __builtin_bswap32(a.addr); }

// The subnets that the uplinks have now: a further network's new one avoids them
static void look_at_uplinks(plan_env_t *env) {
    if (!running) return;
    segap_uplink_t *u = core_psram(SEGAP_UPLINKS * sizeof *u);
    size_t n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0;
    for (size_t i = 0; i < n; i++) if (u[i].ip.addr && u[i].mask.addr) {
        env->taken[env->n_taken].ip = host(u[i].ip);
        env->taken[env->n_taken++].mask = host(u[i].mask);
    }
    free(u);
}

uint32_t core_plan_make(const cJSON *doc, const cJSON *pw, const char *rev, bool *same) {
    segap_plan_t *p = core_psram(sizeof *p);
    plan_mem_t *m = core_psram(sizeof *m);
    if (!p || !m || !mem) {
        free(p);
        free(m);
        segap_log(ESP_LOG_ERROR, SEGAP_LOG_CORE, "no memory for the new configuration: the old one goes on");
        return 0;
    }
    plan_env_t env = { .able = core_plan_able(), .mac_last = segap_ident()->mac[5] };
    look_at_uplinks(&env);
    *m = *mem;
    guard(true);
    for (int i = 0; i < n_moves; i++) if (plan_move(m, moves[i].on, moves[i].net)) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "an uplink uses the addresses of the network on %s: it gets others", moves[i].on);
    n_moves = 0;
    guard(false);
    plan_build(p, doc, pw, &env, m);
    strlcpy(p->rev, rev, sizeof p->rev);
    if (memcmp(m, mem, sizeof *m)) {
        *mem = *m;
        save("segs", mem, sizeof *mem);
    }
    free(m);
    guard(true);
    segap_plan_t *old = now;
    uint32_t number = old ? old->number : 0;
    p->number = number;
    bool equal = old && !memcmp(old, p, sizeof *p);     // both were zeroed first
    if (same) *same = equal;
    if (!same || !equal) {
        number++;
        p->number = number ? number : ++number;
        now = p;
        p = old;
    }
    guard(false);
    segap_plan_free(p);
    return number;
}

bool core_plan_due(void) {
    if (!lock) return false;
    running = true;                     // the first tick comes after the start
    guard(true);
    bool yes = due, write = dirty;
    segap_ability_t a = ability;
    segap_ability_board_t b[8];
    if (write) memcpy(b, boards, sizeof b);
    due = dirty = false;
    guard(false);
    if (write) {
        save("ability", &a, sizeof a);
        save("boards", b, sizeof b);
    }
    return yes;
}

void segap_plan_move(const char *on, const char *net_id) {
    if (!lock || !on || !net_id) return;
    guard(true);
    bool known = n_moves == 4;
    for (int i = 0; i < n_moves; i++) known |= !strcmp(moves[i].on, on) && !strcmp(moves[i].net, net_id);
    if (!known) {
        strlcpy(moves[n_moves].on, on, sizeof moves[0].on);
        strlcpy(moves[n_moves++].net, net_id, sizeof moves[0].net);
        due = true;
    }
    guard(false);
}

// ---------------------------------------------------------------- abilities

static const char *pin_problem(int gpio, bool output) {
    static segap_why_t why;             // with `editing` held: one at a time
    why.text[0] = 0;
    return segap_pin_ok(gpio, output, &why) ? NULL : why.text[0] ? why.text : "it isn't a free pin of this device's header";
}

static const char *chip_name(uint32_t chip) {       // esp_chip_id_t
    return chip == 0x0D ? "ESP32-C6" : chip == 0x17 ? "ESP32-C5" : chip == 0x14 ? "ESP32-C61" : chip == 0x05 ? "ESP32-C3" : chip == 0x0C ? "ESP32-C2" :
           chip == 0x02 ? "ESP32-S2" : chip == 0x09 ? "ESP32-S3" : chip ? "another chip" : "";
}

const cfg_ability_t *core_plan_able(void) {
    const segap_board_t *b = segap_board();
    guard(true);
    segap_ability_t a = ability;
    memset(&able, 0, sizeof able);
    for (int i = 0; i < 8; i++) if (boards[i].serial[0]) {
        strlcpy(able.board[i].serial, boards[i].serial, sizeof able.board[i].serial);
        strlcpy(able.board[i].kind, boards[i].kind, sizeof able.board[i].kind);
        for (char *c = able.board[i].kind; *c; c++) if (*c >= 'a' && *c <= 'z') *c -= 32;
        able.board[i].halow_client = boards[i].client && !boards[i].halow_ap;
    }
    guard(false);
    strlcpy(able.chip, chip_name(a.chip), sizeof able.chip);
    able.band5 = a.band5;
    able.isolate = a.isolate;
    able.radio_nets = a.radio_nets ? a.radio_nets : 1;
    able.usb_main = b->usb_main;
#ifndef CONFIG_ML_SUBNET_ROUTER
    able.no_routes = true;
#endif
    able.no_releases = !segap_ident()->release_repo[0];
    able.pin = pin_problem;
    able.eth.sclk = b->eth_spi.sclk;
    able.eth.mosi = b->eth_spi.mosi;
    able.eth.miso = b->eth_spi.miso;
    able.eth.cs = b->eth_spi.cs;
    able.eth.irq = b->eth_spi.irq;
    able.eth.rst = b->eth_spi.rst;
    const int8_t card[8] = { b->sd.clk, b->sd.mosi, b->sd.miso, b->sd.cs, b->sd.d1, b->sd.d2, b->sd.power, -1 };
    memset(able.card, -1, sizeof able.card);
    if (b->sd.clk >= 0) memcpy(able.card, card, sizeof card);
    return &able;
}

void segap_ability_set(const segap_ability_t *a) {
    if (!lock) return;
    guard(true);
    if (a->chip != ability.chip || a->has_radio != ability.has_radio || a->band5 != ability.band5 || a->radio_nets != ability.radio_nets || a->isolate != ability.isolate) {
        ability.chip = a->chip;
        ability.has_radio = a->has_radio;
        ability.band5 = a->band5;
        ability.radio_nets = a->radio_nets ? a->radio_nets : 1;
        ability.isolate = a->isolate;
        due = dirty = true;
    }
    guard(false);
}

void segap_ability_get(segap_ability_t *out) {
    *out = (segap_ability_t){ .radio_nets = 1 };
    if (!lock) return;
    guard(true);
    *out = ability;
    guard(false);
}

static int board_at(const char *serial) {
    for (int i = 0; serial && *serial && i < 8; i++) if (!strcmp(boards[i].serial, serial)) return i;
    return -1;
}

void segap_ability_board_set(const segap_ability_board_t *b) {
    if (!lock || !b->serial[0]) return;
    guard(true);
    int i = board_at(b->serial);
    bool known = i >= 0 && boards[i].wifi == b->wifi && boards[i].halow_ap == b->halow_ap && boards[i].mesh == b->mesh && boards[i].client == b->client && !strcmp(boards[i].kind, b->kind);
    if (!known) {
        segap_ability_board_t x = { .wifi = b->wifi, .halow_ap = b->halow_ap, .mesh = b->mesh, .client = b->client };
        strlcpy(x.serial, b->serial, sizeof x.serial);
        strlcpy(x.kind, b->kind, sizeof x.kind);
        if (i < 0) i = 7;               // the one that was told the longest ago goes
        memmove(&boards[1], &boards[0], (size_t)i * sizeof boards[0]);
        boards[0] = x;
        due = dirty = true;             // due: what the rules say about the document in force may be different now
    }
    guard(false);
}

bool segap_ability_board_get(const char *serial, segap_ability_board_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return false;
    guard(true);
    int i = board_at(serial);
    if (i >= 0) *out = boards[i];
    guard(false);
    return i >= 0;
}
