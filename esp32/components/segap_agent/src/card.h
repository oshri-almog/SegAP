// What the agent keeps on the SD card: reports from the time without the server ("reports/<window>-<server>.json", as in telbuf.h but
// longer and over a restart) and the firmware images it uploaded to units ("images/<sha256>.bin"). Nothing depends on it: reports are in
// telbuf.c too. Each call may wait some seconds for the card: one task only (sg_card). Tested on a PC (test/test_agent.c).
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define CARD_DAYS    14
#define CARD_WINDOWS 64         // reports in one message
#define CARD_IMAGES  8
#define CARD_TAG     9          // which enrollment a report belongs to: another server never gets it

void card_tag(const char *device_id, char tag[CARD_TAG]);
bool card_keeps_reports(void);  // switched on, and a card is there [any]

void card_write(const char *tag, int64_t window, const char *report);
// A message with reports that lie on the card, and their windows; free() it. NULL: there are none (left), or the card can't be read.
// They stay until card_sent(). Files that are no reports, or another server's, are removed.
char *card_batch(const char *tag, int64_t windows[CARD_WINDOWS], int *n);
bool card_sent(const char *tag, const int64_t *windows, int n);     // false: one can't be removed: don't ask for more, it would come again
void card_forget(void);         // all reports

void card_images(void);         // the images of blob.h that were used and aren't there yet; at most CARD_IMAGES stay
