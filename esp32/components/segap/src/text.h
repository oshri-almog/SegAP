// Small helpers for text, without ESP-IDF calls: tested on a PC (test/test_core.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

bool sg_utf8_ok(const char *s);           // valid UTF-8 from start to end
size_t sg_runes(const char *s);           // characters, not bytes; a stray byte counts as one
void sg_utf8_trim(char *s);               // removes what isn't valid UTF-8 (a character cut in the middle), in place
void sg_one_line(char *s);                // control characters and colour codes out, trailing blanks off
bool sg_blank(const char *s);             // empty or blanks only
void sg_wipe(void *p, size_t n);          // zeroes memory; not removed by the compiler
uint32_t sg_crc32(uint32_t crc, const void *p, size_t n);   // goes on from crc, 0 at the beginning

// Replaces Tailscale keys, Bearer tokens and enrollment codes in a log line by "***", in place.
void sg_scrub(char *line);
void sg_scrub_text(char *text);           // every line of it

// Splits a console line into words, in place. "..." holds blanks together, \" and \\ inside it stand for " and \.
// Returns the number of words, -1 for a quote that isn't closed, -2 for more than max words.
int sg_split(char *line, char **words, int max);

// "1.2.3-4": three numbers, a dash, a number, each with 1 to 3 digits.
bool sg_version_ok(const char *s);
// segap_config_t's release_repo, release_tag and release_asset: all three in the form that segap.h tells, or all three NULL.
bool sg_release_ok(const char *repo, const char *tag, const char *asset);
