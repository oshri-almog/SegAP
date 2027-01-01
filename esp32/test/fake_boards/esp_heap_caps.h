#pragma once
#include <stdlib.h>
#define heap_caps_malloc(n, caps) malloc(n)
#define heap_caps_realloc(p, n, caps) realloc(p, n)
