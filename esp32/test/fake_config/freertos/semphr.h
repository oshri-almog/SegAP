#pragma once
// One thread: a mutex only has to be free when it is taken
#include <assert.h>
#include <stdlib.h>
typedef int *SemaphoreHandle_t;
static inline SemaphoreHandle_t xSemaphoreCreateMutex(void) { static int m[8], n; return &m[n++ % 8]; }
#define xSemaphoreTake(s, t) assert(++*(s) == 1)
#define xSemaphoreGive(s) assert(--*(s) == 0)
