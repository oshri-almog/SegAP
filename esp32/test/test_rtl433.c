// The decoders of segap_rtl433 as they are built for the device: the pulses of a remote control go in, its message comes out.
#include <assert.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "pulse_data.h"
#include "r_api.h"
#include "r_device.h"
#include "r_private.h"
#include "rtl433_log.h"
#include "rtl_433.h"
#include "rtl_433_devices.h"

unsigned long rtl_433_millis(void) { return 1234; }
void rtl433_log(int level, const char *format, ...) {
    va_list a;
    va_start(a, format);
    if (level <= 4) { vprintf(format, a); puts(""); }
    va_end(a);
}
void rtl433_exit(int code) { printf("out of memory: %d\n", code); abort(); }

static char buffer[1024];
static int messages, generic, ev1527;
static void got(char *m) {
    if (messages < 8) printf("%s\n", m);
    messages++;
    if (strstr(m, "\"Generic-Remote\"") && strstr(m, "\"id\":17065,\"cmd\":132")) generic++;
    if (strstr(m, "\"EV1527-Remote\"") && strstr(m, "42a984")) ev1527++;
}

// EV1527: 24 bits, 1 = 3T high and T low, 0 = T high and 3T low, then T high and 31T low; the same frame again and again
static void frames(pulse_data_t *p, unsigned code, int times, int t, int jitter) {
    memset(p, 0, sizeof *p);
    p->sample_rate = 1000000;
    for (int f = 0; f < times; f++) {
        for (int i = 23; i >= -1; i--) {
            int one = i >= 0 && (code >> i & 1), j = (p->num_pulses * 37 % 5 - 2) * jitter;
            p->pulse[p->num_pulses] = (one ? 3 * t : t) + j;
            p->gap[p->num_pulses++] = (i < 0 ? 31 * t : one ? t : 3 * t) - j;
        }
    }
}

int main(void) {
    static r_cfg_t cfg;
    static pulse_data_t p;
    setvbuf(stdout, NULL, _IONBF, 0);
    r_init_cfg(&cfg);
    add_log_output(&cfg, NULL);              // as rtlSetup() does
    cfg.conversion_mode = CONVERT_SI;
    cfg.callback = got;
    cfg.messageBuffer = buffer;
    cfg.bufferSize = sizeof buffer;
#define USE(name) { static r_device d; d = name; register_protocol(&cfg, &d, NULL); }
#include "used.h"                           // the OOK decoders the receiver registers, out of signalDecoder_impl.inc
    frames(&p, 0x42A984, 5, 464, 8);        // a real remote (data 42a984) at its own clock
    run_ook_demods(&cfg.demod->r_devs, &p);
    assert(messages == 5 && generic == 5);  // and not once more from the local EV1527 decoder
    static r_cfg_t alone;                   // that one, for the clocks the other doesn't know; some of the others take these pulses for theirs
    static r_device d;
    r_init_cfg(&alone);
    alone.callback = got;
    alone.messageBuffer = buffer;
    alone.bufferSize = sizeof buffer;
    d = ev1527_remote;
    register_protocol(&alone, &d, NULL);
    messages = 0;
    frames(&p, 0x42A984, 5, 300, 8);
    run_ook_demods(&alone.demod->r_devs, &p);
    assert(messages == 1 && ev1527 == 1);
    messages = 0;                                       // noise: nothing may be made of it
    for (unsigned s = 1, i = 0; i < 200; i++) {
        memset(&p, 0, sizeof p);
        p.sample_rate = 1000000;
        for (p.num_pulses = 0; p.num_pulses < 60; p.num_pulses++) {
            s = s * 1103515245 + 12345; p.pulse[p.num_pulses] = 50 + (s >> 16) % 900;
            s = s * 1103515245 + 12345; p.gap[p.num_pulses] = 50 + (s >> 16) % 900;
        }
        p.gap[59] = 30000;
        run_ook_demods(&cfg.demod->r_devs, &p);
    }
    printf("rtl433: all good, %d devices, %d messages from 200 times noise\n", (int)cfg.demod->r_devs.len, messages);
    return messages > 2;
}
