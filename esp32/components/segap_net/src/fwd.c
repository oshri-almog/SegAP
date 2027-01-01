#include "fwd.h"

// stub: FWD
fwd_result_t fwd_decide(const fwd_table_t *t, uint8_t in_ifx, uint32_t src, uint32_t dst) { return (fwd_result_t){ .what = FWD_DROP }; }
bool fwd_drop_in(const fwd_table_t *t, uint8_t in_ifx, uint32_t dst) { return false; }
uint8_t fwd_route_own(const fwd_table_t *t, uint32_t dst) { return 255; }
