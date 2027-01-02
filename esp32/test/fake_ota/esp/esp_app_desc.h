#pragma once
#include "esp_ota_ops.h"
typedef struct { char version[32], project_name[32]; } esp_app_desc_t;
esp_err_t esp_ota_get_partition_description(const esp_partition_t *p, esp_app_desc_t *d);
const esp_app_desc_t *esp_app_get_description(void);
