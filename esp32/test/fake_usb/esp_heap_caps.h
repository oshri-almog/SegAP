#pragma once
#include <stdlib.h>
#include <string.h>
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_INTERNAL 2
#define MALLOC_CAP_DMA 4
#define MALLOC_CAP_8BIT 8
#define MALLOC_CAP_DEFAULT 16
#define MALLOC_CAP_CACHE_ALIGNED 32
#define heap_caps_malloc(n, c) malloc(n)
#define heap_caps_calloc(k, n, c) calloc(k, n)
#define heap_caps_free(p) free(p)
static inline void *heap_caps_aligned_calloc(size_t a, size_t k, size_t n, int c) { (void)c; size_t z = (k * n + a - 1) / a * a; void *p = aligned_alloc(a, z); if (p) memset(p, 0, z); return p; }
