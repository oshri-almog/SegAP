#pragma once
#include <string.h>
#define mbedtls_platform_zeroize(p, n) memset(p, 0, n)
