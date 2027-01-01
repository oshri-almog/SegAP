// The board's own firmware from SegAP's releases on GitHub (segapd.releases, segapd.upgrade, segapd.upgrade.status), or an image that the
// server has handed over (segapd.install). Loading,
// checking, the trial and the way back are segap/update.h's. Tested on a PC (test/test_agent.c).
//
// A release: tag "esp32-v<version>", with SHA256SUMS ("<hex>  <file>" lines) and one image per kind of board (its profile and the
// radio's pins are compiled in; boards.c has the ids) and chip family:
//   segap_<version>_<board>-rev1.bin    chips before v3.0, for example segap_0.2.0-1_firebeetle2-p4-rev1.bin
//   segap_<version>_<board>-rev3.bin    from v3.0 on
#pragma once
#include "cJSON.h"
#include "segap/update.h"

void release_begin(void);               // [waits: flash] at the start: what became of the last upgrade
bool release_possible(void);            // false: a project's own firmware, which SegAP's releases don't fit

// The answers' data, or NULL with *e and why. In a task with a stack for TLS; they wait up to left_ms.
cJSON *release_list(uint32_t left_ms, esp_err_t *e, segap_why_t *why);
cJSON *release_upgrade(const char *version, uint32_t left_ms, esp_err_t *e, segap_why_t *why);  // looks the image up, starts loading it
cJSON *release_status(void);
// { blobId, size, sha256, version, holdMin? }: the image of node.blob.put. It restarts with it; release_status() tells the rest.
cJSON *release_install(const cJSON *args, esp_err_t *e, segap_why_t *why);
esp_err_t release_back(segap_why_t *why);       // the other firmware again

// For the tests.
bool release_version_ok(const char *v);         // "1.2.3-4"
int release_compare(const char *a, const char *b);
void release_file(char out[64], const char *version, const char *board, int revision);
bool release_sum(char *sums, const char *file, char hex[65]);
int release_read(const char *json, size_t n, cJSON *list);      // adds ours; how many entries there were, -1 = not a list
