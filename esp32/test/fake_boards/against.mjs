// Gives the changes that board_plan.c makes to HaLowRouter's own parser and validator: every one is taken, and the next look finds nothing
// more to do. Each job from factory settings, and from every other job. node against.mjs <HaLowRouter> <program ...>
import { HLR } from './hlr.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
const [, , root, program, ...args] = process.argv, h = HLR(root), run1 = (...a) => execFileSync(program, [...args, ...a], { encoding: 'utf8' }).trim();
const jobs = run1('jobs').split('\n').map((j) => j.trim());
let changes = 0, bad = 0;
const ask = (config, board, job, ours) => {
  fs.writeFileSync('c.json', JSON.stringify(h.exportConfig(config)));
  fs.writeFileSync('s.json', JSON.stringify(h.status(config, board, {})));
  const t = run1('plan', 'c.json', 's.json', job, String(ours));
  return t.startsWith('PROBLEM') ? { problem: t } : { ours: parseInt(t), set: t.slice(t.indexOf(' ') + 1) };
};
const run = (config, board, backend, job, ours, from) => {
  let w = ask(config, board, job, ours);
  for (let i = 0; !w.problem && w.set !== 'NONE'; i++) {
    const r = h.applyConfig(config, w.set, board, backend);
    if (!r.ok || i === 1) { bad++; console.log(`${board}, ${from} -> ${job}: ${i ? 'a second change ' + w.set : r.error + ' ' + w.set}`); return null; }
    changes++;
    config = r.cfg;
    w = ask(config, board, job, w.ours);
  }
  return w.problem ? null : { config, ours: w.ours };
};
for (const [board, backend] of [['rc32', 'heltec'], ['xiao', 'morse']]) for (const first of jobs) {
  const a = run(h.defaults(board, backend), board, backend, first, 0, 'factory');
  if (a) for (const next of jobs) if (next !== first) run(a.config, board, backend, next, a.ours, first);
}
console.log(`against HaLowRouter: ${changes} changes taken, ${bad} wrong`);
process.exit(bad ? 1 : 0);
