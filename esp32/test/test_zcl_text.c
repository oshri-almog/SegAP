// What Zigbee devices answer, as text
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "zcl_text.h"
#define CHECK(x) do { if (!(x)) { printf("%s:%d: %s\n", __FILE__, __LINE__, #x); exit(1); } n_checks++; } while (0)
static int n_checks;
static char t[100];
static int v(uint8_t type, const char *bytes, size_t n) { return zcl_value(type, (const uint8_t *)bytes, n, t, sizeof t); }

static char all[2000];
static void note(uint16_t attr, uint8_t status, uint8_t type, const char *text, void *arg) {
    (*(int *)arg)++;
    sprintf(all + strlen(all) % 1500, "%04x %02x %02x %s;", attr, status, type, text);
}
static int count;
static bool read_(const char *b, size_t n, bool report) { count = 0; all[0] = 0; return zcl_attrs((const uint8_t *)b, n, report, note, &count); }

int main(void) {
    CHECK(v(0x10, "\1", 1) == 1 && !strcmp(t, "yes") && v(0x10, "\0", 1) == 1 && !strcmp(t, "no") && v(0x10, "\xFF", 1) == 1 && !strcmp(t, "(no value)"));
    CHECK(v(0x20, "\xC8", 1) == 1 && !strcmp(t, "200") && v(0x28, "\xC8", 1) == 1 && !strcmp(t, "-56"));
    CHECK(v(0x29, "\x2E\x09", 5) == 2 && !strcmp(t, "2350") && v(0x29, "\x0C\xFE", 2) == 2 && !strcmp(t, "-500"));
    CHECK(v(0x2A, "\xFF\xFF\xFF", 3) == 3 && !strcmp(t, "-1") && v(0x25, "\1\0\0\0\0\1", 6) == 6 && !strcmp(t, "1099511627777"));
    CHECK(v(0x27, "\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xFF", 8) == 8 && !strcmp(t, "18446744073709551615") && v(0x2F, "\xFF\xFF\xFF\xFF\xFF\xFF\xFF\xFF", 8) == 8 && !strcmp(t, "-1"));
    CHECK(v(0x39, "\0\0\xBC\x41", 4) == 4 && !strcmp(t, "23.5") && v(0x19, "\1\2", 2) == 2 && !strcmp(t, "0x0201") && v(0x30, "\3", 1) == 1 && !strcmp(t, "0x03"));
    CHECK(v(0x42, "\5SegAP", 6) == 6 && !strcmp(t, "\"SegAP\"") && v(0x42, "\3a\nb", 4) == 4 && !strcmp(t, "\"a.b\"") && v(0x42, "\0", 1) == 1 && !strcmp(t, "\"\"") && v(0x42, "\xFF", 1) == 1);
    CHECK(v(0x41, "\2\xAB\1", 3) == 3 && !strcmp(t, "ab01") && v(0x44, "\1\0x", 3) == 3 && !strcmp(t, "\"x\"") && v(0xF0, "\1\2\3\4\5\6\7\x8", 8) == 8 && !strcmp(t, "0x0807060504030201"));
    CHECK(v(0xF1, "0123456789abcdef", 16) == 16 && !strncmp(t, "3031", 4) && v(0, "", 0) == 0);
    CHECK(v(0x42, "\6SegAP", 6) == -1 && v(0x29, "\1", 1) == -1 && v(0x42, "", 0) == -1 && v(0x44, "\1", 1) == -1 && v(0x48, "\1\1", 2) == -1 && v(0xFF, "a", 1) == -1);

    CHECK(read_("\4\0\0\x42\5SegAP\5\0\x86", 13, false) && count == 2 && !strcmp(all, "0004 00 42 \"SegAP\";0005 86 00 ;"));
    CHECK(read_("\0\0\x29\x2E\x09", 5, true) && count == 1 && !strcmp(all, "0000 00 29 2350;"));
    CHECK(!read_("\0\0\0\x29\x2E", 5, false) && count == 1 && !read_("\0\0\0", 3, false) && !count && read_("", 0, false) && !read_("\0", 1, false));
    CHECK(!read_("\0\0\0\x48\x20\2\0\1\2", 9, false) && count == 1 && !strcmp(all, "0000 00 48 2002000102;"));
    CHECK(!strcmp(zcl_cluster(6), "on/off") && !*zcl_cluster(0x1234) && !strcmp(zcl_status(0x86), "unsupported attribute") && !*zcl_status(0x55));
    srand(1);
    for (int i = 0; i < 300000; i++) {
        size_t n = rand() % 130;
        uint8_t *b = malloc(n ? n : 1);
        for (size_t k = 0; k < n; k++) b[k] = rand() % 3 ? rand() : 0;
        char *small = malloc(8);
        int w = zcl_value(n ? b[0] : 0, b, n, small, 8);
        CHECK(w <= (int)n && strlen(small) < 8);
        free(small);
        count = 0; all[0] = 0;
        zcl_attrs(b, n, i & 1, note, &count);
        free(b);
    }
    printf("zcl_text: %d checks\n", n_checks);
    return 0;
}
