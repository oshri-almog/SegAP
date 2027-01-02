# Working on the setup page

`page/` is one document without a library: `index.html` is the frame, `parts.json` names the files that take the place of `<!--style-->` and `<!--script-->`.
`pack.py` joins and compresses them at build time and writes the Content-Security-Policy with the hashes of the one style and the one script. So no `style=`
and no `on...=` attributes, and text from outside only ever goes into `textContent`. All scripts share one scope: what other files don't need stands in `{ }`;
`var` inside such a block is meant for the other files.

| File | |
|---|---|
| `core.js` | nodes (`el`, `card`, `item`, `redraw`), `api`, `job`, `cfg`, `save`, `form`, `fields`, `pages`, the loop that asks for `status`, the bars above the page |
| `doc.js` | the configuration's document: names, roles, channels, and the changes that touch several places (`setJob`: "What is this board for?", `setPort`, `setCarrier`, `quickSetup`). Doesn't touch the page |
| `map.js`, `map.css` | the network map |
| `qr.js` | QR codes |
| `updates.js` | the card "Updates" of the page System, and the note "The radio needs new firmware" of three pages |
| `pages/*.js` | a page each: `pages.add({ id, title, group, icon, needs, open(root, ...), draw(status), poll(), close() })`, shown as `#/id/...` |
| `main.js` | the phone's list of pages, login, start |

- **A form writes only what the user changed** (`fields().store`): absent keys stay absent, and a change that somebody else made meanwhile survives (`cfg.change`
  reads again and repeats once after 409).
- **The page has no rules of its own** beyond empty fields: what the device refuses is shown in its words. Hints beside a field (channels that disturb each other,
  a network on two radios) never stop a save.
- Each control of the configuration carries `data-key`, the key it writes: the tests go by it.
- Every change goes on trial: the bar "Keep these settings?" belongs to `core.js`, no page needs to care.
- A page is built again when the configuration's revision changes, but not while somebody types in it.

`node dev/mock.js [port] [scenario]` serves the page with a pretended device, password `password1`. Scenarios: `mesh` (default: four boards), `ready` (one), `new`, `away`,
`offline`, `trouble` (safe mode, crash, refused settings, firmware on trial), `locked` (a board refuses the login), `many` (50 devices), `c5` (5 GHz, several networks on
the own radio, every port an uplink).

What the pretended device answers stands in `device.js`, which needs neither node nor a browser. `node dev/demo.js <folder>` puts it into the page itself: the
public demo, one `index.html` without a server (https://oshri-almog.github.io/SegAP/esp32-p4/, built by `.github/workflows/demo.yml`). `demo/inpage.js` answers in place of
the network and makes values move, `demo/strip.*` is the strip above the page. A new call in `device.js` is in the demo as well.

Tests (`esp32/test`): `run.sh page` packs the page, and sends what `doc.js` makes of a configuration (every answer to "What is this board for?" after every other) through
the device's rules. `run.sh page_browser` needs Edge, Chrome or Chromium: every page at 320 and 1100 px, every field of every form, the rows of `SETTINGS.md`, the
change on trial, the first start; `node test/page/browser.js <folder>` also takes pictures. A new setting needs its key in `test/page/keys.js`.
