# Heat protection for boards whose kernel has none

On some boards the device tree has a temperature sensor but connects no cooling to it. Nothing slows the processor then: under full
load the kernel's only answer is to switch the board off. Measured on an Allwinner H616 (MangoPi MQ-Quad, kernel 6.18.71): 92 C after
20 seconds, 109 C after two minutes, off at 110 C. `heat.sh` lowers the processor's highest speed before that.

`files/` is the tree as it is installed; `usr/lib/segap/heat.sh` has mode 0755, the unit 0644.

For SegAP's package:

- Depends: nothing new. `dash`, `coreutils` and systemd are on every Debian.
- `postinst`: `systemctl daemon-reload`, `systemctl enable segap-heat.service`, `systemctl restart segap-heat.service`. On every board: where
  it isn't needed it says why in the journal and ends within a second, without an error (exit code 3; the unit counts it as success).
- `prerm` (removal only): `systemctl disable --now segap-heat.service`. That gives the processor its speed back.
- `postrm`: `rm -rf /run/segap-heat`.
- Only one program may do this job. If a service `heat-guard` runs, as a hand-made one does on the test board, that one keeps it:
  `heat.sh` ends as "not needed", also when `heat-guard` starts later and before `heat.sh` slows anything down. To change over:
  `sudo systemctl disable --now heat-guard && sudo systemctl restart segap-heat`. A program with another name isn't noticed.

## When it runs

It needs a processor sensor whose processor has no cooling bound to it (no `thermal_zone*/cdev*` of the type `cpufreq-cpuN`), and a speed limit
that can be written (`cpufreq/policy*/scaling_max_freq`). A fan alone doesn't count as the kernel's cooling. It ends quietly on

- a board whose kernel does it. It looks again each time before it slows down;
- a Raspberry Pi. The firmware slows it down there, which the kernel's list doesn't show, so it is known by its device tree;
- a computer without a device tree: the firmware's job too;
- a board where the service `heat-guard` runs.

## What it does

The temperatures are shares of the temperature at which the board switches off, the speeds shares of its own full speed, taken from its list.
No number belongs to one chip.

| Step | From | H616 (off at 110 C) | Highest speed | H616 (1416 MHz) |
|---|---|---|---|---|
| 1 | 76/110 | 76 C | up to 72% | 1008 MHz |
| 2 | 84/110 | 84 C | up to 56% | 720 MHz |
| 3 | 92/110 | 92 C | the lowest | 480 MHz |
| back to 1 | 74/110 | 74 C | | |
| free | 66/110 | 66 C | the limit as it was found | 1416 MHz |

- A board that doesn't say when it switches off counts as 100 C.
- A lower limit that the user set stays. What he sets while the processor is slowed is what he gets back.
- If something else in the kernel lowers the limit for a while, its own stays in force under it. It tells the two apart by writing its own once
  more: the user's is gone then, the kernel's isn't. The user gets his back at once.
- It puts the limit back when it stops. If it is killed, systemd runs `heat.sh restore` (`ExecStopPost`), which puts it back from
  `/run/segap-heat/limits`, and starts it again after two seconds.
- Three failed readings in a row (6 seconds): step 2 until the sensor answers. With a sensor missing it never gets faster. That goes for each processor
  sensor of a board with several, also for one that hasn't answered since the start: the journal names it. One that is broken for good costs speed,
  not the board.
- It looks every 5 seconds, and every 2 when the board is warm: 0.16% of one core and 1.2 MB on the H616.

## The state, for SegAP's page

`/run/segap-heat/state.json`, one line, readable by everyone, replaced as a whole whenever the state changes:

```json
{"state":"slowed","reason":"","level":1,"temp_c":76,"slow_c":76,"free_c":66,"critical_c":110,"since":1798500000,"pid":635,"policies":[{"name":"policy0","normal_khz":1416000,"limit_khz":1008000}]}
```

| Field | Meaning |
|---|---|
| `state` | `normal`; `slowed`; `blind`: the sensor doesn't answer, slowed as a precaution; `not-needed`, `not-possible`: it has ended |
| `reason` | With `not-needed`: `kernel`, `firmware` or `service` (`heat-guard`) does it. With `not-possible`: `no-sensor` or `no-speed-limit` |
| `level` | 0 to 3, the step above |
| `temp_c` | The temperature **when the state changed**. The temperature now is in `/sys/class/thermal` |
| `slow_c`, `free_c`, `critical_c` | Where it slows, frees, and where the board switches off; 0 when it has ended |
| `since` | When the state changed, seconds since 1970 |
| `policies` | For each group of cores the highest speed as it was found, and now |

No file: it isn't running, or it has crashed and starts again within two seconds.

## Why no change to the device tree

The kernel's own way is the better one: `cooling-maps` in the device tree, as the A64, H5 and H6 have them in the same kernel. It needs no
program, works from the first second and is more precise. The H616's file has the sensor and, at 60 and 70 C, two limits that nothing is
connected to. SegAP doesn't offer an overlay all the same:

- It would have to be written and tested for each board. With only the missing `cooling-maps` this board would be slowed from 60 C, and it
  idles at 50 to 60 C: the limits need new values too.
- It is a change to how the board boots, needs a restart, and depends on the names in the device tree of each kernel. A mistake there is found when the
  board doesn't come back.
- The right place is the kernel or Armbian, for everyone. Once a board's kernel has it, `heat.sh` sees that and steps aside by itself.

## Tests

`sh test.sh` runs it against a made-up `/sys` with a stand-in for `sleep`; any Linux with a POSIX shell, no root.

On the MangoPi MQ-Quad, all four cores busy for 180 seconds: 76 C at most, 1008 MHz most of the time, free 4 seconds after the load. Killed with -9
while it slowed down, it came back and still knew the user's limit. Steps 2 and 3 were not reached there; they were tested with the board's own speed limit
and a made-up temperature, and so were a kill followed by a stop, a limit of the user's and one of the kernel's (`cooling_device0`) while it slowed down.
This kernel takes a new limit over up to 10 ms after it was written, so what is read at once is still the old one. The stand-in in `test.sh` does the same.
