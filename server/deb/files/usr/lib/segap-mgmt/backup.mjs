/*
 * The daily backup, as segapmanaguser (segap-mgmt-backup.service): the old ones go, mgmtctl makes and checks the dump,
 * then the second place gets what it doesn't have. The secret key is in none of them.
 *
 *   node backup.mjs            all of it
 *   node backup.mjs --local    without the second place (before an upgrade, over the USB console)
 *   node backup.mjs --test     only tries the second place
 *
 * One JSON line as the answer, like mgmtctl. The result also goes to STATE/last.json, which "segap-mgmt status" shows.
 */
import { spawn } from "node:child_process";
import { mkdir, open, readdir, readFile, rename, rm, stat, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DIR = process.env.SEGAP_MGMT_BACKUPS || "/var/backups/segap-mgmt";
const STATE = process.env.SEGAP_MGMT_BACKUP_STATE || "/var/lib/segap-mgmt/backup";
const ETC = process.env.SEGAP_MGMT_ETC || "/etc/segap-mgmt";
const MGMTCTL = process.env.SEGAP_MGMT_CTL || "/usr/lib/segap-mgmt/app/api/dist/tools/mgmtctl.js";

/** mgmtctl's names, in UTC. Anything else in the folder is the user's and stays. */
const NAME = /^segap-(\d{4})(\d{2})(\d{2})-\d{6}\.dump$/;
const KEEP_LAST = 7;
const KEEP_MONTHS = 6;

/**
 * Which of [names] go: all but the newest 7, the newest one of each of the 7 newest days (so that several made by hand on
 * one day don't push out the week), and the first one of each of the 6 newest months.
 */
export function surplus(names) {
  const ours = names.filter((n) => NAME.test(n)).sort().reverse();
  const keep = new Set(ours.slice(0, KEEP_LAST));
  const days = new Map();
  const months = new Map();
  for (const n of ours) {
    const [, y, m, d] = NAME.exec(n);
    if (!days.has(y + m + d)) days.set(y + m + d, n);
    months.set(y + m, n); // the last one seen is the month's first
  }
  for (const n of [...days.values()].slice(0, KEEP_LAST)) keep.add(n);
  for (const n of [...months.values()].slice(0, KEEP_MONTHS)) keep.add(n);
  return ours.filter((n) => !keep.has(n));
}

/** The second place: /etc/segap-mgmt/backup-target, written by "segap-mgmt backup-target". null: none is set. */
export async function target() {
  let text;
  try {
    text = await readFile(join(ETC, "backup-target"), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  const t = Object.fromEntries(text.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
  // it becomes part of a command line and of sftp's commands
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(t.USER ?? "") || !/^[A-Za-z0-9][A-Za-z0-9.:-]*$/.test(t.HOST ?? "") ||
      !/^\d{1,5}$/.test(t.PORT ?? "") || !/^[A-Za-z0-9_.\/-]+$/.test(t.DIR ?? "") || t.DIR.startsWith("-")) {
    throw new Error("the settings of the second place are damaged: set it again with sudo segap-mgmt backup-target");
  }
  return t;
}

function run(cmd, args, input, { env = process.env, timeoutS = 3600 } = {}) {
  return new Promise((done) => {
    const p = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.setEncoding("utf8").on("data", (s) => (out = (out + s).slice(-4_000_000)));
    p.stderr.setEncoding("utf8").on("data", (s) => (err = (err + s).slice(-8000)));
    const timer = setTimeout(() => p.kill("SIGKILL"), timeoutS * 1000);
    p.on("error", (e) => { clearTimeout(timer); done({ code: -1, out, err: e.code === "ENOENT" ? `${cmd} isn't installed` : e.message }); });
    p.on("close", (code) => { clearTimeout(timer); done({ code: code ?? -1, out, err }); });
    p.stdin.on("error", () => {});
    p.stdin.end(input);
  });
}

/** sftp's commands, in one connection. It stops at the first one that fails, except those that begin with "-". */
export async function sftp(t, commands) {
  const host = t.HOST.includes(":") ? `[${t.HOST}]` : t.HOST;
  const r = await run("sftp", ["-b", "-", "-F", "none", "-i", join(ETC, "backup_key"), "-P", t.PORT,
    "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${join(ETC, "backup_known_hosts")}`, "-o", "GlobalKnownHostsFile=none",
    "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4",
    `${t.USER}@${host}`], commands.join("\n") + "\n");
  if (r.code !== 0) {
    const lines = r.err.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("sftp>") && !/^Connection closed/.test(l));
    throw new Error(`${t.USER}@${t.HOST}: ${lines.pop() ?? "no connection"}`);
  }
  return r.out.split("\n").filter((l) => !l.startsWith("sftp>")).map((l) => l.trim()).filter(Boolean);
}

/** Brings the second place up to date: also what it missed while it was away. Its own old ones go by the same rule. */
async function copy(t) {
  const here = (await readdir(DIR)).filter((n) => NAME.test(n));
  const names = (list) => list.map((l) => l.slice(l.lastIndexOf("/") + 1)).filter((n) => NAME.test(n));
  // what the rule there would delete at once isn't sent again each day
  const there = names(await sftp(t, [`ls -1 ${t.DIR}`]));
  const old = new Set(surplus([...new Set([...here, ...there])]));
  const send = here.filter((n) => !there.includes(n) && !old.has(n)).sort();
  for (const n of send) {
    // a broken-off copy never has a backup's name
    await sftp(t, [`-rm ${t.DIR}/.part`, `put ${join(DIR, n)} ${t.DIR}/.part`, `rename ${t.DIR}/.part ${t.DIR}/${n}`]);
  }
  const gone = there.filter((n) => old.has(n));
  if (gone.length) await sftp(t, gone.map((n) => `-rm ${t.DIR}/${n}`));
  return send.length;
}

/** Writes a small file there, gives it another name and deletes it: all that a copy needs. */
async function tryPlace() {
  const t = await target();
  if (!t) return { ok: false, error: "No second place is set." };
  // rename doesn't replace a file, and a test before may have been cut off
  await sftp(t, [`ls -1 ${t.DIR}`, `-rm ${t.DIR}/.test`, `-rm ${t.DIR}/.test2`, `put ${join(ETC, "backup-target")} ${t.DIR}/.test`, `rename ${t.DIR}/.test ${t.DIR}/.test2`, `rm ${t.DIR}/.test2`]);
  return { ok: true };
}

async function writeState(s) {
  await mkdir(STATE, { recursive: true, mode: 0o700 });
  const f = await open(join(STATE, "last.tmp"), "w", 0o600);
  await f.writeFile(JSON.stringify(s) + "\n");
  await f.sync();
  await f.close();
  await rename(join(STATE, "last.tmp"), join(STATE, "last.json"));
}

const tidy = async () => { for (const n of surplus(await readdir(DIR))) await unlink(join(DIR, n)); };

/**
 * Too little space for a dump like the newest one: it would take the last of the card from the database, which then stops.
 * Returns the sentence about it, or null.
 */
async function full() {
  const newest = (await readdir(DIR)).filter((n) => NAME.test(n)).sort().pop();
  const s = await statfs(DIR);
  const free = Math.floor((s.bavail * s.bsize) / 1048576);
  const needed = 100 + Math.ceil(((newest ? (await stat(join(DIR, newest))).size : 0) * 1.3) / 1048576);
  return free < needed ? `there is not enough free space for a backup: ${free} MB, and it needs about ${needed} MB. Delete something, also old backups in ${DIR}` : null;
}

async function main(local) {
  const at = new Date().toISOString();
  // what a power cut left of mgmtctl's work
  for (const e of await readdir(DIR, { withFileTypes: true })) {
    if (!e.isDirectory() || !e.name.startsWith(".backup-")) continue;
    const s = await stat(join(DIR, e.name)).catch(() => null);
    if (s && Date.now() - s.mtimeMs > 3 * 3600_000) await rm(join(DIR, e.name), { recursive: true, force: true });
  }
  await tidy().catch(() => {}); // it is done again below, and says then what is wrong
  const little = await full();
  if (little) return { ok: false, at, error: little };
  const r = await run(process.execPath, ["--max-old-space-size=48", MGMTCTL, "backup"], JSON.stringify({ dir: DIR }),
    { env: { ...process.env, PATH: "/usr/lib/postgresql/17/bin:/usr/bin:/bin" } });
  let made;
  try {
    made = JSON.parse(r.out);
  } catch {
    made = { ok: false, error: `mgmtctl gave no answer: ${r.err.trim().split("\n").pop() || `exit code ${r.code}`}` };
  }
  if (!made.ok) return { ok: false, at, error: String(made.error) };
  let error = null;
  try {
    await tidy();
  } catch (err) {
    error = `The old backups can't be deleted: ${err.message}`;
  }
  // null: no second place, or not now
  let copied = null;
  if (!local) {
    try {
      const t = await target();
      if (t) {
        await copy(t);
        copied = true;
      }
    } catch (err) {
      copied = false;
      error = `The backup is on this board, but not at the second place: ${err.message}`;
    }
  }
  return { ok: error === null, at, file: made.file, bytes: made.bytes, copied, ...(error ? { error } : {}) };
}

const entry = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (entry && process.argv.includes("--test")) {
  const r = await tryPlace().catch((err) => ({ ok: false, error: err.message }));
  console.log(JSON.stringify(r));
  process.exitCode = r.ok ? 0 : 1;
} else if (entry) {
  const local = process.argv.includes("--local");
  const result = await main(local).catch((err) => ({ ok: false, at: new Date().toISOString(), error: err.message }));
  // the second place's last failure stays visible until it works again
  if (local) {
    const before = await readFile(join(STATE, "last.json"), "utf8").then(JSON.parse, () => null);
    if (before?.copied === false && result.ok) Object.assign(result, { copied: false, copyError: before.copyError ?? before.error });
  } else if (result.copied === false) result.copyError = result.error;
  await writeState(result).catch((err) => console.error(`the result can't be written: ${err.message}`));
  if (!result.ok) console.error(result.error);
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
