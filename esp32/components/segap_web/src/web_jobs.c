// What takes longer than a moment runs in the task sg_web, one after the other, so that the page and a project's pages go on.
#include <stdlib.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "mbedtls/platform_util.h"
#include "web_int.h"

const char *const web_job_words[] = { "idle", "running", "done", "failed" };

#define NETWORKS 32
static struct { job_state_t state; segap_why_t why; size_t n; int64_t at_ms; } scan;
static segap_ap_t *networks;                // [NETWORKS], in PSRAM
static struct { job_state_t state; segap_why_t why; char serial[13]; web_board_do_t what; web_role_t role; char password[64]; } board;
static struct { job_state_t state; segap_why_t why; char target[101], uplink[SEGAP_NAME]; segap_ping_t result; } ping;
#define LATER 4
static int later;                           // requests that wait for their answer
static bool uploading;
static SemaphoreHandle_t lock;              // for all of the above, and the jobs of web_cfg.c and web_board.c

typedef enum { DO_SCAN, DO_BOARD, DO_PING, DO_UPLOAD, DO_LATER, DO_SOON } what_t;
typedef struct { what_t what; httpd_req_t *req; web_later_fn fn; cJSON *args; void (*soon)(int n); int n; } job_t;
#define QUEUE 16                            // never full: scan, board, ping, upload, 2 surveys, a board's settings, 4 questions to boards, LATER
static QueueHandle_t queue;

void web_take(void) { xSemaphoreTake(lock, portMAX_DELAY); }
void web_give(void) { xSemaphoreGive(lock); }
#define take web_take
#define give web_give

static esp_err_t post(job_t j) { return xQueueSend(queue, &j, 0) ? ESP_OK : ESP_FAIL; }
esp_err_t web_soon(void (*fn)(int n), int n) { return post((job_t){ .what = DO_SOON, .soon = fn, .n = n }); }

esp_err_t web_later(httpd_req_t *r, web_later_fn fn, cJSON *args) {
    take();
    bool busy = uploading || later == LATER;
    if (!busy) later++;
    give();
    if (busy) {
        drop(args);
        return web_error(r, 409, "busy", "Something else is under way. Try again in a moment.", NULL);
    }
    httpd_req_t *req = NULL;
    if (httpd_req_async_handler_begin(r, &req) == ESP_OK) {
        if (post((job_t){ .what = DO_LATER, .req = req, .fn = fn, .args = args }) == ESP_OK) return ESP_OK;
        httpd_req_async_handler_complete(req);
    }
    take();
    later--;
    give();
    drop(args);
    return web_error(r, 503, "unavailable", "Not enough memory", NULL);
}

static void do_later(const job_t *j) {
    httpd_handle_t server = j->req->handle;
    int fd = httpd_req_to_sockfd(j->req);
    esp_err_t e = j->fn(j->req, j->args);
    drop(j->args);
    take();
    later--;
    give();
    httpd_req_async_handler_complete(j->req);
    if (e != ESP_OK) httpd_sess_trigger_close(server, fd);
}

// ---------------------------------------------------------------- scan

esp_err_t web_job_scan(void) {
    take();
    bool start = scan.state != JOB_RUNNING, busy = uploading;
    if (start && !busy) scan.state = JOB_RUNNING;
    give();
    if (!start) return ESP_OK;
    if (busy) return ESP_ERR_INVALID_STATE;
    return post((job_t){ .what = DO_SCAN });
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
    cJSON_AddStringToObject(j, "state", web_job_words[scan.state]);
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

// ---------------------------------------------------------------- a HaLow board: its role, its login

esp_err_t web_job_board(const char *serial, web_board_do_t what, web_role_t role, const char *password, segap_why_t *why) {
    segap_usb_board_t b;
    const char *problem = what == BOARD_PASSWORD ? web_board_pass_problem(password) : NULL;
    if (problem) return segap_fail(why, ESP_ERR_INVALID_ARG, "%s", problem);
    if (segap_usb_board(serial, &b) != ESP_OK) return segap_fail(why, ESP_ERR_NOT_FOUND, "No HaLow board with this serial number is plugged in");
    take();
    bool busy = board.state == JOB_RUNNING || uploading;
    if (!busy) {
        board.state = JOB_RUNNING;
        board.what = what;
        board.role = role;
        strlcpy(board.serial, b.serial, sizeof board.serial);
        strlcpy(board.password, password ? password : "", sizeof board.password);
    }
    give();
    if (busy) return segap_fail(why, ESP_ERR_INVALID_STATE, "Something else is under way. Try again in a moment.");
    return post((job_t){ .what = DO_BOARD });
}

typedef struct { const char *serial; web_role_t role; } role_edit_t;

static esp_err_t role_edit(cJSON *doc, void *arg, segap_why_t *why) {
    const role_edit_t *r = arg;
    const char *problem = web_doc_set_role(doc, r->serial, r->role);
    return problem ? segap_fail(why, ESP_FAIL, "%s", problem) : ESP_OK;
}

static esp_err_t set_role(const char *serial, web_role_t role, segap_why_t *why) {
    segap_usb_board_t b;
    esp_err_t e = segap_usb_board(serial, &b);
    if (e != ESP_OK) return segap_fail(why, e, "The HaLow board was unplugged");
    web_role_t old = WEB_ROLE_IDLE;
    cJSON *doc = segap_cfg_stored(NULL);
    web_doc_role(doc, serial, &old);
    web_doc_wipe(doc);
    cJSON_Delete(doc);
    // Its USB network is switched on here, so that a refusal is seen on the page. When the configuration still has the other
    // direction, segap_usb would turn it back at once: then the new configuration alone makes the change.
    if (role == WEB_ROLE_GIVES && old != WEB_ROLE_GETS && strcmp(b.mode, "lan") && (e = segap_usb_enable_network(serial, why)) != ESP_OK) return e;
    segap_cfg_result_t res = { 0 };
    e = segap_cfg_edit(role_edit, &(role_edit_t){ serial, role }, SEGAP_BY_PAGE_TRIAL, &res);
    const char *problem = cJSON_GetStringValue(cJSON_GetArrayItem(res.problems, 0));
    char text[120];
    web_cfg_why(e, text, sizeof text);
    if (e != ESP_OK) segap_fail(why, e, "%s", problem ? problem : text);
    cJSON_Delete(res.problems);
    return e;
}

static void do_board(void) {
    segap_why_t why = { 0 };
    char serial[sizeof board.serial], password[sizeof board.password];
    take();
    memcpy(serial, board.serial, sizeof serial);
    memcpy(password, board.password, sizeof password);
    mbedtls_platform_zeroize(board.password, sizeof board.password);
    web_role_t role = board.role;
    web_board_do_t what = board.what;
    give();
    esp_err_t e = what == BOARD_PASSWORD ? segap_usb_set_login(serial, password, &why) : what == BOARD_LOGIN_READ ? segap_usb_login_read(serial, &why)
                : set_role(serial, role, &why);
    mbedtls_platform_zeroize(password, sizeof password);
    segap_log(e == ESP_OK ? ESP_LOG_INFO : ESP_LOG_WARN, SEGAP_LOG_WEB, "HaLow board %s, %s: %s", serial,
              what == BOARD_PASSWORD ? "new password" : what == BOARD_LOGIN_READ ? "its login read over USB" : web_doc_role_word(role), e == ESP_OK ? "done" : why.text);
    take();
    board.why = why;
    board.state = e == ESP_OK ? JOB_DONE : JOB_FAILED;
    give();
}

cJSON *web_job_board_json(void) {
    cJSON *j = cJSON_CreateObject();
    take();
    bool ok = cJSON_AddStringToObject(j, "state", web_job_words[board.state]) && cJSON_AddStringToObject(j, "serial", board.serial);
    if (board.state == JOB_FAILED) cJSON_AddStringToObject(j, "error", board.why.text[0] ? board.why.text : "It failed");
    give();
    if (ok) return j;
    cJSON_Delete(j);
    return NULL;
}

// ---------------------------------------------------------------- ping

esp_err_t web_job_ping(const char *target, const char *uplink, segap_why_t *why) {
    if (!web_target_ok(target)) return segap_fail(why, ESP_ERR_INVALID_ARG, "Type an address like 1.1.1.1, or a name like example.com");
    if (uplink[0] && !web_uplink_ok(uplink)) return segap_fail(why, ESP_ERR_INVALID_ARG, "'%.30s' is not an uplink of this device", uplink);
    take();
    bool busy = ping.state == JOB_RUNNING || uploading;
    if (!busy) {
        ping.state = JOB_RUNNING;
        strlcpy(ping.target, target, sizeof ping.target);
        strlcpy(ping.uplink, uplink, sizeof ping.uplink);
    }
    give();
    if (busy) return segap_fail(why, ESP_ERR_INVALID_STATE, "Something else is under way. Try again in a moment.");
    return post((job_t){ .what = DO_PING });
}

static void do_ping(void) {
    segap_why_t why = { 0 };
    segap_ping_t result = { 0 };
    char target[sizeof ping.target], uplink[sizeof ping.uplink];
    take();
    memcpy(target, ping.target, sizeof target);
    memcpy(uplink, ping.uplink, sizeof uplink);
    give();
    esp_err_t e = segap_net_ping(target, uplink[0] ? uplink : NULL, 4, 1000, &result, &why);
    take();
    ping.result = result;
    ping.why = why;
    ping.state = e == ESP_OK ? JOB_DONE : JOB_FAILED;
    give();
}

cJSON *web_job_ping_json(void) {
    cJSON *j = cJSON_CreateObject();
    take();
    bool ok = cJSON_AddStringToObject(j, "state", web_job_words[ping.state]) && cJSON_AddStringToObject(j, "target", ping.target);
    if (ping.state == JOB_FAILED) cJSON_AddStringToObject(j, "error", ping.why.text[0] ? ping.why.text : "The ping failed");
    if (ping.state == JOB_DONE) {
        cJSON_AddNumberToObject(j, "sent", ping.result.sent);
        cJSON_AddNumberToObject(j, "received", ping.result.received);
        if (ping.result.received) cJSON_AddNumberToObject(j, "avgMs", (int)(ping.result.avg_ms * 10 + 0.5f) / 10.0);
    }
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
    httpd_req_t *req = NULL;
    if (httpd_req_async_handler_begin(r, &req) == ESP_OK) {
        if (post((job_t){ .what = DO_UPLOAD, .req = req }) == ESP_OK) return ESP_OK;
        httpd_req_async_handler_complete(req);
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
    cJSON_AddStringToObject(j, "what", s.what == SEGAP_FW_RADIO ? "radio" : "device");
    cJSON_AddStringToObject(j, "version", s.version);
    if (s.what == SEGAP_FW_RADIO) cJSON_AddNumberToObject(j, "build", s.build);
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
        if (j.what == DO_BOARD) do_board();
        if (j.what == DO_PING) do_ping();
        if (j.what == DO_UPLOAD) do_upload(j.req);
        if (j.what == DO_LATER) do_later(&j);
        if (j.what == DO_SOON) j.soon(j.n);
    }
}

esp_err_t web_jobs_start(void) {
    lock = xSemaphoreCreateMutex();
    queue = xQueueCreate(QUEUE, sizeof(job_t));
    networks = heap_caps_calloc(NETWORKS, sizeof *networks, MALLOC_CAP_SPIRAM);
    if (!lock || !queue || !networks) return ESP_ERR_NO_MEM;
    return xTaskCreateWithCaps(web_task, "sg_web", 8192, NULL, 4, NULL, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) == pdPASS ? ESP_OK : ESP_ERR_NO_MEM;
}
