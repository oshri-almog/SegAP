// What real boards answer, for test_board_plan.c and test_usb_boards.c: made from HaLowRouter's own model of its firmware (docs/demo, a port of
// its defaults, parser and validator). node fixtures.mjs <HaLowRouter> <version>, e.g. ../HaLowRouter 1.11; writes <board>-<version>.json
import { HLR } from './hlr.mjs';
import fs from 'node:fs';
const [, , root, version] = process.argv, h = HLR(root);
for (const [board, backend, serial] of [['rc32', 'heltec', '0E5EA1000001'], ['xiao', 'morse', '0E5EA1000009']]) {
  const config = h.defaults(board, backend), status = h.status(config, board, {});
  const out = { config: h.exportConfig(config), public: h.publicConfig(config), status, channels: {} };
  for (const r of ['US', 'EU', 'AU']) out.channels[r] = h.channels(r, board);
  for (const k of ['log', 'lora', 'display', 'battery', 'traffic', 'cpu']) delete status[k];
  const text = JSON.stringify(out).replace(/\b[0-9A-F]{2}(:[0-9A-F]{2}){5}\b/gi, serial.match(/../g).join(':'));
  fs.writeFileSync(new URL(`${board}-${version}.json`, import.meta.url), text + '\n');
}
