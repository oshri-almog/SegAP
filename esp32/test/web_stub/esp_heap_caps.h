#pragma once
#include <stdlib.h>
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
#define heap_caps_malloc(n, caps) malloc(n)
#define heap_caps_calloc(n, s, caps) calloc(n, s)
#define MALLOC_CAP_INTERNAL 4
#define MALLOC_CAP_DMA 8
#define heap_caps_get_free_size(caps) ((size_t)(caps) * 1000)
#define heap_caps_get_minimum_free_size(caps) ((size_t)(caps) * 900)
#define heap_caps_get_largest_free_block(caps) ((size_t)(caps) * 500)
