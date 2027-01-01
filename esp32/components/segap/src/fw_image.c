#include "fw_image.h"
#include <string.h>
#include "text.h"

// Offsets from esp_image_header_t (24 bytes), esp_image_segment_header_t (8) and esp_app_desc_t
enum { MAGIC = 0, CHIP = 12, MIN_REV = 15, MAX_REV = 17, DESC = 32, VERSION = DESC + 16, PROJECT = DESC + 48, BOARD = DESC + 256 };

static uint16_t get16(const uint8_t *p) { return p[0] | p[1] << 8; }

const char *fw_image_problem(const uint8_t head[FW_HEAD], const fw_want_t *want, char version[21]) {
    static const uint8_t desc_magic[4] = { 0x32, 0x54, 0xCD, 0xAB };
    version[0] = 0;
    if (head[MAGIC] != 0xE9 || memcmp(head + DESC, desc_magic, 4)) return "This file isn't a firmware image";
    if (get16(head + CHIP) != want->chip) return "This firmware is for another chip";
    if (want->revision < get16(head + MIN_REV) || want->revision > get16(head + MAX_REV)) return "This firmware is for another revision of the chip";
    char project[33] = { 0 }, v[33] = { 0 };
    memcpy(project, head + PROJECT, 32);
    memcpy(v, head + VERSION, 32);
    if (strcmp(project, want->project)) return "This firmware is for another product";
    const char *mark = (const char *)head + BOARD, *board = mark + sizeof FW_BOARD_MARK - 1;
    if (!strncmp(mark, FW_BOARD_MARK, sizeof FW_BOARD_MARK - 1) && strncmp(board, want->board, FW_BOARD - sizeof FW_BOARD_MARK + 1)) return "This firmware is for another board";
    if (sg_version_ok(v)) strcpy(version, v);
    return NULL;
}
