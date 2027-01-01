// What segap_net/src/hosted_fix.c gives to the rest of segap_net (the same as in its net_int.h).
#pragma once
#include <stdint.h>
typedef struct { uint32_t sent, dropped; } net_frames_t;
void net_hosted_mend(void);
void net_hosted_frames(net_frames_t out[2]);
