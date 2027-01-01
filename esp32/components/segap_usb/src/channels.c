#include "channels.h"

static ch_answer_t room(const ch_port_t *p, int n) {
    if (p->free >= n) return CH_TAKE;
    if (p->notice && p->free + 1 >= n) return CH_BACK_NOTICE;
    if (p->console_idle) return CH_BACK_CONSOLE;
    return CH_WAIT;
}

ch_answer_t ch_network(const ch_port_t *p) { return room(p, 2); }
ch_answer_t ch_console(const ch_port_t *p) { return p->talk ? CH_WAIT : room(p, 2); }
bool ch_notice(const ch_port_t *p, bool somebody_waits) { return p->free >= 2 && !p->talk && !somebody_waits; }
ch_answer_t ch_newcomer(const ch_port_t *p) { return room(p, 1); }
