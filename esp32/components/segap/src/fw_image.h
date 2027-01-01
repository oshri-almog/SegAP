// The head of a firmware image: what it is and whether this board can run it. Tested on a PC (test/test_core.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define FW_BOARD_MARK "SEGAP-BOARD:"        // "<id>-rev<n>" follows, as in a release's file names, and a 0. The server looks for the same. Images before
                                            // 0.2.1 don't have it
#define FW_BOARD 48             // all of it, filled up with 0
#define FW_HEAD (288 + FW_BOARD)        // image header, first segment's header, application description, board

typedef struct {
    uint16_t chip;              // ESP_CHIP_ID_ESP32P4
    uint16_t revision;          // of this chip, 103 = v1.3
    const char *project;        // the running image's project name
    const char *board;          // what it was built for, "firebeetle2-p4-rev1". An image for another one would have wrong pins, and might prove itself all the same
} fw_want_t;

// NULL = fine, version (sg_version_ok or "") filled in; else why not, in words for the user.
const char *fw_image_problem(const uint8_t head[FW_HEAD], const fw_want_t *want, char version[21]);
