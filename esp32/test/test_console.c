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
    board_http_error(401, "{\"error\":\"x\"}", e, sizeof e); assert(!strcmp(e, "wrong RC32 password"));
    board_http_error(429, "{\"error\":\"too many failed logins from this address, try again in 30 s and longer\"}", e, sizeof e); assert(strlen(e) == 59);
    board_http_error(500, "<html>", e, sizeof e); assert(strstr(e, "HTTP 500"));
    board_http_error(400, "missing X", e, sizeof e); assert(!strcmp(e, "missing X"));
    board_http_error(403, NULL, e, sizeof e); assert(strstr(e, "access denied"));
    board_http_error(0, NULL, e, sizeof e); assert(!strcmp(e, "Can't reach the board"));
    assert(board_mask_ok(0xFFFFFF00) && board_mask_ok(0xFFFF0000) && board_mask_ok(0xFFFFFFFC) && !board_mask_ok(0xFFFFFFFE) && !board_mask_ok(0xFFFE0000) && !board_mask_ok(0xFFFF00FF) && !board_mask_ok(0));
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
    test_port();
    puts("console: all tests passed");
}
