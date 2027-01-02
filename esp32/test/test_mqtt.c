// MQTT without a broker (components/segap_mqtt/src/mqtt_rules.c): names, topics, cutting, the board's state and its discovery. Built by
// test/suites/mqtt.sh.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "mqtt_rules.h"

static bool has(const char *text, const char *part) {
    if (strstr(text, part)) return true;
    printf("missing %s in\n  %s\n", part, text);
    return false;
}
static char *print(cJSON *o) { char *t = cJSON_PrintUnformatted(o); cJSON_Delete(o); return t; }

static void test_names(void) {
    char d[33], n[20], t[MQTT_TOPIC_MAX], l[24];
    mqtt_device_name("rtl433-p4-0001", d);
    assert(!strcmp(d, "rtl433-p4-0001"));
    mqtt_device_name("Garage Sensor #2", d);
    assert(!strcmp(d, "garage_sensor__2"));
    mqtt_device_name("", d);
    assert(!strcmp(d, "segap"));
    mqtt_device_name("a-very-long-name-that-goes-on-and-on-and-on", d);
    assert(strlen(d) == 32);
    mqtt_node("segap", (const uint8_t[6]){ 0x0E, 0x5E, 0xA1, 0x00, 0x00, 0x01 }, n);
    assert(!strcmp(n, "segap_0e5ea1000001"));
    assert(mqtt_topic(t, sizeof t, "segap", "rtl433-p4-0001", "status") && !strcmp(t, "segap/rtl433-p4-0001/status"));
    assert(mqtt_topic(t, sizeof t, "home/radio", "p4", "rtl433/events") && !strcmp(t, "home/radio/p4/rtl433/events"));
    assert(!mqtt_topic(t, 10, "segap", "rtl433-p4-0001", "status"));
    mqtt_level(l, sizeof l, "Acurite-Tower/5+#x y");
    assert(!strcmp(l, "Acurite-Tower_5__x_y"));
    mqtt_level(l, 5, "abcdefgh");
    assert(!strcmp(l, "abcd"));
    // the broker's name among the tailnet's peers
    assert(!strcmp(mqtt_tailnet_name("broker", "p4.tail1234.ts.net"), "broker") && !strcmp(mqtt_tailnet_name("ha.tail1234.ts.net", "p4.tail1234.ts.net"), "ha.tail1234.ts.net"));
    assert(!mqtt_tailnet_name("ha.other.ts.net", "p4.tail1234.ts.net") && !mqtt_tailnet_name("mqtt.example.com", "p4.tail1234.ts.net") && !mqtt_tailnet_name("10.0.0.5", ""));
    assert(!strcmp(mqtt_tailnet_name("ha.tail9.ts.net", ""), "ha.tail9.ts.net") && !mqtt_tailnet_name("", "x") && !mqtt_tailnet_name(NULL, "x"));
}

// Where the broker is looked up: an address as it is; a tailnet's name in the tailnet first (a LAN's DNS may still know it from an old
// lease), while Tailscale starts a wait; names of elsewhere by DNS
static void test_find(void) {
    const char *own = "p4.tail1234.ts.net";
    assert(mqtt_find("192.168.1.5", own, 2, 10) == MQTT_FIND_ADDRESS && mqtt_find("100.64.0.9", own, 1, 10) == MQTT_FIND_ADDRESS);
    assert(mqtt_find("broker", own, 2, 10) == MQTT_FIND_TAILNET && mqtt_find("broker", own, 2, 5000) == MQTT_FIND_TAILNET);
    assert(mqtt_find("broker", own, 1, 10) == MQTT_FIND_WAIT && mqtt_find("broker", own, 1, MQTT_TS_WAIT_S) == MQTT_FIND_DNS);
    assert(mqtt_find("broker", own, 0, 10) == MQTT_FIND_DNS && mqtt_find("broker", "", 0, 10) == MQTT_FIND_DNS);
    assert(mqtt_find("ha.tail1234.ts.net", own, 2, 10) == MQTT_FIND_TAILNET && mqtt_find("ha.tail1234.ts.net.", own, 2, 10) == MQTT_FIND_TAILNET);
    assert(mqtt_find("mqtt.example.com", own, 2, 10) == MQTT_FIND_DNS && mqtt_find("ha.other.ts.net", own, 2, 10) == MQTT_FIND_DNS && mqtt_find("ha.other.ts.net", "", 2, 10) == MQTT_FIND_TAILNET);
    assert(mqtt_tailnet_address("100.64.0.1") && mqtt_tailnet_address("100.127.255.254") && !mqtt_tailnet_address("100.128.0.1") && !mqtt_tailnet_address("10.0.0.1") && !mqtt_tailnet_address("broker"));
    char n[3][72];
    assert(mqtt_tailnet_names("broker", own, n) == 1 && !strcmp(n[0], "broker"));
    assert(mqtt_tailnet_names("pc.tail1234.ts.net", own, n) == 3 && !strcmp(n[0], "pc.tail1234.ts.net") && !strcmp(n[1], "pc.tail1234.ts.net.") && !strcmp(n[2], "pc"));
    assert(mqtt_tailnet_names("pc.tail1234.ts.net.", own, n) == 3 && !strcmp(n[1], "pc.tail1234.ts.net") && !strcmp(n[2], "pc"));
    assert(!mqtt_tailnet_names("10.0.0.5", own, n) && !mqtt_tailnet_names("mqtt.example.com", own, n));
}

static void test_cut(void) {
    char j[200];
    strcpy(j, "{\"a\":1,\"b\":\"two\",\"c\":[1,2,{\"d\":\"}\"}],\"e\":{\"f\":\"x,y\"}}");
    size_t n = strlen(j);
    assert(mqtt_cut(j, 500) == n);                          // fits: untouched
    assert(mqtt_cut(j, n - 1) == strlen("{\"a\":1,\"b\":\"two\",\"c\":[1,2,{\"d\":\"}\"}]}") && !strcmp(j, "{\"a\":1,\"b\":\"two\",\"c\":[1,2,{\"d\":\"}\"}]}"));
    strcpy(j, "{\"a\":1,\"b\":\"two\",\"c\":[1,2,{\"d\":\"}\"}],\"e\":{\"f\":\"x,y\"}}");
    assert(mqtt_cut(j, 20) == 17 && !strcmp(j, "{\"a\":1,\"b\":\"two\"}"));
    strcpy(j, "{\"a\":1,\"b\":\"two\"}");
    assert(mqtt_cut(j, 10) == 7 && !strcmp(j, "{\"a\":1}"));
    strcpy(j, "{\"long\":\"aaaaaaaaaaaaaaaaaaaa\"}");
    assert(!mqtt_cut(j, 10));                               // not even the first field
    strcpy(j, "[1,2,3]");
    assert(!mqtt_cut(j, 3));
    strcpy(j, "{\"q\":\"a\\\"b,c\",\"z\":2}");                 // an escaped quote in a text
    assert(mqtt_cut(j, 16) == 14 && !strcmp(j, "{\"q\":\"a\\\"b,c\"}"));
    // a real message of 3 KB comes down to at most 2 KB and stays JSON
    cJSON *o = cJSON_CreateObject();
    for (int i = 0; i < 100; i++) { char k[16]; snprintf(k, sizeof k, "field_%d", i); cJSON_AddStringToObject(o, k, "aaaaaaaaaaaaaaaaaaaa"); }
    char *t = print(o);
    assert(strlen(t) > 3000 && mqtt_cut(t, MQTT_MAX) <= MQTT_MAX);
    cJSON *back = cJSON_Parse(t);
    assert(back && cJSON_GetArraySize(back) > 50 && cJSON_GetArraySize(back) < 100);
    cJSON_Delete(back);
    free(t);
}

static void test_state(void) {
    mqtt_facts_t f = { .uptime_s = 3600, .version = "0.1.0-1", .uplink = "wifi", .ip = "192.168.1.20", .wifi_rssi = -61, .heap_free = 140000, .card_free_mb = 29000,
                       .gps_state = "fix", .gps_sats = 9 };
    char *t = print(mqtt_state(&f));
    assert(!strcmp(t, "{\"uptime_s\":3600,\"version\":\"0.1.0-1\",\"uplink\":\"wifi\",\"ip\":\"192.168.1.20\",\"wifi_rssi\":-61,\"heap_free\":140000,\"card_free_mb\":29000,"
                      "\"gps_state\":\"fix\",\"gps_sats\":9}"));
    free(t);
    f = (mqtt_facts_t){ .uptime_s = 5, .heap_free = -1, .card_free_mb = -1, .gps_sats = -1 };     // keys absent when unknown
    t = print(mqtt_state(&f));
    assert(!strcmp(t, "{\"uptime_s\":5}"));
    free(t);
    t = print(mqtt_location(52.52, 13.405, 99.6));
    assert(!strcmp(t, "{\"latitude\":52.52,\"longitude\":13.405,\"gps_accuracy\":100}"));
    free(t);
    t = print(mqtt_location(1, 2, 0));
    assert(!strcmp(t, "{\"latitude\":1,\"longitude\":2}"));
    free(t);
}

static void test_discovery(void) {
    mqtt_board_t b = { "segap", "rtl433-p4-0001", "homeassistant", "segap_0e5ea1000001", "rtl433-p4", "Waveshare ESP32-P4-WIFI6", "0.1.0-1", "http://192.168.1.20/", "SegAP" };
    char topic[MQTT_TOPIC_MAX];
    assert(mqtt_board_n == 6);
    bool seen[6] = { 0 };
    for (size_t i = 0; i < mqtt_board_n; i++) {
        char *t = print(mqtt_board_sensor(&b, &mqtt_board_fields[i], topic));
        char want[120];
        snprintf(want, sizeof want, "homeassistant/sensor/segap_0e5ea1000001/%s/config", mqtt_board_fields[i].key);
        assert(!strcmp(topic, want));
        assert(has(t, "\"availability_topic\":\"segap/rtl433-p4-0001/status\"") && has(t, "\"state_topic\":\"segap/rtl433-p4-0001/state\"") && has(t, "\"entity_category\":\"diagnostic\""));
        assert(has(t, "\"device\":{\"identifiers\":[\"segap_0e5ea1000001\"],\"name\":\"rtl433-p4-0001\",\"manufacturer\":\"SegAP\",\"model\":\"rtl433-p4\",\"hw_version\":\"Waveshare ESP32-P4-WIFI6\","
                      "\"sw_version\":\"0.1.0-1\",\"configuration_url\":\"http://192.168.1.20/\"}"));
        snprintf(want, sizeof want, "\"value_template\":\"{{ value_json.%s }}\"", mqtt_board_fields[i].key);
        assert(has(t, want));
        snprintf(want, sizeof want, "\"unique_id\":\"segap_0e5ea1000001_%s\"", mqtt_board_fields[i].key);
        assert(has(t, want) && strlen(t) < MQTT_MAX);
        if (!strcmp(mqtt_board_fields[i].key, "uptime_s")) seen[0] = has(t, "\"unit_of_measurement\":\"s\",\"device_class\":\"duration\"");
        if (!strcmp(mqtt_board_fields[i].key, "uplink")) seen[1] = !strstr(t, "unit_of_measurement");
        if (!strcmp(mqtt_board_fields[i].key, "wifi_rssi")) seen[2] = has(t, "\"unit_of_measurement\":\"dBm\",\"device_class\":\"signal_strength\",\"state_class\":\"measurement\"");
        if (!strcmp(mqtt_board_fields[i].key, "heap_free")) seen[3] = has(t, "\"unit_of_measurement\":\"B\"");
        if (!strcmp(mqtt_board_fields[i].key, "card_free_mb")) seen[4] = has(t, "\"unit_of_measurement\":\"MB\"");
        if (!strcmp(mqtt_board_fields[i].key, "gps_sats")) seen[5] = true;
        free(t);
    }
    for (int i = 0; i < 6; i++) assert(seen[i]);
    // a project's counter on the board's device
    mqtt_field_t counter = { "signals", "Signals", NULL, NULL, "total_increasing", false };
    char *t = print(mqtt_board_sensor(&b, &counter, topic));
    assert(!strcmp(topic, "homeassistant/sensor/segap_0e5ea1000001/signals/config") && has(t, "\"state_class\":\"total_increasing\"") && !strstr(t, "entity_category"));
    free(t);
    t = print(mqtt_board_tracker(&b, topic));
    assert(!strcmp(topic, "homeassistant/device_tracker/segap_0e5ea1000001/location/config") && has(t, "\"json_attributes_topic\":\"segap/rtl433-p4-0001/location\"") && has(t, "\"source_type\":\"gps\""));
    assert(has(t, "\"unique_id\":\"segap_0e5ea1000001_location\"") && has(t, "\"availability_topic\":\"segap/rtl433-p4-0001/status\""));
    free(t);
    b.url = NULL;
    b.hw = NULL;
    t = print(mqtt_board_device(&b));
    assert(!strstr(t, "configuration_url") && !strstr(t, "hw_version"));
    free(t);
}

// Commands below <B>/<D>/, and the apps' subtrees
static void test_commands(void) {
    static const char *const good[] = { "set", "zigbee/+/set", "thread/#", "#", "+", "a-b_c/D9/+/x", "espnow/0e5ea1000001/set" };
    static const char *const bad[] = { "", "/set", "set/", "a//b", "a/#/b", "a+/b", "a/b#", "a b", "a/\xC3\xA9", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
    for (size_t i = 0; i < sizeof good / sizeof *good; i++) if (!mqtt_sub_ok(good[i])) { puts(good[i]); abort(); }
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) if (mqtt_sub_ok(bad[i])) { puts(bad[i]); abort(); }
    assert(!mqtt_sub_ok(NULL));
    assert(mqtt_match("set", "set") && !mqtt_match("set", "sets") && !mqtt_match("set", "set/x") && !mqtt_match("sets", "set"));
    assert(mqtt_match("zigbee/+/set", "zigbee/lamp/set") && !mqtt_match("zigbee/+/set", "zigbee/lamp/get") && !mqtt_match("zigbee/+/set", "zigbee/set"));
    assert(!mqtt_match("zigbee/+/set", "zigbee/a/b/set") && mqtt_match("+", "x") && !mqtt_match("+", "x/y"));
    assert(mqtt_match("thread/#", "thread") && mqtt_match("thread/#", "thread/a/b") && !mqtt_match("thread/#", "threads/a") && mqtt_match("#", "a/b/c"));
    assert(mqtt_match("a/+/#", "a/b") && mqtt_match("a/+/#", "a/b/c/d") && !mqtt_match("a/+/#", "a"));
    assert(mqtt_app_name_ok("rtl433") && mqtt_app_name_ok("esp-now_1") && !mqtt_app_name_ok("") && !mqtt_app_name_ok(NULL) && !mqtt_app_name_ok("Zigbee"));
    assert(!mqtt_app_name_ok("a/b") && !mqtt_app_name_ok("status") && !mqtt_app_name_ok("state") && !mqtt_app_name_ok("location") && !mqtt_app_name_ok("aaaaaaaaaaaaaaaaaaaaaaaaa"));
}

int main(void) {
    setbuf(stdout, NULL);
    test_names();
    test_find();
    test_cut();
    test_state();
    test_discovery();
    test_commands();
    puts("mqtt: all good");
}
