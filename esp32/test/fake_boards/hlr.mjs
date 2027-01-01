// HaLowRouter's model of its firmware, from its repository.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
export function HLR(root) {
  const ctx = { window: {} };
  vm.createContext(ctx);
  for (const f of ['hlr-config.js', 'hlr-status.js']) vm.runInContext(fs.readFileSync(path.join(root, 'docs', 'demo', f), 'utf8'), ctx, { filename: f });
  return ctx.window.HLR;
}
