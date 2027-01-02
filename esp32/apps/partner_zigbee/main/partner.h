// The test partner: one firmware, its role is chosen at the console and remembered.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef enum { ROLE_NONE, ROLE_LAMP, ROLE_LAMP_END, ROLE_SENSOR, ROLE_COORD, ROLE_SNIFF, ROLE_COUNT } role_t;

#define EP 1                     // our only endpoint, in every role
#define ALL_CHANNELS 0x07FFF800u // 11 to 26

extern role_t g_role;
extern uint8_t g_channel;        // 11-26, 0: the stack chooses

// ---- main.c
void say(const char *fmt, ...) __attribute__((format(printf, 1, 2)));   // one line "* <seconds> text"
bool number(const char *s, long lo, long hi, long *out);                // decimal or 0x..; false (and a text): not in the range
void command(const char *name, const char *help, int (*fn)(int, char **));
uint32_t saved(const char *key, uint32_t otherwise);
void save(const char *key, uint32_t value);

// ---- zb.c: what every Zigbee role shares
typedef void (*zb_job_t)(uint32_t arg);
void zb_start(void);
bool zb_ready(void);                                 // the stack runs (a text, if not)
void zb_later(zb_job_t fn, uint32_t arg, uint32_t ms);   // runs with the stack's lock held
void zb_leave(void);
const char *zb_cluster(uint16_t id);
void zb_value(uint8_t type, const void *value, char *out, size_t n);
extern bool g_trace;

// ---- the roles: build the endpoint, take what arrives, add commands
struct ezb_zcl_cmd_hdr_s;
void *lamp_endpoint(void);
void lamp_attribute(uint16_t cluster, uint16_t attr, const void *value);
void lamp_commands(void);

void *sensor_endpoint(void);
void sensor_started(void);
void sensor_action(uint32_t id, void *message);
void sensor_commands(void);

void *coord_endpoint(void);
void coord_announced(uint16_t addr, const void *ext, uint8_t capability);
void coord_left(const void *ext);
bool coord_device(const char *s, uint16_t *addr);
void coord_action(uint32_t id, void *message);
void coord_commands(void);

void sniff_start(void);
