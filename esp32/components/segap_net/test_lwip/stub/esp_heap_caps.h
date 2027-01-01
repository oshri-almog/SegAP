#pragma once
#include <stdlib.h>
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
#define heap_caps_malloc(n, caps) malloc(n)
#define heap_caps_calloc(k, n, caps) calloc(k, n)
#define heap_caps_free free
