#pragma once
#include <stddef.h>
#define MALLOC_CAP_8BIT 4
#define MALLOC_CAP_SPIRAM 1024
#define MALLOC_CAP_INTERNAL 2048
void *heap_caps_malloc_prefer(size_t size, size_t num, ...);
