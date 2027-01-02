// The page /rtl433, its API, and what the management server gets.
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "rtl433_int.h"
#include "rtl433_log.h"
#include "segap/core.h"
#include "segap/gps.h"
#include "segap/log.h"
#include "segap/net.h"
#include "segap/store.h"
#include "segap/web.h"
#include "segap_rtl433.h"
#include "signal_hub.h"

extern "C" const char live_csp[];
extern "C" const unsigned char live_gz[];
extern "C" const size_t live_gz_size;

extern "C" void rtl433_log(int level, const char* format, ...) {
  if (level > 6) return;
  char text[400];
  va_list a;
  va_start(a, format);
  vsnprintf(text, sizeof text, format, a);
  va_end(a);
  for (char* p = text; (p = strchr(p, '\n'));) *p = ' ';
  segap_log(level <= 3 ? ESP_LOG_ERROR : level == 4 ? ESP_LOG_WARN : ESP_LOG_INFO, "rtl433", "%s", text);
}

namespace {

esp_err_t fail(httpd_req_t* r, const char* status, const char* text) {
  httpd_resp_set_status(r, status);
  httpd_resp_set_type(r, "text/plain; charset=utf-8");
  return httpd_resp_sendstr(r, text);
}

esp_err_t sendText(httpd_req_t* r, char* json, size_t n) {
  if (!json) return fail(r, "500 Internal Server Error", "No memory");
  httpd_resp_set_type(r, "application/json");
  httpd_resp_set_hdr(r, "Cache-Control", "no-store");
  const esp_err_t e = httpd_resp_send(r, json, n);
  free(json);
  return e;
}

bool number(httpd_req_t* r, const char* name, uint32_t* out) {  // false: it's there, but no number
  char query[96], text[16];
  if (httpd_req_get_url_query_str(r, query, sizeof query) != ESP_OK || httpd_query_key_value(query, name, text, sizeof text) != ESP_OK) return true;
  char* end;
  const unsigned long v = strtoul(text, &end, 10);
  if (!*text || *end || *text == '-') return false;
  *out = (uint32_t)v;
  return true;
}

esp_err_t page(httpd_req_t* r) {
  httpd_resp_set_type(r, "text/html; charset=utf-8");
  httpd_resp_set_hdr(r, "Content-Encoding", "gzip");
  httpd_resp_set_hdr(r, "Cache-Control", "no-cache");
  httpd_resp_set_hdr(r, "Content-Security-Policy", live_csp);
  return httpd_resp_send(r, (const char*)live_gz, live_gz_size);
}

esp_err_t status(httpd_req_t* r) {
  cJSON* o = segap_rtl433_status();
  char* text = o ? cJSON_PrintUnformatted(o) : nullptr;
  cJSON_Delete(o);
  return sendText(r, text, text ? strlen(text) : 0);
}

esp_err_t signals(httpd_req_t* r) {
  uint32_t since = 0, limit = 200;
  if (!number(r, "since", &since) || !number(r, "limit", &limit)) return fail(r, "400 Bad Request", "since and limit are numbers");
  size_t n = 0;
  char* text = signalHubSummariesJson(since, limit < 1 ? 1 : limit > 500 ? 500 : limit, &n);
  return sendText(r, text, n);
}

esp_err_t signal(httpd_req_t* r) {
  uint32_t id = 0;
  if (!number(r, "id", &id) || !id) return fail(r, "400 Bad Request", "id is a signal's number");
  size_t n = 0;
  char* text = signalHubSignalJson(id, &n);
  return text ? sendText(r, text, n) : fail(r, "404 Not Found", "This signal isn't in memory any more");
}

esp_err_t setRadio(int ch, bool on, segap_why_t* why) {
  if (ch < 1 || ch > 4) return segap_fail(why, ESP_ERR_INVALID_ARG, "ch is 1 to 4");
  const uint8_t bit = 1 << (ch - 1), now = radiosStoredMask();
  const uint8_t mask = on ? now | bit : now & ~bit;
  if (mask == now) return segap_fail(why, ESP_ERR_INVALID_STATE, "Radio %d is switched %s already", ch, on ? "on" : "off");
  const esp_err_t e = radiosSetMask(mask);
  if (e != ESP_OK) return segap_fail(why, e, "The setting can't be stored");
  segap_store_flush();
  segap_restart("a radio was switched on or off", 3000);
  return ESP_OK;
}

esp_err_t radio(httpd_req_t* r) {
  char body[101];
  if (r->content_len < 1 || r->content_len >= sizeof body) return fail(r, "400 Bad Request", "{ \"ch\": 1-4, \"on\": true|false }");
  size_t n = 0;
  while (n < r->content_len) {
    const int got = httpd_req_recv(r, body + n, r->content_len - n);
    if (got <= 0) return ESP_FAIL;
    n += got;
  }
  body[n] = 0;
  cJSON* o = cJSON_Parse(body);
  const cJSON *ch = cJSON_GetObjectItem(o, "ch"), *on = cJSON_GetObjectItem(o, "on");
  segap_why_t why = {"{ \"ch\": 1-4, \"on\": true|false }"};
  const esp_err_t e = cJSON_IsNumber(ch) && cJSON_IsBool(on) ? setRadio(ch->valueint, cJSON_IsTrue(on), &why) : ESP_ERR_INVALID_ARG;
  cJSON_Delete(o);
  if (e != ESP_OK) return fail(r, e == ESP_ERR_INVALID_ARG ? "400 Bad Request" : e == ESP_ERR_INVALID_STATE ? "409 Conflict" : "500 Internal Server Error", why.text);
  httpd_resp_set_type(r, "application/json");
  return httpd_resp_sendstr(r, "{\"ok\":true}");
}

cJSON* radioList(bool brief) {
  SignalHubStats st;
  signalHubGetStats(&st);
  cJSON* list = cJSON_CreateArray();
  for (int ch = 1; ch <= 4; ch++) {
    float mhz = 0;
    bool ook = false;
    ChannelLive live = {};
    const bool there = signalHubChannelInfo(ch, &mhz, &ook, &live), on = radiosMask() >> (ch - 1) & 1;
    cJSON* o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "ch", ch);
    cJSON_AddNumberToObject(o, brief ? "mhz" : "freq_mhz", (int)(mhz * 100 + 0.5f) / 100.0);
    cJSON_AddStringToObject(o, "mod", ook ? "OOK" : "FSK");
    if (!brief) cJSON_AddBoolToObject(o, "registered", there);
    cJSON_AddBoolToObject(o, brief ? "on" : "enabled", on);
    cJSON_AddBoolToObject(o, "receiving", live.receiving);
    if (live.receiving) {
      cJSON_AddNumberToObject(o, brief ? "noise" : "noise_dbm", live.noiseDbm);
      if (!brief) cJSON_AddNumberToObject(o, "threshold_dbm", live.thresholdDbm);
    }
    cJSON_AddNumberToObject(o, "captured", st.perChannelCaptured[ch]);
    cJSON_AddNumberToObject(o, "decoded", st.perChannelDecoded[ch]);
    cJSON_AddItemToArray(list, o);
  }
  return list;
}

// The exact position stays on the board: others get what the settings allow.
void sharePosition(cJSON* o) {
  cJSON* g = cJSON_GetObjectItem(o, "gps");
  if (!g) return;
  segap_location_t at;
  if (!segap_location_public(&at)) {
    cJSON_ReplaceItemInObject(o, "gps", cJSON_CreateNull());
    return;
  }
  cJSON* n = cJSON_CreateObject();
  cJSON_AddBoolToObject(n, "fix", at.live);
  cJSON_AddNumberToObject(n, "lat", at.lat);
  cJSON_AddNumberToObject(n, "lon", at.lon);
  cJSON_AddStringToObject(n, "source", at.source);
  cJSON_ReplaceItemInObject(o, "gps", n);
}

// Requests of the management server: app.rtl433.status, app.rtl433.signals { since, limit }
esp_err_t opStatus(const cJSON*, cJSON* answer, segap_why_t* why, void*) {
  cJSON* o = segap_rtl433_status();
  if (!o) return segap_fail(why, ESP_ERR_NO_MEM, "No memory");
  sharePosition(o);
  cJSON_AddItemToObject(answer, "status", o);
  return ESP_OK;
}
esp_err_t opSignals(const cJSON* args, cJSON* answer, segap_why_t* why, void*) {
  const cJSON *since = cJSON_GetObjectItem(args, "since"), *limit = cJSON_GetObjectItem(args, "limit");
  const double s = cJSON_IsNumber(since) ? since->valuedouble : 0, l = cJSON_IsNumber(limit) ? limit->valuedouble : 50;
  if (s < 0 || l < 1 || l > 100) return segap_fail(why, ESP_ERR_INVALID_ARG, "since is a signal's number, limit is 1 to 100");
  char* text = signalHubSummariesJson((uint32_t)s, (uint32_t)l, nullptr);
  cJSON* o = text ? cJSON_Parse(text) : nullptr;
  free(text);
  if (!o) return segap_fail(why, ESP_ERR_NO_MEM, "The radios don't run, or there is no memory");
  cJSON* one;
  cJSON_ArrayForEach(one, cJSON_GetObjectItem(o, "signals")) cJSON_ReplaceItemInObject(one, "gps", cJSON_CreateNull());  // where it was then isn't told
  for (cJSON *i = o->child, *next; i; i = next) {
    next = i->next;
    cJSON_AddItemToObject(answer, i->string, cJSON_Duplicate(i, true));
  }
  cJSON_Delete(o);
  return ESP_OK;
}

}  // namespace

esp_err_t rtl433WebRegister() {
  static const struct {
    const char* uri;
    httpd_method_t method;
    esp_err_t (*fn)(httpd_req_t*);
  } pages[] = {{"/rtl433", HTTP_GET, page},
               {"/rtl433/api/status", HTTP_GET, status},
               {"/rtl433/api/signals", HTTP_GET, signals},
               {"/rtl433/api/signal", HTTP_GET, signal},
               {"/rtl433/api/radio", HTTP_POST, radio}};
  for (const auto& p : pages) {
    httpd_uri_t u = {};
    u.uri = p.uri;
    u.method = p.method;
    u.handler = p.fn;
    const esp_err_t e = segap_web_register(&u, true);
    if (e != ESP_OK) return e;
  }
  segap_web_link("Radio signals", "/rtl433");
  const esp_err_t e = segap_register_op("app.rtl433.status", opStatus, nullptr);
  return e != ESP_OK ? e : segap_register_op("app.rtl433.signals", opSignals, nullptr);
}

cJSON* segap_rtl433_status(void) {
  static const char* const words[] = {"WAITING", "RUNNING", "FAILED", "OFF"};
  cJSON* o = cJSON_CreateObject();
  if (!o) return nullptr;
  char problem[200];
  const RadiosState state = radiosState(problem, sizeof problem);
  const int64_t now = segap_time_ms();
  cJSON_AddNumberToObject(o, "uptime_ms", (double)(esp_timer_get_time() / 1000));
  cJSON_AddNumberToObject(o, "boot", signalHubBootNumber());
  cJSON_AddBoolToObject(o, "time_valid", now > 0);
  cJSON_AddNumberToObject(o, "epoch_ms", (double)now);
  cJSON_AddStringToObject(o, "state", words[state]);
  cJSON_AddStringToObject(o, "problem", problem);
  cJSON_AddBoolToObject(o, "online", segap_wait_online(0));
  segap_store_state_t card;
  segap_store_state(&card);
  cJSON* sd = cJSON_AddObjectToObject(o, "sd");
  cJSON_AddBoolToObject(sd, "ready", card.state == SEGAP_CARD_READY);
  cJSON_AddNumberToObject(sd, "total", card.total_mb * 1048576.0);
  cJSON_AddNumberToObject(sd, "free", card.free_mb * 1048576.0);
  cJSON_AddStringToObject(sd, "error", card.error);
  segap_location_t at;
  if (segap_location(&at)) {
    cJSON* g = cJSON_AddObjectToObject(o, "gps");
    cJSON_AddBoolToObject(g, "fix", at.live);
    cJSON_AddNumberToObject(g, "lat", at.lat);
    cJSON_AddNumberToObject(g, "lon", at.lon);
    cJSON_AddNumberToObject(g, "age_ms", at.age_ms);
    cJSON_AddStringToObject(g, "source", at.source);
    if (at.sats) cJSON_AddNumberToObject(g, "sats", at.sats);
  }
  cJSON* heap = cJSON_AddObjectToObject(o, "heap");
  cJSON_AddNumberToObject(heap, "internal_free", heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
  cJSON_AddNumberToObject(heap, "internal_min", heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL));
  cJSON_AddNumberToObject(heap, "psram_free", heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
  SignalHubStats st;
  signalHubGetStats(&st);
  cJSON* s = cJSON_AddObjectToObject(o, "signals");
  cJSON_AddNumberToObject(s, "captured", st.captured);
  cJSON_AddNumberToObject(s, "decoded_signals", st.decodedSignals);
  cJSON_AddNumberToObject(s, "decoded_messages", st.decodedMessages);
  cJSON_AddNumberToObject(s, "dropped", st.droppedRecords);
  const int ring[] = {(int)st.ringCount, (int)st.ringCapacity};
  cJSON_AddItemToObject(s, "ring", cJSON_CreateIntArray(ring, 2));
  cJSON_AddItemToObject(o, "channels", radioList(false));
  return o;
}

void segap_rtl433_telemetry(cJSON* values, void*) {
  SignalHubStats st;
  signalHubGetStats(&st);
  cJSON* o = cJSON_AddObjectToObject(values, "rtl433");
  cJSON_AddNumberToObject(o, "signals", st.captured);
  cJSON_AddNumberToObject(o, "decoded", st.decodedMessages);
  cJSON_AddItemToObject(o, "radios", radioList(true));
}
