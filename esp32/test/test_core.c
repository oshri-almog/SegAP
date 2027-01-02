// S=components/segap/src
// gcc -g -std=gnu11 -fsanitize=address,undefined -Wall -Wextra -I $S test/test_core.c $S/text.c $S/log_ring.c $S/line.c $S/fw_image.c
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "console_rules.h"
#include "fw_image.h"
#include "line.h"
#include "log_ring.h"
#include "text.h"

static void scrub(const char *in, const char *want) {
    char *t = strdup(in);       // exact size: the address sanitizer sees a write behind it
    sg_scrub(t);
    if (strcmp(t, want)) { printf("scrub \"%s\"\n  wanted \"%s\"\n  got    \"%s\"\n", in, want, t); abort(); }
    free(t);
}
static void test_text(void) {
    scrub("key tskey-auth-kAbC123-XYZ, next", "key tskey-***, next");
    scrub("tskey-", "tskey-"); scrub("tskey-a", "tskey-*"); scrub("", ""); scrub("x tske", "x tske");
    scrub("Authorization: Bearer ab.c-d_e~f+g/h==\r\n", "Authorization: Bearer ***\r\n");
    scrub("BEARER   token1 tskey-client-1 Bearer t2", "BEARER   *** tskey-*** Bearer **");
    scrub("bearer ", "bearer "); scrub("bearer", "bearer"); scrub("\"bearer a\",\"tskey-x-1\"", "\"bearer *\",\"tskey-***\"");
    scrub("segap://mgmt/enroll?u=https%3A%2F%2Fs.example&c=K7Q2-M9XD-4H&p=1 c=5", "segap://mgmt/enroll?u=https%3A%2F%2Fs.example&c=***&p=1 c=5");
    scrub("enroll?c=ABCD", "enroll?c=***"); scrub("c=ABCD", "c=ABCD");
    assert(sg_utf8_ok("") && sg_utf8_ok("a\xC3\xA9\xE2\x82\xAC\xF0\x9F\x98\x80") && sg_runes("a\xC3\xA9\xE2\x82\xAC\xF0\x9F\x98\x80") == 4);
    const char *bad[] = { "\x80", "\xC3", "\xC0\x80", "\xE2\x82", "\xED\xA0\x80", "\xF5\x80\x80\x80", "\xF0\x80\x80\x80", "\xF4\x90\x80\x80", "\xFF" };
    for (int i = 0; i < 9; i++) {
        char *t = strdup(bad[i]);
        assert(!sg_utf8_ok(t));
        sg_runes(t);
        sg_utf8_trim(t);
        assert(sg_utf8_ok(t));
        free(t);
    }
    char t[] = "\x1b[0;33mW (1)\ttag\x1b[0m\r\n";
    sg_one_line(t); assert(!strcmp(t, "W (1) tag"));
    char u[] = "a\x1b[33"; sg_one_line(u); assert(!strcmp(u, "a"));
    assert(sg_version_ok("0.1.0-1") && sg_version_ok("123.45.6-789"));
    const char *no[] = { "", "1", "1.2.3", "1.2.3-", "1.2.3-4 ", "1.2.3-4567", "v1.2.3-4", "1..3-4", "1.2-3.4", "f117b1c-dirty" };
    for (int i = 0; i < 10; i++) assert(!sg_version_ok(no[i]));
    assert(!sg_version_ok(NULL));

    // where the releases are: all three or none, and only what fits into an address and a file's name
#define C10 "abcdefghij"
    assert(sg_release_ok(NULL, NULL, NULL) && sg_release_ok("oshri-almog/SegAP", "esp32-v", "segap") && sg_release_ok("a/b_4.ch", "v", "A"));
    assert(sg_release_ok(C10 C10 C10 C10 "/abcdef", C10 "abcde", C10 C10 "abc"));       // as long as it may be
    assert(!sg_release_ok(C10 C10 C10 C10 "/abcdefg", "v", "a") && !sg_release_ok("a/b", C10 "abcdef", "a") && !sg_release_ok("a/b", "v", C10 C10 "abcd"));
    assert(!sg_release_ok("a/b", NULL, NULL) && !sg_release_ok(NULL, "v", "a") && !sg_release_ok("a/b", "v", NULL) && !sg_release_ok("a/b", "", "a") && !sg_release_ok("", "", ""));
    static const char *const no_repo[] = { "ab", "/ab", "ab/", "a/b/c", "a//b", "https://x", "a/b c", "a/b?c", "a/b%20", "a/b#", "a/\xc3\xa4", "a\n/b" };
    for (size_t i = 0; i < sizeof no_repo / sizeof *no_repo; i++) assert(!sg_release_ok(no_repo[i], "v", "a"));
    assert(!sg_release_ok("a/b", "x/v", "a") && !sg_release_ok("a/b", "v", "a/b") && !sg_release_ok("a/b", "v ", "a") && !sg_release_ok("a/b", "v", "a%s"));
    // noise: always ends, never leaves the buffer, never keeps a key
    for (int it = 0; it < 200000; it++) {
        const char *bits[] = { "tskey-", "Bearer ", "enroll?", "&c=", " ", "abc", "-", "\xE2\x82\xAC", "\"", "\n", "\x1b[", "*" };
        char b[200] = "";
        for (int k = rand() % 9; k > 0; k--) strcat(b, bits[rand() % 12]);
        char *x = strdup(b);
        sg_scrub(x); sg_one_line(x); sg_utf8_trim(x); sg_scrub(x);
        assert(strlen(x) <= strlen(b));
        for (const char *p = x; (p = strstr(p, "tskey-")); p += 6) assert(!strstr(p, "tskey-abc"));
        char *w[4];
        sg_split(x, w, 4);
        free(x);
    }
}

static void split(const char *in, int want, const char *a, const char *b, const char *c) {
    char *t = strdup(in), *w[3];
    int n = sg_split(t, w, 3);
    assert(n == want);
    const char *e[] = { a, b, c };
    for (int i = 0; i < n; i++) assert(!strcmp(w[i], e[i]));
    free(t);
}
static void test_split(void) {
    split("", 0, 0, 0, 0); split("  \t ", 0, 0, 0, 0); split("status", 1, "status", 0, 0);
    split(" wifi  \"Caf\xC3\xA9 B\"  \"a \\\"q\\\" \\\\ \\n\" ", 3, "wifi", "Caf\xC3\xA9 B", "a \"q\" \\ \\n");
    split("wifi Home \"\"", 3, "wifi", "Home", ""); split("a\"b c\"d", 1, "ab cd", 0, 0);
    split("wifi \"Home", -1, 0, 0, 0); split("\"a\\\"", -1, 0, 0, 0); split("a b c d", -2, 0, 0, 0); split("a b c ", 3, "a", "b", "c");
    split("back\\slash", 1, "back\\slash", 0, 0);
}

static log_ring_t make(size_t n) { return (log_ring_t){ .buf = malloc(n), .size = n }; }
static void test_ring(void) {
    log_ring_t r = make(3000);
    char *t = sg_log_text(&r, "app", 10, 0, malloc);
    assert(!strcmp(t, "")); free(t);
    assert(!sg_log_text(&r, "other", 10, 0, malloc));
    sg_log_put(&r, 'W', "net", 3661000, "first");
    sg_log_put(&r, 'I', "usb", 3662000, "second");
    sg_log_put(&r, 'E', "radio", 3663500, "");
    sg_log_put(&r, 'I', "a-very-long-library-tag", 3664000, "x");
    t = sg_log_text(&r, "app", 100, 0, malloc);
    assert(!strcmp(t, "up 1:01:01 W net: first\nup 1:01:02 I usb: second\nup 1:01:03 E radio: \nup 1:01:04 I a-very-long-libr: x\n")); free(t);
    t = sg_log_text(&r, "radio", 1, 1798567200000LL - 3663500, malloc);
    assert(!strcmp(t, "2026-12-29 18:00:00 E radio: \n")); free(t);
    t = sg_log_text(&r, "usb", 5, 0, malloc);
    assert(!strcmp(t, "up 1:01:02 I usb: second\n")); free(t);
    t = sg_log_text(&r, "app", 2, 0, malloc);
    assert(!strncmp(t, "up 1:01:03 E", 12)); free(t);
    // many lines, all lengths: the newest are there, whole, in order
    char text[600];
    r.used = 0;
    for (int i = 0; i < 20000; i++) {
        int n = rand() % 500, k = sprintf(text, "%d ", i);
        while (k < n) k += sprintf(text + k, "\xE2\x82\xAC");
        sg_log_put(&r, 'I', i % 3 ? "net" : "usb", i, text);
        assert(r.used <= r.size && r.tail < r.size);
        if (i % 50) continue;
        t = sg_log_text(&r, "app", 2000, 0, malloc);
        assert(sg_utf8_ok(t));
        int lines = 0, first = -1;
        for (char *p = t; *p; p = strchr(p, '\n') + 1, lines++) { int v = atoi(strstr(p, ": ") + 2); if (first < 0) first = v; assert(v == first + lines); }
        assert(first + lines - 1 == i);
        free(t);
    }
    free(r.buf);
    r = make(50);                                       // a line larger than the ring is left out
    sg_log_put(&r, 'I', "net", 1, "12345678901234567890123456789012345678901234567890");
    assert(!r.used); free(r.buf);
}

static line_event_t type(line_t *l, const char *s, char *screen) {
    line_event_t e = LINE_MORE;
    for (; *s; s++) {
        char *echo = malloc(8);
        e = sg_line_feed(l, *s, echo);
        if (screen) strcat(screen, echo);
        free(echo);
        if (e == LINE_DONE && s[1]) sg_line_reset(l);
    }
    return e;
}
static void test_line(void) {
    line_t l = { 0 };
    char screen[4000] = "";
    assert(type(&l, "stax\x7Ftus\r", screen) == LINE_DONE && !strcmp(l.text, "status") && !strcmp(screen, "stax\b \btus\n"));
    sg_line_reset(&l);
    assert(sg_line_feed(&l, '\n', screen) == LINE_MORE);               // the second half of CR LF
    assert(sg_line_feed(&l, '\n', screen) == LINE_DONE && !*l.text);   // an empty line of its own
    sg_line_reset(&l);
    assert(type(&l, "Caf\xC3\xA9\xE2\x82\xAC\b\bx\n", NULL) == LINE_DONE && !strcmp(l.text, "Cafx"));
    sg_line_reset(&l);
    assert(type(&l, "a\x1b[A\x1b[1;5C\x1bOPb\x1bzc\b\b\b\b\bq\tr\x01\n", NULL) == LINE_DONE && !strcmp(l.text, "q r"));
    sg_line_reset(&l);
    assert(type(&l, "secret\x03", NULL) == LINE_CANCELLED && !l.len && !*l.text);
    char e[8];
    for (int i = 0; i < 2000; i++) sg_line_feed(&l, 'a', e);
    assert(l.len == sizeof l.text - 1 && !strcmp(e, "\a") && sg_line_feed(&l, '\r', e) == LINE_DONE && strlen(l.text) == l.len);
    sg_line_reset(&l);
    for (int i = 0; i < 1000000; i++) { line_event_t ev = sg_line_feed(&l, rand(), e); assert(l.len < sizeof l.text && !l.text[l.len]); if (ev == LINE_DONE) sg_line_reset(&l); }
}

static button_event_t hold(button_t *b, bool down, int64_t from, int64_t to) {
    button_event_t e = BUTTON_UP;
    for (int64_t t = from; t < to; t += 50) { e = sg_button_step(b, down, t); if (e == BUTTON_RESET) return e; }
    return e;
}
static void test_button(void) {
    button_t b = { 0 };
    assert(hold(&b, true, 0, 60000) == BUTTON_UP);                  // low since the start: never
    assert(hold(&b, false, 60000, 61000) == BUTTON_UP);
    assert(hold(&b, true, 61000, 70000) == BUTTON_DOWN && hold(&b, false, 70000, 71000) == BUTTON_UP);     // 9 s
    assert(hold(&b, true, 71000, 76000) == BUTTON_DOWN && sg_button_step(&b, false, 76000) == BUTTON_DOWN);    // a bounce
    assert(hold(&b, true, 76050, 81100) == BUTTON_READY && hold(&b, true, 81100, 90000) == BUTTON_READY);
    assert(hold(&b, false, 90000, 90500) == BUTTON_RESET && hold(&b, false, 90500, 91000) == BUTTON_UP);
    for (int s = LED_OFFLINE; s <= LED_LET_GO; s++) { int on = 0; for (int t = 0; t < 2000; t++) on += sg_led_on(s, t); assert(s == LED_FINE ? on == 2000 : on > 100 && on < 2000); }
}

static void test_image(void) {
    uint8_t h[FW_HEAD] = { 0xE9 };
    fw_want_t w = { .chip = 18, .revision = 103, .project = "segap", .board = "waveshare-p4-wifi6-rev1" };
    char v[21];
    h[12] = 18; h[15] = 100; h[17] = 199;
    memcpy(h + 32, "\x32\x54\xCD\xAB", 4);
    memcpy(h + 48, "0.2.0-1", 8);
    memcpy(h + 80, "segap", 6);
    assert(!fw_image_problem(h, &w, v) && !strcmp(v, "0.2.0-1"));
    // another board's pins; an image from before 0.2.1 doesn't say what it is for
    strcpy((char *)h + 288, FW_BOARD_MARK "waveshare-p4-wifi6-rev1"); assert(!fw_image_problem(h, &w, v));
    strcpy((char *)h + 288, FW_BOARD_MARK "waveshare-p4-wifi6-rev"); assert(strstr(fw_image_problem(h, &w, v), "another board"));
    strcpy((char *)h + 288, FW_BOARD_MARK "waveshare-p4-nano-rev1"); assert(strstr(fw_image_problem(h, &w, v), "another board"));
    memset(h + 288, 0, FW_BOARD); assert(!fw_image_problem(h, &w, v));
    memset(h + 48, 'x', 32); assert(!fw_image_problem(h, &w, v) && !*v);
    w.revision = 301; assert(strstr(fw_image_problem(h, &w, v), "revision")); w.revision = 99; assert(strstr(fw_image_problem(h, &w, v), "revision")); w.revision = 103;
    w.chip = 9; assert(strstr(fw_image_problem(h, &w, v), "another chip")); w.chip = 18;
    memset(h + 80, 's', 32); assert(strstr(fw_image_problem(h, &w, v), "another product"));
    h[32] = 0; assert(strstr(fw_image_problem(h, &w, v), "isn't a firmware")); h[32] = 0x32; h[0] = '<'; assert(strstr(fw_image_problem(h, &w, v), "isn't a firmware"));
    for (int i = 0; i < 100000; i++) { for (int k = 0; k < FW_HEAD; k++) h[k] = rand(); if (i % 2) { h[0] = 0xE9; memcpy(h + 32, "\x32\x54\xCD\xAB", 4); h[12] = 18; h[13] = 0; } fw_image_problem(h, &w, v); assert(strlen(v) < 21); }
}

// The ring that survives a crash in memory, and the readers that come back for more
static void test_kept(void) {
    log_ring_t r = make(8192);
    assert(sg_log_ok(&r));
    for (int i = 0; i < 400; i++) { char text[80]; sprintf(text, "line %d %.*s", i, i % 50, "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"); sg_log_put(&r, "EWI"[i % 3], "net", i * 1000, text); assert(sg_log_ok(&r)); }
    char *t = sg_log_text(&r, "app", 2000, 0, malloc);
    assert(strstr(t, "line 399 ") && strlen(t) > 4000);
    // what a power cut or another firmware leaves there
    for (int i = 0; i < 20000; i++) {
        log_ring_t x = make(8192);
        memcpy(x.buf, r.buf, 8192);
        x.tail = rand() % 3 ? r.tail : (size_t)rand() % 9000;
        x.used = rand() % 3 ? r.used : (size_t)rand() % 9000;
        for (int k = rand() % 4; k; k--) x.buf[rand() % 8192] = (char)rand();
        if (sg_log_ok(&x)) free(sg_log_text(&x, "app", 2000, 0, malloc));       // whatever passes can be read
        free(x.buf);
    }
    // in pieces: together exactly what there is
    uint64_t at = 0;
    char *all = calloc(1, 20000), *p;
    while ((p = sg_log_since(&r, &at, 700, 0, malloc))) { assert(strlen(p) <= 700 && p[strlen(p) - 1] == '\n'); strcat(all, p); free(p); }
    assert(!strcmp(all, t) && at == r.total);
    sg_log_put(&r, 'I', "net", 400000, "new");
    p = sg_log_since(&r, &at, 700, 0, malloc);
    assert(!strcmp(p, "up 0:06:40 I net: new\n") && !sg_log_since(&r, &at, 700, 0, malloc));
    free(p);
    uint64_t ahead = r.total + 5;                       // from before a restart
    assert(!sg_log_since(&r, &ahead, 700, 0, malloc) && ahead == r.total);
    at = 0;
    assert(!sg_log_since(&r, &at, 5, 0, malloc) && !at);      // not even one line fits
    char text[] = "one\ntwo\nthree\n";
    assert(!strcmp(sg_log_end(text, 100), text) && !strcmp(sg_log_end(text, 10), "two\nthree\n") && !strcmp(sg_log_end(text, 9), "three\n") && !strcmp(sg_log_end(text, 3), ""));
    free(all); free(t); free(r.buf);
}

static void test_console(void) {
    static const char *const free_[] = { "status", " status ", "help", "tasks", "mem", "net", "usb", "crash show", "crash  show", "log", "log 200", "log 2000 usb", "log prev",
        "rc32 0E5EA1000001 status", "rc32 0e5ea1000001  config", "rc32 0E5EA1000001 clients", "rc32 0E5EA1000001 log", "rc32 0E5EA1000001 uplink", "rc32 0E5EA1000001 gps", "rc32 0E5EA1000001 gps diag",
        "ts", "plan", "settings", "ports", "ports look", "uplink", "gps", "gps look", "card", "card list", "card list logs", "pins", "radio", "radio echo", "radio echo 1400 20", "things", "update", "update check", "update check server" };
    static const char *const dangerous[] = { "restart", "safe", "safe on", "safe off", "fw back", "log level usb debug", "crash panic", "crash hang-agent", "crash radio", "uplink fault usb internet 60",
        "rc32 0E5EA1000001 halow base switch", "rc32 0E5EA1000001 mesh set 1", "rc32 0E5EA1000001 mesh", "rc32 0E5EA1000001 ping 1.1.1.1 3", "rc32 0E5EA1000001 battery scan", "rc32 0E5EA1000001 display next",
        "rc32 0E5EA1000001 update check", "rc32 0E5EA1000001 reboot", "rc32 0E5EA1000001 halowtest stall", "rc32 0E5EA1000001 gps probe", "rc32 0E5EA1000001 gps listen 44 9600",
        "settings keep", "settings undo", "survey", "survey 5g", "uplink use usb:u1", "gps play", "gps play track/x.nmea", "gps stop", "card eject", "card mount", "usb again", "usb again 0E5EA1000001", "flash", "radio load", "update install", "update install github" };
    // everything that gives out or takes a password, and what nobody thought of
    static const char *const local[] = { "", " ", "hotspot", "wifi", "wifi a b", "forget a", "enroll segap://x", "reset", "reset yes", "remote", "remote on", "crash erase", "crash", "fw", "gps raw", "card format", "card delete x", "settings export", "plan x", "pins 4", "radio x", "radio load x", "radios", "things x", "update x", "update installx", "uplink usex", "ports x", "statusx", "status x", "logs", "\"status\"", "log \"level\" usb none", "log \"level\" \"usb\" none", "safe \"2\"", "log \"200\"",
        "rc32", "rc32 status", "rc32 0E5EA1000001", "rc32 0E5EA1000001 ", "rc32 0E5EA100000 status", "rc32 0E5EA10000011 status", "rc32 0E5EA1000001 config export", "rc32 0E5EA1000001 config set {\"a\":1}", "rc32 0E5EA1000001 config check {}",
        "rc32 0E5EA1000001 mgmt", "rc32 0E5EA1000001 mgmt pair 00", "rc32 0E5EA1000001 factory", "rc32 0E5EA1000001 dfu", "rc32 0E5EA1000001 log clear", "rc32 0E5EA1000001 gps raw", "rc32 0E5EA1000001 uplink use 1",
        "rc32 0E5EA1000001 halow", "rc32 0E5EA1000001 halow set x", "rc32 0E5EA1000001 meshx", "rc32 0E5EA1000001 lora cmd", "rc32 0E5EA1000001 crashtest", "rc32x 0E5EA1000001 status", "RC32 0E5EA1000001 status" };
    for (size_t i = 0; i < sizeof free_ / sizeof *free_; i++) if (console_class(free_[i]) != CONSOLE_FREE) { puts(free_[i]); abort(); }
    for (size_t i = 0; i < sizeof dangerous / sizeof *dangerous; i++) if (console_class(dangerous[i]) != CONSOLE_DANGEROUS) { puts(dangerous[i]); abort(); }
    for (size_t i = 0; i < sizeof local / sizeof *local; i++) if (console_class(local[i]) != CONSOLE_LOCAL) { puts(local[i]); abort(); }
    char serial[13];
    assert(!strcmp(console_rc32("rc32 0E5EA1000001  config set {\"a\": \"b  c\"}", serial), "config set {\"a\": \"b  c\"}") && !strcmp(serial, "0E5EA1000001"));
    assert(!strcmp(console_rc32(" rc32 status", serial), "status") && !serial[0] && !console_rc32("status", serial) && !*console_rc32("rc32", serial));
    char *t = strdup("one tskey-auth-abc-DEF\ntwo\n\nBearer abcdefgh\nlast tskey-x1234567");
    sg_scrub_text(t);
    assert(!strcmp(t, "one tskey-***\ntwo\n\nBearer ***\nlast tskey-***"));
    free(t);
    char e[] = "";
    sg_scrub_text(e);
}

static void test_crc(void) {
    assert(sg_crc32(0, "123456789", 9) == 0xCBF43926 && sg_crc32(sg_crc32(0, "1234", 4), "56789", 5) == 0xCBF43926);
}

int main(void) {
    setbuf(stdout, NULL);
    srand(1);
    test_text(); test_split(); test_ring(); test_line(); test_button(); test_image(); test_kept(); test_console(); test_crc();
    puts("core: all good");
}
