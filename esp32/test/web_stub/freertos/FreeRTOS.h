#pragma once
#include <pthread.h>
#include <stdint.h>
typedef uint32_t TickType_t;
typedef int BaseType_t;
#define portMAX_DELAY UINT32_MAX
#define pdPASS 1
typedef pthread_mutex_t portMUX_TYPE;
#define portMUX_INITIALIZER_UNLOCKED PTHREAD_MUTEX_INITIALIZER
#define taskENTER_CRITICAL(m) pthread_mutex_lock(m)
#define taskEXIT_CRITICAL(m) pthread_mutex_unlock(m)
