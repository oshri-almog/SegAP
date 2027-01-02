# Licences of this component

SegAP itself has no licence file. This component is kept apart because it contains code of others with conditions of their own:

| Part | From | Licence |
|---|---|---|
| `lib/src/rtl_433/`, `lib/include/` | [rtl_433](https://github.com/merbanan/rtl_433), by way of rtl_433_ESP | GPL-2.0-or-later |
| `lib/src/*.h`, `lib/src/*.inc` | [rtl_433_ESP](https://github.com/NorthernMan54/rtl_433_ESP) 0.6.0, changed for four radios at once | LGPL-3.0-or-later in its files, GPL-3.0 in its library.json |
| `managed_components/jgromes__radiolib` (fetched at build time) | [RadioLib](https://github.com/jgromes/RadioLib) 7.7.1 | MIT |

`lib/COPYING` is the GPL, version 2. A firmware with this component contains GPL code. Who gives the image to somebody else (a GitHub release, a sold device) has to offer them the
source of the whole firmware under the GPL as well. Using it on one's own devices needs nothing. `apps/segap` doesn't contain this component.
