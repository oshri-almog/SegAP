// The connection to the management server. Tasks:
//   sg_agent   owns the connection and everything that is known about the server; never waits for a request
//   sg_ops     runs the server's changes, one at a time (internal stack: a project's request may write flash)
//   sg_relay   (two) run calls to HaLow boards, pings, and what comes from the internet
//   sg_upload  runs the uploads of firmware images to units, which take minutes, and installs those for this device
//   sg_arms    notices that the server is silent and delivers the confirms it has left here; drops old firmware images
//   sg_card    writes reports and images to the SD card and reads them back: the card may take seconds
//   sg_enroll  exists only during an enrollment
// They talk through queues; their answers all go out in sg_agent.
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <netdb.h>
#include <sys/socket.h>
#include "arms.h"
#include "blob.h"
#include "boards.h"
#include "card.h"
#include "enroll.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "http.h"
#include "lane_wire.h"
#include "link.h"
#include "nvs.h"
#include "ops.h"
#include "release.h"
#include "session.h"
#include "telbuf.h"
#include "text.h"
#include "updater.h"

#define NVS_SPACE       "segap_agent"
#define BUF             4096
#define STABLE_MS       60000       // a connection this old starts the backoff again
#define ENROLL_MS       600000      // public DNS may need minutes to lead to the enrollment address
#define SEQ_BLOCK       1000        // numbers reserved in flash at once
#define REPORT_MS       60000       // while the server isn't reached; telbuf.h keeps one per 5 minutes
#define LANE_GONE_MS    60000       // the lane to the radio away for that long: a restart of the radio is no reason to sign in again
#ifdef CONFIG_ML_SUBNET_ROUTER
#define CAN_ROUTES 1
#else
#define CAN_ROUTES 0
#endif
#define PSRAM_STACK     (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define FLASH_STACK     (MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA | MALLOC_CAP_8BIT)

enum { F_ORDER = 1, F_KICK = 2, F_UPLINK = 4, F_HOTSPOT = 8, F_REPORT = 16, F_SILENT = 32, F_CARD = 64 };

typedef struct {                    // in NVS as it is; the token lies apart (SEGAP_SECRET_SERVER)
    uint8_t version, removed;
    uint32_t ip;
    char host[128], server_name[64], device_name[81], device_id[40];
} server_t;
#define SERVER_VERSION 1

typedef struct { op_result_t r; uint32_t session; bool change, late; } done_t;
typedef struct { request_t *r; uint32_t session; } job_t;

typedef struct {                    // for sg_card, done in this order; text and windows belong to it
    enum { CARD_WRITE, CARD_SENT, CARD_READ, CARD_FORGET, CARD_KEEP_IMAGES } what;
    char tag[CARD_TAG];
    char *text;
    int64_t *windows;               // WRITE: one
    int n;
} card_order_t;
typedef struct { char tag[CARD_TAG], *text; int64_t *windows; int n; } kept_t;      // READ's answer: text NULL = nothing there

static TaskHandle_t task, arms_handle;
static QueueHandle_t changes, relays, uploads, done;    // job_t, done_t
static QueueHandle_t card_orders, kept;         // card_order_t, kept_t
static SemaphoreHandle_t lock;                  // for `shown` and `order`
static atomic_uint flags;
static atomic_uint welcomed_no, silent_no;      // the connection that stands (0 = none), the one that went silent

static segap_agent_status_t shown;              // without since_s, retry_s
static int64_t since_ms, retry_at_ms;
static struct {
    bool forget, enrolling, enrolled;           // enrolling: sg_enroll runs; enrolled: target and answer wait for sg_agent
    enroll_target_t target;
    enroll_answer_t answer;
    char progress[160], failed[160];
} order;

// sg_agent only
static server_t server;
static session_t ses;
static link_t line;
static uint32_t session_no;
static int changing;                            // changes given to sg_ops whose answers are not back
static uint32_t seq, seq_end;
static char no_key[160];
static bool server_changed;                     // while connected: another server, or none
static uint8_t *buf;
static int64_t next_report = REPORT_MS;         // while there is no connection
static int watch;                               // segap_alive()
static unsigned told;                           // what the hello said that this device can (PROTO_CAN_...)
static bool page_trial;                         // somebody tries out settings on the page: the server hears of them at the end
static bool card_look = true, card_asked;       // reports may lie on the SD card; sg_card is looking
static bool no_places;                          // the server wants no live positions; in NVS, for reports before the next welcome
static atomic_bool card_stuck;                  // it can't remove what was sent: ask no more

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }

static void wake_agent(uint32_t f) {
    atomic_fetch_or(&flags, f);
    if (task) xTaskNotifyGive(task);
}

// ---------------------------------------------------------------- state

static void show(segap_agent_state_t state, const char *message) {
    xSemaphoreTake(lock, portMAX_DELAY);
    shown.state = state;
    shown.enrolled = server.host[0] != 0;
    strlcpy(shown.message, message, sizeof shown.message);
    strlcpy(shown.server, server.host, sizeof shown.server);
    strlcpy(shown.server_name, server.server_name, sizeof shown.server_name);
    strlcpy(shown.device_name, server.device_name, sizeof shown.device_name);
    strlcpy(shown.device_id, server.device_id, sizeof shown.device_id);
    if (state == SEGAP_AGENT_CONNECTED) since_ms = now_ms();
    xSemaphoreGive(lock);
}

void segap_agent_status(segap_agent_status_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return;
    int64_t now = now_ms();
    xSemaphoreTake(lock, portMAX_DELAY);
    *out = shown;
    if (order.enrolling) {
        out->state = SEGAP_AGENT_ENROLLING;
        strlcpy(out->message, order.progress, sizeof out->message);
    } else if (order.failed[0] && (!out->message[0] || out->state == SEGAP_AGENT_OFF)) strlcpy(out->message, order.failed, sizeof out->message);
    if (out->state == SEGAP_AGENT_CONNECTED) out->since_s = (now - since_ms) / 1000;
    if (out->state == SEGAP_AGENT_WAITING && retry_at_ms > now) out->retry_s = (retry_at_ms - now + 999) / 1000;
    xSemaphoreGive(lock);
}

// ---------------------------------------------------------------- storage: always in sg_flash, sg_agent's stack is in PSRAM

static esp_err_t flash_load(void *arg) {
    nvs_handle_t h;
    size_t n = sizeof server;
    if (nvs_open(NVS_SPACE, NVS_READONLY, &h) != ESP_OK) return ESP_OK;
    if (nvs_get_blob(h, "server", &server, &n) != ESP_OK || n != sizeof server || server.version != SERVER_VERSION) memset(&server, 0, sizeof server);
    uint32_t no = 0;
    nvs_get_u32(h, "noplaces", &no);
    no_places = no;
    nvs_close(h);
    server.host[sizeof server.host - 1] = server.server_name[sizeof server.server_name - 1] = 0;
    server.device_name[sizeof server.device_name - 1] = server.device_id[sizeof server.device_id - 1] = 0;
    return ESP_OK;
}

static esp_err_t flash_save(void *arg) {
    nvs_handle_t h;
    esp_err_t e = nvs_open(NVS_SPACE, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    server.version = SERVER_VERSION;
    e = server.host[0] ? nvs_set_blob(h, "server", &server, sizeof server) : nvs_erase_key(h, "server");
    if (e == ESP_ERR_NVS_NOT_FOUND) e = ESP_OK;
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static esp_err_t flash_places(void *arg) {
    nvs_handle_t h;
    esp_err_t e = nvs_open(NVS_SPACE, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    e = nvs_set_u32(h, "noplaces", no_places);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static esp_err_t flash_seq(void *arg) {
    nvs_handle_t h;
    uint32_t v = 0;
    esp_err_t e = nvs_open(NVS_SPACE, NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    nvs_get_u32(h, "seq", &v);
    if (seq_end < v) seq_end = seq = v;
    e = nvs_set_u32(h, "seq", seq_end + SEQ_BLOCK);
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}

static void save(void) {
    esp_err_t e = segap_flash_run(flash_save, NULL);
    if (e != ESP_OK) segap_log(ESP_LOG_ERROR, SEGAP_LOG_AGENT, "The management server's data could not be stored: %s", esp_err_to_name(e));
}

// The numbers go up over restarts too: the server drops a report it has already passed.
static uint32_t next_seq(void) {
    if (seq == seq_end) {
        segap_flash_run(flash_seq, NULL);   // when that fails the server still takes reports with a newer time
        seq_end += SEQ_BLOCK;
    }
    return ++seq;
}

// ---------------------------------------------------------------- the workers

static void work(const job_t *j, bool change) {
    done_t d = { .session = j->session, .change = change };
    ops_run(j->r, now_ms(), false, &d.r);
    d.late = now_ms() > j->r->came_ms + j->r->timeout_ms;
    request_free(j->r);
    xQueueSend(done, &d, portMAX_DELAY);
    xTaskNotifyGive(task);
}

static void ops_task(void *arg) {
    job_t j;
    for (;;) if (xQueueReceive(changes, &j, portMAX_DELAY)) work(&j, true);
}

// Takes text and windows. Too many wait: dropped, telbuf.c has the reports too, and one that comes twice the server knows.
static bool card_order(int what, char *text, const int64_t *windows, int n) {
    card_order_t o = { .what = what, .text = text, .windows = n ? malloc(n * sizeof *windows) : NULL, .n = n };
    card_tag(server.device_id, o.tag);
    if (o.windows) memcpy(o.windows, windows, n * sizeof *windows);
    if ((!n || o.windows) && xQueueSend(card_orders, &o, 0) == pdTRUE) return true;
    free(o.text);
    free(o.windows);
    return false;
}

static void card_task(void *arg) {
    card_order_t o;
    for (;;) {
        if (!xQueueReceive(card_orders, &o, portMAX_DELAY)) continue;
        kept_t k = { 0 };
        strcpy(k.tag, o.tag);
        switch (o.what) {
        case CARD_WRITE: card_write(o.tag, o.windows[0], o.text); break;
        case CARD_SENT: if (!card_sent(o.tag, o.windows, o.n)) atomic_store(&card_stuck, true); break;
        case CARD_FORGET: card_forget(); break;
        case CARD_KEEP_IMAGES: card_images(); break;
        case CARD_READ:
            if ((k.windows = malloc(CARD_WINDOWS * sizeof *k.windows)) && !atomic_load(&card_stuck)) k.text = card_batch(o.tag, k.windows, &k.n);
            xQueueSend(kept, &k, portMAX_DELAY);
            wake_agent(0);
            break;
        }
        free(o.text);
        free(o.windows);
    }
}

static void relay_task(void *arg) {             // arg: the queue it serves
    job_t j;
    for (;;) {
        if (!xQueueReceive((QueueHandle_t)arg, &j, portMAX_DELAY)) continue;
        work(&j, false);
        if (arg == uploads) card_order(CARD_KEEP_IMAGES, NULL, NULL, 0);
    }
}

static void arms_task(void *arg) {
    int64_t swept = 0;
    for (;;) {
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(arms_ping_ms() ? 250 : 30000));
        if (now_ms() - swept >= 30000) blob_sweep(swept = now_ms());
        uint32_t no = atomic_load(&welcomed_no);
        if (!arms_silent(now_ms())) continue;
        arms_deliver(now_ms);
        atomic_store(&silent_no, no);
        wake_agent(F_SILENT);
    }
}

// ---------------------------------------------------------------- the session's callbacks (sg_agent)

static bool send_bytes(void *arg, const void *data, size_t n) {
    segap_alive(watch);             // a long report over a slow link is no silence
    return ag_link_write(&line, data, n);
}

static void answered(const op_result_t *r, bool late) {
    bool sent = session_send(&ses, r->text);        // takes the text
    if (r->changed && sent && !late) strlcpy(ses.known_rev, r->rev, sizeof ses.known_rev);
}

static void on_request(void *arg, request_t *r) {
    op_lane_t lane = ops_lane(r);
    if (lane == OP_NOW) {
        op_result_t out;
        ops_run(r, now_ms(), now_ms() < ses.watch_until, &out);
        answered(&out, false);
        if (out.watch_s >= 0) session_watch(&ses, out.watch_s, now_ms());
        if (arms_ping_ms()) xTaskNotifyGive(arms_handle);
        request_free(r);
        return;
    }
    job_t j = { r, session_no };
    if (xQueueSend(lane == OP_CHANGE ? changes : lane == OP_UPLOAD ? uploads : relays, &j, 0) != pdTRUE) {
        session_send(&ses, ops_refuse(r, ESP_ERR_INVALID_STATE, "Too many requests at once"));
        request_free(r);
    } else if (lane == OP_CHANGE) changing++;
}

// A change of the server's that counts as soon as the server is heard: everything has followed it. The page's is confirmed there.
static bool confirmable(void) { return segap_cfg_trial_left() && segap_cfg_trial_by() == SEGAP_BY_SERVER && !segap_cfg_steps(); }

static void confirm_config(void *arg) {
    if (changing || !confirmable()) return;     // a change under way: its own answer asks again
    // The change may have taken away the uplink that this connection still uses: one that works must be there. Else
    // run_session() asks again.
    if (!segap_net_current(NULL)) return;
    segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "The server is reached with the new configuration: it is kept");
    segap_cfg_confirm();
}

static void on_welcome(void *arg, const welcome_t *w) {
    arms_heard(now_ms());                       // first: a connection that has just been welcomed isn't the silent one
    atomic_store(&welcomed_no, session_no);
    if (w->time_ms) segap_time_hint(w->time_ms);
    tel_live_places(w->live_places);
    if (no_places == w->live_places) {
        no_places = !w->live_places;
        segap_flash_run(flash_places, NULL);
    }
    segap_usb_server(true, w->answers_logins);
    updater_session(true, w->has_updates);
    card_look = true;
    atomic_store(&card_stuck, false);
    if (w->name[0] && strcmp(w->name, server.device_name)) {
        strlcpy(server.device_name, w->name, sizeof server.device_name);
        save();
    }
    xSemaphoreTake(lock, portMAX_DELAY);
    order.failed[0] = 0;
    xSemaphoreGive(lock);
    show(SEGAP_AGENT_CONNECTED, "");
    segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "Connected to %s", server.host);
    segap_emit(SEGAP_EVENT_SERVER_CONNECTED, server.host, 0, false);
    confirm_config(NULL);
}

// ---------------------------------------------------------------- the connection

// The workers' answers. connected false: the connection they were for is gone.
static void take_answers(bool connected) {
    done_t d;
    while (xQueueReceive(done, &d, 0)) {
        if (d.change) changing--;
        if (connected && d.session == session_no) answered(&d.r, d.late);
        else free(d.r.text);
        if (d.change && connected && confirmable()) session_confirm(&ses);
    }
}

// A change made on the board: the server gets it. Its own changes it knows from their answers. What the page tries out isn't a change yet;
// at the end of a trial the server hears of it in any case, because a change of its own may have been refused meanwhile.
static void tell_config(void) {
    char rev[SEGAP_REV_SIZE];
    if (segap_cfg_trial_left() && segap_cfg_trial_by() == SEGAP_BY_PAGE_TRIAL) {
        page_trial = true;
        return;
    }
    segap_cfg_rev(rev);
    if (changing || !ses.welcomed || !rev[0] || (!page_trial && !strcmp(rev, ses.known_rev))) return;
    cJSON *cfg = segap_cfg_stored(rev);
    if (!cfg) return;
    cJSON *data = cJSON_CreateObject();
    cJSON_AddStringToObject(data, "rev", rev);
    cJSON_AddItemToObject(data, "config", cfg);
    if (!session_send(&ses, proto_event("config.changed", segap_time_ms(), data))) return;
    strlcpy(ses.known_rev, rev, sizeof ses.known_rev);
    page_trial = false;
}

static void tell_hotspot(void) {
    segap_hotspot_t h;
    segap_net_hotspot(&h);
    cJSON *data = cJSON_CreateObject();
    cJSON_AddStringToObject(data, "state", ag_hotspot_word(h.state));
    ag_add_text(data, "reason", h.reason, 400);
    session_send(&ses, proto_event("hotspot.state", segap_time_ms(), data));
}

// What was delivered while the server was silent.
static void tell_confirms(void) {
    char *t;
    while (ses.welcomed && ses.end == END_NONE && (t = arms_event())) {
        if (session_send(&ses, strdup(t))) free(t);
        else arms_event_back(t);
    }
}

// SegAP itself switched a board's USB mode. One that comes back while the server is away is told of afterwards.
static void tell_switched(void) {
    cJSON *data = ses.welcomed ? boards_switched(now_ms()) : NULL;
    if (data) session_send(&ses, proto_event("rc32.config.changed", segap_time_ms(), data));
}

// Boards that wait for a login from the server.
static void tell_logins(void) {
    char serial[13], tried[8];
    while (ses.welcomed && ses.end == END_NONE && ses.welcome.answers_logins && segap_usb_login_wanted(serial, tried)) {
        segap_usb_board_t *b = ag_big_alloc(sizeof *b);
        cJSON *data = cJSON_CreateObject();
        cJSON_AddStringToObject(data, "serial", serial);
        ag_add_text(data, "linkId", b && segap_usb_board(serial, b) == ESP_OK ? b->link_id : NULL, 64);
        cJSON_AddStringToObject(data, "tried", tried);
        free(b);
        segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "Asked the server for the login of the board %s", serial);
        session_send(&ses, proto_event("rc32.login.wanted", segap_time_ms(), data));
    }
}

// What the updater wants from the server: what it would offer, or an image of it.
static void tell_updates(void) {
    char kind[32];
    cJSON *data = NULL;
    if (ses.welcomed && updater_event(kind, &data)) session_send(&ses, proto_event(kind, segap_time_ms(), data));
}

static char *report(bool watched, bool kept) {
    boards_try_pending();
    return kept ? tel_message_kept(next_seq()) : tel_message(next_seq(), watched);
}

// One message with reports from the time without a connection. False: none waits.
static bool send_kept(void) {
    int n;
    char *t = telbuf_count() ? telbuf_batch(segap_time_ms(), &n) : NULL;
    if (!t) return false;
    int64_t *windows = ag_big_alloc(n * sizeof *windows);
    if (windows) telbuf_windows(windows, n);
    if (session_send(&ses, t)) {
        telbuf_sent(n);
        if (windows) card_order(CARD_SENT, NULL, windows, n);
        segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "Sent %d reports from the time without the server", n);
    }
    free(windows);
    return true;
}

// Those on the SD card that telbuf.c doesn't have any more, one message after the other behind the fresh ones: the server takes old
// reports in any order.
static void send_card(bool connected) {
    kept_t k;
    char tag[CARD_TAG];
    card_tag(server.device_id, tag);
    if (card_asked && xQueueReceive(kept, &k, 0)) {
        card_asked = false;
        if (k.text) card_look = true;           // perhaps more; else whatever came meanwhile (F_CARD)
        if (!connected || !ses.welcomed || strcmp(k.tag, tag)) free(k.text);
        else if (k.text && session_send(&ses, k.text)) {
            segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "Sent %d reports from the SD card", k.n);
            if (!card_order(CARD_SENT, NULL, k.windows, k.n)) card_look = false;
        }
        free(k.windows);
    }
    if (connected && ses.welcomed && card_look && !card_asked && !telbuf_count()) card_look = !(card_asked = card_order(CARD_READ, NULL, NULL, 0));
}

// Everything that belongs to the server that was; the server that removed the board gets none of it.
static void let_go(void) {
    arms_forget();
    blob_forget();
    updater_forget();
    telbuf_clear();
    card_order(CARD_FORGET, NULL, NULL, 0);
}

// What this device can at the moment. The server learns it from a hello only, so a change makes a new connection.
static unsigned abilities(void) {
    static int64_t lane_gone;       // when that counts, 0 = the radio never had it
    segap_ability_t a = { 0 };
    segap_ability_get(&a);
    if (segap_lane_can(LANE_CAN_ESPNOW)) lane_gone = now_ms() + LANE_GONE_MS;
    return (ag_psram_total() >= BLOB_PSRAM ? PROTO_CAN_HOLD_IMAGES : 0) | (release_possible() ? PROTO_CAN_UPGRADE : 0) |
        (segap_remote_allowed() ? PROTO_CAN_REMOTE : 0) | (a.band5 ? PROTO_CAN_5G : 0) | (a.radio_nets > 1 ? PROTO_CAN_NETS : 0) |
        (segap_board()->sd.clk >= 0 ? PROTO_CAN_CARD : 0) | (CAN_ROUTES ? PROTO_CAN_ROUTES : 0) |
        (now_ms() < lane_gone ? PROTO_CAN_ESPNOW : 0);
}

static bool take_orders(void);

static void run_session(void) {
    int64_t next_look = 0, next_ping = 0;
    while (session_tick(&ses, now_ms())) {
        segap_alive(watch);
        uint32_t f = atomic_exchange(&flags, 0);
        if (f & F_ORDER && take_orders()) {     // another server, or none
            server_changed = true;
            session_close(&ses, 1000);
            return;
        }
        if (f & F_UPLINK) session_probe(&ses, now_ms());
        if (f & F_HOTSPOT && ses.welcomed) tell_hotspot();
        if (f & F_REPORT) ses.next_tel = 0;
        if (f & F_CARD) {
            card_look = true;
            atomic_store(&card_stuck, false);
        }
        if (f & F_SILENT && atomic_load(&silent_no) == session_no) session_lost(&ses);
        uint32_t every = arms_ping_ms();        // the server itself pings only every 30 s
        if (every && ses.welcomed && now_ms() >= next_ping) {
            next_ping = now_ms() + every;
            session_ping(&ses);
        }
        take_answers(true);
        if (now_ms() >= next_look) {
            next_look = now_ms() + 1000;
            if (abilities() != told && !changing) {
                session_close(&ses, 1000);
                ses.end = END_SOON;
                strcpy(ses.end_text, "what this device can has changed: signing in again");
                return;
            }
            tell_config();
            tell_confirms();
            tell_switched();
            tell_logins();
            tell_updates();
            send_card(true);
            if (!changing && ses.welcomed && !ses.confirm && confirmable()) session_confirm(&ses);
        }
        // The kept ones first: the server goes by the order
        if (!(ses.welcomed && send_kept()) && session_tel_due(&ses, now_ms())) session_send(&ses, report(ses.watched, false));
        if (!ag_link_wait(&line, 50)) continue;
        int n = ag_link_read(&line, buf, BUF);
        if (n > 0 && ses.welcomed) arms_heard(now_ms());
        if (n < 0) session_lost(&ses);
        else session_input(&ses, buf, n, now_ms());
    }
}

// The upgrade. *left: frames that came right behind the answer. NULL = done.
static const char *handshake(session_end_t *end, const uint8_t **left, size_t *left_n) {
    static char text[160];
    uint8_t random[16];
    char key[25], accept[29], token[256];
    esp_fill_random(random, sizeof random);
    ag_b64_encode(random, sizeof random, key);
    ag_ws_accept(key, accept);
    if (segap_secret_get(SEGAP_SECRET_SERVER, token, sizeof token) != ESP_OK) return "The board's login for the server is missing: enroll it again";
    char *req = (char *)buf;
    int n = snprintf(req, BUF, "GET /agent/v1/ws HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\nUser-Agent: segap-esp32/%s\r\nAuthorization: Bearer %s\r\n\r\n",
        server.host, key, segap_ident()->version, token);
    ag_wipe(token, sizeof token);
    bool sent = ag_link_write(&line, req, n);
    ag_wipe(req, n);
    if (!sent) return "The connection to the server was lost";
    http_t *h = calloc(1, sizeof *h);
    if (!h) return "Not enough memory";
    h->head_only = true;
    const char *why = ag_link_answer(&line, h, buf, BUF, 20000, left, left_n);
    if (!why && h->status == 401) {
        *end = END_REMOVED;
        why = "The server removed this board: enroll it again";
    } else if (!why && h->status != 101) {
        snprintf(text, sizeof text, "The server refused the connection (HTTP %d)", h->status);
        why = text;
    } else if (!why && strcmp(h->accept, accept)) why = "That isn't the management server (wrong WebSocket answer)";
    ag_http_free(h);
    free(h);
    return why;
}

// One connection from beginning to end. text: 160 bytes for the user. *lasted: how long the server knew us.
static session_end_t connect_once(esp_ip4_addr_t ip, char *text, int64_t *lasted) {
    const uint8_t *left = NULL;
    size_t left_n = 0;
    char rev[SEGAP_REV_SIZE] = "";
    session_end_t end = END_LOST;
    *lasted = 0;
    snprintf(text, 160, "Connecting to %.100s", server.host);
    show(SEGAP_AGENT_CONNECTING, text);
    segap_busy(watch, 300);                     // warming, TCP, TLS and the answer wait up to 20 s each, some twice
    segap_net_host_set(server.host, ip);        // for others who use the name: here the address is given
    if (segap_ts_warm(ip, 20000) != ESP_OK) {
        snprintf(text, 160, "Can't reach %.90s over Tailscale", server.host);
        return end;
    }
    if (!ag_link_open(&line, server.host, ip, 443, 20000, text)) return end;
    const char *why = handshake(&end, &left, &left_n);
    if (why) {
        strlcpy(text, why, 160);
        ag_link_close(&line);
        return end;
    }
    session_io_t io = { send_bytes, esp_random, on_welcome, on_request, confirm_config, NULL };
    segap_cfg_rev(rev);
    told = abilities();
    char *hello = proto_hello(segap_ident(), segap_board()->model, rev, segap_time_ms(), told);
    session_no++;
    if (session_begin(&ses, &io, hello, rev, now_ms()) && session_input(&ses, left, left_n, now_ms())) run_session();
    free(hello);
    atomic_store(&welcomed_no, 0);
    if (ses.welcomed) {
        next_report = now_ms() + REPORT_MS;
        *lasted = now_ms() - since_ms;
        segap_emit(SEGAP_EVENT_SERVER_DISCONNECTED, server.host, 0, false);
        segap_usb_server(false, false);
        updater_session(false, false);
        if (now_ms() < ses.watch_until) segap_usb_watch(0);
    }
    end = ses.end;
    strlcpy(text, ses.end_text, 160);
    session_free(&ses);
    ag_link_close(&line);
    return end;
}

// ---------------------------------------------------------------- enrollment

static void progress(const char *text) {
    xSemaphoreTake(lock, portMAX_DELAY);
    strlcpy(order.progress, text, sizeof order.progress);
    xSemaphoreGive(lock);
}

static enroll_result_t post(const enroll_target_t *t, bool tailnet, esp_ip4_addr_t ip, enroll_answer_t *a, char *text, int *pause_s) {
    const char *host = tailnet ? t->host : t->pub_host;
    uint16_t port = tailnet ? 443 : t->pub_port;
    link_t l;
    enroll_result_t r = ENROLL_AGAIN;
    if (!ag_link_open(&l, host, ip, port, 20000, text)) return r;
    char *body = enroll_body(t, segap_ident(), segap_board()->model, !tailnet);
    char *req = ag_big_alloc(BUF);
    uint8_t *in = ag_big_alloc(BUF);
    http_t *h = calloc(1, sizeof *h);
    if (!body || !req || !in || !h) strcpy(text, "Not enough memory");
    else {
        char name[140];
        snprintf(name, sizeof name, port == 443 ? "%s" : "%s:%u", host, port);
        int n = snprintf(req, BUF, "POST %s HTTP/1.1\r\nHost: %s\r\nConnection: close\r\nUser-Agent: segap-esp32/%s\r\nContent-Type: application/json\r\n"
            "Content-Length: %u\r\n\r\n%s", tailnet ? TAILNET_ENROLL_PATH : t->pub_path, name, segap_ident()->version, (unsigned)strlen(body), body);
        h->max_body = 16384;
        const char *why = n < BUF && ag_link_write(&l, req, n) ? ag_link_answer(&l, h, in, BUF, 30000, NULL, NULL) : "The connection to the server was lost";
        if (why) strlcpy(text, why, 160);
        else r = enroll_answer(h->status, h->body ? h->body : "", h->body_n, a, text);
        if (h->retry_after > *pause_s) *pause_s = h->retry_after;
        if (h->body) ag_wipe(h->body, h->body_n);
        ag_http_free(h);
    }
    if (body) ag_wipe(body, strlen(body));
    if (req) ag_wipe(req, BUF);
    if (in) ag_wipe(in, BUF);
    free(body);
    free(req);
    free(in);
    free(h);
    ag_link_close(&l);
    return r;
}

// The public enrollment address. A router that is on the tailnet itself answers the server's name with its 100.x address,
// which leads nowhere for a board that isn't: then a public resolver is asked, over HTTPS. 0 = connect by the name.
static esp_ip4_addr_t public_address(const char *host, unsigned attempt) {
    static const struct { const char *name, *path; uint8_t ip[4]; } resolver[] = {
        { "cloudflare-dns.com", "/dns-query", { 1, 1, 1, 1 } }, { "dns.google", "/resolve", { 8, 8, 8, 8 } },
    };
    esp_ip4_addr_t ip = { 0 };
    struct addrinfo hints = { .ai_family = AF_INET, .ai_socktype = SOCK_STREAM }, *res = NULL;
    if (getaddrinfo(host, NULL, &hints, &res) == 0 && res) {
        uint8_t b[4];
        memcpy(b, &((struct sockaddr_in *)res->ai_addr)->sin_addr, 4);
        freeaddrinfo(res);
        if (enroll_ip_public(b)) return ip;
    }
    char *req = ag_big_alloc(BUF), why[160];
    uint8_t *in = ag_big_alloc(BUF), found[8][4];
    http_t *h = calloc(1, sizeof *h);
    for (unsigned i = 0; req && in && h && i < 2 && !ip.addr; i++) {
        unsigned k = (attempt + i) % 2;
        link_t l;
        esp_ip4_addr_t at;
        memcpy(&at.addr, resolver[k].ip, 4);
        if (!ag_link_open(&l, resolver[k].name, at, 443, 10000, why)) continue;
        int n = snprintf(req, BUF, "GET %s?name=%s&type=A HTTP/1.1\r\nHost: %s\r\nConnection: close\r\nAccept: application/dns-json\r\n\r\n",
            resolver[k].path, host, resolver[k].name);
        h->max_body = 8192;
        if (ag_link_write(&l, req, n) && !ag_link_answer(&l, h, in, BUF, 10000, NULL, NULL) && h->status == 200) {
            int c = enroll_resolver_answer(h->body, h->body_n, found, 8);
            if (c) memcpy(&ip.addr, found[attempt % c], 4);
        }
        ag_http_free(h);
        memset(h, 0, sizeof *h);
        ag_link_close(&l);
    }
    free(req);
    free(in);
    free(h);
    segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "Enrollment: the network gives the server's name a private address or none; public address %s", ip.addr ? "found" : "not found");
    return ip;
}

static enroll_result_t enroll(const enroll_target_t *t, enroll_answer_t *a, char *text) {
    segap_ts_status_t ts;
    esp_ip4_addr_t ip, none = { 0 };
    int64_t end = now_ms() + ENROLL_MS;
    progress("Waiting for an uplink and the clock");
    while (!segap_net_current(NULL) || !segap_time_wait(1000)) {
        if (now_ms() >= end) {
            strcpy(text, segap_net_current(NULL) ? "The board can't get the time from the internet" : "The board is offline");
            return ENROLL_REFUSED;
        }
        vTaskDelay(pdMS_TO_TICKS(1000));
    }
    int pause = 0;
    segap_ts_status(&ts);
    if (ts.state == SEGAP_TS_UP && segap_ts_resolve(t->host, &ip) == ESP_OK) {      // on its tailnet already
        progress("Enrolling over Tailscale");
        if (segap_ts_warm(ip, 15000) == ESP_OK) {
            enroll_result_t r = post(t, true, ip, a, text, &pause);
            if (r != ENROLL_AGAIN) {
                if (r == ENROLL_OK) memcpy(a->ip, &ip.addr, 4);
                return r;
            }
        }
    }
    segap_net_host_set(t->pub_host, none);      // the name of a server we had may still lead to its tailnet address
    unsigned attempt = 0;
    for (int wait = 15; ; wait = 30) {
        progress(text[0] ? text : "Enrolling");
        pause = 0;
        enroll_result_t r = post(t, false, public_address(t->pub_host, attempt++), a, text, &pause);
        if (r != ENROLL_AGAIN) return r;
        if (pause > wait) wait = pause;
        segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "Enrollment: %s; next attempt in %d s", text, wait);
        if (now_ms() + wait * 1000LL >= end) return ENROLL_REFUSED;
        progress(text);
        vTaskDelay(pdMS_TO_TICKS(wait * 1000));
    }
}

static void enroll_task(void *arg) {
    enroll_answer_t *a = ag_big_alloc(sizeof *a);
    enroll_target_t *t = ag_big_alloc(sizeof *t);
    char text[160] = "Not enough memory";
    enroll_result_t r = ENROLL_REFUSED;
    if (a && t) {
        xSemaphoreTake(lock, portMAX_DELAY);
        *t = order.target;
        xSemaphoreGive(lock);
        text[0] = 0;
        r = enroll(t, a, text);
    }
    segap_log(r == ENROLL_OK ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_AGENT, "Enrollment %s", r == ENROLL_OK ? "accepted" : text);
    xSemaphoreTake(lock, portMAX_DELAY);
    if (r == ENROLL_OK) {
        order.answer = *a;
        order.enrolled = true;
        order.failed[0] = 0;
    } else strlcpy(order.failed, text, sizeof order.failed);
    ag_wipe(order.target.code, sizeof order.target.code);
    order.enrolling = r == ENROLL_OK;       // until sg_agent has taken it over
    xSemaphoreGive(lock);
    if (t) ag_wipe(t, sizeof *t);
    if (a) ag_wipe(a, sizeof *a);
    free(t);
    free(a);
    wake_agent(F_ORDER);
    vTaskDeleteWithCaps(NULL);
}

static void adopt(const char *host, enroll_answer_t *a) {
    if (server.host[0]) segap_net_host_set(server.host, (esp_ip4_addr_t){ 0 });
    memset(&server, 0, sizeof server);
    strlcpy(server.host, a->host[0] ? a->host : host, sizeof server.host);
    strlcpy(server.server_name, a->server_name, sizeof server.server_name);
    strlcpy(server.device_id, a->device_id, sizeof server.device_id);
    memcpy(&server.ip, a->ip, 4);
    strlcpy(no_key, a->no_key, sizeof no_key);
    esp_err_t e = segap_secret_set(SEGAP_SECRET_SERVER, a->token);
    if (e != ESP_OK) segap_log(ESP_LOG_ERROR, SEGAP_LOG_AGENT, "The server's token could not be stored: %s", esp_err_to_name(e));
    save();
    if (!a->key[0]) return;
    segap_why_t why = { 0 };
    char label[64];
    strlcpy(label, a->hostname, sizeof label);
    segap_ts_login_t l = { a->key, label, { server.ip } };
    e = segap_ts_login(&l, &why);
    if (e == ESP_ERR_INVALID_ARG) {         // the suggested name isn't one: our own
        l.hostname = segap_ident()->hostname;
        e = segap_ts_login(&l, &why);
    }
    if (e != ESP_OK) strlcpy(no_key, why.text, sizeof no_key);
}

// Returns true when the server changed (another one, or none).
static bool take_orders(void) {
    char host[128];
    enroll_answer_t *a = ag_big_alloc(sizeof *a);
    if (!a) return false;
    xSemaphoreTake(lock, portMAX_DELAY);
    bool forget = order.forget, enrolled = order.enrolled;
    order.forget = order.enrolled = false;
    if (enrolled) {
        *a = order.answer;
        strlcpy(host, order.target.host, sizeof host);
        ag_wipe(&order.answer, sizeof order.answer);
        ag_wipe(&order.target, sizeof order.target);
    }
    xSemaphoreGive(lock);
    if (forget || enrolled) let_go();
    if (forget && !enrolled) {
        if (server.host[0]) segap_net_host_set(server.host, (esp_ip4_addr_t){ 0 });
        memset(&server, 0, sizeof server);
        no_key[0] = 0;
        segap_secret_set(SEGAP_SECRET_SERVER, NULL);
        save();
        segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "The enrollment was removed");
    }
    if (enrolled) {
        adopt(host, a);
        ag_wipe(a, sizeof *a);
        show(SEGAP_AGENT_TAILNET, "");
        xSemaphoreTake(lock, portMAX_DELAY);
        order.enrolling = false;
        xSemaphoreGive(lock);
    }
    free(a);
    return forget || enrolled;
}

// ---------------------------------------------------------------- sg_agent

// Whether the server can be tried now; else why not. *ip: its Tailscale address.
static bool ready(esp_ip4_addr_t *ip, char *text) {
    segap_ts_status_t ts;
    segap_ts_status(&ts);
    text[0] = 0;
    if (ts.state == SEGAP_TS_OFF) {
        if (no_key[0]) snprintf(text, 160, "Enrolled, but not on Tailscale: %.110s", no_key);
        else strcpy(text, "Enrolled, but this board has no Tailscale login: enroll it again");
    } else if (ts.state == SEGAP_TS_REFUSED || ts.state == SEGAP_TS_FAILED) strlcpy(text, ts.error, 160);
    else if (!ts.ip.addr) snprintf(text, 160, "Waiting for Tailscale%s%.100s", ts.error[0] ? ": " : "", ts.error);
    else if (segap_time_ms() <= 0) strcpy(text, "Waiting for the clock");
    else {
        if (segap_ts_resolve(server.host, ip) != ESP_OK) ip->addr = server.ip;
        else if (ip->addr != server.ip) {
            server.ip = ip->addr;
            save();
        }
        if (!ip->addr) snprintf(text, 160, "The tailnet doesn't show %.90s to this board", server.host);
    }
    return !text[0];
}

// Keeps a report now and then. Returns when to look again, in ms.
static int64_t report_offline(void) {
    if (!server.host[0] || server.removed) return INT64_MAX;
    if (now_ms() >= next_report) {
        next_report = now_ms() + REPORT_MS;
        int64_t time = segap_time_ms();
        char *t = time > 0 ? report(false, true) : NULL;
        if (t && card_keeps_reports()) {
            int64_t window = time / TELBUF_WINDOW_MS;
            card_order(CARD_WRITE, strdup(t), &window, 1);
        }
        if (t) telbuf_add(t, time);
    }
    return next_report - now_ms();
}

// Waits, handing out the workers' answers; true when something happened that makes a new attempt worth it.
static bool pause_ms(uint32_t ms) {
    int64_t end = now_ms() + ms;
    for (;;) {
        segap_alive(watch);
        take_answers(false);
        send_card(false);
        uint32_t f = atomic_exchange(&flags, 0);
        if (f & F_ORDER && take_orders()) return true;
        if (f & (F_KICK | F_UPLINK)) return true;
        int64_t left = end - now_ms();
        if (left <= 0) return false;
        int64_t next = report_offline();
        if (next < left) left = next > 0 ? next : 1;
        if (left > 30000) left = 30000;         // for segap_alive()
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(left));
    }
}

static void agent_task(void *arg) {
    char text[160];
    int failures = 0;
    watch = segap_watch_add("sg_agent", SEGAP_WATCH_S);
    segap_flash_run(flash_load, NULL);
    tel_live_places(!no_places);
    release_begin();
    for (;;) {
        esp_ip4_addr_t ip;
        int64_t lasted;
        if (!server.host[0] || server.removed) {
            show(server.host[0] ? SEGAP_AGENT_REMOVED : SEGAP_AGENT_OFF, server.host[0] ? "The server removed this board: enroll it again" : "");
            pause_ms(3600000);
            failures = 0;
            continue;
        }
        if (!ready(&ip, text)) {
            show(SEGAP_AGENT_TAILNET, text);
            pause_ms(2000);
            continue;
        }
        server_changed = false;
        session_end_t end = connect_once(ip, text, &lasted);
        if (server_changed) {
            failures = 0;
            continue;
        }
        if (end == END_REMOVED) {
            segap_log(ESP_LOG_WARN, SEGAP_LOG_AGENT, "%s", text);
            server.removed = 1;
            save();
            let_go();
            continue;
        }
        if (lasted >= STABLE_MS) failures = 0;
        uint32_t wait = end == END_SOON ? 2000 : proto_backoff_ms(failures++, esp_random());
        if (segap_cfg_trial_left() && wait > 3000) wait = 3000;     // the change is undone unless the server is reached in time
        segap_log(ESP_LOG_INFO, SEGAP_LOG_AGENT, "Not connected (%s), next attempt in %u s", text, (unsigned)(wait + 500) / 1000);
        xSemaphoreTake(lock, portMAX_DELAY);
        retry_at_ms = now_ms() + wait;
        xSemaphoreGive(lock);
        show(SEGAP_AGENT_WAITING, text);
        int64_t from = now_ms();
        if (pause_ms(wait)) {
            failures = 0;
            if (now_ms() - from < 1000) vTaskDelay(pdMS_TO_TICKS(1000));    // events come in bursts
        }
    }
}

static void on_event(const segap_event_info_t *e, void *arg) {
    switch (e->id) {
    case SEGAP_EVENT_ONLINE: case SEGAP_EVENT_TAILNET_UP: wake_agent(F_KICK); break;
    case SEGAP_EVENT_UPLINK_CHANGED: wake_agent(F_UPLINK); break;
    case SEGAP_EVENT_HOTSPOT: wake_agent(F_HOTSPOT); break;
    case SEGAP_EVENT_BOARD_ATTACHED: case SEGAP_EVENT_BOARD_DETACHED: case SEGAP_EVENT_PORT: case SEGAP_EVENT_LOCATION: wake_agent(F_REPORT); break;
    case SEGAP_EVENT_STORAGE: wake_agent(F_REPORT | F_CARD); break;
    default: break;
    }
}

// ---------------------------------------------------------------- the contract

esp_err_t segap_agent_start(void) {
    lock = xSemaphoreCreateMutex();
    changes = xQueueCreate(8, sizeof(job_t));
    relays = xQueueCreate(8, sizeof(job_t));
    uploads = xQueueCreate(2, sizeof(job_t));
    done = xQueueCreate(24, sizeof(done_t));
    card_orders = xQueueCreate(8, sizeof(card_order_t));
    kept = xQueueCreate(1, sizeof(kept_t));
    buf = ag_big_alloc(BUF);
    if (!lock || !changes || !relays || !uploads || !done || !card_orders || !kept || !buf) return ESP_ERR_NO_MEM;
    if (xTaskCreateWithCaps(agent_task, "sg_agent", 12288, NULL, 5, &task, PSRAM_STACK) != pdPASS ||
        xTaskCreateWithCaps(ops_task, "sg_ops", 8192, NULL, 4, NULL, FLASH_STACK) != pdPASS ||
        xTaskCreateWithCaps(relay_task, "sg_relay", 12288, relays, 4, NULL, PSRAM_STACK) != pdPASS ||
        xTaskCreateWithCaps(relay_task, "sg_relay2", 12288, relays, 4, NULL, PSRAM_STACK) != pdPASS ||
        xTaskCreateWithCaps(relay_task, "sg_upload", 8192, uploads, 4, NULL, PSRAM_STACK) != pdPASS ||
        xTaskCreateWithCaps(card_task, "sg_card", 8192, NULL, 3, NULL, PSRAM_STACK) != pdPASS ||
        xTaskCreateWithCaps(arms_task, "sg_arms", 8192, NULL, 5, &arms_handle, PSRAM_STACK) != pdPASS) return ESP_ERR_NO_MEM;
    return segap_listen(on_event, NULL);
}

esp_err_t segap_agent_enroll(const char *address, const char *code, segap_why_t *why) {
    if (!task) return segap_fail(why, ESP_ERR_INVALID_STATE, "The device is still starting");
    enroll_target_t *t = ag_big_alloc(sizeof *t);
    if (!t) return segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
    esp_err_t e = enroll_parse(address, code, t, why);
    if (e == ESP_OK) {
        xSemaphoreTake(lock, portMAX_DELAY);
        if (order.enrolling) e = ESP_ERR_INVALID_STATE;
        else {
            order.target = *t;
            order.enrolling = true;
            order.failed[0] = 0;
            strcpy(order.progress, "Enrolling");
        }
        xSemaphoreGive(lock);
        if (e != ESP_OK) segap_fail(why, e, "An enrollment is under way already");
        else if (xTaskCreateWithCaps(enroll_task, "sg_enroll", 12288, NULL, 4, NULL, PSRAM_STACK) != pdPASS) {
            xSemaphoreTake(lock, portMAX_DELAY);
            order.enrolling = false;
            ag_wipe(&order.target, sizeof order.target);
            xSemaphoreGive(lock);
            e = segap_fail(why, ESP_ERR_NO_MEM, "Not enough memory");
        }
    }
    ag_wipe(t, sizeof *t);
    free(t);
    return e;
}

void segap_agent_forget(void) {
    if (!lock) return;
    xSemaphoreTake(lock, portMAX_DELAY);
    order.forget = true;
    order.failed[0] = 0;
    xSemaphoreGive(lock);
    wake_agent(F_ORDER);
}
