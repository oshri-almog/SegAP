// Of the real one what segap/lane.h and lane.c need
#pragma once
#include "fake_lane.h"
typedef struct { char text[200]; } segap_why_t;
esp_err_t segap_fail(segap_why_t *why, esp_err_t e, const char *format, ...) __attribute__((format(printf, 3, 4)));
bool segap_safe_allows(const char *part);
void segap_starting(const char *driver);
#define SEGAP_LOG_RADIO "radio"
void segap_log(int level, const char *tag, const char *format, ...) __attribute__((format(printf, 3, 4)));
typedef struct { bool radio; } segap_board_t;
const segap_board_t *segap_board(void);
