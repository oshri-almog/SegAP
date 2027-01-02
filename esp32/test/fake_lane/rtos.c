// Tasks as coroutines. Each runs until it waits; when all wait, the clock jumps to the first that waits no longer.
#include <sanitizer/common_interface_defs.h>
#include <stdio.h>
#include <ucontext.h>
#include "fake_lane.h"

#define STACK (256 * 1024)
#define TASKS 8

struct fake_queue { unsigned n, max, size; uint8_t *d; };
typedef struct {
    ucontext_t ctx;
    void *stack, *fake_stack;
    void (*fn)(void *);
    void *arg;
    const char *name;
    int prio;
    bool (*ready)(void *);      // NULL: only the time
    void *on;
    int64_t until;              // ms
} task_t;

static task_t tasks[TASKS], *cur = &tasks[0];       // [0]: the test itself
static int n_tasks = 1;
static int64_t now_ms;
static int inside;

int64_t esp_timer_get_time(void) { return now_ms * 1000; }
void fake_critical(portMUX_TYPE *m, int by) { *m += by; inside += by; assert(*m == 0 || *m == 1); }

// For the address check, which has to know whose stack is in use
static const void *main_stack;
static size_t main_size;
static void arrive(void) {
    const void *old; size_t size;
    __sanitizer_finish_switch_fiber(cur->fake_stack, &old, &size);
    if (!main_stack) { main_stack = old; main_size = size; }        // the first to be left is the test
}
static void entry(void) { arrive(); cur->fn(cur->arg); abort(); }

static bool may_run(task_t *t) { return now_ms >= t->until || (t->ready && t->ready(t->on)); }

static void wait_for(bool (*ready)(void *), void *on, TickType_t ticks) {
    assert(!inside && "waits in a critical section");
    cur->ready = ready;
    cur->on = on;
    cur->until = ticks == portMAX_DELAY ? INT64_MAX : now_ms + ticks;
    task_t *next = NULL;
    while (!next) {
        for (int i = 0; i < n_tasks; i++) if (may_run(&tasks[i]) && (!next || tasks[i].prio > next->prio)) next = &tasks[i];
        if (next) break;
        int64_t first = INT64_MAX;
        for (int i = 0; i < n_tasks; i++) if (tasks[i].until < first) first = tasks[i].until;
        assert(first != INT64_MAX && "everybody waits for ever");
        now_ms = first;
    }
    if (next == cur) return;
    task_t *from = cur;
    cur = next;
    __sanitizer_start_switch_fiber(&from->fake_stack, next->stack ? next->stack : main_stack, next->stack ? STACK : main_size);
    swapcontext(&from->ctx, &next->ctx);
    arrive();
}

BaseType_t xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, void *out, int caps) {
    (void)stack; (void)out; (void)caps;
    assert(n_tasks < TASKS);
    task_t *t = &tasks[n_tasks++];
    *t = (task_t){ .fn = fn, .arg = arg, .name = name, .prio = prio, .stack = malloc(STACK) };
    getcontext(&t->ctx);
    t->ctx.uc_stack.ss_sp = t->stack;
    t->ctx.uc_stack.ss_size = STACK;
    makecontext(&t->ctx, entry, 0);
    return pdPASS;
}
BaseType_t xTaskCreate(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, void *out) { return xTaskCreateWithCaps(fn, name, stack, arg, prio, out, 0); }
int fake_tasks(const char *name) { int k = 0; for (int i = 1; i < n_tasks; i++) k += !strcmp(tasks[i].name, name); return k; }
void vTaskDelay(TickType_t t) { wait_for(NULL, NULL, t); }

// ----------------------------------------------------------------
SemaphoreHandle_t xSemaphoreCreateMutexStatic(StaticSemaphore_t *s) { s->count = 1; return s; }
SemaphoreHandle_t xSemaphoreCreateBinaryStatic(StaticSemaphore_t *s) { s->count = 0; return s; }
SemaphoreHandle_t xSemaphoreCreateMutex(void) { return xSemaphoreCreateMutexStatic(malloc(sizeof(StaticSemaphore_t))); }
static bool sem_ready(void *s) { return ((SemaphoreHandle_t)s)->count > 0; }
BaseType_t xSemaphoreTake(SemaphoreHandle_t s, TickType_t t) {
    if (!s->count && t) wait_for(sem_ready, s, t);
    if (!s->count) return pdFALSE;
    s->count = 0;
    return pdTRUE;
}
BaseType_t xSemaphoreGive(SemaphoreHandle_t s) { s->count = 1; return pdTRUE; }

QueueHandle_t xQueueCreate(unsigned n, unsigned size) { QueueHandle_t q = calloc(1, sizeof *q); q->max = n; q->size = size; q->d = calloc(n, size); return q; }
BaseType_t xQueueSend(QueueHandle_t q, const void *item, TickType_t t) {
    assert(!t);
    if (q->n == q->max) return pdFALSE;
    memcpy(q->d + q->size * q->n++, item, q->size);
    return pdTRUE;
}
static bool queue_ready(void *q) { return ((QueueHandle_t)q)->n > 0; }
BaseType_t xQueueReceive(QueueHandle_t q, void *item, TickType_t t) {
    if (!q->n && t) wait_for(queue_ready, q, t);
    if (!q->n) return pdFALSE;
    memcpy(item, q->d, q->size);
    memmove(q->d, q->d + q->size, (size_t)q->size * --q->n);
    return pdTRUE;
}

// A message takes 4 bytes more than it has, and one byte of the room is never used
MessageBufferHandle_t xMessageBufferCreateStatic(size_t room, uint8_t *storage, StaticMessageBuffer_t *b) { memset(b->storage = storage, 0, room); b->room = room; b->used = b->n = 0; return b; }
MessageBufferHandle_t xMessageBufferCreate(size_t room) { MessageBufferHandle_t b = calloc(1, sizeof *b); b->room = room; return b; }
size_t xMessageBufferSend(MessageBufferHandle_t b, const void *d, size_t n, TickType_t t) {
    assert(!t && n);
    if (b->used + n + 4 > b->room - 1) return 0;
    b->m[b->n].d = memcpy(malloc(n), d, n);
    b->m[b->n++].n = n;
    b->used += n + 4;
    return n;
}
static bool box_ready(void *b) { return ((MessageBufferHandle_t)b)->n > 0; }
size_t xMessageBufferReceive(MessageBufferHandle_t b, void *d, size_t n, TickType_t t) {
    if (!b->n && t) wait_for(box_ready, b, t);
    if (!b->n || b->m[0].n > n) return 0;
    n = b->m[0].n;
    memcpy(d, b->m[0].d, n);
    free(b->m[0].d);
    b->used -= n + 4;
    memmove(b->m, b->m + 1, sizeof b->m[0] * --b->n);
    return n;
}
