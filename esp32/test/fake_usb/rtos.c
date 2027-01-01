// Tasks as coroutines, semaphores, queues, timers and interrupts for the USB library on a PC. Everything runs in one thread: a task runs until
// it waits; then the model's time goes on by a millisecond (model.h). An interrupt comes between tasks, or, with fake_races, also where
// a task leaves a critical section, which is where it may come on the board.
#include <sanitizer/common_interface_defs.h>
#include <stdio.h>
#include <ucontext.h>
#include "esp_heap_caps.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "freertos/timers.h"
#include "model.h"

#define STACK (512 * 1024)

struct fake_sem { int count; bool mutex; };
struct fake_queue { unsigned n, max, size; uint8_t *d; };
struct fake_timer { bool active, again; TickType_t period, at; void (*fn)(TimerHandle_t); TimerHandle_t next; };
struct fake_task {
    ucontext_t ctx;
    char *stack;
    void *fake_stack;
    void (*fn)(void *);
    void *arg;
    int prio;
    enum { READY, SEM, NOTE, TIME } wait;
    SemaphoreHandle_t sem;
    bool forever;
    uint32_t until, notes;
};

static struct fake_task tasks[4], *cur;
static int task_n;
static ucontext_t back;
static void *back_fake;
static const void *back_stack;
static size_t back_size;
static TimerHandle_t timers;
static uint32_t now_ms;
static int depth;
bool fake_races;

uint32_t fake_now(void) { return now_ms; }
int fake_show(void) { static int s = -1; if (s < 0) s = getenv("SHOW") ? atoi(getenv("SHOW")) : 0; return s; }

// ---------------------------------------------------------------- critical sections and interrupts

void fake_enter(void) { depth++; }
void fake_exit(void) {
    assert(depth > 0);
    if (--depth == 0 && fake_races && cur && !model_in_isr() && rand() % 40 == 0) { model_step(); model_interrupts(); }
}

// ---------------------------------------------------------------- tasks

static void entry(void) {
    __sanitizer_finish_switch_fiber(NULL, &back_stack, &back_size);
    cur->fn(cur->arg);
    abort();
}

static void resume(struct fake_task *t) {
    cur = t;
    t->wait = READY;
    __sanitizer_start_switch_fiber(&back_fake, t->stack, STACK);
    swapcontext(&back, &t->ctx);
    __sanitizer_finish_switch_fiber(back_fake, NULL, NULL);
    cur = NULL;
}

static void leave(void) {
    struct fake_task *t = cur;
    assert(!depth && "a task waits inside a critical section");
    __sanitizer_start_switch_fiber(&t->fake_stack, back_stack, back_size);
    swapcontext(&t->ctx, &back);
    __sanitizer_finish_switch_fiber(t->fake_stack, &back_stack, &back_size);
}

static bool ready(const struct fake_task *t) {
    if (t->wait == READY) return true;
    if (t->wait == SEM && t->sem->count) return true;
    if (t->wait == NOTE && t->notes) return true;
    return !t->forever && (int32_t)(now_ms - t->until) >= 0;
}

static void wait(int kind, SemaphoreHandle_t s, TickType_t t) {
    assert(!model_in_isr());
    if (!cur) { for (uint32_t end = now_ms + t; now_ms != end && !(s && s->count);) rtos_ms(); return; }
    cur->wait = kind;
    cur->sem = s;
    cur->forever = t == portMAX_DELAY;
    cur->until = now_ms + t;
    leave();
}

void rtos_ms(void) {
    assert(!cur);
    for (int rounds = 0;; rounds++) {
        struct fake_task *best = NULL;
        for (int i = 0; i < task_n; i++) if (ready(&tasks[i]) && (!best || tasks[i].prio > best->prio)) best = &tasks[i];
        if (!best) break;
        assert(rounds < 20000 && "a task never waits");
        resume(best);
        model_interrupts();
    }
    now_ms++;
    for (TimerHandle_t t = timers; t; t = t->next) {
        if (!t->active || (int32_t)(now_ms - t->at) < 0) continue;
        t->active = t->again;
        t->at = now_ms + t->period;
        t->fn(t);
    }
    model_ms();
    model_interrupts();
}

BaseType_t xTaskCreateWithCaps(void (*fn)(void *), const char *name, uint32_t stack, void *arg, int prio, TaskHandle_t *h, int caps) {
    struct fake_task *t = &tasks[task_n++];
    assert(task_n <= 4);
    t->fn = fn; t->arg = arg; t->prio = prio; t->stack = malloc(STACK);
    getcontext(&t->ctx);
    t->ctx.uc_stack.ss_sp = t->stack;
    t->ctx.uc_stack.ss_size = STACK;
    makecontext(&t->ctx, entry, 0);
    if (h) *h = t;
    return pdPASS;
}

TaskHandle_t xTaskGetCurrentTaskHandle(void) { assert(cur); return cur; }
TickType_t xTaskGetTickCount(void) { return now_ms; }
void vTaskDelay(TickType_t t) { if (t) wait(TIME, NULL, t); }
uint32_t ulTaskNotifyTake(BaseType_t clear, TickType_t t) {
    if (!cur->notes && t) wait(NOTE, NULL, t);
    uint32_t n = cur->notes;
    cur->notes = 0;
    return n;
}
void xTaskNotifyGive(TaskHandle_t h) { h->notes++; }
void vTaskNotifyGiveFromISR(TaskHandle_t h, BaseType_t *woken) { h->notes++; if (woken) *woken = pdTRUE; }

// ---------------------------------------------------------------- semaphores, queues, timers

SemaphoreHandle_t xSemaphoreCreateBinary(void) { return calloc(1, sizeof(struct fake_sem)); }
SemaphoreHandle_t xSemaphoreCreateMutex(void) { SemaphoreHandle_t s = calloc(1, sizeof *s); s->count = 1; s->mutex = true; return s; }
void vSemaphoreDelete(SemaphoreHandle_t s) { free(s); }
BaseType_t xSemaphoreTake(SemaphoreHandle_t s, TickType_t t) {
    for (uint32_t t0 = now_ms; !s->count;) {
        uint32_t gone = now_ms - t0;
        if (t != portMAX_DELAY && gone >= t) return pdFALSE;
        wait(SEM, s, t == portMAX_DELAY ? t : t - gone);
    }
    s->count = 0;
    return pdTRUE;
}
BaseType_t xSemaphoreGive(SemaphoreHandle_t s) { s->count = 1; return pdTRUE; }
BaseType_t xSemaphoreGiveFromISR(SemaphoreHandle_t s, BaseType_t *woken) { s->count = 1; if (woken) *woken = pdTRUE; return pdTRUE; }

QueueHandle_t xQueueCreate(unsigned n, unsigned size) { QueueHandle_t q = calloc(1, sizeof *q); q->max = n; q->size = size; q->d = calloc(n, size); return q; }
void vQueueDelete(QueueHandle_t q) { free(q->d); free(q); }
BaseType_t xQueueSend(QueueHandle_t q, const void *item, TickType_t t) {
    (void)t;
    if (q->n == q->max) return pdFALSE;
    memcpy(q->d + q->size * q->n++, item, q->size);
    return pdTRUE;
}
BaseType_t xQueueReceive(QueueHandle_t q, void *item, TickType_t t) {
    assert(!t);
    if (!q->n) return pdFALSE;
    memcpy(item, q->d, q->size);
    memmove(q->d, q->d + q->size, (size_t)q->size * --q->n);
    return pdTRUE;
}
UBaseType_t uxQueueMessagesWaiting(QueueHandle_t q) { return q->n; }

TimerHandle_t xTimerCreate(const char *name, TickType_t period, BaseType_t again, void *id, void (*fn)(TimerHandle_t)) {
    TimerHandle_t t = calloc(1, sizeof *t);
    t->period = period; t->again = again; t->fn = fn; t->next = timers;
    return timers = t;
}
BaseType_t xTimerStart(TimerHandle_t t, TickType_t w) { t->active = true; t->at = now_ms + t->period; return pdTRUE; }
BaseType_t xTimerReset(TimerHandle_t t, TickType_t w) { return xTimerStart(t, w); }
BaseType_t xTimerStop(TimerHandle_t t, TickType_t w) { t->active = false; return pdTRUE; }
BaseType_t xTimerChangePeriod(TimerHandle_t t, TickType_t p, TickType_t w) { t->period = p; return xTimerStart(t, w); }
BaseType_t xTimerIsTimerActive(TimerHandle_t t) { return t->active; }
void vTimerSetReloadMode(TimerHandle_t t, BaseType_t again) { t->again = again; }
BaseType_t xTimerDelete(TimerHandle_t t, TickType_t w) {
    for (TimerHandle_t *p = &timers; *p; p = &(*p)->next) if (*p == t) { *p = t->next; free(t); return pdTRUE; }
    return pdFALSE;
}
