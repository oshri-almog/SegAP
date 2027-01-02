// Events, and what the project registered: callbacks, telemetry, requests.
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include "core_int.h"
#include "freertos/event_groups.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"

#define WAITING 32
#define INNER 20
#define TELEMETRY_MAX 8192

typedef struct { segap_event_fn fn; void *arg; } listener_t;
typedef struct { char name[33]; segap_op_fn fn; void *arg; } op_t;

static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static listener_t inner[INNER], outer[8];
static size_t inner_n, outer_n;
static op_t ops[16];
static size_t op_n;
static segap_telemetry_fn telemetry_fn;
static void *telemetry_arg;
static QueueHandle_t queue, outer_queue;
static atomic_uint dropped, outer_dropped;
static atomic_bool online, connected;

bool core_online(void) { return online; }
bool core_connected(void) { return connected; }

static esp_err_t add_listener(listener_t *list, size_t *n, size_t max, segap_event_fn fn, void *arg) {
    if (!fn) return ESP_ERR_INVALID_ARG;
    esp_err_t e = ESP_ERR_NO_MEM;
    taskENTER_CRITICAL(&lock);
    if (*n < max) {
        list[*n] = (listener_t){ fn, arg };
        ++*n;
        e = ESP_OK;
    }
    taskEXIT_CRITICAL(&lock);
    return e;
}
esp_err_t segap_on_event(segap_event_fn fn, void *arg) { return add_listener(outer, &outer_n, 8, fn, arg); }
esp_err_t segap_listen(segap_event_fn fn, void *arg) { return add_listener(inner, &inner_n, INNER, fn, arg); }

static void call(const listener_t *list, const size_t *n, const segap_event_info_t *e) {
    taskENTER_CRITICAL(&lock);
    size_t count = *n;              // entries are only added, never changed
    taskEXIT_CRITICAL(&lock);
    for (size_t i = 0; i < count; i++) list[i].fn(e, list[i].arg);
}

// Made with the first event that a project's callback waits for: boards without one save the memory.
static void project_loop(void *arg) {
    for (segap_event_info_t e;;) if (xQueueReceive(outer_queue, &e, portMAX_DELAY) == pdTRUE) call(outer, &outer_n, &e);
}

static void to_project(const segap_event_info_t *e) {
    if (!outer_n) return;
    if (!outer_queue) {
        outer_queue = xQueueCreateWithCaps(WAITING, sizeof *e, MALLOC_CAP_SPIRAM);
        if (outer_queue && core_task(project_loop, "sg_project", 6144, NULL, 4, true, NULL) != ESP_OK) {
            vQueueDeleteWithCaps(outer_queue);
            outer_queue = NULL;
        }
    }
    if (!outer_queue || xQueueSend(outer_queue, e, 0) != pdTRUE) outer_dropped++;
}

static void event_loop(void *arg) {
    unsigned told = 0, outer_told = 0;
    for (segap_event_info_t e;;) {
        if (xQueueReceive(queue, &e, portMAX_DELAY) != pdTRUE) continue;
        call(inner, &inner_n, &e);
        to_project(&e);
        unsigned d = dropped, o = outer_dropped;
        if (d != told) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "%u events were dropped: a listener is too slow", d - told);
        if (o != outer_told) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "%u events for the project were dropped: its callback is too slow", o - outer_told);
        told = d;
        outer_told = o;
    }
}

esp_err_t core_events_start(void) {
    queue = xQueueCreateWithCaps(WAITING, sizeof(segap_event_info_t), MALLOC_CAP_SPIRAM);
    return queue ? core_task(event_loop, "sg_event", 4096, NULL, 6, false, NULL) : ESP_ERR_NO_MEM;
}

void segap_emit(segap_event_t id, const char *text, uint32_t flags, bool local) {
    if (id == SEGAP_EVENT_ONLINE || id == SEGAP_EVENT_OFFLINE) online = id == SEGAP_EVENT_ONLINE;
    if (id == SEGAP_EVENT_SERVER_CONNECTED || id == SEGAP_EVENT_SERVER_DISCONNECTED) connected = id == SEGAP_EVENT_SERVER_CONNECTED;
    segap_event_info_t e = { .id = id, .flags = flags, .local = local };
    if (text) strlcpy(e.text, text, sizeof e.text);
    if (!queue || xQueueSend(queue, &e, 0) != pdTRUE) dropped++;
}

bool segap_wait_online(TickType_t ticks) {
    TickType_t start = xTaskGetTickCount(), step = pdMS_TO_TICKS(100);
    while (!online) {
        TickType_t gone = xTaskGetTickCount() - start;
        if (ticks != portMAX_DELAY && gone >= ticks) return false;
        TickType_t left = ticks == portMAX_DELAY ? step : ticks - gone;
        vTaskDelay(left < step ? left : step);
    }
    return true;
}

// ---------------------------------------------------------------- telemetry, requests

void segap_set_telemetry(segap_telemetry_fn fn, void *arg) {
    taskENTER_CRITICAL(&lock);
    telemetry_fn = fn;
    telemetry_arg = arg;
    taskEXIT_CRITICAL(&lock);
}

cJSON *segap_project_telemetry(void) {
    taskENTER_CRITICAL(&lock);
    segap_telemetry_fn fn = telemetry_fn;
    void *arg = telemetry_arg;
    taskEXIT_CRITICAL(&lock);
    cJSON *v = fn ? cJSON_CreateObject() : NULL;
    if (!v) return NULL;
    fn(v, arg);
    char *t = cJSON_PrintUnformatted(v);
    bool fits = t && strlen(t) <= TELEMETRY_MAX;
    cJSON_free(t);
    if (fits) return v;
    cJSON_Delete(v);
    static bool told;
    if (!told) segap_log(ESP_LOG_WARN, SEGAP_LOG_CORE, "the project's telemetry is left out: more than 8 KB");
    told = true;
    return NULL;
}

static op_t *find_op(const char *name) {
    for (size_t i = 0; i < op_n; i++) if (!strcmp(ops[i].name, name)) return &ops[i];
    return NULL;
}

esp_err_t segap_register_op(const char *name, segap_op_fn fn, void *arg) {
    if (!name || !fn || strncmp(name, "app.", 4) || !name[4] || strlen(name) > 32) return ESP_ERR_INVALID_ARG;
    esp_err_t e = ESP_OK;
    taskENTER_CRITICAL(&lock);
    if (find_op(name)) e = ESP_ERR_INVALID_STATE;
    else if (op_n == sizeof ops / sizeof *ops) e = ESP_ERR_NO_MEM;
    else {
        strcpy(ops[op_n].name, name);
        ops[op_n].fn = fn;
        ops[op_n++].arg = arg;
    }
    taskEXIT_CRITICAL(&lock);
    return e;
}

esp_err_t segap_project_op(const char *name, const cJSON *args, cJSON *answer, segap_why_t *why) {
    taskENTER_CRITICAL(&lock);
    op_t *o = name ? find_op(name) : NULL;
    taskEXIT_CRITICAL(&lock);
    return o ? o->fn(args, answer, why, o->arg) : ESP_ERR_NOT_FOUND;     // without a text: that is how the agent knows "unknown_op"
}

// ---------------------------------------------------------------- the project's capabilities

static char caps[4][25];
static bool caps_closed;

esp_err_t segap_announce(const char *cap) {
    size_t n = cap ? strlen(cap) : 0;
    if (n < 1 || n > 24 || strspn(cap, "abcdefghijklmnopqrstuvwxyz0123456789.-") != n) return ESP_ERR_INVALID_ARG;
    esp_err_t e = ESP_ERR_NO_MEM;
    taskENTER_CRITICAL(&lock);
    if (caps_closed) e = ESP_ERR_INVALID_STATE;
    for (int i = 0; i < 4 && e == ESP_ERR_NO_MEM; i++) {
        if (!strcmp(caps[i], cap)) e = ESP_OK;
        else if (!caps[i][0]) { memcpy(caps[i], cap, n + 1); e = ESP_OK; }
    }
    taskEXIT_CRITICAL(&lock);
    return e;
}

void core_caps_close(void) { caps_closed = true; }

const char *segap_project_cap(int n) { return caps_closed && n >= 0 && n < 4 && caps[n][0] ? caps[n] : NULL; }
