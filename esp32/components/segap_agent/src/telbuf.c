#include "telbuf.h"
#include <stdlib.h>
#include <string.h>
#include "text.h"

typedef struct { int64_t window; char *text; size_t len; } item_t;
static item_t *items;       // the oldest first
static int items_n;
static size_t bytes;

static void remove_at(int i, int n) {
    for (int k = i; k < i + n; k++) {
        bytes -= items[k].len;
        free(items[k].text);
    }
    items_n -= n;
    memmove(items + i, items + i + n, (items_n - i) * sizeof *items);
}

void telbuf_sent(int n) { if (n > 0 && n <= items_n) remove_at(0, n); }
void telbuf_clear(void) { telbuf_sent(items_n); }
void telbuf_windows(int64_t *out, int n) { for (int i = 0; i < n && i < items_n; i++) out[i] = items[i].window; }
int telbuf_count(void) { return items_n; }

static void drop_old(int64_t time_ms) {
    int64_t oldest = time_ms / TELBUF_WINDOW_MS - TELBUF_ITEMS + 1;
    for (int i = items_n - 1; i >= 0; i--) if (items[i].window < oldest) remove_at(i, 1);
}

void telbuf_add(char *text, int64_t time_ms) {
    if (!text) return;
    if (!items) items = ag_big_alloc(TELBUF_ITEMS * sizeof *items);
    size_t len = strlen(text);
    if (!items || time_ms <= 0 || len > TELBUF_BATCH) {     // without the time of day the server can't use it
        free(text);
        return;
    }
    int64_t window = time_ms / TELBUF_WINDOW_MS;
    for (int i = items_n - 1; i >= 0; i--) if (items[i].window == window) remove_at(i, 1);
    drop_old(time_ms);
    while (items_n && (items_n >= TELBUF_ITEMS || bytes + len > TELBUF_BYTES)) remove_at(0, 1);
    items[items_n++] = (item_t){ window, text, len };
    bytes += len;
}

char *telbuf_batch(int64_t time_ms, int *n) {
    static const char head[] = "{\"t\":\"tel.batch\",\"items\":[";
    if (items_n && time_ms > 0) drop_old(time_ms);
    size_t size = sizeof head + 2, at = sizeof head - 1;
    for (*n = 0; *n < items_n && (!*n || size + items[*n].len < TELBUF_BATCH); ++*n) size += items[*n].len + 1;
    char *t = *n ? ag_big_alloc(size) : NULL;
    if (!t) return NULL;
    memcpy(t, head, at);
    for (int i = 0; i < *n; i++) {
        if (i) t[at++] = ',';
        memcpy(t + at, items[i].text, items[i].len);
        at += items[i].len;
    }
    memcpy(t + at, "]}", 3);
    return t;
}
