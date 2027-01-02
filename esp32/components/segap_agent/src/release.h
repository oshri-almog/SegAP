// The board's own firmware from its releases on GitHub (segapd.releases, segapd.upgrade, segapd.upgrade.status), or an image that the
// server has handed over (segapd.install). Loading,
// checking, the trial and the way back are segap/update.h's. Tested on a PC (test/test_agent.c).
//
// Where they are, the firmware says itself (segap_config_t.release_repo, release_tag, release_asset; apps/segap: oshri-almog/SegAP, esp32-v, segap).
// A release: tag "<tag><version>", with SHA256SUMS ("<hex>  <file>" lines) and one image per kind of board (its profile and the
// radio's pins are compiled in; boards.c has the ids) and chip family. Tags with anything but a version like 1.2.3-4 behind <tag> aren't ours.
//   <asset>_<version>_<board>-rev1.bin    chips before v3.0, for example segap_0.2.0-1_firebeetle2-p4-rev1.bin
//   <asset>_<version>_<board>-rev3.bin    from v3.0 on
//   segap-radio_<build>_<esp32c5|esp32c6>.bin    the radio's file (esp32/radio/radio_image.h), since 0.4.0. Every project may take it from SegAP's
#pragma once
#include "cJSON.h"
#include "segap/update.h"

void release_begin(void);               // [waits: flash] at the start: what became of the last upgrade
bool release_possible(void);            // false: a firmware that names no releases
#define RELEASE_NONE "This device runs a firmware of its own, without releases on GitHub"

// The answers' data, or NULL with *e and why. In a task with a stack for TLS; they wait up to left_ms.
cJSON *release_list(uint32_t left_ms, esp_err_t *e, segap_why_t *why);
cJSON *release_upgrade(const char *version, uint32_t left_ms, esp_err_t *e, segap_why_t *why);  // looks the image up, starts loading it
cJSON *release_status(void);
// { blobId, size, sha256, version, holdMin? }: the image of node.blob.put. It restarts with it; release_status() tells the rest.
cJSON *release_install(const cJSON *args, esp_err_t *e, segap_why_t *why);
esp_err_t release_back(segap_why_t *why);       // the other firmware again

// ---------------------------------------------------------------- for updater.c

const char *release_project(void);              // the running image's project name
void release_board(char out[40]);               // "osptek-p4c5-rev1", as in the files' names
segap_from_t release_from(const char *version); // an update that updater.c didn't start: GITHUB and SERVER by a request above, FILE by the page
typedef enum { RELEASE_OWN, RELEASE_SEGAP } release_where_t;    // this firmware's releases; SegAP's, for the radio's file
bool release_is_segap(void);                    // both are the same
// The releases, the newest first: [{ version, name, prerelease, published, url, image? }]. image false: its list of files has none for this device.
cJSON *release_all(release_where_t where, uint32_t left_ms, esp_err_t *e, segap_why_t *why);
// A file's address and SHA-256. ESP_ERR_NOT_FOUND: no such release, or it has no file for this device; anything else: it can't be read now.
#define RELEASE_URL 200        // the longest: 198
esp_err_t release_image(const char *version, uint32_t left_ms, char url[RELEASE_URL], char sum[65], segap_why_t *why);
esp_err_t release_radio(release_where_t where, const char *version, const char *chip, uint32_t left_ms, uint32_t *build, char url[RELEASE_URL], char sum[65], segap_why_t *why);
bool release_holds(const uint8_t *image, size_t n, const char *version, segap_why_t *why);       // whether this image says it is that version

bool release_version_ok(const char *v);         // "1.2.3-4"
int release_compare(const char *a, const char *b);

// For the tests.
#define RELEASE_FILE 80
void release_file(char out[RELEASE_FILE], const char *version, const char *board, int revision);
bool release_sum(char *sums, const char *file, char hex[65]);
uint32_t release_radio_sum(char *sums, const char *chip, char file[48], char hex[65]);      // the highest build for the chip, 0 = none
int release_read(const char *tag, const char *json, size_t n, cJSON *list);     // adds those with that tag; how many entries there were, -1 = not a list
