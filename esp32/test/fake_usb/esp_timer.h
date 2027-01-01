#pragma once
#include <stdint.h>
uint32_t fake_now(void);
#define esp_timer_get_time() ((int64_t)fake_now() * 1000)
