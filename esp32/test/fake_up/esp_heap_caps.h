#pragma once
#include <stdlib.h>
#define MALLOC_CAP_SPIRAM 1
#define MALLOC_CAP_8BIT 2
#define EXT_RAM_BSS_ATTR
#define heap_caps_calloc(n, size, caps) calloc(n, size)
