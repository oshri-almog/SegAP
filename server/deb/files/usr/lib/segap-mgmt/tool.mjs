/*
 * What is easier in JavaScript than in a shell, for segap-mgmt and ctl. Run as segapmanaguser.
 *
 *   pack <name...>         one line of standard input for each name -> a JSON object
 *   get <name>             a JSON object -> one of its values ("" for none)
 *   facts <name=value...>  {"name":value...}, with mgmtctl's status and the last backup: the answer to "status"
 *   show                   that answer -> text for people
 *   secrets <database>     tries every stored secret with the keys in secret.env -> "<readable> <unreadable>"
 *   fence                  ends with 0 if this process can't reach anything but this board
 */
import { execFile } from "node:child_process";
import dgram from "node:dgram";
import { readFileSync, statfsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";

const APP = "/usr/lib/segap-mgmt/app";
const ETC = "/etc/segap-mgmt";
const BACKUPS = "/var/backups/segap-mgmt";
const args = process.argv.slice(3);

async function input(limit = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const c of process.stdin) {
    size += c.length;
    if (size > limit) throw new Error("standard input is too long");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const mgmtctl = (verb) => new Promise((done) => {
  execFile(process.execPath, ["--max-old-space-size=48", join(APP, "api/dist/tools/mgmtctl.js"), verb], { timeout: 30_000 }, (_err, out) => {
    try {
      done(JSON.parse(out));
    } catch {
      done(null);
    }
  }).stdin.end();
});

async function facts() {
  const f = {};
  for (const a of args) {
    const [name, value] = [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)];
    f[name] = value === "true" ? true : value === "false" ? false : value;
  }
  const last = await readFile("/var/lib/segap-mgmt/backup/last.json", "utf8").then(JSON.parse, () => null);
  const files = [];
  for (const n of await readdir(BACKUPS).catch(() => [])) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.dump$/.test(n)) continue;
    const s = await stat(join(BACKUPS, n)).catch(() => null);
    if (s?.isFile()) files.push({ name: n, bytes: s.size, at: s.mtime.toISOString() });
  }
  files.sort((a, b) => b.at.localeCompare(a.at));
  let secondPlace = null;
  try {
    const t = parseEnv(readFileSync(join(ETC, "backup-target"), "utf8"));
    secondPlace = `${t.USER}@${t.HOST}:${t.DIR}`;
  } catch { /* none is set */ }
  let freeMb = null;
  try {
    const s = statfsSync("/var/lib/segap-mgmt");
    freeMb = Math.floor((s.bavail * s.bsize) / 1048576);
  } catch { /* not known */ }
  const details = f.database === "active" ? await mgmtctl("status") : null;
  const { ok: _ok, install: _install, ...server } = details ?? {};
  return { ok: true, ...f, freeMb, backup: { count: files.length, newest: files[0] ?? null, last, secondPlace }, details: details?.ok ? server : null };
}

const mb = (n) => (n >= 10 * 1048576 ? `${Math.round(n / 1048576)} MB` : `${(n / 1048576).toFixed(1)} MB`);
const when = (iso) => {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const DAY = 24 * 3600_000;

function show(s) {
  const out = [];
  const line = (name, text) => out.push(`${(name ? `${name}:` : "").padEnd(16)}${text}`);
  const d = s.details;
  out.push(`SegAP management server ${s.version}`);
  if (d?.server?.state === "ok") line("Server", `runs${d.server.phones === null ? "" : `, ${d.server.phones} device${d.server.phones === 1 ? "" : "s"} connected`}`);
  else if (s.server === "active" || s.server === "activating") line("Server", "starts, or can't start. See: sudo journalctl -u segap-mgmt");
  else line("Server", s.server === "failed" ? "has failed. See: sudo journalctl -u segap-mgmt" : "is off. To start it: sudo segap-mgmt start");
  line("At boot", s.enabled ? "starts by itself" : "stays off. To change that: sudo segap-mgmt enable");
  if (s.database !== "active") line("Database", s.server === "active" ? "doesn't run. See: sudo journalctl -u postgresql@17-segap" : "is off");
  else line("Database", d?.database?.ok === false ? d.database.error : "runs");
  if (s.rehearsal) {
    line("Rehearsal", "this is a copy for a look only. It reaches nothing but this board, and no device reaches it.");
  } else if (!s.tailscaleInstalled) {
    line("Tailscale", "isn't installed on this board, so nobody reaches the page. See: sudo segap-mgmt setup");
  } else {
    const t = d?.tailscale;
    if (t?.state === "Running") line("Tailscale", `connected${t.url ? `, ${t.url}` : ", but without HTTPS: see sudo segap-mgmt setup"}`);
    else if (t?.state === "NeedsLogin") line("Tailscale", "not logged in. Next: sudo segap-mgmt setup");
    else if (t?.state === "NeedsMachineAuth") line("Tailscale", "waits for an admin to approve this machine: https://login.tailscale.com/admin/machines");
    else line("Tailscale", s.server === "active" ? `doesn't answer${t?.state ? ` (${t.state})` : ""}. See: sudo journalctl -u segap-mgmt-tailscaled` : "is off");
  }
  if (d?.address) line("Page", d.address);
  if (d?.needsFirstAdmin) line("First admin", "there is none yet. Next: sudo segap-mgmt first-admin");
  const b = s.backup;
  if (!b.newest) line("Backups", "none yet. The first one comes at night; now: sudo segap-mgmt backup");
  else line("Backups", `${b.count}, the newest from ${when(b.newest.at)} (${mb(b.newest.bytes)})`);
  if (b.last && !b.last.ok) line("", `THE LAST ONE FAILED (${when(b.last.at)}): ${b.last.error}`);
  else if (b.newest && s.server === "active" && Date.now() - Date.parse(b.newest.at) > 3 * DAY) line("", "THE NEWEST ONE IS OLD. See: sudo journalctl -u segap-mgmt-backup");
  if (!b.secondPlace) line("Second place", "none: if the card fails, the backups are lost with it. Set one: sudo segap-mgmt backup-target");
  else line("Second place", `${b.secondPlace}${b.last?.copied === true ? `, up to date since ${when(b.last.at)}` : b.last?.copied === false && b.last.ok ? `. THE LAST COPY FAILED: ${b.last.copyError}` : ""}`);
  if (s.freeMb !== null) line("Free space", `${s.freeMb} MB${s.freeMb < 500 ? ". THAT IS LITTLE: the database stops when the card is full" : ""}`);
  if (s.kept) line("Restore", "one isn't finished, or an import. What to do: sudo segap-mgmt restore");
  if (s.left) line("Restore", "one was cut off while it loaded, and that part takes space. To delete it: sudo segap-mgmt restore");
  return out.join("\n");
}

/** Looks through every table for values as crypto.ts makes them. Files of firmware and the measurements have none. */
async function secrets(database) {
  const env = { ...parseEnv(readFileSync(join(ETC, "server.env"), "utf8")), ...parseEnv(readFileSync(join(ETC, process.env.SEGAP_SECRET_FILE || "secret.env"), "utf8")) };
  const { default: pg } = await import(`${APP}/node_modules/pg/lib/index.js`);
  const { decrypt } = await import(`${APP}/api/dist/crypto.js`);
  const { loadConfig } = await import(`${APP}/api/dist/config.js`);
  const cfg = loadConfig(env);
  const ring = { current: cfg.secretKey, old: cfg.oldSecretKeys };
  const url = new URL(env.DATABASE_URL.replace("@/", "@localhost/"));
  const db = new pg.Client({ host: url.searchParams.get("host"), port: Number(url.searchParams.get("port")), user: "segap", database });
  await db.connect();
  const tables = (await db.query(`select c.oid::int8 as id, c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relname not in ('spatial_ref_sys', 'firmware_images') and c.relname !~ '_samples$'`)).rows;
  let good = 0;
  let bad = 0;
  await db.query("begin read only");
  for (const { name } of tables) {
    await db.query(`declare c no scroll cursor for select t::text as x from public."${name.replaceAll('"', '""')}" t`);
    for (;;) {
      const { rows } = await db.query("fetch 200 from c");
      if (!rows.length) break;
      for (const r of rows) {
        for (const m of r.x.matchAll(/v1:[0-9a-f]{8}:[\w-]{16}:[\w-]{22}:[\w-]*/g)) {
          try {
            decrypt(ring, m[0]);
            good++;
          } catch {
            bad++;
          }
        }
      }
    }
    await db.query("close c");
  }
  await db.end();
  return `${good} ${bad}`;
}

/**
 * systemd's IPAddressDeny= refuses a packet with EPERM (a TCP connection would just wait). Without the kernel's support
 * systemd starts the service all the same and the packet leaves, to an address that exists nowhere.
 */
const fence = () => new Promise((done) => {
  const s = dgram.createSocket("udp4");
  s.send("x", 9, "192.0.2.1", (err) => { s.close(); done(err?.code === "EPERM"); });
});

switch (process.argv[2]) {
  case "pack": {
    const lines = (await input()).split("\n");
    console.log(JSON.stringify(Object.fromEntries(args.map((n, i) => [n, lines[i] ?? ""]))));
    break;
  }
  case "get": {
    let v;
    try {
      v = JSON.parse(await input())[args[0]];
    } catch { /* no answer: nothing to take out of it */ }
    console.log(v === undefined || v === null ? "" : String(v).replace(/[\u0000-\u001f\u007f-\u009f]/g, " "));
    break;
  }
  case "facts": console.log(JSON.stringify(await facts())); break;
  case "show": console.log(show(JSON.parse(await input())).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, " ")); break;
  case "secrets": console.log(await secrets(args[0])); break;
  case "fence": process.exitCode = (await fence()) ? 0 : 1; break;
  default: process.exitCode = 2;
}
