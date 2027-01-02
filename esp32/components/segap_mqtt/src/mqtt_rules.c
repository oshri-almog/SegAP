#include "mqtt_rules.h"
#include <stdio.h>
#include <string.h>
#include <strings.h>

#define SAFE "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_"

void mqtt_device_name(const char *name, char out[33]) {
    size_t n = 0;
    for (const char *p = name ? name : ""; *p && n < 32; p++) {
        char c = *p >= 'A' && *p <= 'Z' ? *p + 32 : *p;
        out[n++] = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' ? c : '_';
    }
    out[n] = 0;
    if (!n) strcpy(out, "segap");
}

void mqtt_node(const char *kind, const uint8_t mac[6], char out[20]) {
    snprintf(out, 20, "%.6s_%02x%02x%02x%02x%02x%02x", kind, mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

bool mqtt_topic(char *out, size_t size, const char *base, const char *device, const char *sub) {
    int n = snprintf(out, size, "%s/%s/%s", base, device, sub);
    return n > 0 && (size_t)n < size;
}

void mqtt_level(char *out, size_t size, const char *text) {
    size_t n = 0;
    for (const char *p = text ? text : ""; *p && n + 1 < size; p++) out[n++] = strchr(SAFE, *p) ? *p : '_';
    out[n] = 0;
}

// ---------------------------------------------------------------- cutting

// Where the value that begins at s ends (the character after it), in compact JSON; NULL: broken
static const char *skip(const char *s) {
    if (*s == '"') {
        for (s++; *s && *s != '"'; s++) if (*s == '\\' && s[1]) s++;
        return *s ? s + 1 : NULL;
    }
    if (*s == '{' || *s == '[') {
        int depth = 0;
        for (; *s; s++) {
            if (*s == '"') { s = skip(s); if (!s) return NULL; s--; continue; }
            if (*s == '{' || *s == '[') depth++;
            else if ((*s == '}' || *s == ']') && !--depth) return s + 1;
        }
        return NULL;
    }
    while (*s && *s != ',' && *s != '}' && *s != ']') s++;
    return s;
}

size_t mqtt_cut(char *json, size_t max) {
    size_t n = strlen(json);
    if (n < 2 || json[0] != '{') return 0;
    if (n <= max) return n;
    const char *p = json + 1, *last = NULL;      // last: the end of the last whole field that fits with its "}"
    while (*p && *p != '}') {
        const char *key = skip(p);
        if (!key || *key != ':') break;
        const char *end = skip(key + 1);
        if (!end || (size_t)(end - json) + 1 > max) break;
        last = end;
        if (*end != ',') break;
        p = end + 1;
    }
    if (!last) return 0;
    n = (size_t)(last - json);
    json[n++] = '}';
    json[n] = 0;
    return n;
}

// ---------------------------------------------------------------- the board's state

cJSON *mqtt_state(const mqtt_facts_t *f) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "uptime_s", f->uptime_s);
    if (f->version) cJSON_AddStringToObject(o, "version", f->version);
    if (f->uplink) cJSON_AddStringToObject(o, "uplink", f->uplink);
    if (f->ip && *f->ip) cJSON_AddStringToObject(o, "ip", f->ip);
    if (f->wifi_rssi) cJSON_AddNumberToObject(o, "wifi_rssi", f->wifi_rssi);
    if (f->heap_free >= 0) cJSON_AddNumberToObject(o, "heap_free", (double)f->heap_free);
    if (f->card_free_mb >= 0) cJSON_AddNumberToObject(o, "card_free_mb", f->card_free_mb);
    if (f->gps_state) cJSON_AddStringToObject(o, "gps_state", f->gps_state);
    if (f->gps_sats >= 0) cJSON_AddNumberToObject(o, "gps_sats", f->gps_sats);
    return o;
}

cJSON *mqtt_location(double lat, double lon, double acc_m) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "latitude", lat);
    cJSON_AddNumberToObject(o, "longitude", lon);
    if (acc_m > 0) cJSON_AddNumberToObject(o, "gps_accuracy", (int)(acc_m + 0.5));
    return o;
}

// ---------------------------------------------------------------- Home Assistant

const mqtt_field_t mqtt_board_fields[] = {
    { "uptime_s", "Uptime", "s", "duration", NULL, true },
    { "uplink", "Uplink", NULL, NULL, NULL, true },
    { "wifi_rssi", "Wi-Fi signal", "dBm", "signal_strength", "measurement", true },
    { "heap_free", "Free memory", "B", "data_size", "measurement", true },
    { "card_free_mb", "SD card free", "MB", "data_size", "measurement", true },
    { "gps_sats", "GPS satellites", NULL, NULL, "measurement", true },
};
const size_t mqtt_board_n = sizeof mqtt_board_fields / sizeof *mqtt_board_fields;

cJSON *mqtt_board_device(const mqtt_board_t *b) {
    cJSON *d = cJSON_CreateObject();
    cJSON_AddItemToArray(cJSON_AddArrayToObject(d, "identifiers"), cJSON_CreateString(b->node));
    cJSON_AddStringToObject(d, "name", b->device);
    cJSON_AddStringToObject(d, "manufacturer", b->manufacturer ? b->manufacturer : "SegAP");
    if (b->model) cJSON_AddStringToObject(d, "model", b->model);
    if (b->hw) cJSON_AddStringToObject(d, "hw_version", b->hw);
    if (b->version) cJSON_AddStringToObject(d, "sw_version", b->version);
    if (b->url && *b->url) cJSON_AddStringToObject(d, "configuration_url", b->url);
    return d;
}

static void add_common(cJSON *o, const mqtt_board_t *b, const char *name, const char *id) {
    char t[MQTT_TOPIC_MAX];
    cJSON_AddStringToObject(o, "name", name);
    cJSON_AddStringToObject(o, "unique_id", id);
    mqtt_topic(t, sizeof t, b->base, b->device, "status");
    cJSON_AddStringToObject(o, "availability_topic", t);
    cJSON_AddItemToObject(o, "device", mqtt_board_device(b));
}

cJSON *mqtt_board_sensor(const mqtt_board_t *b, const mqtt_field_t *f, char topic[MQTT_TOPIC_MAX]) {
    char id[64], t[MQTT_TOPIC_MAX], tmpl[80];
    cJSON *o = cJSON_CreateObject();
    snprintf(id, sizeof id, "%s_%.40s", b->node, f->key);
    add_common(o, b, f->name, id);
    mqtt_topic(t, sizeof t, b->base, b->device, "state");
    cJSON_AddStringToObject(o, "state_topic", t);
    snprintf(tmpl, sizeof tmpl, "{{ value_json.%.40s }}", f->key);
    cJSON_AddStringToObject(o, "value_template", tmpl);
    if (f->unit) cJSON_AddStringToObject(o, "unit_of_measurement", f->unit);
    if (f->device_class) cJSON_AddStringToObject(o, "device_class", f->device_class);
    if (f->state_class) cJSON_AddStringToObject(o, "state_class", f->state_class);
    if (f->diagnostic) cJSON_AddStringToObject(o, "entity_category", "diagnostic");
    snprintf(topic, MQTT_TOPIC_MAX, "%s/sensor/%s/%.40s/config", b->prefix, b->node, f->key);
    return o;
}

cJSON *mqtt_board_tracker(const mqtt_board_t *b, char topic[MQTT_TOPIC_MAX]) {
    char id[64], t[MQTT_TOPIC_MAX];
    cJSON *o = cJSON_CreateObject();
    snprintf(id, sizeof id, "%s_location", b->node);
    add_common(o, b, "Location", id);
    mqtt_topic(t, sizeof t, b->base, b->device, "location");
    cJSON_AddStringToObject(o, "json_attributes_topic", t);
    cJSON_AddStringToObject(o, "source_type", "gps");
    snprintf(topic, MQTT_TOPIC_MAX, "%s/device_tracker/%s/location/config", b->prefix, b->node);
    return o;
}

// ---------------------------------------------------------------- the broker's name

static bool ends_with(const char *s, const char *end) {      // a trailing dot of s (the root) doesn't count
    size_t a = strlen(s), b = strlen(end);
    if (a && s[a - 1] == '.') a--;
    return a > b && !strncasecmp(s + a - b, end, b);
}

const char *mqtt_tailnet_name(const char *host, const char *own) {
    if (!host || !*host) return NULL;
    if (strspn(host, "0123456789.") == strlen(host)) return NULL;           // an address
    if (!strchr(host, '.')) return host;                                    // "broker": a peer's own name
    const char *domain = own ? strchr(own, '.') : NULL;                     // ".tail1234.ts.net"
    if (domain && ends_with(domain, ".ts.net")) return ends_with(host, domain) ? host : NULL;
    return ends_with(host, ".ts.net") ? host : NULL;                        // our own name isn't known yet
}

// ---------------------------------------------------------------- commands

bool mqtt_sub_ok(const char *t) {
    size_t n = t ? strlen(t) : 0;
    if (n < 1 || n > 64) return false;
    for (const char *level = t;;) {
        size_t k = strcspn(level, "/");
        bool last = !level[k];
        if (!k) return false;                                           // an empty level
        if ((k == 1 && *level == '+') || (k == 1 && *level == '#' && last)) { }
        else if (strspn(level, SAFE) < k) return false;                 // a wildcard inside a level, or another character
        if (last) return true;
        level += k + 1;
    }
}

bool mqtt_match(const char *f, const char *t) {
    for (;;) {
        if (f[0] == '#' && !f[1]) return true;                          // the rest, also nothing more
        size_t a = strcspn(f, "/"), b = strcspn(t, "/");
        if (!(a == 1 && f[0] == '+') && (a != b || strncmp(f, t, a))) return false;
        if (!f[a] || !t[b]) {
            if (!f[a] && !t[b]) return true;
            return !t[b] && !strcmp(f + a, "/#");                       // "a/#" matches "a"
        }
        f += a + 1;
        t += b + 1;
    }
}

bool mqtt_app_name_ok(const char *name) {
    size_t n = name ? strlen(name) : 0;
    return n >= 1 && n <= 24 && strspn(name, "abcdefghijklmnopqrstuvwxyz0123456789-_") == n && strcmp(name, "status") && strcmp(name, "state") && strcmp(name, "location");
}

int mqtt_tailnet_names(const char *host, const char *own, char out[3][72]) {
    const char *name = mqtt_tailnet_name(host, own);
    int n = 0;
    if (!name || strlen(name) > 70) return 0;
    size_t len = strlen(name);
    bool dot = name[len - 1] == '.';
    snprintf(out[n++], 72, "%s", name);
    if (strchr(name, '.') && (size_t)(strchr(name, '.') - name) + 1 < len) {
        if (dot) snprintf(out[n++], 72, "%.*s", (int)(len - 1), name);                           // without the root's dot
        else snprintf(out[n++], 72, "%s.", name);                                               // with it
        snprintf(out[n++], 72, "%.*s", (int)strcspn(name, "."), name);                          // the first label
    }
    return n;
}

static bool is_address(const char *host) {
    unsigned a, b, c, d;
    char end;
    return sscanf(host, "%u.%u.%u.%u%c", &a, &b, &c, &d, &end) == 4 && a < 256 && b < 256 && c < 256 && d < 256;
}

bool mqtt_tailnet_address(const char *host) {
    unsigned a, b, c, d;
    char end;
    return host && sscanf(host, "%u.%u.%u.%u%c", &a, &b, &c, &d, &end) == 4 && a == 100 && b >= 64 && b < 128 && c < 256 && d < 256;
}

mqtt_find_t mqtt_find(const char *host, const char *own, int ts, uint32_t uptime_s) {
    if (!host || is_address(host)) return MQTT_FIND_ADDRESS;
    if (!mqtt_tailnet_name(host, own)) return MQTT_FIND_DNS;
    if (ts == 2) return MQTT_FIND_TAILNET;
    return ts == 1 && uptime_s < MQTT_TS_WAIT_S ? MQTT_FIND_WAIT : MQTT_FIND_DNS;
}
