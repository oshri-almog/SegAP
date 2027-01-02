#include "console_rules.h"
#include <string.h>

static const char *skip(const char *s) { return s + strspn(s, " \t"); }

// Whether the line is exactly `want`, or with open: begins with it, followed by something or nothing. Any number of blanks between words.
static bool is(const char *line, const char *want, bool open) {
    line = skip(line);
    for (;;) {
        size_t n = strcspn(want, " ");
        if (strncmp(line, want, n) || (line[n] && line[n] != ' ' && line[n] != '\t')) return false;
        line = skip(line + n);
        want += n;
        if (!*want) return open || !*line;
        want++;
    }
}

static bool one_of(const char *line, const char *const *list, bool open) {
    for (; *list; list++) if (is(line, *list, open)) return true;
    return false;
}

const char *console_rc32(const char *line, char serial[13]) {
    serial[0] = 0;
    line = skip(line);
    if (strncmp(line, "rc32", 4) || (line[4] && line[4] != ' ' && line[4] != '\t')) return NULL;
    line = skip(line + 4);
    size_t n = strcspn(line, " \t");
    if (n != 12 || strspn(line, "0123456789abcdefABCDEF") < 12) return line;
    memcpy(serial, line, 12);
    serial[12] = 0;
    return skip(line + 12);
}

console_class_t console_class(const char *line) {
    // Exactly these: "config export" or "log clear" are something else
    static const char *const board_reads[] = { "status", "clients", "config", "log", "uplink", "gps", "gps diag", NULL };
    static const char *const board_acts[] = { "halow base", "gps probe", "gps listen", "mesh", "ping", "battery", "display", "update", "reboot", "halowtest", NULL };
    static const char *const reads[] = { "help", "status", "tasks", "mem", "net", "ts", "plan", "settings", "ports", "ports look", "usb", "uplink", "gps", "gps look",
        "card", "pins", "crash show", "radio", "things", "update", NULL };
    static const char *const reads_with[] = { "log", "card list", "radio echo", "update check", NULL };
    static const char *const acts[] = { "restart", "flash", "fw back", "crash panic", "crash radio", "settings keep", "settings undo", "survey", "survey 5g", "gps stop",
        "card eject", "card mount", "radio load", NULL };
    static const char *const acts_with[] = { "safe", "log level", "uplink fault", "uplink use", "usb again", "gps play", "update install", NULL };
    char serial[13];
    const char *board = console_rc32(line, serial);
    if (board) return !serial[0] ? CONSOLE_LOCAL : one_of(board, board_reads, false) ? CONSOLE_FREE : one_of(board, board_acts, true) ? CONSOLE_DANGEROUS : CONSOLE_LOCAL;
    line = skip(line);
    if (strchr(line, '"')) return CONSOLE_LOCAL;        // log "level" would be another command once the quotes are gone. None of these needs them
    if (one_of(line, reads, false)) return CONSOLE_FREE;
    if (one_of(line, acts, false) || one_of(line, acts_with, true) || !strncmp(line, "crash hang-", 11)) return CONSOLE_DANGEROUS;
    return one_of(line, reads_with, true) ? CONSOLE_FREE : CONSOLE_LOCAL;
}
