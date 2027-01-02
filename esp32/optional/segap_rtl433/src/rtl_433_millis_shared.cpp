#include <Arduino.h>

// rtl_433_ESP.cpp originally defined this with extern "C" linkage. It has no
// per-instance state (it's a pure passthrough to millis()), so when the rest
// of the library is duplicated once per RF channel via namespaces, this one
// function must be pulled out and defined exactly once at global scope —
// extern "C" linkage is not mangled by namespaces, so leaving it inside each
// channel's namespaced copy would produce four definitions of the same
// linker symbol and fail to link.
extern "C" unsigned long rtl_433_millis(void) { return millis(); }
