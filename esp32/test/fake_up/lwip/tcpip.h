#pragma once
#include "lwip/err.h"
err_t tcpip_try_callback(void (*fn)(void *), void *arg);
