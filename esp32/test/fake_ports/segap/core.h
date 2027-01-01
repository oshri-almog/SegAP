#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_netif.h"
typedef struct { char text[160]; } segap_why_t;
bool segap_safe_allows(const char *part);
typedef enum { SEGAP_SAFE_NO, SEGAP_SAFE_1, SEGAP_SAFE_2 } segap_safe_t;
segap_safe_t segap_safe_mode(void);
