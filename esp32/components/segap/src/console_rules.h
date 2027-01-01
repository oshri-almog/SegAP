// What a command of the console may do from a distance. A list of what is allowed, because commands of the HaLow boards give out and
// take passwords, and the log's scrubber doesn't know those. Plain C: tested on a PC (test/test_core.c).
#pragma once
#include <stdbool.h>

typedef enum { CONSOLE_FREE, CONSOLE_DANGEROUS, CONSOLE_LOCAL } console_class_t;     // LOCAL: only at the device itself
console_class_t console_class(const char *line);

// "rc32 [serial] command ...": the serial ("" = the first board) and what the board gets. NULL: another command.
const char *console_rc32(const char *line, char serial[13]);
