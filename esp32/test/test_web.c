// J=/mnt/c/esp/v5.5.5/esp-idf/components/json/cJSON
// gcc -g -fsanitize=address,undefined -Wall -Wextra -I components/segap_web/src -I $J test/test_web.c components/segap_web/src/web_rules.c
//     components/segap_web/src/web_doc.c $J/cJSON.c -o /tmp/test_web && /tmp/test_web
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "web_doc.h"
#include "web_rules.h"

static bool json_ok(const char *s) { return web_json_ok(s, strlen(s), 4); }

static void test_json(void) {
    assert(json_ok("{}") && json_ok("{\"a\":[1,{\"b\":\"]}\"}]}") && json_ok("{\"a\":\"\\\\u0000\"}") && json_ok("{\"a\":\"\\\"{[\"}"));
    assert(json_ok("[[[[]]]]") && !json_ok("[[[[[]]]]]"));
    assert(!json_ok("{\"a\":\"abc\\u0000def\"}") && !json_ok("{\"a\":\"open}") && !json_ok("{") && !json_ok("{\"a\":\"x\\"));
    assert(!web_json_ok("{\"a\":\"b\0c\"}", 11, 4));
    assert(!web_json_ok("\"\\u000", 6, 4));     // cut within the escape
    assert(json_ok(" {\"a\":[]} \r\n") && !json_ok("{} {}") && !json_ok("{},\"b\":{}") && !json_ok("}{") && !json_ok("{}]") && !json_ok("{}x"));   // nothing beside it
    char *deep = malloc(4096);
    memset(deep, '[', 4096);
    assert(!web_json_ok(deep, 4096, 4));
    free(deep);
}

static bool host_ok(const char *h) { return web_host_ok(h, (const char *const[]){ "segap-p4-0001", "segap-p4-0001.example.ts.net", "", NULL }, 4); }

static void test_host(void) {
    const char *good[] = { "192.168.4.1", "192.168.4.1:80", "100.64.0.7:8080", "segap-p4-0001", "SEGAP-P4-0001.local", "segap-p4-0001.local.", "segap-p4-0001.lan:80",
                           "segap-p4-0001.home.arpa", "segap-p4-0001.example.ts.net", "[fe80::1]", "[fe80::1]:80" };
    const char *bad[] = { "", ":", ":80", ".", "evil.example", "segap-p4-0001.evil.example", "segap-p4-0001.local.evil.example", "xsegap-p4-0001", "segap-p4-00012", "segap-p4-0001.",
                          "192.168.4.1.evil.example", "192.168.4", "192.168.4.1.", "192.168.4.256", "192.168.4.1:80x", "1.2.3.4.5", "1..2.3", "0x7f.1.1.1", "192.168.4.1@evil", "[", "[]", "[::1", "[evil]",
                          "[::1]evil", "captive.apple.com", "segap-p4-0001.example.ts.net.evil", ".local", "9999999999999.1.1.1" };
    for (size_t i = 0; i < sizeof good / sizeof *good; i++) if (!host_ok(good[i])) { printf("refused: %s\n", good[i]); abort(); }
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) {
        if (!strcmp(bad[i], "segap-p4-0001.")) continue;    // the same name with DNS's final dot: fine
        if (host_ok(bad[i])) { printf("let in: %s\n", bad[i]); abort(); }
    }
    assert(host_ok("segap-p4-0001."));
    assert(!web_host_ok("x", NULL, 0));
}

static void test_origin(void) {
    assert(web_origin_ok("http://192.168.4.1", "192.168.4.1") && web_origin_ok("http://192.168.4.1:80", "192.168.4.1") && web_origin_ok("HTTP://Board.local", "board.LOCAL:80"));
    assert(!web_origin_ok("null", "192.168.4.1") && !web_origin_ok("https://192.168.4.1", "192.168.4.1") && !web_origin_ok("http://", "") && !web_origin_ok("", ""));
    assert(!web_origin_ok("http://192.168.4.1:8080", "192.168.4.1") && !web_origin_ok("http://192.168.4.1.evil", "192.168.4.1") && !web_origin_ok("http://192.168.4.10", "192.168.4.1"));
}

static void test_cookie(void) {
    char v[8];
    assert(web_cookie("segap=abc", "segap", v, sizeof v) && !strcmp(v, "abc"));
    assert(web_cookie("a=1;  segap=abc ; b=2", "segap", v, sizeof v) && !strcmp(v, "abc"));
    assert(web_cookie("segap=", "segap", v, sizeof v) && !v[0]);
    assert(web_cookie("segap=1234567", "segap", v, sizeof v) && !web_cookie("segap=12345678", "segap", v, sizeof v));
    assert(!web_cookie("", "segap", v, sizeof v) && !web_cookie("xsegap=1", "segap", v, sizeof v) && !web_cookie("segapx=1", "segap", v, sizeof v));
    assert(!web_cookie("segap", "segap", v, sizeof v) && !web_cookie(";;; ;", "segap", v, sizeof v) && !web_cookie("a=segap=1", "segap", v, sizeof v));
}

#define IP(a, b, c, d) ((uint32_t)(a) | (uint32_t)(b) << 8 | (uint32_t)(c) << 16 | (uint32_t)(d) << 24)
static void test_hotspot(void) {
    uint32_t ap = IP(192, 168, 4, 1), mask = IP(255, 255, 255, 0);
    assert(web_on_hotspot(IP(192, 168, 4, 100), ap, ap, mask));
    assert(!web_on_hotspot(IP(192, 168, 5, 100), ap, ap, mask));                    // from an uplink to the hotspot's address
    assert(!web_on_hotspot(IP(192, 168, 4, 100), IP(192, 168, 20, 5), ap, mask));   // to another address of the board
    assert(!web_on_hotspot(0, 0, 0, 0) && !web_on_hotspot(0, ap, ap, mask) && !web_on_hotspot(IP(1, 1, 1, 1), ap, ap, 0) && !web_on_hotspot(ap, ap, ap, mask));
}

static void test_password(void) {
    char p[80];
    assert(web_pass_problem("") && web_pass_problem("1234567") && web_pass_problem("aaaaaaaa") && web_pass_problem("tab\there!") && web_pass_problem("del\x7fhere"));
    assert(!web_pass_problem("12345678") && !web_pass_problem("gr\xc3\xbc\xc3\x9f" "e dich"));
    memset(p, 'x', sizeof p); p[0] = 'a'; p[64] = 0;
    assert(!web_pass_problem(p));
    p[64] = 'x'; p[65] = 0;
    assert(web_pass_problem(p));
}

static void test_board_password(void) {
    char p[80];
    memset(p, 'x', sizeof p); p[63] = 0;
    assert(!web_board_pass_problem("12345678") && !web_board_pass_problem("a\"b\\c{}:~!") && !web_board_pass_problem(p));
    p[63] = 'x'; p[64] = 0;
    const char *bad[] = { "", "1234567", p, "with a space", "tab\there!", "line\nend", "del\x7fhere", "gr\xc3\xbc\xc3\x9f" "edich" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(web_board_pass_problem(bad[i]));
}

static void test_target(void) {
    char longest[102];
    memset(longest, 'a', 101); longest[101] = 0;
    const char *bad[] = { "", ".", "-n", "a b", "a..b", "a;b", "a/b", "http://x", "a\n", "\xc3\xbc.example", "[::1]", longest };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) if (web_target_ok(bad[i])) { printf("target let in: %s\n", bad[i]); abort(); }
    assert(web_target_ok("1.1.1.1") && web_target_ok("example.com") && web_target_ok("my_host-1.lan") && web_target_ok(longest + 1));
}

static void test_hash(void) {
    web_hash_t h = { .rounds = WEB_ROUNDS_MAX }, back;
    char t[WEB_HASH_SIZE], bad[256];
    for (int i = 0; i < WEB_SALT; i++) h.salt[i] = (uint8_t)(i * 17);
    for (int i = 0; i < WEB_KEY; i++) h.key[i] = (uint8_t)(255 - i * 7);
    web_hash_text(&h, t);
    assert(strlen(t) == 13 + 1 + 7 + 1 + 32 + 1 + 64 && web_hash_parse(t, &back) && back.rounds == h.rounds);
    assert(web_equal(back.salt, h.salt, WEB_SALT) && web_equal(back.key, h.key, WEB_KEY));
    for (size_t n = 0; n < strlen(t); n++) {        // cut anywhere, or one character wrong
        memcpy(bad, t, n); bad[n] = 0;
        assert(!web_hash_parse(bad, &back));
        strcpy(bad, t); bad[n] = '?';
        assert(!web_hash_parse(bad, &back));
    }
    snprintf(bad, sizeof bad, "%s0", t); assert(!web_hash_parse(bad, &back));
    h.rounds = WEB_ROUNDS_MIN - 1; web_hash_text(&h, t); assert(!web_hash_parse(t, &back));
    h.rounds = WEB_ROUNDS_MAX + 1; web_hash_text(&h, t); assert(!web_hash_parse(t, &back));
    h.rounds = UINT32_MAX; web_hash_text(&h, t); assert(!web_hash_parse(t, &back));    // the longest text still fits
    assert(!web_equal("abc", "abd", 3) && web_equal("abc", "abd", 2));
}

static void test_sessions(void) {
    static web_session_t s[WEB_SESSIONS];
    uint8_t token[WEB_TOKEN];
    char text[WEB_SESSIONS + 1][2 * WEB_TOKEN + 1], zero[2 * WEB_TOKEN + 1];
    memset(zero, '0', sizeof zero); zero[2 * WEB_TOKEN] = 0;
    assert(!web_session_find(s, zero, 0));          // an empty place is not a session
    for (int i = 0; i < WEB_SESSIONS; i++) {
        memset(token, i + 1, sizeof token);
        web_session_add(s, token, 1000 + i, text[i]);
    }
    for (int i = 0; i < WEB_SESSIONS; i++) assert(web_session_find(s, text[i], 2000 + i));
    assert(web_session_find(s, text[0], 3000));     // now number 1 is the longest unused
    memset(token, 99, sizeof token);
    web_session_add(s, token, 4000, text[WEB_SESSIONS]);
    assert(web_session_find(s, text[WEB_SESSIONS], 4001) && web_session_find(s, text[0], 4001) && !web_session_find(s, text[1], 4001));
    assert(!web_session_find(s, "", 4001) && !web_session_find(s, "zz", 4001));
    text[0][5] ^= 1;
    assert(!web_session_find(s, text[0], 4001));
    text[0][5] ^= 1;
    assert(!web_session_find(s, text[2], 2002 + WEB_SESSION_IDLE_MS) && web_session_find(s, text[0], 4000 + WEB_SESSION_IDLE_MS));
    int64_t t = 4001;                               // used all the time: ends after a week
    while (t < 4000 + WEB_SESSION_MAX_MS - WEB_SESSION_IDLE_MS) assert(web_session_find(s, text[WEB_SESSIONS], t += WEB_SESSION_IDLE_MS / 2));
    assert(web_session_find(s, text[WEB_SESSIONS], 3999 + WEB_SESSION_MAX_MS) && !web_session_find(s, text[WEB_SESSIONS], 4000 + WEB_SESSION_MAX_MS));
}

static void test_limit(void) {
    web_limit_t l = { 0 };
    int64_t t = 5;
    for (int i = 0; i < WEB_LIMIT_FREE; i++) { assert(!web_limit_wait(&l, 7, t)); web_limit_result(&l, 7, false, t); }
    assert(web_limit_wait(&l, 7, t) == 10 && !web_limit_wait(&l, 8, t));            // others may still try
    assert(web_limit_wait(&l, 7, t + 9999) == 1 && !web_limit_wait(&l, 7, t + 10000));
    web_limit_result(&l, 7, false, t += 10000);
    assert(web_limit_wait(&l, 7, t) == 20);
    for (int i = 0; i < 100; i++) { t += 600000; web_limit_result(&l, 7, false, t); assert(web_limit_wait(&l, 7, t) <= 600); }
    assert(web_limit_wait(&l, 7, t) == 600);
    web_limit_result(&l, 7, true, t += 600000);
    assert(!web_limit_wait(&l, 7, t));
    web_limit_result(&l, 7, false, t); assert(!web_limit_wait(&l, 7, t));           // starts from the beginning

    memset(&l, 0, sizeof l);                                                        // many addresses: the limit for all
    for (uint32_t i = 0; i < WEB_LIMIT_ALL; i++) { assert(!web_limit_wait(&l, 100 + i, t)); web_limit_result(&l, 100 + i, false, t); }
    assert(web_limit_wait(&l, 9999, t) == 60 && !web_limit_wait(&l, 9999, t + 60000));

    memset(&l, 0, sizeof l);                                                        // an entry is forgotten after an hour
    for (int i = 0; i < 4; i++) web_limit_result(&l, 7, false, t);
    web_limit_result(&l, 8, false, t += 3600001);
    web_limit_result(&l, 7, false, t);
    assert(!web_limit_wait(&l, 7, t));
}

static cJSON *board_doc(void) {
    cJSON *d = cJSON_Parse("{\"ssid\":\"SegAP-0001\",\"groups\":[{\"id\":\"g0\",\"enabled\":false,\"password\":\"offoffoff\"},"
        "{\"id\":\"u1\",\"password\":\"hotspot-pass\",\"gateway\":\"192.168.4.1\",\"prefix\":20,\"dhcpStart\":\"192.168.4.100\",\"dhcpEnd\":\"192.168.4.199\"}],"
        "\"usbLinks\":[{\"id\":\"u2\",\"name\":\"One\",\"serial\":\"0E5EA1000002\",\"internetSource\":true}],"
        "\"esp32\":{\"uplinks\":[\"wifi\"],\"wifi\":[{\"ssid\":\"Office\",\"password\":\"secret-mask\"},{\"ssid\":\"Open\",\"password\":\"\"}]},\"other\":{\"x\":1}}");
    assert(d);
    return d;
}

static bool has(const cJSON *j, const char *part) {
    char *t = cJSON_PrintUnformatted(j);
    bool found = t && strstr(t, part);
    free(t);
    return found;
}

static void test_doc(void) {
    cJSON *d = board_doc(), *s = web_doc_settings(d);
    char *t = cJSON_PrintUnformatted(s);
    assert(!strcmp(t, "{\"hotspot\":{\"ssid\":\"SegAP-0001\",\"gateway\":\"192.168.4.1\"},\"wifi\":[{\"ssid\":\"Office\",\"open\":false},{\"ssid\":\"Open\",\"open\":true}],"
        "\"uplinks\":[\"wifi\"],\"boards\":[{\"serial\":\"0E5EA1000002\",\"name\":\"One\",\"role\":\"gives\"}]}"));
    free(t); cJSON_Delete(s);

    assert(!web_doc_hotspot(d, "New", NULL, NULL) && has(d, "\"ssid\":\"New\"") && has(d, "hotspot-pass"));
    assert(!web_doc_hotspot(d, NULL, "another-pass", NULL) && !has(d, "hotspot-pass") && has(d, "offoffoff") && has(d, "\"ssid\":\"New\""));
    const char *bad[] = { "", "1", "1.2.3", "1.2.3.4.5", "1.2.3.4 ", "256.1.1.1", "1.2.3.x", "192.168.4.150", "192.168.4.100", "192.168.4.199", "-1.2.3.4", "1.2.3.4444", "%s.%n.1.1", "1111111111111111.1.1.1" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(web_doc_hotspot(d, NULL, NULL, bad[i]));
    assert(has(d, "192.168.4.1\"") && has(d, "\"prefix\":20"));
    assert(!web_doc_hotspot(d, NULL, NULL, "192.168.044.1") && has(d, "\"gateway\":\"192.168.44.1\",\"prefix\":24,\"dhcpStart\":\"192.168.44.100\",\"dhcpEnd\":\"192.168.44.199\""));

    // a second board takes over; its id avoids the network's "u1" and the link's "u2"
    web_role_t role = WEB_ROLE_IDLE;
    assert(!web_doc_set_role(d, "0E5EA1000003", WEB_ROLE_OFF) && cJSON_GetArraySize(cJSON_GetObjectItem(d, "usbLinks")) == 1);
    assert(!web_doc_role(d, "0E5EA1000003", &role) && !web_doc_role(d, "", &role) && web_doc_role(d, "0e5ea1000002", &role) && role == WEB_ROLE_GIVES);
    assert(!web_doc_set_role(d, "0E5EA1000003", WEB_ROLE_GIVES));
    cJSON *links = cJSON_GetObjectItem(d, "usbLinks");
    assert(cJSON_GetArraySize(links) == 2 && has(cJSON_GetArrayItem(links, 0), "\"internetSource\":true") && has(cJSON_GetArrayItem(links, 1), "\"internetSource\":true"));
    assert(has(cJSON_GetArrayItem(links, 1), "\"id\":\"u3\",\"name\":\"RC32 0003\"") && has(d, "\"uplinks\":[\"usb\",\"wifi\"]") && has(d, "\"other\":{\"x\":1}"));
    assert(web_doc_role(d, "0E5EA1000002", &role) && role == WEB_ROLE_GIVES);      // both of them
    // the other direction leaves the uplink alone; switched off it keeps its direction
    assert(!web_doc_set_role(d, "0e5ea1000002", WEB_ROLE_GETS) && has(cJSON_GetArrayItem(links, 0), "\"mode\":\"PHONE_ROUTER\"") && has(cJSON_GetArrayItem(links, 1), "\"internetSource\":true"));
    assert(web_doc_role(d, "0E5EA1000002", &role) && role == WEB_ROLE_GETS);
    assert(!web_doc_set_role(d, "0E5EA1000002", WEB_ROLE_OFF) && web_doc_role(d, "0E5EA1000002", &role) && role == WEB_ROLE_OFF && has(cJSON_GetArrayItem(links, 0), "PHONE_ROUTER"));
    assert(!web_doc_set_role(d, "0e5ea1000002", WEB_ROLE_GIVES) && cJSON_GetArraySize(links) == 2 && has(d, "\"uplinks\":[\"usb\",\"wifi\"]"));
    assert(has(cJSON_GetArrayItem(links, 0), "\"mode\":\"RC32_ROUTER\"") && has(cJSON_GetArrayItem(links, 0), "\"enabled\":true") && has(cJSON_GetArrayItem(links, 1), "\"internetSource\":true"));
    assert(web_doc_set_role(d, "0E5EA1000002", WEB_ROLE_IDLE) && web_doc_set_role(d, "0E5EA1000002", (web_role_t)99) && web_doc_role(d, "0E5EA1000002", &role) && role == WEB_ROLE_GIVES);
    cJSON *t2 = web_doc_settings(d);
    assert(has(t2, "\"name\":\"One\",\"role\":\"gives\"") && has(t2, "\"name\":\"RC32 0003\",\"role\":\"gives\""));
    cJSON_Delete(t2);
    web_doc_wipe(d);
    assert(!has(d, "another") && !has(d, "secret") && !has(d, "192"));
    cJSON_Delete(d);

    // documents that are not what we expect
    const char *odd[] = { "{}", "[]", "1", "null", "{\"groups\":7,\"usbLinks\":\"x\",\"esp32\":[],\"ssid\":4}", "{\"groups\":[1,null,\"g\"],\"usbLinks\":[1,null,{}],\"esp32\":{\"uplinks\":[],\"wifi\":[1,{}]}}",
                          "{\"esp32\":{\"uplinks\":{},\"wifi\":{\"a\":1}}}" };
    for (size_t i = 0; i < sizeof odd / sizeof *odd; i++) {
        d = cJSON_Parse(odd[i]);
        cJSON_Delete(web_doc_settings(d));
        assert(web_doc_hotspot(d, "x", "password", "10.0.0.1"));    // no network that is on
        if (cJSON_IsObject(d)) assert(!web_doc_set_role(d, "0E5EA1000009", WEB_ROLE_GIVES) && has(d, "0E5EA1000009") && web_doc_role(d, "0E5EA1000009", &role) && role == WEB_ROLE_GIVES);
        cJSON_Delete(d);
    }
    cJSON_Delete(web_doc_settings(NULL));
    assert(!web_doc_role(NULL, "0E5EA1000009", &role));
    const char *words[] = { "gives", "gets", "off" }, *no[] = { "idle", "", "Gives", "givesx", NULL };
    for (int i = 0; i < 3; i++) assert(web_doc_role_parse(words[i], &role) && (int)role == i && !strcmp(web_doc_role_word(role), words[i]));
    for (int i = 0; i < 5; i++) assert(!web_doc_role_parse(no[i], &role));
    assert(!web_doc_role_word((web_role_t)-1)[0] && !web_doc_role_word((web_role_t)4)[0]);
    web_doc_wipe(NULL);
}

static void test_networks(void) {
    uint32_t ts = IP(100, 64, 0, 7), up = IP(192, 168, 20, 31);
    assert(web_on_tailnet(IP(100, 101, 2, 3), ts, ts) && web_on_tailnet(IP(100, 127, 2, 3), ts, ts));
    assert(!web_on_tailnet(IP(192, 168, 20, 9), ts, ts) && !web_on_tailnet(IP(100, 64, 0, 9), up, ts) && !web_on_tailnet(IP(100, 64, 0, 9), 0, 0));
    assert(!web_on_tailnet(IP(100, 128, 0, 9), ts, ts) && !web_on_tailnet(IP(100, 63, 0, 9), ts, ts) && !web_on_tailnet(ts, ts, ts));
    uint32_t gw = IP(10, 49, 128, 193), m26 = IP(255, 255, 255, 192);
    assert(web_in_subnet(IP(10, 49, 128, 202), gw, m26) && !web_in_subnet(IP(10, 49, 128, 130), gw, m26) && !web_in_subnet(gw, gw, m26) && !web_in_subnet(0, gw, m26) && !web_in_subnet(gw + 1, 0, 0));
}

static void test_names(void) {
    const char *good[] = { "wifi", "eth", "usbeth", "usbport", "usb", "usb:u1", "usb:My-link_2" }, *bad[] = { "", "ap", "usb:", "usb:a b", "usb:0123456789abcdefg", "WIFI", "halow:u1", "usb:u1/x" };
    for (size_t i = 0; i < sizeof good / sizeof *good; i++) assert(web_uplink_ok(good[i]));
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) assert(!web_uplink_ok(bad[i]));
    const char *files[] = { "logs/2027-01-01.log", "a/b", "config/17_x-0a.json" }, *no[] = { "", "/", "a", "a/", "/a", "a/b/c", "../a", "a/..", "a/.b", ".a/b", "a//b", "a\\b/c", "logs/a b", "logs/x\n" };
    for (size_t i = 0; i < sizeof files / sizeof *files; i++) assert(web_file_ok(files[i]));
    for (size_t i = 0; i < sizeof no / sizeof *no; i++) assert(!web_file_ok(no[i]));
    assert(web_folder_ok("") && web_folder_ok("logs") && !web_folder_ok("..") && !web_folder_ok("a/b") && !web_folder_ok("a b"));
    char t[] = "logs%2F2027+01%41", b1[] = "%", b2[] = "%4", b3[] = "%zz", b4[] = "a%00b", b5[] = "";
    assert(web_url_decode(t) && !strcmp(t, "logs/2027 01A") && !web_url_decode(b1) && !web_url_decode(b2) && !web_url_decode(b3) && !web_url_decode(b4) && web_url_decode(b5));
}

static void test_gpx(void) {
    char p[WEB_GPX_POINT];
    assert(web_gpx_point("2027-01-01T10:20:30Z,12.3456789,-7.5,120.44,3.2,90,5,9\r", p));
    assert(!strcmp(p, "<trkpt lat=\"12.3456789\" lon=\"-7.5000000\"><ele>120.4</ele><time>2027-01-01T10:20:30Z</time><sat>9</sat></trkpt>\n"));
    assert(web_gpx_point("1798798830000,1,2", p) && strstr(p, "<time>2027-01-01T10:20:30Z</time>") && !strstr(p, "ele") && web_gpx_point("1798798830,1,2,,,,,", p) && strstr(p, "10:20:30Z"));
    assert(web_gpx_point("2027-01-01 10:20:30,1,2", p) && strstr(p, "2027-01-01T10:20:30Z") && web_gpx_point(",1,2,nan", p) && !strstr(p, "time") && !strstr(p, "ele"));
    const char *bad[] = { "", "time,lat,lon,alt", "1798798830,,2", "1798798830,1", "1798798830,91,2", "1798798830,1,181", "1798798830,nan,2", "1798798830,1,2x", "<x>,1,2", "2027-01-01T10:20:30<x>,1,2" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++) if (web_gpx_point(bad[i], p)) { printf("taken: %s\n", bad[i]); abort(); }
    assert(web_gpx_point("2027-01-01T10:20:30.123456789Z,-12.3456789,-179.1234567,-99999.9,1,1,1,99", p) && p[strlen(p) - 1] == '\n');     // the longest
}

static void test_doc_boards(void) {        // several boards, and networks on them
    cJSON *d = cJSON_Parse("{\"groups\":[{\"id\":\"g1\",\"on\":[\"radio0\",\"wifi:u1\",\"halow:u1\",\"wifi:u2\",7]},{\"id\":\"g2\",\"on\":[\"halow:u1\"]},{\"id\":\"g3\"}],"
        "\"usbLinks\":[{\"id\":\"u1\",\"serial\":\"0E5EA1000002\",\"mode\":\"PHONE_ROUTER\"},{\"id\":\"u2\",\"serial\":\"0E5EA1000003\",\"internetSource\":true}],"
        "\"esp32\":{\"uplinks\":[\"wifi\",\"usb:u2\"]}}");
    assert(!web_doc_set_role(d, "0E5EA1000002", WEB_ROLE_GIVES));
    assert(has(d, "\"on\":[\"radio0\",\"wifi:u2\",7]") && has(d, "\"on\":[]") && has(d, "\"uplinks\":[\"usb:u1\",\"wifi\",\"usb:u2\"]"));
    assert(!web_doc_set_role(d, "0E5EA1000002", WEB_ROLE_GIVES) && has(d, "\"uplinks\":[\"usb:u1\",\"wifi\",\"usb:u2\"]"));
    cJSON_Delete(d);
}

int main(void) {
    test_json(); test_host(); test_origin(); test_cookie(); test_hotspot(); test_password(); test_board_password(); test_target(); test_networks(); test_names(); test_gpx(); test_hash(); test_sessions(); test_limit(); test_doc(); test_doc_boards();
    puts("web: all good");
    return 0;
}
