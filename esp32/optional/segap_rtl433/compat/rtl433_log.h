// The library's and the radios' messages go into SegAP's log. level: syslog's, 3 error ... 7 debug (debug is left out).
#pragma once
#ifdef __cplusplus
extern "C" {
#endif
void rtl433_log(int level, const char *format, ...) __attribute__((format(printf, 2, 3)));
void rtl433_exit(int code) __attribute__((noreturn));
#ifdef __cplusplus
}
#endif
