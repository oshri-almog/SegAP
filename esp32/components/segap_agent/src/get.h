// A small text from the internet over HTTPS (the releases on GitHub), redirects included. In the calling task, which needs a stack
// for TLS (12 KB).
#pragma once
#include <stddef.h>
#include <stdint.h>
#include "segap/core.h"

// The body, ending with a 0; free() it. *status: the answer's; the body only with 200. NULL with *status 0: why says it.
char *ag_get(const char *url, const char *accept, size_t max, uint32_t timeout_ms, int *status, size_t *n, segap_why_t *why);
