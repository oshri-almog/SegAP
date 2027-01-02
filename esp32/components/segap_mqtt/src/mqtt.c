// MQTT and Home Assistant (MQTT.md). The task sg_mqtt follows the configuration, finds the broker, starts and stops esp-mqtt's client,
// sends the queue, the board's state every 60 s, its position and its discovery, and runs the project's tick. esp-mqtt's own task
// (mqtt_task, its stack in PSRAM: psram/mqtt_psram.h) connects, reads and tells its events; it never waits for sg_mqtt.
// Nothing here starts before esp32.mqtt.enabled; then it goes on trial like every change, and the boot guard can leave it out ("mqtt").
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "esp_attr.h"
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_tls_errors.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lwip/inet.h"
#include "lwip/netdb.h"
#include "mqtt_client.h"
#include "mqtt_rules.h"
#include "segap_int.h"

#define QUEUE       64
#define TICK_MS     200
#define STATE_MS    60000
#define PLACE_MS    10000       // the position at most this often after a change
#define NAME_MS     30000       // a broker whose name isn't known yet: tried again
#define BUFFER      (MQTT_MAX + 256)

enum { F_PLAN = 1, F_UP = 2, F_DOWN = 4, F_HA = 8, F_STATE = 16, F_PLACE = 32, F_WAKE = 64, F_CMD = 128, F_AGAIN = 256, F_TAILNET = 512 };
#define CMDS 8                  // commands that came and wait for sg_mqtt

typedef struct { char *topic, *payload; bool retain; } msg_t;
typedef struct { char topic[65]; int qos; segap_mqtt_command_fn fn; void *arg; } sub_t;      // topic below <B>/<D>/
typedef struct { char *topic, *payload; size_t len; } cmd_t;                                    // topic below <B>/<D>/
typedef struct {                // what the client is made of: another one is a new client
    bool enabled, tls, discovery, location, commands;
    uint16_t port;
    char host[65], topic[65], prefix[33], username[193], password[193], client_id[193];
    bool events, undecoded, discovery433;
    uint8_t min_seen, max_devices;
} want_t;

static SemaphoreHandle_t lock;          // everything up to the next line; held only for copying
static EXT_RAM_BSS_ATTR msg_t queue[QUEUE];
static int head, count;
static EXT_RAM_BSS_ATTR segap_mqtt_status_t st;
static int64_t st_at;                   // since when in this state
static EXT_RAM_BSS_ATTR segap_mqtt_names_t names;
static bool names_on;
static portMUX_TYPE apps_mux = portMUX_INITIALIZER_UNLOCKED;     // apps and subs: written before they are read, so read without it
static EXT_RAM_BSS_ATTR segap_mqtt_app_t apps[SEGAP_MQTT_APPS];
static int n_apps;
static EXT_RAM_BSS_ATTR sub_t subs[SEGAP_MQTT_SUBS];
static int n_subs;
static EXT_RAM_BSS_ATTR cmd_t cmds[CMDS];
static int cmd_head, cmd_count;
static EXT_RAM_BSS_ATTR char refused[160];               // the last connection's error, from esp-mqtt's task

static TaskHandle_t task;
static atomic_uint flags;
static atomic_int failures;             // connections that failed in a row (esp-mqtt's task counts, sg_mqtt looks)
static EXT_RAM_BSS_ATTR want_t cur, next;       // from here on: the task only
static esp_mqtt_client_handle_t client;
static EXT_RAM_BSS_ATTR char status_topic[MQTT_TOPIC_MAX], ha_topic[MQTT_TOPIC_MAX], named[65];   // named: the name given to segap_net_host_set
static int watch = -1;
static bool started_once;

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }
static void take(void) { xSemaphoreTake(lock, portMAX_DELAY); }
static void wipe(void *p, size_t n) { volatile uint8_t *b = p; while (n--) *b++ = 0; }       // the broker's password
static void give(void) { xSemaphoreGive(lock); }
static void poke(unsigned f) { atomic_fetch_or(&flags, f); if (task) xTaskNotifyGive(task); }
static void *big(size_t n) { void *p = heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); return p ? p : malloc(n); }
static char *copy(const char *s, size_t n) { char *p = big(n + 1); if (p) { memcpy(p, s, n); p[n] = 0; } return p; }

static void set_state(segap_mqtt_state_t s, const char *error) {
    take();
    if (st.state != s) st_at = now_ms();
    st.state = s;
    if (error) strlcpy(st.error, error, sizeof st.error);
    give();
}

// ---------------------------------------------------------------- the queue

static void forget(msg_t *m) { free(m->topic); free(m->payload); m->topic = m->payload = NULL; }

static void flush(void) {
    take();
    msg_t gone[QUEUE];
    int n = count;
    for (int i = 0; i < n; i++) gone[i] = queue[(head + i) % QUEUE];
    st.dropped += (uint32_t)n;
    head = count = 0;
    st.queued = 0;
    give();
    for (int i = 0; i < n; i++) forget(&gone[i]);
}

esp_err_t segap_mqtt_publish_to(const char *topic, const char *payload, bool retain) {
    if (!lock || !topic || !payload || strlen(topic) >= MQTT_TOPIC_MAX) return ESP_ERR_INVALID_ARG;
    take();
    bool up = names_on && names.connected;
    if (!up) st.dropped++;
    give();
    if (!up) return ESP_ERR_INVALID_STATE;
    size_t n = strlen(payload);
    msg_t m = { copy(topic, strlen(topic)), copy(payload, n), retain }, old = { 0 };
    if (m.payload && n > MQTT_MAX && !mqtt_cut(m.payload, MQTT_MAX)) { forget(&m); take(); st.dropped++; give(); return ESP_ERR_INVALID_SIZE; }
    if (!m.topic || !m.payload) { forget(&m); take(); st.dropped++; give(); return ESP_ERR_NO_MEM; }
    take();
    if (count == QUEUE) {               // the oldest goes
        old = queue[head];
        head = (head + 1) % QUEUE;
        count--;
        st.dropped++;
    }
    queue[(head + count++) % QUEUE] = m;
    st.queued = (uint16_t)count;
    give();
    forget(&old);
    poke(0);
    return ESP_OK;
}

esp_err_t segap_mqtt_publish(const char *topic, const char *payload, bool retain) {
    char t[MQTT_TOPIC_MAX];
    if (!lock) return ESP_ERR_INVALID_STATE;
    take();
    bool on = names_on && mqtt_topic(t, sizeof t, names.base, names.device, topic ? topic : "");
    give();
    return on ? segap_mqtt_publish_to(t, payload, retain) : ESP_ERR_INVALID_STATE;
}

size_t segap_mqtt_room(void) {
    if (!lock) return 0;
    take();
    size_t n = QUEUE - count;
    give();
    return n;
}

void segap_mqtt_wake(void) { poke(F_WAKE); }
void segap_mqtt_state_now(void) { poke(F_STATE); }

bool segap_mqtt_names(segap_mqtt_names_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return false;
    take();
    bool on = names_on;
    if (on) *out = names;
    give();
    return on;
}

esp_err_t segap_mqtt_app(const segap_mqtt_app_t *a) {
    if (!a || !mqtt_app_name_ok(a->name)) return ESP_ERR_INVALID_ARG;
    esp_err_t e = ESP_OK;
    taskENTER_CRITICAL(&apps_mux);
    for (int i = 0; i < n_apps; i++) if (!strcmp(apps[i].name, a->name)) e = ESP_ERR_INVALID_STATE;
    if (e == ESP_OK && n_apps == SEGAP_MQTT_APPS) e = ESP_ERR_NO_MEM;
    if (e == ESP_OK) apps[n_apps++] = *a;
    taskEXIT_CRITICAL(&apps_mux);
    return e;
}

esp_err_t segap_mqtt_subscribe(const char *topic, int qos, segap_mqtt_command_fn fn, void *arg) {
    if (!fn || !mqtt_sub_ok(topic) || qos < 0 || qos > 1) return ESP_ERR_INVALID_ARG;
    esp_err_t e = ESP_OK;
    taskENTER_CRITICAL(&apps_mux);
    if (n_subs == SEGAP_MQTT_SUBS) e = ESP_ERR_NO_MEM;
    else {
        strlcpy(subs[n_subs].topic, topic, sizeof subs[n_subs].topic);
        subs[n_subs].qos = qos;
        subs[n_subs].fn = fn;
        subs[n_subs].arg = arg;
        n_subs++;
    }
    taskEXIT_CRITICAL(&apps_mux);
    if (e == ESP_OK) poke(F_PLAN);      // a new subscription while connected: the client starts again with it
    return e;
}

// Each app's callback in turn: the callbacks are read without the lock; an entry is never changed once it is there
#define EACH_APP(call) for (int i_ = 0, n_ = n_apps; i_ < n_; i_++) { const segap_mqtt_app_t *a_ = &apps[i_]; call; }

// ---------------------------------------------------------------- status

static const char *const words[] = { "OFF", "WAITING", "CONNECTING", "CONNECTED" };

void segap_mqtt_status(segap_mqtt_status_t *out) {
    memset(out, 0, sizeof *out);
    if (!lock) return;
    take();
    *out = st;
    out->since_s = (uint32_t)((now_ms() - st_at) / 1000);
    give();
}

cJSON *segap_mqtt_status_json(void) {
    segap_mqtt_status_t s;
    segap_mqtt_names_t n;
    segap_mqtt_status(&s);
    bool on = segap_mqtt_names(&n);
    cJSON *o = cJSON_CreateObject();
    cJSON_AddBoolToObject(o, "enabled", on);
    cJSON_AddStringToObject(o, "state", words[s.state < 4 ? s.state : 0]);
    if (s.broker[0]) cJSON_AddStringToObject(o, "broker", s.broker); else cJSON_AddNullToObject(o, "broker");
    cJSON_AddBoolToObject(o, "tls", s.tls);
    if (s.error[0]) cJSON_AddStringToObject(o, "error", s.error); else cJSON_AddNullToObject(o, "error");
    cJSON_AddNumberToObject(o, "sinceS", s.since_s);
    cJSON_AddNumberToObject(o, "published", s.published);
    cJSON_AddNumberToObject(o, "dropped", s.dropped);
    cJSON_AddNumberToObject(o, "connects", s.connects);
    cJSON_AddNumberToObject(o, "queued", s.queued);
    if (on) {
        char t[MQTT_TOPIC_MAX];
        mqtt_topic(t, sizeof t, n.base, n.device, "");
        t[strlen(t) - 1] = 0;
        cJSON_AddStringToObject(o, "topic", t);
    } else cJSON_AddNullToObject(o, "topic");
    cJSON_AddBoolToObject(o, "discovery", on && n.prefix[0]);
    return o;
}

// ---------------------------------------------------------------- esp-mqtt's events, in its task

static void why_of(const esp_mqtt_error_codes_t *c, char *out, size_t n) {
    if (c->error_type == MQTT_ERROR_TYPE_CONNECTION_REFUSED) {
        switch (c->connect_return_code) {
        case MQTT_CONNECTION_REFUSE_PROTOCOL: snprintf(out, n, "The broker refused the connection: it doesn't take MQTT 3.1.1"); return;
        case MQTT_CONNECTION_REFUSE_ID_REJECTED: snprintf(out, n, "The broker refused the client id"); return;
        case MQTT_CONNECTION_REFUSE_SERVER_UNAVAILABLE: snprintf(out, n, "The broker says it is unavailable"); return;
        case MQTT_CONNECTION_REFUSE_BAD_USERNAME: snprintf(out, n, "The broker refused the user name or the password"); return;
        case MQTT_CONNECTION_REFUSE_NOT_AUTHORIZED: snprintf(out, n, "The broker refused this login: not authorized"); return;
        default: snprintf(out, n, "The broker refused the connection (%d)", (int)c->connect_return_code); return;
        }
    }
    esp_err_t t = c->esp_tls_last_esp_err;
    if (c->esp_tls_cert_verify_flags) snprintf(out, n, "The broker's certificate isn't trusted (%s)", (c->esp_tls_cert_verify_flags & 1) ? "expired" : "not signed by a known authority, or for another name");
    else if (t == ESP_ERR_ESP_TLS_CANNOT_RESOLVE_HOSTNAME) snprintf(out, n, "The broker's name can't be found");
    else if (t == ESP_ERR_ESP_TLS_FAILED_CONNECT_TO_HOST || t == ESP_ERR_ESP_TLS_CONNECTION_TIMEOUT)
        snprintf(out, n, "The broker doesn't answer%s%s", c->esp_transport_sock_errno ? ": " : "", c->esp_transport_sock_errno ? strerror(c->esp_transport_sock_errno) : "");
    else if (t) snprintf(out, n, "Can't connect to the broker: %s", esp_err_to_name(t));
    else if (c->esp_transport_sock_errno) snprintf(out, n, "The connection to the broker broke: %s", strerror(c->esp_transport_sock_errno));
    else snprintf(out, n, "The connection to the broker was lost");
}

static void on_mqtt(void *arg, esp_event_base_t base, int32_t id, void *data) {
    const esp_mqtt_event_t *e = data;
    switch ((esp_mqtt_event_id_t)id) {
    case MQTT_EVENT_CONNECTED: poke(F_UP); break;
    case MQTT_EVENT_DISCONNECTED: poke(F_DOWN); break;
    case MQTT_EVENT_ERROR: {            // why the connection failed; MQTT_EVENT_DISCONNECTED follows. A refused subscription changes nothing
        char t[160];
        if (!e->error_handle || (e->error_handle->error_type != MQTT_ERROR_TYPE_TCP_TRANSPORT && e->error_handle->error_type != MQTT_ERROR_TYPE_CONNECTION_REFUSED)) break;
        if (e->error_handle->error_type == MQTT_ERROR_TYPE_TCP_TRANSPORT && atomic_fetch_add(&failures, 1) + 1 == MQTT_AGAIN_AFTER) poke(F_AGAIN);
        why_of(e->error_handle, t, sizeof t);
        take();
        strlcpy(refused, t, sizeof refused);
        give();
        break;
    }
    case MQTT_EVENT_DATA: {
        if (e->topic_len == (int)strlen(ha_topic) && !memcmp(e->topic, ha_topic, e->topic_len)) {     // Home Assistant has started: everything again
            if (e->data_len == 6 && !memcmp(e->data, "online", 6)) poke(F_HA);
            break;
        }
        // a command: below <B>/<D>/, whole (not in pieces), at most 2 KB; handed to sg_mqtt
        size_t base = strlen(status_topic) - 6;             // "<B>/<D>/"
        if (e->topic_len <= (int)base || memcmp(e->topic, status_topic, base) || e->current_data_offset || e->data_len != e->total_data_len || e->data_len > MQTT_MAX) break;
        cmd_t c = { copy(e->topic + base, (size_t)e->topic_len - base), copy(e->data, (size_t)e->data_len), (size_t)e->data_len }, old = { 0 };
        if (!c.topic || !c.payload) { free(c.topic); free(c.payload); break; }
        take();
        if (cmd_count == CMDS) { old = cmds[cmd_head]; cmd_head = (cmd_head + 1) % CMDS; cmd_count--; st.dropped++; }
        cmds[(cmd_head + cmd_count++) % CMDS] = c;
        give();
        free(old.topic);
        free(old.payload);
        poke(F_CMD);
        break;
    }
    default: break;
    }
}

// ---------------------------------------------------------------- the client

static void read_plan(void) {
    segap_plan_t *p = segap_plan_get();
    if (!p) return;
    want_t w = { .enabled = p->mqtt.enabled, .tls = p->mqtt.tls, .discovery = p->mqtt.discovery, .location = p->mqtt.location && p->gps.share, .commands = p->mqtt.commands,
                 .port = p->mqtt.port, .events = p->rtl433.events, .undecoded = p->rtl433.undecoded, .discovery433 = p->rtl433.discovery,
                 .min_seen = p->rtl433.min_seen, .max_devices = p->rtl433.max_devices };
    strlcpy(w.host, p->mqtt.host, sizeof w.host);
    strlcpy(w.topic, p->mqtt.topic, sizeof w.topic);
    strlcpy(w.prefix, p->mqtt.prefix, sizeof w.prefix);
    strlcpy(w.username, p->mqtt.username, sizeof w.username);
    strlcpy(w.password, p->mqtt.password, sizeof w.password);
    strlcpy(w.client_id, p->mqtt.client_id, sizeof w.client_id);
    segap_plan_free(p);
    next = w;
    wipe(&w, sizeof w);
}

static void stop_client(void) {
    if (!client) return;
    take();
    bool up = names.connected;
    names.connected = false;
    give();
    if (up) esp_mqtt_client_publish(client, status_topic, "offline", 0, 1, 1);     // a clean end sends no last will
    esp_mqtt_client_stop(client);
    esp_mqtt_client_destroy(client);
    client = NULL;
    flush();
    if (named[0]) {
        segap_agent_status_t a;
        segap_agent_status(&a);
        if (strcasecmp(a.server, named)) segap_net_host_set(named, (esp_ip4_addr_t){ 0 });    // the server's own name stays the agent's
        named[0] = 0;
    }
}

static void warm(esp_ip4_addr_t ip) {   // the first packets to a peer get lost while WireGuard's session comes up
    segap_busy(watch, 10);
    segap_ts_warm(ip, 5000);
    segap_alive(watch);
}

// The broker's address (mqtt_find): an address as it is; a tailnet's name while Tailscale runs among its peers first, then DNS; while
// Tailscale starts, a wait for it. A peer's address is given to every connection by its name (segap_net_host_set), so TLS checks that
// name. Returns 0 = found, else the ms until the next try; why: for the status.
static uint32_t find_broker(char *why, size_t n) {
    segap_ts_status_t ts;
    segap_ts_status(&ts);
    int state = ts.state == SEGAP_TS_UP ? 2 : ts.state == SEGAP_TS_WAITING || ts.state == SEGAP_TS_STARTING ? 1 : 0;
    esp_ip4_addr_t ip = { 0 };
    switch (mqtt_find(cur.host, ts.name, state, (uint32_t)(now_ms() / 1000))) {
    case MQTT_FIND_ADDRESS:
        if (state == 2 && mqtt_tailnet_address(cur.host) && esp_netif_str_to_ip4(cur.host, &ip) == ESP_OK) warm(ip);
        return 0;
    case MQTT_FIND_WAIT:
        snprintf(why, n, "Waiting for Tailscale to find %.64s among the tailnet's machines", cur.host);
        return 5000;
    case MQTT_FIND_TAILNET: {
        char names_[3][72];
        int k = mqtt_tailnet_names(cur.host, ts.name, names_);
        for (int i = 0; i < k && !ip.addr; i++) if (segap_ts_resolve(names_[i], &ip) != ESP_OK) ip.addr = 0;
        if (ip.addr && segap_net_host_set(cur.host, ip) == ESP_OK) {
            strlcpy(named, cur.host, sizeof named);
            char t[16];
            segap_log(ESP_LOG_INFO, SEGAP_LOG_MQTT, "the broker %s is a machine of the tailnet: %s", cur.host, esp_ip4addr_ntoa(&ip, t, sizeof t));
            warm(ip);
            return 0;
        }
        break;                          // not among the peers: DNS
    }
    case MQTT_FIND_DNS: break;
    }
    struct addrinfo hints = { .ai_family = AF_INET, .ai_socktype = SOCK_STREAM }, *res = NULL;
    segap_busy(watch, 30);
    int bad = getaddrinfo(cur.host, NULL, &hints, &res);
    segap_alive(watch);
    if (!bad) { freeaddrinfo(res); return 0; }
    bool peer = mqtt_tailnet_name(cur.host, ts.name) != NULL;
    snprintf(why, n, "The broker's name %.64s isn't known: not to DNS%s", cur.host, peer && state == 2 ? ", and not in the tailnet" : peer ? ", and Tailscale doesn't run" : "");
    return NAME_MS;
}

// 0 = started, else the ms until the next try
static uint32_t start_client(void) {
    char why[160] = "";
    if (cur.tls && segap_time_ms() <= 0) { set_state(SEGAP_MQTT_WAITING, "Waiting for the clock: TLS checks the broker's certificate by the date"); return 5000; }
    uint32_t later = find_broker(why, sizeof why);
    if (later) { set_state(SEGAP_MQTT_WAITING, why); return later; }
    failures = 0;
    esp_mqtt_client_config_t c = {
        .broker.address.hostname = cur.host,
        .broker.address.port = cur.port,
        .broker.address.transport = cur.tls ? MQTT_TRANSPORT_OVER_SSL : MQTT_TRANSPORT_OVER_TCP,
        .broker.verification.crt_bundle_attach = cur.tls ? esp_crt_bundle_attach : NULL,
        .credentials.username = cur.username[0] ? cur.username : NULL,
        .credentials.client_id = cur.client_id[0] ? cur.client_id : names.device,
        .credentials.authentication.password = cur.password[0] ? cur.password : NULL,
        .session.last_will = { .topic = status_topic, .msg = "offline", .msg_len = 7, .qos = 1, .retain = 1 },
        .session.keepalive = 60,
        .network.reconnect_timeout_ms = 10000,
        .network.timeout_ms = 5000,
        .task.priority = 4,
        .task.stack_size = 8192,        // in PSRAM: psram/mqtt_psram.h
        .buffer.size = BUFFER,          // over 1 KB: in PSRAM too
        .buffer.out_size = BUFFER,
    };
    if (!started_once) {                // its errors are in status.mqtt.error; in the log every 10 s they would push everything else out
        static const char *const quiet[] = { "mqtt_client", "esp-tls", "esp-tls-mbedtls", "transport_base", "transport" };
        for (size_t i = 0; i < sizeof quiet / sizeof *quiet; i++) esp_log_level_set(quiet[i], ESP_LOG_NONE);
    }
    segap_starting("mqtt");
    client = esp_mqtt_client_init(&c);
    esp_err_t e = client ? esp_mqtt_client_register_event(client, ESP_EVENT_ANY_ID, on_mqtt, NULL) : ESP_ERR_NO_MEM;
    if (e == ESP_OK) e = esp_mqtt_client_start(client);
    segap_starting(NULL);
    started_once = true;
    if (e != ESP_OK) {
        if (client) esp_mqtt_client_destroy(client);
        client = NULL;
        set_state(SEGAP_MQTT_WAITING, "Not enough memory for MQTT: it tries again in 30 s");
        return NAME_MS;
    }
    set_state(SEGAP_MQTT_CONNECTING, "");
    return 0;
}

// The configuration changed, or a new subscription came: a new client when anything of it is new
static int subscribed;                  // of subs: those the client was made with
static void follow(void) {
    read_plan();
    bool same = !memcmp(&cur, &next, sizeof cur) && (subscribed == n_subs || !cur.commands);
    if (same && (client || !cur.enabled)) return;
    stop_client();
    wipe(&cur, sizeof cur);
    cur = next;
    subscribed = n_subs;
    wipe(&next, sizeof next);
    take();
    names_on = cur.enabled;
    memset(&names, 0, sizeof names);
    if (cur.enabled) {
        const segap_ident_t *id = segap_ident();
        strlcpy(names.base, cur.topic, sizeof names.base);
        mqtt_device_name(id->hostname, names.device);
        if (cur.discovery) strlcpy(names.prefix, cur.prefix, sizeof names.prefix);
        mqtt_node("segap", id->mac, names.node);
        names.location = cur.location;
        names.commands = cur.commands;
        snprintf(st.broker, sizeof st.broker, "%.64s:%u", cur.host, cur.port);
    } else st.broker[0] = 0;
    st.tls = cur.tls;
    refused[0] = 0;
    give();
    mqtt_topic(status_topic, sizeof status_topic, names.base, names.device, "status");
    snprintf(ha_topic, sizeof ha_topic, "%s/status", names.prefix);
    if (!cur.enabled) { set_state(SEGAP_MQTT_OFF, ""); return; }
    segap_log(ESP_LOG_INFO, SEGAP_LOG_MQTT, "to the broker %s:%u%s as %s, topics %s/%s/...", cur.host, cur.port, cur.tls ? " with TLS" : "", names.device, names.base, names.device);
}

// ---------------------------------------------------------------- what the board says

static void publish_json(const char *sub, cJSON *o, bool retain) {
    char *t = o ? cJSON_PrintUnformatted(o) : NULL;
    cJSON_Delete(o);
    if (t) segap_mqtt_publish(sub, t, retain);
    cJSON_free(t);
}

static void publish_state(void) {
    segap_uplink_t *u = big(SEGAP_UPLINKS * sizeof *u), now;
    size_t n = u ? segap_net_uplinks(u, SEGAP_UPLINKS) : 0;
    bool online = segap_net_current(&now);
    char ip[16] = "";
    if (online && now.ip.addr) esp_ip4addr_ntoa(&now.ip, ip, sizeof ip);
    segap_store_state_t card;
    segap_store_state(&card);
    cJSON *gps = segap_gps_status(), *sats = cJSON_GetObjectItemCaseSensitive(gps, "sats");
    mqtt_facts_t f = { .uptime_s = (uint32_t)(now_ms() / 1000), .version = segap_ident()->version, .uplink = online ? now.name : NULL, .ip = ip,
                       .heap_free = (int64_t)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA),
                       .card_free_mb = card.state == SEGAP_CARD_READY || card.state == SEGAP_CARD_FULL ? (int32_t)card.free_mb : -1,
                       .gps_state = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(gps, "state")), .gps_sats = cJSON_IsNumber(sats) ? sats->valueint : -1 };
    for (size_t i = 0; i < n; i++) if (!strcmp(u[i].name, "wifi") && u[i].up && u[i].rssi) f.wifi_rssi = u[i].rssi;
    cJSON *o = mqtt_state(&f);
    cJSON_Delete(gps);
    free(u);
    EACH_APP(if (a_->state) a_->state(o, a_->arg));
    publish_json("state", o, false);
}

static void publish_place(void) {
    segap_location_t l;
    if (names.location && segap_location_public(&l) && l.live) publish_json("location", mqtt_location(l.lat, l.lon, l.acc_m), false);
}

static void discover(void) {
    if (!names.prefix[0]) return;
    const segap_ident_t *id = segap_ident();
    segap_uplink_t now;
    char url[40] = "", ip[16], topic[MQTT_TOPIC_MAX];
    if (segap_net_current(&now) && now.ip.addr) snprintf(url, sizeof url, "http://%s/", esp_ip4addr_ntoa(&now.ip, ip, sizeof ip));
    mqtt_board_t b = { names.base, names.device, names.prefix, names.node, id->product, segap_board()->model, id->version, url, "SegAP" };
    for (int k = -1, n = n_apps; k < n; k++) {             // the board's own, then each app's
        size_t count = k < 0 ? mqtt_board_n : apps[k].n_fields;
        for (size_t i = 0; i < count; i++) {
            const segap_mqtt_field_t *a = k < 0 ? NULL : &apps[k].fields[i];
            mqtt_field_t f = a ? (mqtt_field_t){ a->key, a->name, a->unit, a->device_class, a->state_class, a->diagnostic } : mqtt_board_fields[i];
            cJSON *o = mqtt_board_sensor(&b, &f, topic);
            char *t = cJSON_PrintUnformatted(o);
            cJSON_Delete(o);
            if (t) segap_mqtt_publish_to(topic, t, true);
            cJSON_free(t);
        }
    }
    cJSON *o = mqtt_board_tracker(&b, topic);
    char *t = names.location ? cJSON_PrintUnformatted(o) : NULL;
    cJSON_Delete(o);
    segap_mqtt_publish_to(topic, t ? t : "", true);         // "" takes a tracker back that was there before
    cJSON_free(t);
}

// ---------------------------------------------------------------- the task

static void send_queue(void) {
    for (;;) {
        msg_t m;
        take();
        bool any = count > 0 && names.connected;
        if (any) {
            m = queue[head];
            head = (head + 1) % QUEUE;
            count--;
            st.queued = (uint16_t)count;
        }
        give();
        if (!any) return;
        int r = esp_mqtt_client_publish(client, m.topic, m.payload, (int)strlen(m.payload), 0, m.retain);
        forget(&m);
        take();
        if (r < 0) st.dropped++; else st.published++;
        give();
        segap_alive(watch);
        if (r < 0) return;              // esp-mqtt finds out and connects again
    }
}

static void begin(void);

// The commands that came, to the callbacks whose topics match
static void commands(void) {
    for (;;) {
        cmd_t c;
        take();
        bool any = cmd_count > 0;
        if (any) { c = cmds[cmd_head]; cmd_head = (cmd_head + 1) % CMDS; cmd_count--; }
        give();
        if (!any) return;
        for (int i = 0; names.commands && i < subscribed; i++) if (mqtt_match(subs[i].topic, c.topic)) subs[i].fn(c.topic, c.payload, c.len, subs[i].arg);
        free(c.topic);
        free(c.payload);
    }
}

static void on_event(const segap_event_info_t *e, void *arg) {
    if (e->id == SEGAP_EVENT_CONFIG && !task) begin();
    if (e->id == SEGAP_EVENT_CONFIG) poke(F_PLAN);
    else if (e->id == SEGAP_EVENT_LOCATION) poke(F_PLACE);
    else if (e->id == SEGAP_EVENT_ONLINE || e->id == SEGAP_EVENT_OFFLINE || e->id == SEGAP_EVENT_UPLINK_CHANGED || e->id == SEGAP_EVENT_STORAGE) poke(F_STATE);
    else if (e->id == SEGAP_EVENT_TAILNET_UP) poke(F_TAILNET);  // a broker in the tailnet may be found now
}

static void mqtt_task(void *arg) {
    int64_t next_state = 0, next_place = 0, last_place = 0, next_try = 0;
    watch = segap_watch_add("sg_mqtt", SEGAP_WATCH_S);
    follow();
    for (;;) {
        ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(cur.enabled ? TICK_MS : 60000));    // switched off again: it only waits
        segap_alive(watch);
        unsigned f = atomic_exchange(&flags, 0);
        int64_t now = now_ms();
        if (f & F_PLAN) { follow(); next_try = 0; }
        if (!cur.enabled) continue;
        if (f & F_AGAIN && client && !names.connected && mqtt_find(cur.host, "", 0, UINT32_MAX) != MQTT_FIND_ADDRESS) {
            segap_log(ESP_LOG_INFO, SEGAP_LOG_MQTT, "%d connections to %s failed: its name is looked up again", MQTT_AGAIN_AFTER, cur.host);
            stop_client();              // esp-mqtt would go on with the address it found first
            next_try = 0;
        }
        if (!client && (now >= next_try || f & F_TAILNET)) {
            uint32_t later = start_client();
            next_try = later ? now + later : 0;
        }
        if (!client) continue;
        if (f & F_DOWN) {
            take();
            bool was = names.connected;
            names.connected = false;
            char why[160];
            strlcpy(why, refused[0] ? refused : "The connection to the broker was lost", sizeof why);
            give();
            flush();
            set_state(SEGAP_MQTT_CONNECTING, why);
            if (was) segap_log(ESP_LOG_WARN, SEGAP_LOG_MQTT, "lost the broker: %s", why);
        }
        if (f & F_UP) {
            take();
            names.connected = true;
            st.connects++;
            refused[0] = 0;
            failures = 0;
            give();
            set_state(SEGAP_MQTT_CONNECTED, "");
            segap_log(ESP_LOG_INFO, SEGAP_LOG_MQTT, "connected to %s", st.broker);
            esp_mqtt_client_publish(client, status_topic, "online", 0, 1, 1);
            if (names.prefix[0]) esp_mqtt_client_subscribe(client, ha_topic, 0);
            for (int i = 0; cur.commands && i < subscribed; i++) {
                char t[MQTT_TOPIC_MAX];
                if (mqtt_topic(t, sizeof t, names.base, names.device, subs[i].topic)) esp_mqtt_client_subscribe(client, t, subs[i].qos);
            }
            f |= F_HA;
            next_state = next_place = 0;
        }
        if (!names.connected) continue;
        if (f & F_HA) {
            discover();
            EACH_APP(if (a_->discovery) a_->discovery(a_->arg));
        }
        if (f & F_STATE) next_state = 0;
        if (f & F_PLACE && next_place > last_place + PLACE_MS) next_place = last_place + PLACE_MS;     // soon, but not with every fix
        if (now >= next_state) { publish_state(); next_state = now + STATE_MS; }
        if (now >= next_place) { publish_place(); last_place = now; next_place = now + STATE_MS; }
        if (f & F_CMD) commands();
        EACH_APP(if (a_->tick) a_->tick(a_->arg));
        send_queue();
    }
}

// The task comes with the first configuration that switches MQTT on: until then nothing runs.
static void begin(void) {
    static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
    static bool creating;
    segap_plan_t *p = segap_plan_get();
    bool on = p && p->mqtt.enabled;
    segap_plan_free(p);
    if (!on) return;
    taskENTER_CRITICAL(&mux);
    bool mine = !creating;
    creating = true;
    taskEXIT_CRITICAL(&mux);
    if (!mine) return;
    if (!segap_safe_allows("mqtt")) {
        set_state(SEGAP_MQTT_OFF, segap_safe_mode() != SEGAP_SAFE_NO ? "MQTT stays off in safe mode" : "MQTT stays off: the device crashed three times with it");
        segap_log(ESP_LOG_WARN, SEGAP_LOG_MQTT, "stays off for this start");
        return;
    }
    TaskHandle_t t;
    if (xTaskCreateWithCaps(mqtt_task, "sg_mqtt", 8192, NULL, 4, &t, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) {
        set_state(SEGAP_MQTT_OFF, "Not enough memory for MQTT: restart the device");
        return;
    }
    task = t;
    xTaskNotifyGive(t);
}

esp_err_t segap_mqtt_start(void) {
    lock = xSemaphoreCreateMutex();
    if (!lock) return ESP_ERR_NO_MEM;
    st_at = now_ms();
    esp_err_t e = segap_listen(on_event, NULL);
    begin();
    return e;
}
