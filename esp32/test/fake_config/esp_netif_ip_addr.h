// ESP-IDF as far as plan.c, plan_build.c and config.c need it, on a PC (test_plan.c, test_config_api.c)
#pragma once
#include <stdint.h>
typedef struct { uint32_t addr; } esp_ip4_addr_t;
