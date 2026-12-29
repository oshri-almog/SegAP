// What takes longer than a moment runs in the task sg_web, one after the other, so that the page and a project's pages go on.
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "web_int.h"

typedef enum { JOB_IDLE, JOB_RUNNING, JOB_DONE, JOB_FAILED } job_state_t;
static const char *const job_words[] = { "idle", "running", "done", "failed" };

#define NETWORKS 32
static struct { job_state_t state; segap_why_t why; size_t n; int64_t at_ms; } scan;
static segap_ap_t *networks;                // [NETWORKS], in PSRAM
static struct { job_state_t state; segap_why_t why; char serial[13]; } uplink;
static bool uploading;
static SemaphoreHandle_t lock;              // for all of the above

typedef enum { DO_SCAN, DO_UPLINK, DO_UPLOAD } what_t;
typedef struct { what_t what; httpd_req_t *req; } job_t;
static QueueHandle_t queue;

static void take(void) { xSemaphoreTake(lock, portMAX_DELAY); }
static void give(void) { xSemaphoreGive(lock); }

// ---------------------------------------------------------------- scan

esp_err_t web_job_scan(void) {
    take();
    bool start = scan.state != JOB_RUNNING, busy = uploading;
    if (start && !busy) scan.state = JOB_RUNNING;
    give();
    if (!start) return ESP_OK;
    if (busy) return ESP_ERR_INVALID_STATE;
    return xQueueSend(queue, &(job_t){ .what = DO_SCAN }, 0) ? ESP_OK : ESP_FAIL;   // never full: one place for each kind
}

static void do_scan(void) {
    size_t n = NETWORKS;
    segap_why_t why = { 0 };
    segap_ap_t *found = heap_caps_calloc(NETWORKS, sizeof *found, MALLOC_CAP_SPIRAM);
    esp_err_t e = found ? segap_net_scan(found, &n, &why) : ESP_ERR_NO_MEM;
    take();
    if (e == ESP_OK) {
        scan.n = n < NETWORKS ? n : NETWORKS;
        memcpy(networks, found, scan.n * sizeof *found);
        scan.at_ms = web_now_ms();
    }
    scan.why = why;
    scan.state = e == ESP_OK ? JOB_DONE : JOB_FAILED;
    give();
    free(found);
}

cJSON *web_job_scan_json(void) {
    cJSON *j = cJSON_CreateObject();
    take();
    cJSON_AddStringToObject(j, "state", job_words[scan.state]);
    if (scan.state == JOB_FAILED) cJSON_AddStringToObject(j, "error", scan.why.text[0] ? scan.why.text : "The search failed");
    if (scan.at_ms) cJSON_AddNumberToObject(j, "ageS", (web_now_ms() - scan.at_ms) / 1000);
    cJSON *list = cJSON_AddArrayToObject(j, "networks");
    for (size_t i = 0; i < scan.n; i++) {
        cJSON *w = cJSON_CreateObject();
        cJSON_AddStringToObject(w, "ssid", networks[i].ssid);
        cJSON_AddNumberToObject(w, "rssi", networks[i].rssi);
        cJSON_AddNumberToObject(w, "channel", networks[i].channel);
        cJSON_AddBoolToObject(w, "open", networks[i].open);
        cJSON_AddItemToArray(list, w);
    }
    give();
    if (list) return j;
    cJSON_Delete(j);
    return NULL;
}

// ---------------------------------------------------------------- the HaLow board as uplink

esp_err_t web_job_uplink(const char *serial, segap_why_t *why) {
    segap_usb_board_t b;
    if (segap_usb_board(serial, &b) != ESP_OK) return segap_fail(why, ESP_ERR_NOT_FOUND, "No HaLow board with this serial number is plugged in");
    take();
    bool busy = uplink.state == JOB_RUNNING || uploading;
    if (!busy) {
        uplink.state = JOB_RUNNING;
        strlcpy(uplink.serial, b.serial, sizeof uplink.serial);
    }
    give();
    if (busy) return segap_fail(why, ESP_ERR_INVALID_STATE, "Something else is under way. Try again in a moment.");
    return xQueueSend(queue, &(job_t){ .what = DO_UPLINK }, 0) ? ESP_OK : ESP_FAIL;
}

static esp_err_t uplink_on(cJSON *doc, void *serial, segap_why_t *why) {
    const char *problem = web_doc_uplink(doc, serial, true);
    return problem ? segap_fail(why, ESP_FAIL, "%s", problem) : ESP_OK;
}

static esp_err_t make_uplink(const char *serial, segap_why_t *why) {
    segap_usb_board_t b;
    esp_err_t e = segap_usb_board(serial, &b);
    if (e != ESP_OK) return segap_fail(why, e, "The HaLow board was unplugged");
    if (strcmp(b.mode, "lan") && (e = segap_usb_enable_network(serial, why)) != ESP_OK) return e;
    segap_cfg_result_t res = { 0 };
    e = segap_cfg_edit(uplink_on, (void *)serial, SEGAP_BY_PAGE, &res);
    const char *problem = cJSON_GetStringValue(cJSON_GetArrayItem(res.problems, 0));
    if (e != ESP_OK) segap_fail(why, e, "%s", problem ? problem : "The setting could not be saved");
    cJSON_Delete(res.problems);
    return e;
}

static void do_uplink(void) {
    segap_why_t why = { 0 };
    char serial[sizeof uplink.serial];
    take();
    memcpy(serial, uplink.serial, sizeof serial);
    give();
    esp_err_t e = make_uplink(serial, &why);
    segap_log(e == ESP_OK ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_WEB, "HaLow board %s as uplink: %s", serial, e == ESP_OK ? "set" : why.text);
    take();
    uplink.why = why;
    uplink.state = e == ESP_OK ? JOB_DONE : JOB_FAILED;
    give();
}

cJSON *web_job_uplink_json(void) {
    cJSON *j = cJSON_CreateObject();
    take();
    bool ok = cJSON_AddStringToObject(j, "state", job_words[uplink.state]) && cJSON_AddStringToObject(j, "serial", uplink.serial);
    if (uplink.state == JOB_FAILED) cJSON_AddStringToObject(j, "error", uplink.why.text[0] ? uplink.why.text : "It failed");
    give();
    if (ok) return j;
    cJSON_Delete(j);
    return NULL;
}

// ---------------------------------------------------------------- firmware

#define PIECE 16384
#define FIRMWARE_MAX (16 * 1024 * 1024)

esp_err_t web_job_upload(httpd_req_t *r) {
    if (!r->content_len) return web_error(r, 400, "invalid", "The file is empty", NULL);
    if (r->content_len > FIRMWARE_MAX) return web_error(r, 413, "invalid", "The file is too large for a firmware", NULL);
    take();
    bool busy = uploading;
    if (!busy) uploading = true;
    give();
    if (busy) return web_error(r, 409, "busy", "Another upload is under way", NULL);
    httpd_req_t *later = NULL;
    if (httpd_req_async_handler_begin(r, &later) == ESP_OK) {
        job_t job = { DO_UPLOAD, later };
        if (xQueueSend(queue, &job, 0)) return ESP_OK;
        httpd_req_async_handler_complete(later);
    }
    take();
    uploading = false;
    give();
    return web_error(r, 503, "unavailable", "Not enough memory", NULL);
}

// Fills buf unless the file ends; false: the browser is gone, or silent for 30 s.
static bool receive(httpd_req_t *r, char *buf, size_t len) {
    for (int silent = 0; len; ) {
        int n = httpd_req_recv(r, buf, len);
        if (n == HTTPD_SOCK_ERR_TIMEOUT && ++silent < 6) continue;
        if (n <= 0) return false;
        silent = 0;
        buf += n;
        len -= (size_t)n;
    }
    return true;
}

// *left: what of the file wasn't received. *gone: the browser gave up.
static esp_err_t load(httpd_req_t *r, char *buf, size_t *left, bool *gone, const char *sha256, segap_why_t *why) {
    esp_err_t e = segap_update_begin(r->content_len, why);
    while (e == ESP_OK && *left) {
        size_t n = *left < PIECE ? *left : PIECE;
        if (!receive(r, buf, n)) {
            segap_update_abort();
            *gone = true;
            return segap_fail(why, ESP_ERR_TIMEOUT, "the connection was lost");
        }
        *left -= n;
        e = segap_update_write(buf, n, why);
    }
    return e == ESP_OK ? segap_update_end(sha256, why) : e;
}

static void answer_upload(httpd_req_t *r, esp_err_t e, const segap_why_t *why) {
    if (e != ESP_OK) {
        web_error_from(r, e, why->text[0] ? why->text : "The firmware could not be stored", NULL);
        return;
    }
    segap_update_status_t s = { 0 };
    segap_update_status(&s);
    cJSON *j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "version", s.version);
    cJSON_AddBoolToObject(j, "restarting", true);
    web_head(r, 200);
    web_json(r, j);
    segap_restart("new firmware from the setup page", 1500);
}

static void do_upload(httpd_req_t *r) {
    char sha256[72], *buf = heap_caps_malloc(PIECE, MALLOC_CAP_SPIRAM);
    segap_why_t why = { 0 };
    size_t left = r->content_len;
    esp_err_t e;
    bool gone = false, sum = web_header(r, "X-SHA256", sha256, sizeof sha256);
    if (!buf) e = ESP_ERR_NO_MEM;
    else if (!sum || (sha256[0] && !web_hex(sha256, 64))) e = segap_fail(&why, ESP_ERR_INVALID_ARG, "X-SHA256 must be 64 hex digits");
    else e = load(r, buf, &left, &gone, sha256[0] ? sha256 : NULL, &why);
    // A browser shows the answer only when it could send the whole file
    while (!gone && buf && left) {
        size_t n = left < PIECE ? left : PIECE;
        gone = !receive(r, buf, n);
        left -= n;
    }
    segap_log(e == ESP_OK ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_WEB, "firmware upload: %s", e == ESP_OK ? "stored" : why.text[0] ? why.text : esp_err_to_name(e));
    if (!gone) answer_upload(r, e, &why);
    free(buf);
    httpd_handle_t server = r->handle;
    int fd = httpd_req_to_sockfd(r);
    httpd_req_async_handler_complete(r);
    if (gone || left) httpd_sess_trigger_close(server, fd);   // the rest of the file must not be read as a request
    take();
    uploading = false;
    give();
}

// ---------------------------------------------------------------- the task

static void web_task(void *arg) {
    for (job_t j; ; ) {
        if (!xQueueReceive(queue, &j, portMAX_DELAY)) continue;
        if (j.what == DO_SCAN) do_scan();
        if (j.what == DO_UPLINK) do_uplink();
        if (j.what == DO_UPLOAD) do_upload(j.req);
    }
}

esp_err_t web_jobs_start(void) {
    lock = xSemaphoreCreateMutex();
    queue = xQueueCreate(3, sizeof(job_t));
    networks = heap_caps_calloc(NETWORKS, sizeof *networks, MALLOC_CAP_SPIRAM);
    if (!lock || !queue || !networks) return ESP_ERR_NO_MEM;
    return xTaskCreateWithCaps(web_task, "sg_web", 8192, NULL, 4, NULL, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
