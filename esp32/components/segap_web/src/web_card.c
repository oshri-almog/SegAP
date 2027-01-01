// The receiver's raw sentences and the files of the SD card. API.md. The card answers slowly, or not at all: everything in sg_web.
#include <stdio.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "web_int.h"

esp_err_t web_get_gps_raw(httpd_req_t *r) {
    char *text = segap_gps_raw(), *next = text;
    cJSON *j = cJSON_CreateObject(), *lines = cJSON_AddArrayToObject(j, "lines");
    while (next && *next) {
        char *line = next;
        next += strcspn(next, "\r\n");
        if (*next) *next++ = 0;
        if (line[0]) cJSON_AddItemToArray(lines, cJSON_CreateString(line));
    }
    free(text);
    return ok(r, j);
}

// ---------------------------------------------------------------- list

#define FILES 100

static esp_err_t list_files(httpd_req_t *r, const cJSON *args) {
    segap_why_t why = { 0 };
    int from = (int)cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(args, "from"));
    cJSON *files = segap_store_list(field(args, "dir"), from, FILES + 1, &why);       // one more shows whether there are more
    if (!files) return why_error(r, ESP_ERR_NOT_FOUND, &why);
    bool more = cJSON_GetArraySize(files) > FILES;
    if (more) cJSON_DeleteItemFromArray(files, FILES);
    cJSON *j = cJSON_CreateObject();
    cJSON_AddItemToObject(j, "files", files);
    cJSON_AddBoolToObject(j, "more", more);
    return ok(r, j);
}

esp_err_t web_get_card_files(httpd_req_t *r) {
    char dir[64], from[12];
    if (!web_query(r, "dir", dir, sizeof dir) || !web_folder_ok(dir) || !web_query(r, "from", from, sizeof from) || strspn(from, "0123456789") != strlen(from)) {
        return web_error(r, 400, "invalid", "dir must be a folder's name, from a number", NULL);
    }
    cJSON *args = cJSON_CreateObject();
    cJSON_AddStringToObject(args, "dir", dir);
    cJSON_AddNumberToObject(args, "from", strlen(from) < 9 ? atoi(from) : 99999999);
    return web_later(r, list_files, args);
}

// ---------------------------------------------------------------- load

#define PIECE 16384

static const char *type_of(const char *path) {
    const char *dot = strrchr(path, '.');
    if (dot && !strcmp(dot, ".json")) return "application/json";
    if (dot && !strcmp(dot, ".csv")) return "text/csv; charset=utf-8";
    return dot && (!strcmp(dot, ".log") || !strcmp(dot, ".txt")) ? "text/plain; charset=utf-8" : "application/octet-stream";
}

typedef struct { char line[160]; size_t n; char *out; size_t used; } gpx_t;
#define GPX_OUT 8192

static esp_err_t gpx_flush(httpd_req_t *r, gpx_t *g) {
    esp_err_t e = g->used ? httpd_resp_send_chunk(r, g->out, (ssize_t)g->used) : ESP_OK;
    g->used = 0;
    return e;
}

static void gpx_text(gpx_t *g, const char *text) { g->used += (size_t)snprintf(g->out + g->used, GPX_OUT - g->used, "%s", text); }

static esp_err_t gpx_line(httpd_req_t *r, gpx_t *g) {
    char point[WEB_GPX_POINT];
    g->line[g->n] = 0;
    g->n = 0;
    if (!web_gpx_point(g->line, point)) return ESP_OK;
    gpx_text(g, point);
    return g->used > GPX_OUT - 2 * WEB_GPX_POINT ? gpx_flush(r, g) : ESP_OK;
}

static esp_err_t gpx_piece(httpd_req_t *r, gpx_t *g, const char *data, size_t n) {
    for (size_t i = 0; i < n; i++) {
        if (data[i] != '\n') { if (g->n < sizeof g->line - 1) g->line[g->n++] = data[i]; }
        else if (gpx_line(r, g) != ESP_OK) return ESP_FAIL;
    }
    return ESP_OK;
}

// The first piece is read before the answer begins: what is wrong then is still a proper refusal.
static esp_err_t send_file(httpd_req_t *r, const cJSON *args) {
    const char *path = field(args, "path"), *file = strchr(path, '/') + 1;
    bool as_gpx = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(args, "gpx"));
    segap_why_t why = { 0 };
    char name[180], *buf = heap_caps_malloc(PIECE + (as_gpx ? GPX_OUT : 0), MALLOC_CAP_SPIRAM);
    size_t n = PIECE;
    esp_err_t e = buf ? segap_store_read(path, 0, buf, &n, &why) : ESP_ERR_NO_MEM;
    if (e != ESP_OK) { free(buf); return why_error(r, e, &why); }
    gpx_t g = { .out = buf + PIECE };
    int stem = as_gpx ? (int)(strrchr(file, '.') - file) : (int)strlen(file);
    snprintf(name, sizeof name, "attachment; filename=\"%.*s%s\"", stem, file, as_gpx ? ".gpx" : "");
    web_head(r, 200);
    httpd_resp_set_type(r, as_gpx ? "application/gpx+xml" : type_of(file));
    httpd_resp_set_hdr(r, "Content-Disposition", name);
    if (as_gpx) gpx_text(&g, "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<gpx version=\"1.1\" creator=\"SegAP\" xmlns=\"http://www.topografix.com/GPX/1/1\"><trk><trkseg>\n");
    for (size_t at = 0; e == ESP_OK && n; ) {
        e = as_gpx ? gpx_piece(r, &g, buf, n) : httpd_resp_send_chunk(r, buf, (ssize_t)n);
        at += n;
        n = PIECE;
        if (e == ESP_OK) e = segap_store_read(path, at, buf, &n, &why);
    }
    if (as_gpx && e == ESP_OK) {
        if (g.n) e = gpx_line(r, &g);
        gpx_text(&g, "</trkseg></trk></gpx>\n");
        if (e == ESP_OK) e = gpx_flush(r, &g);
    }
    free(buf);
    return e == ESP_OK ? httpd_resp_send_chunk(r, NULL, 0) : ESP_FAIL;      // broken off: the browser sees that it isn't complete
}

esp_err_t web_get_card_file(httpd_req_t *r) {
    char path[128], as[8];
    if (!web_query(r, "path", path, sizeof path) || !web_file_ok(path)) return web_error(r, 400, "invalid", "path must be a folder and a file, like logs/2027-01-01.log", NULL);
    const char *dot = strrchr(path, '.');
    bool track = !strncmp(path, "track/", 6) && dot && !strcmp(dot, ".csv");
    if (!web_query(r, "as", as, sizeof as) || (as[0] && (strcmp(as, "gpx") || !track))) return web_error(r, 400, "invalid", "Only a track can be loaded as gpx", NULL);
    cJSON *args = cJSON_CreateObject();
    cJSON_AddStringToObject(args, "path", path);
    cJSON_AddBoolToObject(args, "gpx", as[0]);
    return web_later(r, send_file, args);
}

// ---------------------------------------------------------------- delete, format, remove safely

static esp_err_t delete_file(httpd_req_t *r, const cJSON *args) {
    segap_why_t why = { 0 };
    esp_err_t e = segap_store_delete(field(args, "path"), &why);
    return e == ESP_OK ? done(r) : why_error(r, e, &why);
}

esp_err_t web_post_card_delete(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const char *path = field(j, "path");
    if (path && web_file_ok(path)) return web_later(r, delete_file, j);
    drop(j);
    return web_error(r, 400, "invalid", "path must be a folder and a file, like logs/2027-01-01.log", NULL);
}

static esp_err_t format_card(httpd_req_t *r, const cJSON *args) {
    (void)args;
    segap_why_t why = { 0 };
    segap_log(ESP_LOG_WARN, SEGAP_LOG_WEB, "the SD card is formatted from the setup page");
    esp_err_t e = segap_store_format(&why);
    return e == ESP_OK ? done(r) : why_error(r, e, &why);
}

esp_err_t web_post_card_format(httpd_req_t *r) {
    esp_err_t sent;
    cJSON *j = body(r, &sent);
    if (!j) return sent;
    const char *word = field(j, "confirm");
    if (word && !strcmp(word, "format")) return web_later(r, format_card, j);
    drop(j);
    return web_error(r, 400, "invalid", "confirm must be \"format\"", NULL);
}

static esp_err_t eject_card(httpd_req_t *r, const cJSON *args) {
    (void)args;
    segap_why_t why = { 0 };
    esp_err_t e = segap_store_eject(&why);
    return e == ESP_OK ? done(r) : why_error(r, e, &why);
}

esp_err_t web_post_card_eject(httpd_req_t *r) { return web_later(r, eject_card, NULL); }
