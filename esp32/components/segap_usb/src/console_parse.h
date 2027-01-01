// Finds a command's answer in what a HaLowRouter board prints on its console: log lines may stand around it, lines end with
// CRLF, and the first characters may belong to something older. Plain C, tested on a PC (test/test_console.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>

typedef enum { CON_JSON, CON_OK, CON_TEXT } con_kind_t;     // CON_OK to "config set" takes only "OK saved...": another OK is an older command's
typedef enum {
    CON_WAIT,           // no answer yet
    CON_DONE,           // answer: the JSON object, the text after "OK", or everything printed
    CON_REFUSED,        // answer: the text after "ERR"
    CON_UNKNOWN,        // the board doesn't know the command
    CON_NO_MEMORY,
} con_result_t;

#define CON_LINE_MAX (96 * 1024)    // a longer line is thrown away
#define CON_TEXT_MAX (64 * 1024)    // CON_TEXT ends there

typedef struct {
    con_kind_t kind;
    const char *sent;       // the command: a line that repeats it is no answer. Must stay valid
    char *buf;              // the line that is still coming in; CON_TEXT: everything
    size_t len, cap;
    bool skip;              // in a line that got too long
    int unknown;            // "ERR unknown command" so far: one may come from the newline sent first
    size_t line_at;         // CON_TEXT: where the last line begins
    bool answered;          // CON_TEXT: a line "OK ...", "ERR ..." or a JSON object was there. Most commands end with one, but not "log"
    con_result_t result;
    char *answer;           // free() it, or con_free() does
} con_parser_t;

void con_begin(con_parser_t *p, con_kind_t kind, const char *sent);
con_result_t con_feed(con_parser_t *p, const char *data, size_t n);     // after an answer further data is ignored
con_result_t con_end(con_parser_t *p);  // the time is over or the board is gone: a last line without its end counts too
void con_free(con_parser_t *p);

// One line without line ends or other control characters, 1-6000 characters: what may be sent.
bool con_line_ok(const char *line);
#define CON_SEND_MAX 6000

// False when a JSON text is nested deeper than max: cJSON would need too much stack.
bool con_json_depth_ok(const char *text, size_t n, int max);
#define JSON_DEPTH_MAX 24
