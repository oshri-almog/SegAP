// ESP-NOW over the radio's lane, as a service of segap/things.h: gateway for sensors and switches, or client that sends this device's own
// values. The radio only sends and receives (esp32/radio/main/segap_now_cp.c); formats, keys and counters are here. See segap/espnow.h, FORMAT.md.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lane_wire.h"
#include "now_formats.h"
#include "nvs.h"
#include "segap_int.h"

#define VIA        "espnow"
#define TAG        SEGAP_LOG_RADIO
#define SPACE      "segap_now"          // NVS: "keys", "rx", "tx", "client"
#define CLIENT     "client"             // the id of this device's own key
#define READ_MS    100
#define STEP_MS    60000
#define GRACE_MS   30000                // a trouble that mostly passes by itself is "starting" for that long, then "failed"
#define ASK_MS     2000                 // the wanted state again when the radio said nothing,
#define RETRY_MS   10000                // and when it said that it can't
#define RX_MS      300000               // sensors' counters are stored that often: a power cut lets at most these messages be repeated
#define SAME_MS    1000                 // plain messages have no counter: the same one within this time is a repetition
#define COMMAND_MS 4500
#define REPEAT_MS  700                  // a command without an answer is sent again
#define TRIES      3
#define CLOCK_MAX  4000000000LL         // s, the year 2096: a false clock must not use up our counter, which never goes back
#define LOST_MAX   100                  // a larger gap in the counter is a restart of the sensor, which goes on at its stored number
#define OUT_MAX    8                    // messages for 16 values with the longest texts
#define WIFI_NOT_STARTED 0x3002         // ESP_ERR_WIFI_NOT_STARTED, as the radio sends it

_Static_assert(SEAL_MAX == LANE_NOW_SEND_MAX, "one length for both");

typedef enum { OFF, NO_RADIO, WAITING, RADIO_OLD, PAUSED, STARTING, RUNNING, FAILED } state_t;
static const char *const words[] = { "off", "no_radio", "waiting", "radio_old", "paused", "starting", "running", "failed" };
typedef struct { uint32_t number; int mode; bool accept_all, long_range, json; uint8_t to[6]; uint16_t every_s; uint8_t n_fields; char fields[16][32]; } cfg_t;
typedef struct { uint8_t mac[6], key[16]; uint32_t rx; } known_t;      // rx: the last counter heard from it, 0 = none
typedef struct __attribute__((packed)) { uint8_t mac[6], key[16]; } key_rec_t;
typedef struct __attribute__((packed)) { uint8_t mac[6]; uint32_t rx; } rx_rec_t;
typedef enum { FREE, FOR_CLIENT, FOR_COMMAND } purpose_t;

static SemaphoreHandle_t lock, one, answered;       // one: one command at a time; answered: something happened to it
// ---------------- under lock
static TaskHandle_t task;
static cfg_t cfg;
static bool cfg_news, list_news, step_open;
static int64_t step_at, pair_until;
static known_t *keys;                   // SEGAP_THINGS_LISTED places
static int n_keys;
static uint8_t client_key[16];
static bool has_client, rx_news;
static uint32_t tx_next, tx_stored;     // our own counter, one for all keys
static bool tx_timed;
static struct { state_t state; char why[160]; uint8_t mac[6], channel; uint32_t heard, lost, sent, failed; } shown;
static struct { uint16_t id; purpose_t what; int64_t at; } flying[LANE_NOW_UNDER_WAY];
static uint16_t last_id;
static struct { bool on, arrived, done; uint8_t mac[6]; uint32_t counter; esp_err_t refused; } command;
// ---------------- the task's own
typedef struct {
    uint8_t body[LANE_BODY_MAX], inside[SEAL_INSIDE];
    segap_thing_report_t report;
    segap_thing_t list[SEGAP_THINGS_LISTED];
    segap_value_t values[SEGAP_THING_VALUES];
    struct { uint8_t n, m[SEAL_MAX]; } out[OUT_MAX];
    struct { uint8_t mac[6]; uint32_t hash; int64_t at; } last[32];
} work_t;
static work_t *work;
static cfg_t mine;
static uint8_t wanted[sizeof(lane_now_state_t) + LANE_NOW_MACS * 6];       // as it was sent last
static size_t n_wanted;
static int64_t asked_at, open_since, trouble_at, rx_at, due, again_at;
static uint8_t macs[LANE_NOW_MACS][6];
static int n_macs, last_at, n_out, out_at, tries;
static uint16_t number;
static uint32_t starts;
static bool told, client_flies, client_fails;
static lane_now_state_answer_t answer;

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }
static void take(void) { xSemaphoreTake(lock, portMAX_DELAY); }
static void give(void) { xSemaphoreGive(lock); }
static void *psram(size_t n) { return heap_caps_calloc(1, n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }

static bool mac_of(const char *id, uint8_t mac[6]) {
    if (strlen(id) != 14 || id[0] != 'n' || id[1] != ':' || strspn(id + 2, "0123456789abcdef") != 12) return false;
    for (int i = 0; i < 6; i++) mac[i] = strtoul((char[3]){ id[2 + 2 * i], id[3 + 2 * i], 0 }, NULL, 16);
    return true;
}

// ---------------------------------------------------------------- what is stored

typedef struct { const char *name; void *data; size_t n; } blob_t;

static esp_err_t write_blobs(void *arg) {       // up to an entry without a name; n 0 removes
    nvs_handle_t h;
    esp_err_t e = nvs_open(SPACE, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    for (const blob_t *b = arg; b->name && e == ESP_OK; b++) {
        e = b->n ? nvs_set_blob(h, b->name, b->data, b->n) : nvs_erase_key(h, b->name);
        if (!b->n && e == ESP_ERR_NVS_NOT_FOUND) e = ESP_OK;
    }
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static esp_err_t read_blobs(void *arg) {        // n: room, then what was there
    nvs_handle_t h;
    esp_err_t e = nvs_open(SPACE, NVS_READONLY, &h);
    for (blob_t *b = arg; b->name; b++) if (e != ESP_OK || nvs_get_blob(h, b->name, b->data, &b->n) != ESP_OK) b->n = 0;
    if (e == ESP_OK) nvs_close(h);
    return ESP_OK;
}

static known_t *key_of(const uint8_t mac[6]) {
    for (int i = 0; i < n_keys; i++) if (!memcmp(keys[i].mac, mac, 6)) return &keys[i];
    return NULL;
}

static bool load(void) {
    typedef struct { key_rec_t k[SEGAP_THINGS_LISTED]; rx_rec_t r[SEGAP_THINGS_LISTED]; } file_t;
    file_t *f = psram(sizeof *f);
    keys = psram(SEGAP_THINGS_LISTED * sizeof *keys);
    if (!f || !keys) { free(f); return false; }
    blob_t b[] = { { "keys", f->k, sizeof f->k }, { "rx", f->r, sizeof f->r }, { "tx", &tx_stored, sizeof tx_stored }, { CLIENT, client_key, sizeof client_key }, { 0 } };
    segap_flash_run(read_blobs, b);
    for (size_t i = 0; i < b[0].n / sizeof(key_rec_t); i++) {
        memcpy(keys[i].mac, f->k[i].mac, 6);
        memcpy(keys[i].key, f->k[i].key, 16);
        for (size_t k = 0; k < b[1].n / sizeof(rx_rec_t); k++) if (!memcmp(f->r[k].mac, keys[i].mac, 6)) keys[i].rx = f->r[k].rx;
    }
    n_keys = b[0].n / sizeof(key_rec_t);
    // Without a stored one: anywhere, so that a key that was in use before a reset hardly meets its old numbers; the clock lifts it above them
    if (b[2].n != sizeof tx_stored) { tx_stored = 0; tx_next = esp_random() >> 2; }
    else tx_next = tx_stored;
    has_client = b[3].n == sizeof client_key;
    seal_wipe(f, sizeof *f);
    free(f);
    return true;
}

static esp_err_t store_rx(bool with_keys) {
    typedef struct { key_rec_t k[SEGAP_THINGS_LISTED]; rx_rec_t r[SEGAP_THINGS_LISTED]; uint8_t client[16]; } file_t;
    file_t *f = psram(sizeof *f);
    if (!f) return ESP_ERR_NO_MEM;
    take();
    int n = n_keys;
    for (int i = 0; i < n; i++) {
        memcpy(f->k[i].mac, keys[i].mac, 6);
        memcpy(f->k[i].key, keys[i].key, 16);
        memcpy(f->r[i].mac, keys[i].mac, 6);
        f->r[i].rx = keys[i].rx;
    }
    memcpy(f->client, client_key, 16);
    bool client = has_client;
    rx_news = false;
    give();
    blob_t b[] = { { "rx", f->r, n * sizeof(rx_rec_t) }, { "keys", f->k, n * sizeof(key_rec_t) }, { CLIENT, f->client, client ? 16 : 0 }, { 0 } };
    if (!with_keys) b[1].name = NULL;
    esp_err_t e = segap_flash_run(write_blobs, b);
    seal_wipe(f, sizeof *f);
    free(f);
    return e;
}

// The number for one message of ours: never given out twice, also not after a restart
static bool next_counter(uint32_t *out) {
    int64_t t = segap_time_ms();
    take();
    if (!tx_timed && t) {
        if (t / 1000 > tx_next && t / 1000 < CLOCK_MAX) tx_next = t / 1000;
        tx_timed = true;
    }
    uint32_t c = tx_next;
    bool ok = c < UINT32_MAX - SEAL_AHEAD, store = ok && c >= tx_stored;
    if (ok) tx_next++;
    give();
    if (!store) { *out = c; return ok; }
    uint32_t ahead = c + SEAL_AHEAD;
    blob_t b[] = { { "tx", &ahead, sizeof ahead }, { 0 } };
    if (segap_flash_run(write_blobs, b) != ESP_OK) return false;
    take();
    if (ahead > tx_stored) tx_stored = ahead;
    give();
    *out = c;
    return true;
}

// ---------------------------------------------------------------- sending

static esp_err_t send_to(const uint8_t mac[6], const uint8_t *m, size_t n, purpose_t what) {
    uint8_t b[sizeof(lane_now_send_t) + LANE_NOW_SEND_MAX];
    int i = 0;
    take();
    while (i < LANE_NOW_UNDER_WAY && flying[i].what) i++;
    lane_now_send_t h = { .id = ++last_id };
    if (i < LANE_NOW_UNDER_WAY) { flying[i].id = h.id; flying[i].what = what; flying[i].at = now_ms(); }
    give();
    if (i == LANE_NOW_UNDER_WAY) return ESP_ERR_NO_MEM;
    memcpy(h.mac, mac, 6);
    memcpy(b, &h, sizeof h);
    memcpy(b + sizeof h, m, n);
    esp_err_t e = segap_lane_send(LANE_CH_ESPNOW, LANE_NOW_SEND, b, sizeof h + n);
    if (e == ESP_OK) return e;
    take();
    if (flying[i].id == h.id) flying[i].what = FREE;
    give();
    return e;
}

static void client_result(bool ok) {
    client_flies = false;
    if (ok) { out_at++; tries = 0; client_fails = false; return; }
    again_at = now_ms() + 300;
    if (++tries < TRIES) return;
    tries = 0;
    out_at = n_out;                     // the next ones have newer values
    client_fails = true;
}

// How a message of ours ended. In the task
static void landed(int i, uint8_t result, esp_err_t error) {
    take();
    purpose_t what = flying[i].what;
    flying[i].what = FREE;
    if (result == LANE_SENT_OK) shown.sent++;
    else shown.failed++;
    bool wake = what == FOR_COMMAND && command.on;
    if (wake) {
        if (result == LANE_SENT_OK) command.arrived = true;
        else if (result == LANE_SENT_REFUSED) command.refused = error ? error : ESP_FAIL;
    }
    give();
    if (wake && result == LANE_SENT_REFUSED) xSemaphoreGive(answered);
    if (what == FOR_CLIENT) client_result(result == LANE_SENT_OK);
}

static void on_sent(const uint8_t *b, size_t n) {
    lane_now_sent_t s;
    if (n < sizeof s) return;
    memcpy(&s, b, sizeof s);
    take();
    int i = 0;
    while (i < LANE_NOW_UNDER_WAY && !(flying[i].what && flying[i].id == s.id)) i++;
    give();
    if (i < LANE_NOW_UNDER_WAY) landed(i, s.result, s.error);
}

static void look_for_lost(int64_t now, bool all) {
    for (int i = 0; i < LANE_NOW_UNDER_WAY; i++) {
        take();
        bool late = flying[i].what && (all || now - flying[i].at > LANE_NOW_ANSWER_MS);
        give();
        if (late) landed(i, LANE_SENT_NOT_HEARD, ESP_OK);
    }
}

// ---------------------------------------------------------------- what the radio is to do

static bool pairing(int64_t now) {
    take();
    bool on = pair_until > now;
    give();
    return on;
}

static void read_list(void) {
    take();
    bool news = list_news;
    list_news = false;
    give();
    if (!news) return;
    size_t n = segap_things_listed(VIA, work->list, SEGAP_THINGS_LISTED);
    n_macs = 0;
    for (size_t i = 0; i < n; i++) n_macs += mac_of(work->list[i].id, macs[n_macs]);
}

static void drive_radio(int64_t now) {
    if (!segap_lane_can(LANE_CAN_ESPNOW)) { n_wanted = 0; told = false; open_since = 0; return; }
    uint32_t s = segap_lane_starts();
    if (s != starts) {                  // the radio has restarted and knows nothing
        starts = s;
        n_wanted = 0;
        look_for_lost(now, true);
    }
    uint8_t b[sizeof wanted];
    bool gateway = mine.mode == SEGAP_NOW_GATEWAY;
    lane_now_state_t h = { .number = number, .count = gateway ? n_macs : 0, .flags = mine.mode == SEGAP_NOW_OFF ? 0 : LANE_NOW_ON | (mine.long_range ? LANE_NOW_LONG_RANGE : 0) |
        (gateway && (mine.accept_all || pairing(now)) ? LANE_NOW_ALL : 0) };
    size_t n = sizeof h + h.count * 6u;
    memcpy(b, &h, sizeof h);
    memcpy(b + sizeof h, macs, h.count * 6u);
    bool same = n == n_wanted && !memcmp(b, wanted, n);
    if (same && ((told && !answer.error) || now - asked_at < (told ? RETRY_MS : ASK_MS))) return;
    if (!same) {
        if (told || !open_since) open_since = now;      // since then the radio owes an answer
        told = false;
    }
    h.number = ++number;
    memcpy(b, &h, sizeof h);
    asked_at = now;
    n_wanted = segap_lane_send(LANE_CH_ESPNOW, LANE_NOW_STATE, b, n) == ESP_OK ? n : 0;
    memcpy(wanted, b, n);
}

static void on_state(const uint8_t *b, size_t n) {
    lane_now_state_answer_t a;
    if (n < sizeof a) return;
    memcpy(&a, b, sizeof a);
    if (a.number != number) return;     // to an older question
    answer = a;
    told = true;
    take();
    memcpy(shown.mac, a.mac, 6);
    shown.channel = a.channel;
    give();
}

// ---------------------------------------------------------------- gateway: what others say

static bool repeated(const uint8_t mac[6], const uint8_t *m, size_t n, int64_t now) {
    uint32_t hash = 2166136261u;
    for (size_t i = 0; i < n; i++) hash = (hash ^ m[i]) * 16777619u;
    int i = 0, size = sizeof work->last / sizeof *work->last;
    while (i < size && memcmp(work->last[i].mac, mac, 6)) i++;
    if (i == size) {
        i = last_at;
        last_at = (last_at + 1) % size;
        memcpy(work->last[i].mac, mac, 6);
        work->last[i].at = 0;
    }
    bool same = work->last[i].at && work->last[i].hash == hash && now - work->last[i].at < SAME_MS;
    work->last[i].hash = hash;
    work->last[i].at = now;
    return same;
}

static void doubt(segap_thing_report_t *r, const char *why) { r->why = why; r->doubtful = true; }

// An acknowledgement ends the command it names
static void on_ack(const uint8_t mac[6], uint32_t counter) {
    take();
    bool mine_ = command.on && !memcmp(command.mac, mac, 6) && command.counter == counter;
    if (mine_) command.done = true;
    give();
    if (mine_) xSemaphoreGive(answered);
}

// false: nothing to show
static bool on_sealed(segap_thing_report_t *r, const lane_now_frame_t *f, const uint8_t *m) {
    seal_head_t h;
    uint8_t key[16];
    if (!seal_head(m, f->length, &h)) { doubt(r, "It sends messages that aren't in the format segap"); return true; }
    if (memcmp(h.mac, f->mac, 6)) { doubt(r, "It sends messages that another device has made"); return true; }
    take();
    known_t *k = key_of(f->mac);
    uint32_t rx = k ? k->rx : 0;
    if (k) memcpy(key, k->key, sizeof key);
    give();
    if (!k) { r->why = "No key"; return true; }
    int n = seal_open(key, m, f->length, work->inside);
    bool fresh = n >= 0 && h.counter > rx;
    if (fresh) {
        take();
        k = key_of(f->mac);
        fresh = k && !memcmp(k->key, key, sizeof key);      // not if somebody has just typed another one
        if (fresh) { k->rx = h.counter; rx_news = true; }
        give();
    }
    seal_wipe(key, sizeof key);
    if (n < 0) { doubt(r, "The key is wrong, or the message was changed on its way"); return true; }
    if (h.counter == rx) return false;  // sensors may send each message several times
    if (!fresh) {
        doubt(r, "Its counter went back: an old message was repeated, or the device was erased. Then give it a new key");
        return h.counter < rx;
    }
    r->secure = true;
    uint32_t gap = h.counter - rx - 1;
    if (rx && gap < LOST_MAX) r->lost = gap;
    if (h.type == SEAL_ACK && n == 4) on_ack(f->mac, seal_u32(work->inside));
    else if (h.type == SEAL_VALUES) {
        int count = now_sealed(work->inside, n, r->v);
        if (count < 0) r->why = "Its message is damaged inside: look at the sensor's program";
        else r->n = count;
    } else return false;
    return true;
}

static void on_frame(const lane_now_frame_t *f, const uint8_t *m, int64_t now) {
    segap_thing_report_t *r = &work->report;
    segap_thing_t t;
    segap_why_t why = { "" };
    seal_head_t h;
    memset(r, 0, sizeof *r);
    snprintf(r->id, sizeof r->id, "n:%02x%02x%02x%02x%02x%02x", f->mac[0], f->mac[1], f->mac[2], f->mac[3], f->mac[4], f->mac[5]);
    bool listed = segap_things_find(r->id, &t);
    if (!f->length || (!listed && !mine.accept_all && !pairing(now))) return;
    r->via = VIA;
    r->rssi = f->rssi;
    r->battery = -1;
    r->raw = m;
    r->raw_n = f->length;
    int n = -1;
    if (listed) r->format = t.format;
    else r->format = seal_head(m, f->length, &h) ? "segap" : (n = now_json(m, f->length, r->v)) >= 0 ? "json" : "raw";
    if (!strcmp(r->format, "segap")) {
        if (!on_sealed(r, f, m)) return;
    } else {
        if (repeated(f->mac, m, f->length, now)) return;
        if (!strcmp(r->format, "json")) {
            if (n < 0) n = now_json(m, f->length, r->v);
            if (n < 0) r->why = "Its message isn't a JSON object";
        } else n = now_raw(listed ? t.fields : "", m, f->length, r->v, &why);
        r->n = n > 0 ? n : 0;
        if (*why.text) r->why = why.text;
    }
    for (int i = 0; i < r->n; i++) {
        const segap_value_t *v = &r->v[i];
        if (!strcmp(v->name, "battery") && v->kind == SEGAP_VALUE_NUMBER && v->number >= 0 && v->number <= 100) r->battery = v->number;
    }
    segap_things_seen(r);
    take();
    shown.heard++;
    give();
}

static void on_frames(const uint8_t *b, size_t n, int64_t now) {
    lane_now_frames_t h;
    lane_now_frame_t f;
    if (n < sizeof h || mine.mode != SEGAP_NOW_GATEWAY) return;
    memcpy(&h, b, sizeof h);
    take();
    shown.lost += h.lost + h.limited;
    give();
    for (size_t at = sizeof h; h.count && n - at >= sizeof f; h.count--) {
        memcpy(&f, b + at, sizeof f);
        at += sizeof f;
        if (f.length > n - at) return;
        on_frame(&f, b + at, now);
        at += f.length;
    }
}

// ---------------------------------------------------------------- client: what this device says

static bool value_of(const char *name, const cJSON *project, segap_value_t *v) {
    memset(v, 0, sizeof *v);
    snprintf(v->name, sizeof v->name, "%s", name);
    if (!strncmp(name, "project.", 8)) {
        const cJSON *p = cJSON_GetObjectItemCaseSensitive(project, name + 8);
        snprintf(v->name, sizeof v->name, "%s", name + 8);
        v->kind = cJSON_IsBool(p) ? SEGAP_VALUE_BOOL : cJSON_IsString(p) ? SEGAP_VALUE_TEXT : SEGAP_VALUE_NUMBER;
        v->number = cJSON_IsBool(p) ? cJSON_IsTrue(p) : cJSON_IsNumber(p) ? p->valuedouble : 0;
        if (!cJSON_IsString(p)) return cJSON_IsBool(p) || cJSON_IsNumber(p);
        return snprintf(v->text, sizeof v->text, "%s", p->valuestring) < (int)sizeof v->text;      // a longer one could be cut within a letter
    }
    if (!strcmp(name, "uptimeS")) { v->number = now_ms() / 1000; return true; }
    if (!strcmp(name, "memoryKB")) { v->number = heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024; return true; }
    if (!strcmp(name, "lat") || !strcmp(name, "lon")) {
        segap_location_t l;
        bool may = segap_location_public(&l);
        if (may) v->number = name[1] == 'a' ? l.lat : l.lon;
        return may;
    }
    if (!strcmp(name, "clients")) {
        segap_segment_t *s = psram(SEGAP_SEGS * sizeof *s);
        size_t n = s ? segap_net_segments(s, SEGAP_SEGS) : 0;
        for (size_t i = 0; i < n; i++) v->number += s[i].clients;
        free(s);
        return true;
    }
    if (!strcmp(name, "rssi")) {        // of the Wi-Fi uplink
        segap_uplink_t *u = psram(SEGAP_UPLINKS * sizeof *u);
        size_t n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0;
        for (size_t i = 0; i < n; i++) if (!strcmp(u[i].name, "wifi") && u[i].up) v->number = u[i].rssi;
        strcpy(v->unit, "dBm");
        free(u);
        return v->number != 0;
    }
    segap_uplink_t u;
    bool on = segap_net_current(&u);
    if (!strcmp(name, "online")) { v->kind = SEGAP_VALUE_BOOL; v->number = on; return true; }
    if (strcmp(name, "uplink")) return false;
    v->kind = SEGAP_VALUE_TEXT;
    snprintf(v->text, sizeof v->text, "%s", on ? u.name : "");
    return true;
}

static void prepare(void) {
    static const char usual[][32] = { "online", "uplink", "uptimeS", "clients" };
    const char (*f)[32] = mine.n_fields ? (const char (*)[32])mine.fields : usual;
    int n = 0, n_f = mine.n_fields ? mine.n_fields : 4, at = 0;
    bool project = false;
    uint8_t key[16];
    seal_head_t h = { .type = SEAL_VALUES };
    for (int i = 0; i < n_f; i++) project |= !strncmp(f[i], "project.", 8);
    cJSON *p = project ? segap_project_telemetry() : NULL;
    for (int i = 0; i < n_f; i++) n += value_of(f[i], p, &work->values[n]);
    cJSON_Delete(p);
    memcpy(h.mac, answer.mac, 6);
    take();
    memcpy(key, client_key, sizeof key);
    give();
    n_out = out_at = tries = 0;
    while (n_out < OUT_MAX) {
        size_t k = mine.json ? now_pack_json(work->values, n, &at, (char *)work->out[n_out].m) : now_pack_sealed(work->values, n, &at, work->inside);
        if (k && !mine.json) k = next_counter(&h.counter) ? seal_close(key, &h, work->inside, k, work->out[n_out].m) : 0;
        if (!k) break;
        work->out[n_out++].n = k;
    }
    seal_wipe(key, sizeof key);
}

static void be_client(int64_t now) {
    if (mine.mode != SEGAP_NOW_CLIENT || shown.state != RUNNING || client_flies) return;
    if (out_at == n_out) {
        if (now < due) return;
        due = now + mine.every_s * 1000;
        prepare();
    }
    if (out_at == n_out || now < again_at) return;
    client_flies = send_to(mine.to, work->out[out_at].m, work->out[out_at].n, FOR_CLIENT) == ESP_OK;
}

// ---------------------------------------------------------------- how it stands

// Tells it, and closes the step of a change of the settings
static void judge(int64_t now) {
    segap_lane_status_t l;
    char t[160] = "";
    bool passes = false;                // a trouble that may end by itself
    state_t s = RUNNING;
    segap_lane_status(&l);
    take();
    bool no_key = mine.mode == SEGAP_NOW_CLIENT && !mine.json && !has_client;
    state_t was = shown.state;
    give();
    if (mine.mode == SEGAP_NOW_OFF) s = OFF;
    else if (l.state == SEGAP_LANE_OFF) s = PAUSED, strcpy(t, "The link to the radio's own functions stays off for this start. The log says why");
    else if (l.state == SEGAP_LANE_NO_RADIO) s = NO_RADIO, strcpy(t, "This device has no radio, or it doesn't work");
    else if (l.state == SEGAP_LANE_WAITING) s = WAITING;
    else if (l.state == SEGAP_LANE_OLD || (l.state == SEGAP_LANE_UP && !(l.abilities & LANE_CAN_ESPNOW))) s = RADIO_OLD, strcpy(t, "The radio needs new firmware: System, Updates");
    else if (no_key) s = FAILED, strcpy(t, "Type the key that the other gateway has for this device");
    else if (l.state == SEGAP_LANE_SILENT || (!told && !(was == RUNNING && now - open_since < ASK_MS))) passes = true, strcpy(t, "The radio doesn't answer");
    else if (told && answer.error == WIFI_NOT_STARTED) passes = true, strcpy(t, "Wi-Fi isn't running on the radio");
    else if (told && answer.error) passes = true, snprintf(t, sizeof t, "ESP-NOW doesn't start on the radio (error 0x%x)", (unsigned)answer.error);
    else if (told && answer.channel > 14) passes = true, snprintf(t, sizeof t, "The radio is at 5 GHz, on channel %u. ESP-NOW needs 2.4 GHz", answer.channel);
    else if (client_fails) snprintf(t, sizeof t, "The other gateway doesn't answer. It must be in range and on this device's channel, %u", answer.channel);
    if (!passes) trouble_at = 0;
    else {
        if (!trouble_at) trouble_at = now;
        s = now - trouble_at < GRACE_MS ? STARTING : FAILED;
        if (s == STARTING) t[0] = 0;
    }
    take();
    bool news = s != shown.state;
    shown.state = s;
    strlcpy(shown.why, t, sizeof shown.why);
    // Not while there is news: the step may be that one's, and this is how the settings before stand
    bool done = step_open && !cfg_news && ((s != WAITING && s != STARTING && (s != RUNNING || told)) || now - step_at > STEP_MS);
    if (done) step_open = false;
    give();
    if (done) segap_cfg_step_done(SEGAP_STEP_RADIO, mine.number);
    if (!news) return;
    if (s == RUNNING) segap_log(ESP_LOG_INFO, TAG, "ESP-NOW runs as %s on channel %u", mine.mode == SEGAP_NOW_GATEWAY ? "gateway" : "client", answer.channel);
    else segap_log(*t ? ESP_LOG_WARN : ESP_LOG_INFO, TAG, "ESP-NOW: %s%s%s", words[s], *t ? ": " : "", t);
}

// ---------------------------------------------------------------- the task

static void read_cfg(void) {
    cfg_t was = mine;
    take();
    bool news = cfg_news;
    if (news) mine = cfg;
    cfg_news = false;
    give();
    was.number = mine.number;
    if (!news || !memcmp(&was, &mine, sizeof was)) return;     // something else of the settings has changed
    n_out = out_at = tries = 0;
    client_fails = false;
    due = again_at = 0;
}

static void store_counters(int64_t now, bool all) {
    take();
    bool news = rx_news;
    give();
    if (!news || (!all && rx_at && now - rx_at < RX_MS)) return;
    rx_at = now;
    if (store_rx(false) != ESP_OK) segap_log(ESP_LOG_WARN, TAG, "ESP-NOW: the sensors' counters can't be stored");
}

static bool finished(void) {
    take();
    bool end = mine.mode == SEGAP_NOW_OFF && !cfg_news;        // news: switched on again, or a step to close
    if (end) task = NULL;
    give();
    return end;
}

static void round_trip(void) {
    uint8_t kind;
    size_t n = sizeof work->body;
    esp_err_t e = segap_lane_read(LANE_CH_ESPNOW, &kind, work->body, &n, READ_MS);
    int64_t now = now_ms();
    if (e == ESP_OK) {
        if (kind == (LANE_NOW_FRAMES | LANE_ANSWER)) on_frames(work->body, n, now);
        else if (kind == (LANE_NOW_SEND | LANE_ANSWER)) on_sent(work->body, n);
        else if (kind == (LANE_NOW_STATE | LANE_ANSWER)) on_state(work->body, n);
    } else if (e != ESP_ERR_TIMEOUT) vTaskDelay(pdMS_TO_TICKS(READ_MS));
    read_cfg();
    read_list();
    look_for_lost(now, false);
    drive_radio(now);
    judge(now);
    be_client(now);
    store_counters(now, false);
}

static void espnow_task(void *arg) {
    for (bool first = true;; first = false) {
        round_trip();
        if (first) segap_starting(NULL);
        if (mine.mode == SEGAP_NOW_OFF) {
            store_counters(now_ms(), true);
            if (finished()) break;
        }
    }
    vTaskDeleteWithCaps(NULL);
}

// Follows the configuration: starts the task, or tells it. Called at the start and from the event.
static void follow(void) {
    segap_plan_t *p = segap_plan_get();
    if (!p) return;
    cfg_t c = { .number = p->number, .mode = p->espnow.mode, .accept_all = p->espnow.accept_all, .long_range = p->espnow.long_range, .json = p->espnow.format == SEGAP_NOW_AS_JSON,
                .every_s = p->espnow.every_s ? p->espnow.every_s : 60, .n_fields = p->espnow.n_fields };
    memcpy(c.to, p->espnow.to, 6);
    memcpy(c.fields, p->espnow.fields, sizeof c.fields);
    segap_plan_free(p);
    const char *off = NULL;
    if (c.mode != SEGAP_NOW_OFF) {
        if (!segap_safe_allows(VIA)) off = segap_safe_mode() != SEGAP_SAFE_NO ? "ESP-NOW stays off in safe mode" : "ESP-NOW stays off: the device kept restarting while it was being started";
        else if (!work && !(work = psram(sizeof *work))) off = "ESP-NOW stays off: not enough free memory. Restart the device";
    }
    take();
    cfg = c;
    cfg_news = list_news = true;        // a task that was about to end sees it and stays
    step_open = true;
    step_at = now_ms();
    bool begin = c.mode != SEGAP_NOW_OFF && !off && !task;
    give();
    if (begin) segap_starting(VIA);
    take();
    if (begin && !task) {
        rx_at = trouble_at = 0;
        if (xTaskCreateWithCaps(espnow_task, "sg_espnow", 8192, NULL, 5, &task, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) {
            task = NULL;
            off = "ESP-NOW stays off: not enough free memory. Restart the device";
        }
    }
    bool idle = !task;
    if (idle) {
        step_open = false;
        shown.state = off ? PAUSED : OFF;
        strlcpy(shown.why, off ? off : "", sizeof shown.why);
    }
    give();
    if (!idle) return;
    if (begin) segap_starting(NULL);
    if (off) segap_log(ESP_LOG_WARN, TAG, "%s", off);
    segap_cfg_step_done(SEGAP_STEP_RADIO, c.number);
}

static void on_event(const segap_event_info_t *e, void *arg) { if (e->id == SEGAP_EVENT_CONFIG) follow(); }

// ---------------------------------------------------------------- for segap/things.h

static esp_err_t not_running(segap_why_t *why) {
    take();
    state_t s = shown.state;
    bool gateway = cfg.mode == SEGAP_NOW_GATEWAY;
    char t[160];
    strcpy(t, shown.why);
    give();
    if (!gateway) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "Switch ESP-NOW on as gateway first");
    if (s == RUNNING) return ESP_OK;
    return segap_fail(why, s == STARTING || s == WAITING ? ESP_ERR_INVALID_STATE : ESP_ERR_NOT_SUPPORTED, "%s", *t ? t : "ESP-NOW is still starting. Try again in a moment");
}

static esp_err_t pair(uint32_t seconds, segap_why_t *why) {
    esp_err_t e = seconds ? not_running(why) : ESP_OK;
    if (e != ESP_OK) return e;
    take();
    pair_until = seconds ? now_ms() + seconds * 1000LL : 0;
    give();
    return ESP_OK;
}

static esp_err_t set_key(const char *id, const uint8_t key[16], segap_why_t *why) {
    uint8_t mac[6];
    bool client = !strcmp(id, CLIENT), full = false, same = false;
    if (!client && !mac_of(id, mac)) return segap_fail(why, ESP_ERR_INVALID_ARG, "This isn't the address of an ESP-NOW device");
    take();
    if (client) {
        seal_wipe(client_key, sizeof client_key);
        if (key) memcpy(client_key, key, 16);
        has_client = key;
    } else {
        known_t *k = key_of(mac);
        same = k && key && !memcmp(k->key, key, 16);        // keeps its counter: old messages stay worthless
        full = !k && key && n_keys == SEGAP_THINGS_LISTED;
        if (!same && !full && (k || key)) {
            if (!k) k = &keys[n_keys++];
            if (key) {
                memcpy(k->mac, mac, 6);
                memcpy(k->key, key, 16);
                k->rx = 0;
            } else {
                *k = keys[--n_keys];
                seal_wipe(&keys[n_keys], sizeof keys[0]);
            }
        }
    }
    give();
    if (full) return segap_fail(why, ESP_ERR_NO_MEM, "At most %d devices can have a key", SEGAP_THINGS_LISTED);
    if (same) return ESP_OK;
    esp_err_t e = store_rx(true);
    return e == ESP_OK ? e : segap_fail(why, e, "The key couldn't be stored: after a restart it is as before");
}

static bool has_key(const char *id) {
    uint8_t mac[6];
    bool client = !strcmp(id, CLIENT), valid = client || mac_of(id, mac);
    take();
    bool has = client ? has_client : valid && key_of(mac);
    give();
    return has;
}

static bool check(const segap_thing_t *t, segap_why_t *why) {
    uint8_t mac[6];
    if (!mac_of(t->id, mac) || (mac[0] & 1) || !memcmp(mac, (uint8_t[6]){ 0 }, 6)) return segap_fail(why, ESP_ERR_INVALID_ARG, "This isn't the address of an ESP-NOW device"), false;
    if (strcmp(t->format, "raw") && strcmp(t->format, "json") && strcmp(t->format, "segap")) return segap_fail(why, ESP_ERR_INVALID_ARG, "format must be raw, json or segap"), false;
    return now_fields_ok(t->fields, why);
}

static void list_changed(void) {
    take();
    list_news = true;
    give();
}

// Sends the same message again until the device confirms it: its counter tells the device that it is the same command
static esp_err_t deliver(const uint8_t mac[6], const uint8_t *m, size_t n, segap_why_t *why) {
    bool arrived = false;
    for (int64_t end = now_ms() + COMMAND_MS; now_ms() < end;) {
        esp_err_t e = send_to(mac, m, n, FOR_COMMAND);
        if (e != ESP_OK && e != ESP_ERR_NO_MEM) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "The link to the radio is down");
        xSemaphoreTake(answered, pdMS_TO_TICKS(REPEAT_MS));
        take();
        bool done = command.done;
        arrived = command.arrived;
        e = command.refused;
        give();
        if (done) return ESP_OK;
        if (e) return segap_fail(why, ESP_FAIL, "The radio can't send it (error 0x%x)", (unsigned)e);
    }
    return segap_fail(why, ESP_ERR_TIMEOUT, arrived ? "The device heard it, but didn't confirm it: does it have the same key?" : "The device doesn't answer: it is off, asleep or out of range");
}

static esp_err_t send(const segap_thing_t *t, const segap_value_t *v, segap_why_t *why) {
    uint8_t mac[6], key[16], inside[SEAL_INSIDE], m[SEAL_MAX];
    if (strcmp(t->format, "segap") || !mac_of(t->id, mac)) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "Only devices with the format segap can be switched");
    esp_err_t e = not_running(why);
    if (e != ESP_OK) return e;
    take();
    const known_t *k = key_of(mac);
    if (k) memcpy(key, k->key, sizeof key);
    seal_head_t h = { .type = SEAL_COMMAND };
    memcpy(h.mac, shown.mac, 6);
    give();
    if (!k) return segap_fail(why, ESP_ERR_NOT_SUPPORTED, "This device has no key yet: without one nothing can be switched");
    if (xSemaphoreTake(one, pdMS_TO_TICKS(300)) != pdTRUE) { seal_wipe(key, sizeof key); return segap_fail(why, ESP_ERR_INVALID_STATE, "Another command is on its way. Try again in a moment"); }
    int at = 0;
    size_t n = now_pack_sealed(v, 1, &at, inside);
    n = n && next_counter(&h.counter) ? seal_close(key, &h, inside, n, m) : 0;
    seal_wipe(key, sizeof key);
    if (n) {
        xSemaphoreTake(answered, 0);    // of an earlier one that had given up
        take();
        memset(&command, 0, sizeof command);
        command.on = true;
        memcpy(command.mac, mac, 6);
        command.counter = h.counter;
        give();
        e = deliver(mac, m, n, why);
        take();
        command.on = false;
        give();
    } else e = segap_fail(why, ESP_FAIL, "The command couldn't be encrypted: the device's memory can't be written");
    xSemaphoreGive(one);
    return e;
}

static cJSON *status(void) {
    cJSON *o = cJSON_CreateObject(), *a;
    char mac[18], why[160];
    take();
    const char *mode = cfg.mode == SEGAP_NOW_GATEWAY ? "gateway" : cfg.mode == SEGAP_NOW_CLIENT ? "client" : "off";
    int64_t left = pair_until - now_ms();
    typeof(shown) s = shown;
    bool client = has_client;
    give();
    snprintf(mac, sizeof mac, "%02x:%02x:%02x:%02x:%02x:%02x", s.mac[0], s.mac[1], s.mac[2], s.mac[3], s.mac[4], s.mac[5]);
    strcpy(why, s.why);
    cJSON_AddStringToObject(o, "via", VIA);
    cJSON_AddStringToObject(o, "title", "ESP-NOW");
    cJSON_AddStringToObject(o, "mode", mode);
    cJSON_AddStringToObject(o, "state", words[s.state]);
    cJSON_AddItemToObject(o, "why", *why ? cJSON_CreateString(why) : cJSON_CreateNull());
    cJSON_AddNumberToObject(o, "pairingS", left > 0 ? (double)((left + 999) / 1000) : 0);
    cJSON_AddItemToObject(o, "mac", strcmp(mac, "00:00:00:00:00:00") ? cJSON_CreateString(mac) : cJSON_CreateNull());
    cJSON_AddItemToObject(o, "channel", s.channel ? cJSON_CreateNumber(s.channel) : cJSON_CreateNull());
    a = cJSON_AddArrayToObject(o, "formats");
    for (int i = 0; i < 3; i++) cJSON_AddItemToArray(a, cJSON_CreateString((const char *[]){ "raw", "json", "segap" }[i]));
    cJSON_AddNumberToObject(o, "heard", s.heard);
    cJSON_AddNumberToObject(o, "lost", s.lost);
    cJSON_AddNumberToObject(o, "sent", s.sent);
    cJSON_AddNumberToObject(o, "failed", s.failed);
    cJSON_AddBoolToObject(o, "clientKey", client);
    return o;
}

// ---------------------------------------------------------------- segap/espnow.h

bool segap_espnow_wanted(void) {
    segap_plan_t *p = segap_plan_get();
    bool on = p && p->espnow.mode != SEGAP_NOW_OFF;
    if (p) segap_plan_free(p);
    return on && segap_safe_allows(VIA) && segap_lane_can(LANE_CAN_ESPNOW);
}

esp_err_t segap_espnow_start(void) {
    static const segap_things_service_t service = { .via = VIA, .title = "ESP-NOW", .letter = 'n', .pair = pair, .send = send, .key = set_key, .has_key = has_key, .check = check,
                                                    .changed = list_changed, .status = status };
    lock = xSemaphoreCreateMutex();
    one = xSemaphoreCreateMutex();
    answered = xSemaphoreCreateBinary();
    if (!lock || !one || !answered || !load()) return ESP_ERR_NO_MEM;
    segap_cfg_follower(SEGAP_STEP_RADIO);
    esp_err_t e = segap_on_reset(SPACE), e2 = segap_things_register(&service), e3 = segap_listen(on_event, NULL);
    follow();
    return e != ESP_OK ? e : e2 != ESP_OK ? e2 : e3;
}
