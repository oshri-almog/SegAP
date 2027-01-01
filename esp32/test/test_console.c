// J=/mnt/c/esp/v5.5.5/esp-idf/components/json/cJSON; S=components/segap_usb/src
// gcc -g -fsanitize=address,undefined -Wall -Wextra -I $S -I $J test/test_console.c $S/console_parse.c $S/board_rules.c $S/port_cycle.c $J/cJSON.c -lm
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "board_rules.h"
#include "console_parse.h"
#include "port_cycle.h"

#define UNKNOWN "ERR unknown command (try: help)\r\n"
#define STATUS "{\"sys\":{\"fw\":\"1.10.1\",\"hostname\":\"rc32-test\"},\"usb\":{\"mode\":\"off\",\"link\":false,\"lan_default\":\"192.168.183.1\"},\"lans\":[]}"

// feeds the text in pieces of `step` bytes from exactly sized allocations
static con_result_t run(con_parser_t *p, con_kind_t kind, const char *sent, const char *text, size_t step, bool end) {
    con_begin(p, kind, sent);
    size_t n = strlen(text);
    for (size_t i = 0; i < n; i += step) {
        size_t k = n - i < step ? n - i : step;
        char *x = malloc(k); memcpy(x, text + i, k);
        con_feed(p, x, k); free(x);
    }
    return end ? con_end(p) : p->result;
}
static void expect(con_kind_t kind, const char *sent, const char *text, bool end, con_result_t want, const char *answer) {
    static const size_t steps[] = { 1, 2, 3, 7, 64, 100000 };
    for (int i = 0; i < 6; i++) {
        con_parser_t p;
        con_result_t r = run(&p, kind, sent, text, steps[i], end);
        if (r != want || (answer && (!p.answer || strcmp(p.answer, answer)))) {
            printf("step %zu: got %d \"%s\", want %d \"%s\" for: %.200s\n", steps[i], r, p.answer ? p.answer : "(none)", want, answer ? answer : "(none)", text);
            abort();
        }
        if (!answer) assert(!p.answer);
        con_free(&p);
    }
}

static void test_answers(void) {
    // JSON, with log lines around it, a leftover and the answer to that leftover
    expect(CON_JSON, "status", STATUS "\r\n", false, CON_DONE, STATUS);
    expect(CON_JSON, "status", "[12.1] halow: up {rssi -60}\r\n" STATUS "\r\n[12.2] x\r\n", false, CON_DONE, STATUS);
    expect(CON_JSON, "status", "3] tail of a log line " STATUS "\n", false, CON_DONE, STATUS);
    expect(CON_JSON, "status", UNKNOWN STATUS "\r\n", false, CON_DONE, STATUS);
    expect(CON_JSON, "status", STATUS, false, CON_WAIT, NULL);      // no line end yet
    expect(CON_JSON, "status", STATUS, true, CON_DONE, STATUS);
    // broken, cut or not an object
    expect(CON_JSON, "status", "{\"sys\":{\"fw\":\"1.1\r\n", true, CON_WAIT, NULL);
    expect(CON_JSON, "status", "ode\":\"x\",\"usb\":{\"mode\":\"lan\"}}\r\n", true, CON_WAIT, NULL);    // its start is lost
    expect(CON_JSON, "status", "{\"a\":1} {\"b\":2}\r\n", true, CON_WAIT, NULL);
    expect(CON_JSON, "status", "[1,2]\r\n}\r\n{}}\r\n", true, CON_WAIT, NULL);
    expect(CON_JSON, "status", "", true, CON_WAIT, NULL);
    expect(CON_JSON, "status", "OK\r\n", true, CON_WAIT, NULL);
    // old firmware: twice unknown, or once and nothing else
    expect(CON_JSON, "mgmt", UNKNOWN UNKNOWN, false, CON_UNKNOWN, NULL);
    expect(CON_JSON, "mgmt", UNKNOWN, false, CON_WAIT, NULL);
    expect(CON_JSON, "mgmt", UNKNOWN, true, CON_UNKNOWN, NULL);
    // "mgmt pair" answers with JSON or ERR
    expect(CON_JSON, "mgmt pair 00", "ERR the pairing key must be 64 hex digits\r\n", false, CON_REFUSED, "the pairing key must be 64 hex digits");
    // the command repeated by a terminal is no answer
    expect(CON_JSON, "config check {\"usb\":{}}", "> config check {\"usb\":{}}\r\nERR no\r\n", false, CON_REFUSED, "no");
    // OK and ERR
    expect(CON_OK, "config set {}", "\r\n[1] log\r\nOK saved, rebooting\r\nESP-ROM:esp32s3\r\n", false, CON_DONE, "saved, rebooting");
    expect(CON_OK, "x", "OK\r\n", false, CON_DONE, "");
    expect(CON_OK, "x", "OK saved, rebooting", true, CON_DONE, "saved, rebooting");     // it restarted at once
    expect(CON_OK, "x", "OKAY\r\nERROR: x\r\nnot OK\r\n", true, CON_WAIT, NULL);
    expect(CON_OK, "x", UNKNOWN "OK valid\r\n", false, CON_DONE, "valid");
    expect(CON_OK, "x", "ERR\r\n", false, CON_REFUSED, "no reason given");
    expect(CON_OK, "x", "ERR usb.mode: must be off, lan or wan\r\n", false, CON_REFUSED, "usb.mode: must be off, lan or wan");
    expect(CON_OK, "x", "ERR a\033[2Jb\r\n", false, CON_REFUSED, "a?[2Jb");
    expect(CON_TEXT, "log", "a\r\nb {}\r\nOK\r\n", false, CON_WAIT, NULL);
    expect(CON_TEXT, "log", "a\r\nb {}\r\nOK\r\n", true, CON_DONE, "a\nb {}\nOK\n");
    expect(CON_TEXT, "log", "", true, CON_DONE, "");
    // what an older command still prints isn't the answer to new settings
    expect(CON_OK, "config set {}", "OK {\"sent\":4}\r\nOK valid\r\nOK\r\n", true, CON_WAIT, NULL);
    expect(CON_OK, "config set {}", "OK {\"sent\":4}\r\nOK saved, applied\r\n", false, CON_DONE, "saved, applied");
    // whether a text was whole
    static const struct { const char *text; bool whole; } t[] = { { "[1] a\r\nOK {\"sent\":4}\r\n", true }, { "ERR no\r\n", true }, { UNKNOWN, true }, { "{\"a\":1}\r\n", true },
        { "", false }, { "[1] {x}\r\nOK", false }, { "> ping 1.1.1.1\r\n", false }, { "[1] halow OK\r\n{\r\n", false } };
    for (size_t i = 0; i < sizeof t / sizeof *t; i++) {
        con_parser_t p;
        con_begin(&p, CON_TEXT, "ping 1.1.1.1");
        assert(con_feed(&p, t[i].text, strlen(t[i].text)) == CON_WAIT && p.answered == t[i].whole);
        con_free(&p);
    }

    // too long and too deep
    con_parser_t p;
    con_begin(&p, CON_JSON, "status");
    char *big = malloc(CON_LINE_MAX);
    memset(big, 'x', CON_LINE_MAX); big[0] = '{';
    assert(con_feed(&p, big, CON_LINE_MAX) == CON_WAIT);
    assert(con_feed(&p, "x}\r\n", 4) == CON_WAIT && p.len == 0 && p.cap <= 4 * CON_LINE_MAX);
    assert(con_feed(&p, STATUS "\n", strlen(STATUS) + 1) == CON_DONE && !strcmp(p.answer, STATUS));
    con_free(&p);
    con_begin(&p, CON_JSON, "status");
    memcpy(big, "{\"a\":", 5); memset(big + 5, '[', 100); memset(big + 105, ']', 100); memcpy(big + 205, "}\n", 2);    // valid, but deep
    assert(con_feed(&p, big, 207) == CON_WAIT);
    memset(big + 5, '[', 20); memset(big + 25, ']', 20); memcpy(big + 45, "}\n", 2);
    assert(con_feed(&p, big, 47) == CON_DONE);
    con_free(&p);
    con_begin(&p, CON_TEXT, "log");
    memset(big, 'y', CON_LINE_MAX);
    assert(con_feed(&p, big, CON_LINE_MAX) == CON_DONE && strlen(p.answer) == CON_TEXT_MAX);
    con_free(&p);
    free(big);
    assert(con_json_depth_ok("{\"[[[[\":\"\\\"[[[\"}", 17, 1) && !con_json_depth_ok("[[[]]]", 6, 2) && con_json_depth_ok("\"\\", 2, 1));

    // random damage, zero bytes included
    const char *good = UNKNOWN "[1] log {x}\r\n" STATUS "\r\nOK done\r\n";
    size_t n = strlen(good);
    for (int it = 0; it < 200000; it++) {
        char *x = malloc(n); memcpy(x, good, n);
        for (int k = rand() % 6; k > 0; k--) x[rand() % n] = (char)rand();
        con_begin(&p, (con_kind_t)(rand() % 3), rand() % 2 ? "status" : "");
        for (size_t i = 0; i < n;) { size_t k = 1 + rand() % 80; if (k > n - i) k = n - i; con_feed(&p, x + i, k); i += k; }
        con_result_t r = con_end(&p);
        assert((r == CON_DONE || r == CON_REFUSED) == (p.answer != NULL));
        con_free(&p); free(x);
    }

    char *l = malloc(CON_SEND_MAX + 2);
    memset(l, 'a', CON_SEND_MAX + 1); l[CON_SEND_MAX + 1] = 0;
    assert(!con_line_ok(l)); l[CON_SEND_MAX] = 0; assert(con_line_ok(l));
    free(l);
    assert(!con_line_ok(NULL) && !con_line_ok("") && !con_line_ok("status\ndfu") && !con_line_ok("a\rb") && !con_line_ok("a\tb") && con_line_ok("ping \xC3\xA9 1"));
}

static bool status(const char *json, board_status_t *s) { cJSON *j = cJSON_Parse(json); bool ok = board_status_read(j, s); cJSON_Delete(j); return ok; }

static void test_status(void) {
    char s[13]; board_status_t b;
    assert(board_serial("0e:5e:a1:00:00:01", s) && !strcmp(s, "0E5EA1000001") && board_serial("0E5E-A100-0001", s));
    assert(!board_serial("0E5EA100000", s) && !s[0] && !board_serial("0E5EA10000012", s) && !s[0] && !board_serial("0E5EA100000G", s) && !board_serial(NULL, s) && !board_serial("", s));
    assert(status(STATUS, &b) && !strcmp(b.fw, "1.10.1") && !strcmp(b.hostname, "rc32-test") && !strcmp(b.mode, "off") && !b.paused && !b.usb_error[0]);
    assert(status("{\"sys\":{\"fw\":\"1\"},\"usb\":{\"mode\":\"wan\",\"paused\":\"flash\",\"error\":\"no\\nPHY\"}}", &b) && b.paused && !strcmp(b.usb_error, "no PHY"));
    assert(status("{\"sys\":{\"fw\":\"1\"},\"usb\":{\"mode\":\"bridge\"}}", &b) && !b.mode[0]);
    assert(status("{\"sys\":{\"fw\":\"123456789012345678\xC3\xA9\",\"hostname\":7},\"usb\":{\"mode\":[]}}", &b) && !strcmp(b.fw, "123456789012345678") && !b.hostname[0]);
    assert(!status("{\"sys\":{\"fw\":1},\"usb\":{}}", &b) && !status("{\"sys\":{\"fw\":\"1\"}}", &b) && !status("{\"sys\":[],\"usb\":{}}", &b) && !status("[]", &b) && !status("nonsense", &b));
}

static board_st_t st(const board_view_t *v, const char *part) {
    char e[120];
    board_st_t s = board_state(v, e, sizeof e);
    if (part ? !strstr(e, part) : e[0] != 0) { printf("state %d: \"%s\", wanted \"%s\"\n", s, e, part ? part : ""); abort(); }
    return s;
}

static void test_state(void) {
    // plugged in: a plain ESP32-S3 for a while, then its console answers
    board_view_t v = { .halow = true, .has_console = true, .attached_ms = 14000 };
    assert(st(&v, NULL) == BS_STARTING);
    v.attached_ms = 29999; assert(st(&v, NULL) == BS_STARTING);
    v.attached_ms = 30000; assert(st(&v, "doesn't answer") == BS_ERROR);
    v.known = true; strcpy(v.st.mode, "off"); assert(st(&v, NULL) == BS_CONSOLE);
    v.op_error = "The board refused: x"; assert(st(&v, "refused") == BS_CONSOLE); v.op_error = NULL;
    v.attached_ms = 5000; strcpy(v.st.mode, "lan"); assert(st(&v, NULL) == BS_STARTING);
    v.attached_ms = 40000; assert(st(&v, "doesn't run") == BS_ERROR);
    v.st.paused = true; assert(st(&v, "safe mode") == BS_ERROR); v.st.paused = false;
    v.busy = true; assert(st(&v, NULL) == BS_BUSY); v.busy = false;
    // on the network
    v = (board_view_t){ .halow = true, .has_net = true, .has_console = true, .attached_ms = 1000 };
    assert(st(&v, NULL) == BS_STARTING);
    v.attached_ms = 40000; assert(st(&v, NULL) == BS_OFF);          // its link was deleted
    v.known = true; strcpy(v.st.mode, "wan"); assert(st(&v, "make it the router") == BS_OFF); v.known = false;
    v.link = true; assert(st(&v, NULL) == BS_OFF);
    v.link_enabled = true; assert(st(&v, "doesn't start") == BS_ERROR);
    v.net_up = true; v.net_up_ms = 19000; assert(st(&v, NULL) == BS_STARTING);
    v.net_up_ms = 20000; assert(st(&v, "must be LAN") == BS_NO_LEASE);
    v.known = true; strcpy(v.st.mode, "wan"); assert(st(&v, "takes its internet") == BS_NO_LEASE);
    v.link_error = "unusable mask"; assert(st(&v, "unusable mask") == BS_NO_LEASE); v.link_error = NULL;
    v.halow = false; assert(st(&v, "DHCP") == BS_NO_LEASE); v.halow = true;
    v.lease = true; assert(st(&v, NULL) == BS_READY);
    v.api_error = "wrong RC32 password"; assert(st(&v, "wrong RC32 password") == BS_READY);
    v.link_error = "overlaps"; assert(st(&v, "overlaps") == BS_READY);

    bool away = false;
    assert(!board_op_over(true, &away, 5000, 60000) && !board_op_over(false, &away, 6000, 60000) && board_op_over(true, &away, 14000, 60000));
    away = false; assert(board_op_over(true, &away, 20000, 60000) && !board_op_over(false, &away, 59000, 60000) && board_op_over(false, &away, 60000, 60000));
    assert(!board_silent_restart(59999, 1u << 30, 0) && board_silent_restart(60000, 0, 0) && !board_silent_restart(120000, 59999, 1) && board_silent_restart(120000, 60000, 1));
    assert(!board_silent_restart(1u << 30, 959999, 5) && board_silent_restart(1u << 30, 960000, 5) && board_silent_restart(1u << 30, 960000, 1000000));
}

static void test_links(void) {
    board_link_t l;
    cJSON *d = cJSON_Parse("{\"groups\":[{\"id\":\"u1\"}],\"usbLinks\":[{\"id\":\"a\",\"serial\":\"0e:5e:a1:00:00:01\",\"internetSource\":true},5,{\"serial\":\"0E5EA1000009\"}]}");
    assert(board_link_find(d, "0E5EA1000001", &l) && !strcmp(l.id, "a") && !strcmp(l.name, "a") && l.enabled && l.internet && l.router);
    assert(!board_link_find(d, "0E5EA1000002", &l) && !board_link_find(d, "0E5EA1000009", &l) && !board_link_find(NULL, "0E5EA1000001", &l));
    assert(!board_link_add(d, "0E5EA1000002", true) && board_link_find(d, "0E5EA1000002", &l));
    assert(!strcmp(l.id, "u2") && !strcmp(l.name, "RC32 0002") && l.enabled && !l.internet && l.router);
    assert(!board_link_add(d, "0E5EA1000002", true) && cJSON_GetArraySize(cJSON_GetObjectItem(d, "usbLinks")) == 4);
    assert(!strcmp(board_link_add(d, "0E5EA1000003", true), "At most 4 USB links"));
    cJSON_Delete(d);
    d = cJSON_Parse("{\"usbLinks\":null}");
    assert(!board_link_add(d, "0E5EA1000003", false) && board_link_find(d, "0E5EA1000003", &l) && l.internet && !strcmp(l.name, "USB 0003") && !strcmp(l.id, "u1"));
    char *t = cJSON_PrintUnformatted(d);
    assert(!strcmp(t, "{\"usbLinks\":[{\"id\":\"u1\",\"name\":\"USB 0003\",\"serial\":\"0E5EA1000003\",\"mode\":\"RC32_ROUTER\",\"enabled\":true,\"internetSource\":true,\"canReach\":[],\"remoteSubnets\":[]}]}"));
    free(t); cJSON_Delete(d);

    char text[LOGIN_TEXT_MAX], u[65], p[129], big[131];
    memset(big, 'p', 130); big[130] = 0;
    board_login_join(text, "", "a\\b c"); assert(board_login_split(text, u, p) && !strcmp(u, "admin") && !strcmp(p, "a\\b c"));
    big[128] = 0; assert(!board_login_problem("admin", big)); board_login_join(text, big + 64, big); assert(board_login_split(text, u, p) && !strcmp(p, big));
    big[128] = 'p'; assert(board_login_problem("admin", big) && board_login_problem(big, "x") && board_login_problem("a:b", "x") && board_login_problem("a", "x\ny"));
    assert(!board_login_split("admin", u, p) && !board_login_split("\nx", u, p) && !board_login_split("", u, p));

    char e[60];
    board_http_error(401, "{\"error\":\"x\"}", e, sizeof e); assert(!strncmp(e, "wrong RC32 password: ", 21));
    { char all[120]; board_http_error(401, NULL, all, sizeof all); assert(strlen(all) < sizeof all - 1 && strstr(all, "set a new one over USB")); }
    board_http_error(429, "{\"error\":\"too many failed logins from this address, try again in 30 s and longer\"}", e, sizeof e); assert(strlen(e) == 59);
    board_http_error(500, "<html>", e, sizeof e); assert(strstr(e, "HTTP 500"));
    board_http_error(400, "missing X", e, sizeof e); assert(!strcmp(e, "missing X"));
    board_http_error(403, NULL, e, sizeof e); assert(strstr(e, "access denied"));
    board_http_error(0, NULL, e, sizeof e); assert(!strcmp(e, "Can't reach the board"));
    assert(board_mask_ok(0xFFFFFF00) && board_mask_ok(0xFFFF0000) && board_mask_ok(0xFFFFFFFC) && !board_mask_ok(0xFFFFFFFE) && !board_mask_ok(0xFFFE0000) && !board_mask_ok(0xFFFF00FF) && !board_mask_ok(0));
}

// ---------------------------------------------------------------- the board as our client

#define CLIENT "{\"id\":\"u1\",\"serial\":\"0E5EA1000001\",\"mode\":\"PHONE_ROUTER\",\"internetSource\":true,\"gateway\":\"10.48.1.1\",\"peerIp\":\"10.48.1.2\""
static bool link_of(const char *link, const char *groups, board_link_t *l) {
    char t[900];
    snprintf(t, sizeof t, "{\"groups\":%s,\"usbLinks\":[%s]}", groups, link);
    cJSON *d = cJSON_Parse(t);
    assert(d);
    bool ok = board_link_find(d, "0E5EA1000001", l);
    cJSON_Delete(d);
    return ok;
}

static void test_client(void) {
    board_link_t l, m;
    const char *no = "[{\"id\":\"g0\",\"enabled\":false,\"canReach\":[\"u1\"]},{\"id\":\"g1\"}]", *yes = "[{\"id\":\"g1\",\"canReach\":[\"x\",7,\"u1\"]}]";
    assert(link_of(CLIENT "}", no, &l) && !l.router && !l.internet && l.share && !l.to_hotspot && !l.from_hotspot && !l.n_behind);
    assert(l.ip == 0x0A300101 && l.peer == 0x0A300102 && l.mask == 0xFFFFFF00 && l.dns1 == 0x01010101 && l.dns2 == 0x08080808);
    assert(link_of(CLIENT ",\"canReach\":[\"g1\"],\"internet\":false,\"dns1\":\"\",\"prefix\":29,\"remoteSubnets\":[\"192.168.9.0/24\",\"x\",5,\"1.2.3.4\",\"172.16.0.0/16\",\"10.0.0.0/99\"]}", yes, &m));
    assert(m.to_hotspot && m.from_hotspot && !m.share && !m.dns1 && m.mask == 0xFFFFFFF8 && m.n_behind == 2 && m.behind[1].ip == 0xAC100000 && m.behind[1].mask == 0xFFFF0000);
    assert(!board_link_same(&l, &m) && board_link_same(&l, &l));
    assert(link_of(CLIENT ",\"internet\":false,\"name\":\"X\"}", yes, &m) && board_link_same(&l, &m));         // nothing for the board itself
    assert(link_of(CLIENT ",\"prefix\":99}", no, &m) && !m.ip);
    assert(link_of("{\"id\":\"u1\",\"serial\":\"0E5EA1000001\",\"mode\":\"PHONE_ROUTER\",\"gateway\":\"10.48.1.1\",\"peerIp\":\"10.48.2.2\"}", no, &m) && !m.ip);
    assert(link_of("{\"id\":\"u1\",\"serial\":\"0E5EA1000001\",\"mode\":\"PHONE_ROUTER\"}", no, &m) && !m.ip && !m.router);
    assert(link_of("{\"id\":\"u1\",\"serial\":\"0E5EA1000001\",\"gateway\":\"10.48.1.1\",\"internetSource\":true}", yes, &m) && m.router && m.internet && !m.ip && !m.from_hotspot);

    cJSON *d = cJSON_Parse("{\"usbLinks\":[" CLIENT "},{\"id\":\"b\",\"serial\":\"0E5EA1000002\",\"mode\":\"PHONE_ROUTER\"},3]}");
    assert(!board_link_to_router(d, "0E5EA1000001", false) && board_link_find(d, "0E5EA1000001", &m) && m.router && m.internet && board_link_find(d, "0E5EA1000002", &m) && !m.router);
    assert(!board_link_to_router(d, "0E5EA1000009", true) && !board_link_to_router(NULL, "0E5EA1000009", true));
    // it was the internet source before: again, but not beside another one
    assert(!board_link_to_router(d, "0E5EA1000002", true) && board_link_find(d, "0E5EA1000002", &m) && m.router && !m.internet);
    cJSON_Delete(d);
    d = cJSON_Parse("{\"usbLinks\":[{\"id\":\"a\",\"serial\":\"0E5EA1000001\",\"mode\":\"PHONE_ROUTER\",\"internetSource\":false},{\"id\":\"b\",\"serial\":\"0E5EA1000002\",\"mode\":\"PHONE_ROUTER\",\"internetSource\":true}]}");
    assert(!board_link_to_router(d, "0E5EA1000001", true) && board_link_find(d, "0E5EA1000001", &m) && m.router && m.internet);
    assert(cJSON_GetArraySize(cJSON_GetArrayItem(cJSON_GetObjectItem(d, "usbLinks"), 0)) == 4);
    cJSON_Delete(d);

    // the board's settings, and the line that changes them: the very text segap-lite sends
    board_config_t c;
    cJSON *j = cJSON_Parse("{\"sys\":{\"admin_user\":\"boss\",\"admin_pass\":\"\"},\"usb\":{\"mode\":\"lan\"},\"wan\":{\"ifs\":{\"usb\":{\"dhcp\":true,\"ip\":\"0.0.0.0\"}}}}");
    assert(board_config_read(j, &c) && !strcmp(c.user, "boss") && !strcmp(c.mode, "lan") && c.dhcp && !c.has_wan_admin && !board_wan_done(&c, &l));
    char *line = board_wan_line(&c, &l);
    assert(!strcmp(line, "config set {\"usb\":{\"mode\":\"wan\",\"wan_admin\":true},\"wan\":{\"ifs\":{\"usb\":{\"dhcp\":false,\"dns1\":\"1.1.1.1\",\"dns2\":\"8.8.8.8\",\"gw\":\"10.48.1.1\",\"ip\":\"10.48.1.2\",\"mask\":\"255.255.255.0\"}}}}"));
    cJSON *k = cJSON_Parse(line + 11);
    assert(k && con_line_ok(line));
    cJSON_AddObjectToObject(k, "sys");
    assert(board_config_read(k, &c) && c.has_wan_admin && board_wan_done(&c, &l));
    free(line);
    line = board_wan_line(&c, &l);
    assert(!strstr(line, "wan_admin"));
    free(line);
    m = l; m.dns2 = 0; assert(!board_wan_done(&c, &m));
    m = l; m.peer++; assert(!board_wan_done(&c, &m));
    cJSON_Delete(k); cJSON_Delete(j);
    assert(!board_config_read(NULL, &c)); j = cJSON_Parse("{\"sys\":{},\"usb\":7}"); assert(!board_config_read(j, &c)); cJSON_Delete(j);
    board_status_t s;
    assert(status("{\"sys\":{\"fw\":\"1\",\"caps\":{\"usb_modes\":[\"off\",1,\"wan\"]}},\"usb\":{}}", &s) && s.can_wan && status("{\"sys\":{\"fw\":\"1\",\"caps\":{\"usb_modes\":[\"off\",\"lan\"]}},\"usb\":{}}", &s) && !s.can_wan && status(STATUS, &s) && !s.can_wan);

    // its packets
    uint8_t f[60] = { 0 };
    f[12] = 8; f[26] = 10; f[27] = 48; f[28] = 1; f[29] = 2;
    assert(board_frame_from(f, 60, 0x0A300102) && !board_frame_from(f, 33, 0x0A300102) && !board_frame_from(f, 60, 0x0A300103));
    f[13] = 6; assert(!board_frame_from(f, 60, 0x0A300102));
    memcpy(f + 28, "\x0a\x30\x01\x02", 4); assert(board_frame_from(f, 42, 0x0A300102));
    f[12] = 0x86; assert(!board_frame_from(f, 60, 0x0A300102) && !board_frame_from(f, 0, 0));

    // what the user reads
    board_view_t v = { .halow = true, .has_net = true, .has_console = true, .link = true, .link_enabled = true, .client = true, .attached_ms = 40000, .peer_ms = BOARD_NEVER };
    assert(st(&v, "doesn't start") == BS_ERROR);
    v.link_error = "The addresses are also those of the Wi-Fi uplink"; assert(st(&v, "also those") == BS_ERROR); v.link_error = NULL;
    v.net_up = v.lease = true; v.net_up_ms = 5000; assert(st(&v, NULL) == BS_STARTING);
    v.net_up_ms = 30000; assert(st(&v, "doesn't answer") == BS_NO_LEASE);
    v.known = true; strcpy(v.st.mode, "lan"); assert(st(&v, "must be WAN") == BS_NO_LEASE);
    v.op_error = "The board refused: x"; assert(st(&v, "refused") == BS_NO_LEASE);
    v.st.paused = true; assert(st(&v, "safe mode") == BS_ERROR); v.st.paused = false;
    v.peer_ms = 19999; assert(st(&v, "refused") == BS_READY); v.op_error = NULL; assert(st(&v, NULL) == BS_READY);
    v.halow = false; assert(st(&v, "adapter") == BS_ERROR);
}

// The way to the other direction and back
static void test_turn(void) {
    uint32_t t = 0xFFFFF000u;
    board_turn_t n = { 0 };
    turn_input_t in = { .talks = false, .peer_ms = BOARD_NEVER };
    assert(board_turn_step(&n, &in, t) == TURN_NOTHING);
    in.talks = true; assert(board_turn_step(&n, &in, t) == TURN_SEND);
    in.busy = true; assert(board_turn_step(&n, &in, t) == TURN_NOTHING); in.busy = false;
    // it works: sent, the restart, there as our client; then nothing more
    board_turn_result(&n, TURN_SENT, true, t);
    in.net_up = true; in.net_up_ms = in.attached_ms = 40000; assert(board_turn_step(&n, &in, t += 40000) == TURN_NOTHING && n.sent);
    in.peer_ms = 100; assert(board_turn_step(&n, &in, t) == TURN_NOTHING && n.done && !n.sent);
    in.peer_ms = BOARD_NEVER; assert(board_turn_step(&n, &in, t += 1000000) == TURN_NOTHING);
    // it comes back, but never as our client: the router again, also when the first try of that fails
    n = (board_turn_t){ 0 }; board_turn_result(&n, TURN_SENT, true, t);
    in.net_up_ms = 44999; assert(board_turn_step(&n, &in, t += 60000) == TURN_NOTHING);
    in.net_up_ms = 45000; assert(board_turn_step(&n, &in, t) == TURN_BACK && n.back && !n.back_sent);
    board_turn_wait(&n, t); assert(board_turn_step(&n, &in, t += 29999) == TURN_NOTHING && board_turn_step(&n, &in, t += 1) == TURN_BACK);
    n.back_sent = true; board_turn_wait(&n, t); assert(board_turn_step(&n, &in, t += 4999) == TURN_NOTHING); in.talks = false; assert(board_turn_step(&n, &in, t += 1) == TURN_BACK); in.talks = true;
    // not back on the network at all; unplugged meanwhile, it gets its time after it was plugged in
    n = (board_turn_t){ 0 }; board_turn_result(&n, TURN_SENT, true, t); in.net_up = false; in.attached_ms = 5000;
    assert(board_turn_step(&n, &in, t += 149999) == TURN_NOTHING && board_turn_step(&n, &in, t += 500000) == TURN_NOTHING);
    in.attached_ms = 45000; assert(board_turn_step(&n, &in, t) == TURN_BACK);
    // new addresses for one that was our client already: it stays one
    n = (board_turn_t){ 0 }; board_turn_result(&n, TURN_SENT, false, t); assert(board_turn_step(&n, &in, t += 200000) == TURN_NOTHING && n.done && !n.back);
    // refused: only the config goes back, at once; a board that is in "wan" already is left alone
    n = (board_turn_t){ 0 }; board_turn_result(&n, TURN_REFUSED, true, t); assert(n.back_sent && board_turn_step(&n, &in, t) == TURN_BACK);
    n = (board_turn_t){ 0 }; board_turn_result(&n, TURN_REFUSED, false, t); assert(board_turn_step(&n, &in, t += 9999999) == TURN_NOTHING);
    // no answer: twice, 30 s apart
    n = (board_turn_t){ 0 }; board_turn_result(&n, TURN_FAILED, true, t); assert(board_turn_step(&n, &in, t += 29999) == TURN_NOTHING && board_turn_step(&n, &in, t += 1) == TURN_SEND);
    board_turn_result(&n, TURN_FAILED, true, t); assert(board_turn_step(&n, &in, t) == TURN_BACK && n.back_sent);
    // flashing mode: asked again every 30 s, never given up, never changed
    n = (board_turn_t){ 0 };
    for (int i = 0; i < 9; i++) { board_turn_result(&n, TURN_PAUSED, true, t); assert(board_turn_step(&n, &in, t += 1000) == TURN_NOTHING && board_turn_step(&n, &in, t += 29000) == TURN_SEND); }
    n = (board_turn_t){ 0 }; board_turn_result(&n, TURN_SAME, false, t); assert(n.done && board_turn_step(&n, &in, t += 99999) == TURN_NOTHING);
}

// The board as it counts wrong logins (webui.cpp): 5 in a row lock out, 15 quiet minutes forgive
static void test_logins(void) {
    for (uint32_t gap = 1000; gap < 2000000; gap = gap * 3 / 2) {   // however often somebody sets wrong logins
        board_tries_t t = { 0 };
        uint32_t now = 0xFFF00000u, last = 0;
        int fails = 0, tries = 0;
        for (int i = 0; i < 300; i++) {
            now += gap;
            if (!board_may_try(&t, now)) continue;
            if (last && now - last > 900000) fails = 0;
            last = now | 1; tries++;
            assert(++fails < 5);
            board_tried(&t, 401, now);
        }
        assert(tries >= 4);
        board_tried(&t, 429, now); board_tried(&t, 0, now); assert(t.fails);
        board_tried(&t, 200, now); assert(!t.fails && board_may_try(&t, now));
    }
    char p[70];
    memset(p, 'x', sizeof p); p[64] = 0;
    assert(board_pass_problem(p) && board_pass_problem("1234567") && board_pass_problem("") && board_pass_problem("12345678\n") && board_pass_problem("p\xC3\xA4ssword1") && !board_pass_problem("12345678"));
    memset(p, '"', 63); p[63] = 0; assert(!board_pass_problem(p));
    const char *all[] = { p, "a\\b\"c {}/<>&'", "\\\\\\\\\\\\\\\\", "12345678" };
    for (int i = 0; i < 4; i++) {
        char *line = board_pass_line(all[i]);
        assert(con_line_ok(line) && !strncmp(line, "config set {", 12));
        cJSON *j = cJSON_Parse(line + 11);
        assert(!strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(cJSON_GetObjectItem(j, "sys"), "admin_pass")), all[i]));
        cJSON_Delete(j); free(line);
    }
}

// a small model of the library: how it answers the port's switches
static void test_port(void) {
    port_cycle_t p = { 0 };
    port_input_t none = { 0 }, bad = { .devices = 1 }, ok = { .devices = 1, .ready = 1, .opened = 1, .good = 1 };
    uint32_t t = 0xFFFFF000u;           // the clock wraps around in the middle
    assert(port_cycle_step(&p, &none, t) == PORT_NONE);
    none.wanted = true; assert(port_cycle_step(&p, &none, t += 10) == PORT_NONE && p.state == PORT_ON); none.wanted = false;     // nothing there: never off
    // a device that never answers: off after 3 s, on after "all free" and a pause that grows
    uint32_t want = PORT_PAUSE_MS;
    for (int i = 0; i < 12; i++) {
        uint32_t t0 = t;
        port_act_t a;
        while ((a = port_cycle_step(&p, &bad, t)) == PORT_NONE) t += 100;
        assert(a == PORT_SWITCH_OFF && t - t0 >= PORT_ANSWER_MS && t - t0 <= PORT_ANSWER_MS + 100 && p.silent);
        for (int k = 0; k < 20; k++) assert(port_cycle_step(&p, &bad, t += 100) == PORT_NONE);    // not freed yet: stays off
        port_input_t freed = { .all_free = true };
        assert(port_cycle_step(&p, &freed, t += 100) == PORT_NONE && p.state == PORT_PAUSE);
        t0 = t;
        while (port_cycle_step(&p, &none, t) != PORT_SWITCH_ON) t += 100;
        assert(t - t0 >= want && t - t0 <= want + 100);
        if (want < PORT_PAUSE_MAX) want *= 2;
    }
    // it works for a minute: the next pause is short; the text goes at once
    port_cycle_step(&p, &ok, t += 100); assert(!p.silent && p.tries == 12);
    port_cycle_step(&p, &ok, t += PORT_HEALTHY_MS); assert(p.tries == 0);
    // a device that hangs: the cycle waits until our driver closed it, even when "all free" came before
    ok.good = 0; ok.wanted = true;
    assert(port_cycle_step(&p, &ok, t += 100) == PORT_SWITCH_OFF);
    ok.all_free = true; assert(port_cycle_step(&p, &ok, t += 100) == PORT_NONE && p.state == PORT_FREEING);
    ok.all_free = false; port_cycle_step(&p, &ok, t += PORT_STUCK_MS); assert(p.stuck && p.state == PORT_FREEING);
    port_cycle_step(&p, &none, t += 100); assert(p.state == PORT_PAUSE && !p.stuck);
    assert(port_cycle_step(&p, &none, t += PORT_PAUSE_MS) == PORT_SWITCH_ON);
    port_cycle_failed(&p, t);
    assert(port_cycle_step(&p, &none, t += PORT_ANSWER_MS) == PORT_NONE && p.state == PORT_PAUSE);
    assert(port_cycle_step(&p, &none, t += PORT_PAUSE_MS) == PORT_NONE && port_cycle_step(&p, &none, t += PORT_PAUSE_MS) == PORT_SWITCH_ON);
    // behind a hub: a silent device doesn't cut off the one that works, but is reported
    port_input_t hub = { .devices = 3, .ready = 2, .opened = 1, .good = 1 };
    for (int i = 0; i < 100; i++) assert(port_cycle_step(&p, &hub, t += 100) == PORT_NONE);
    // a normal start: 0.6 s without an answer is no fault
    p = (port_cycle_t){ 0 };
    for (int i = 0; i < 6; i++) assert(port_cycle_step(&p, &bad, t += 100) == PORT_NONE);
    ok = (port_input_t){ .devices = 1, .ready = 1, .opened = 1, .good = 1 };
    for (int i = 0; i < 100; i++) assert(port_cycle_step(&p, &ok, t += 1000) == PORT_NONE);
    assert(p.tries == 0 && !p.silent);
}

int main(void) {
    srand(1);
    test_answers();
    test_status();
    test_state();
    test_links();
    test_client();
    test_turn();
    test_logins();
    test_port();
    puts("console: all tests passed");
}
