// The task sg_release (updates.c): releases by hand and by themselves. segap/agent.h has the calls for the page and the console.
#pragma once
#include "segap_int.h"

esp_err_t updates_start(void);          // by segap_agent_start; nothing starts without a release source
