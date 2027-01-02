#!/bin/bash
# Tests main/segap_rcp_cp.c on a PC (Linux or WSL, gcc) against pretended OpenThread and FreeRTOS: bash radio/test/rcp.sh
set -eu
cd "$(dirname "$0")/.."
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT
mkdir -p "$d"/{freertos,openthread,utils}
cp main/segap_rcp_cp.c main/segap_lane_cp.h lane_wire.h test/fake_rcp.h test/test_rcp.c "$d/"
for h in esp_coex_i154 esp_coexist esp_heap_caps esp_ieee802154 esp_log esp_openthread esp_openthread_instance esp_openthread_task_queue esp_openthread_lock esp_system \
    esp_vfs_eventfd freertos/FreeRTOS freertos/semphr freertos/stream_buffer freertos/task openthread/instance utils/uart; do
    echo '#include "fake_rcp.h"' >"$d/$h.h"
done
cd "$d"
gcc -g -std=gnu11 -D_GNU_SOURCE -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Wno-unused-parameter -I . test_rcp.c segap_rcp_cp.c -o t
./t
