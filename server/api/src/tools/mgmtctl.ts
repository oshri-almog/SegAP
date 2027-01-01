/*
 * mgmtctl: what someone at the server itself may do without logging in. One verb as the argument, its settings as one
 * JSON object on standard input (nothing secret is ever an argument), one JSON line as the answer:
 *
 *   status                               the server, its database, the first admin and Tailscale
 *   address                              the page's address
 *   first-admin {username, password}     creates the first admin; displayName is optional
 *   reset-password {username, password}  a new password for an admin; ends their sessions
 *   backup {dir}                         a checked copy of the database, without the secret key, as a new file in dir
 *   backups {dir}                        the copies in dir, the newest first
 *
 * {"ok":true,...} with exit code 0, or {"ok":false,"error":"<a sentence>"} with 1. Without dir, backup and backups use
 * MGMT_BACKUP_DIR. It never shows or asks for the secret key, and has no way to restore or delete anything.
 *
 * In Docker:         docker compose exec -T server node api/dist/tools/mgmtctl.js status
 * With the package:  /usr/lib/segap-mgmt/ctl status, which runs it as segapmanaguser; the settings then come from
 *                    /etc/segap-mgmt/server.env (config.ts withServerEnv).
 */
import { spawn } from "node:child_process";
import { mkdtemp, open, readdir, rename, rm, stat } from "node:fs/promises";
import http from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installTexts, usernameSchema, userPasswordSchema, type InstallKind } from "@segap/shared";
import { z } from "zod";
import { installOf, withServerEnv } from "../config.js";
import { createPool, type Db } from "../db.js";
import { countUsers, createFirstAdmin, resetAdminPassword } from "../services/admins.js";
import { TsHelper, TsUnavailable } from "../tailscale/helperclient.js";
import type { IpnStatus } from "../tailscale/types.js";

export type Answer = { ok: true; [k: string]: unknown } | { ok: false; error: string };

/** A refusal: its message is the answer's sentence. */
class Refused extends Error {}

/** More than any request needs. */
export const INPUT_LIMIT = 64 * 1024;
/** What backup writes, and what backups lists: also files with another name that end like this. */
const BACKUP_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.dump$/;

const credentials = { username: usernameSchema, password: userPasswordSchema };
const SCHEMAS = {
  "first-admin": z.strictObject({ ...credentials, displayName: z.string().trim().min(1).max(80).optional() }),
  "reset-password": z.strictObject(credentials),
  backup: z.strictObject({ dir: z.string().min(1).optional() }),
  backups: z.strictObject({ dir: z.string().min(1).optional() }),
};
/** The rules in words, by field: zod's own messages are for developers. */
const RULES: Record<string, string> = {
  username: "The user name needs 2 to 40 characters: letters, digits, dot, dash and underscore.",
  password: "The password needs 10 to 200 characters.",
  displayName: "The display name needs 1 to 80 characters.",
  dir: "dir must be a folder's name.",
};

export interface CtlOptions {
  env: NodeJS.ProcessEnv;
  /** Standard input's text; asked only for verbs that take settings. */
  input: () => Promise<string>;
  /** Default: a helper client for MGMT_TS_HELPER. */
  helper?: TsHelper | null;
  /** Default: new Date(). */
  now?: () => Date;
}

/** Runs [verb]; never throws. */
export async function runCtl(verb: string, o: CtlOptions): Promise<Answer> {
  const install = installOf(o.env);
  let db: Db | null = null;
  const database = () => (db ??= createPool(databaseUrl(o.env), () => {}, { max: 2, connectionTimeoutMillis: 10_000 }));
  try {
    switch (verb) {
      case "status": return await status(database(), o, install);
      case "address": return await address(o, install);
      case "first-admin": {
        const b = await settings("first-admin", o);
        const u = await createFirstAdmin(database(), { ...b, displayName: b.displayName ?? b.username }, { details: { tool: "mgmtctl" } });
        if (!u) throw new Refused("There is a user already. To give an admin a new password, use reset-password.");
        return { ok: true, username: u.username };
      }
      case "reset-password": {
        const b = await settings("reset-password", o);
        const u = await resetAdminPassword(database(), b.username, b.password, { details: { tool: "mgmtctl" } });
        if (u === "unknown") throw new Refused(`There is no user ${b.username}.`);
        if (u === "role") throw new Refused(`${b.username} isn't an admin. An admin changes this password on the page: Admin, Users.`);
        return { ok: true, username: u.username, disabled: u.disabled };
      }
      case "backup": return await backup(await folder("backup", o), o, install);
      case "backups": return { ok: true, ...(await backups(await folder("backups", o))) };
      default: throw new Refused("Use one of: status, address, first-admin, reset-password, backup, backups.");
    }
  } catch (err) {
    return { ok: false, error: sentence(err, install) };
  } finally {
    await (db as Db | null)?.end().catch(() => {});
  }
}

/* ---------------------------------------------------------------- input and errors */

function databaseUrl(env: NodeJS.ProcessEnv): string {
  const url = env["DATABASE_URL"];
  if (!url) throw new Refused("The server's settings can't be read: DATABASE_URL is missing.");
  return url;
}

async function settings<V extends keyof typeof SCHEMAS>(verb: V, o: CtlOptions): Promise<z.infer<(typeof SCHEMAS)[V]>> {
  const text = (await o.input()).trim();
  let json: unknown;
  try {
    json = text === "" ? {} : JSON.parse(text);
  } catch {
    // never JSON.parse's message: it quotes the input, and that has a password
    throw new Refused("Standard input must be one JSON object.");
  }
  const r = SCHEMAS[verb].safeParse(json);
  if (r.success) return r.data as z.infer<(typeof SCHEMAS)[V]>;
  const issue = r.error.issues[0]!;
  if (issue.code === "unrecognized_keys") throw new Refused(`${verb} doesn't know the setting ${issue.keys.map((k) => JSON.stringify(k.slice(0, 40))).join(", ")}.`);
  throw new Refused(RULES[String(issue.path[0] ?? "")] ?? "Standard input must be one JSON object.");
}

async function folder(verb: "backup" | "backups", o: CtlOptions): Promise<string> {
  const dir = (await settings(verb, o)).dir ?? o.env["MGMT_BACKUP_DIR"];
  if (!dir) throw new Refused(`${verb} needs a folder: {"dir":"/..."}.`);
  if (!isAbsolute(dir)) throw new Refused("dir must be a full path that starts with /.");
  const s = await stat(dir).catch((err: NodeJS.ErrnoException) => {
    throw new Refused(err.code === "EACCES" ? `The folder ${dir} can't be opened.` : `There is no folder ${dir}.`);
  });
  if (!s.isDirectory()) throw new Refused(`${dir} isn't a folder.`);
  return dir;
}

/** PostgreSQL and the system in words; everything else as it says, on one line. */
function sentence(err: unknown, install: InstallKind): string {
  if (err instanceof Refused) return err.message;
  const e = err as { code?: unknown; message?: unknown; errors?: unknown[] };
  // several addresses were tried: node puts the failures in a list and leaves the message empty
  const first = Array.isArray(e.errors) ? (e.errors[0] as { message?: unknown } | undefined) : undefined;
  const text = String(e.message || first?.message || err).replace(/\s+/g, " ").trim();
  switch (e.code) {
    case "42P01":
      return `The database is still empty: start the server once (${installTexts(install).restart}) and try again.`;
    case "ECONNREFUSED": case "ENOENT": case "ENOTFOUND": case "EAI_AGAIN": case "ETIMEDOUT": case "ECONNRESET": case "57P01": case "57P03":
      return `The database doesn't answer (${text}). Start it: ${installTexts(install).restart}.`;
    case "28000": case "28P01": case "3D000":
      return `The database refused the login (${text}).`;
    default:
      return /[.!?]$/.test(text) ? text : `${text}.`;
  }
}

/* ---------------------------------------------------------------- status, address */

/** Whether the server answers on its own port (app.ts /healthz): "ok", "no database", or "stopped" when nobody does. */
function health(env: NodeJS.ProcessEnv): Promise<{ state: "ok" | "no database" | "stopped"; phones: number | null }> {
  const host = env["MGMT_HOST"] || "127.0.0.1";
  const stopped = { state: "stopped" as const, phones: null };
  return new Promise((done) => {
    // a server on every address answers on this one
    const at = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
    const req = http.get({ host: at, port: Number(env["MGMT_PORT"] || 8080), path: "/healthz", agent: false, timeout: 5000 }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (s: string) => (text += s.slice(0, 1000)));
      res.on("error", () => done(stopped));
      res.on("end", () => {
        if (res.statusCode !== 200) return done({ state: "no database", phones: null });
        try {
          const phones = (JSON.parse(text) as { phones?: unknown }).phones;
          done({ state: "ok", phones: typeof phones === "number" ? phones : null });
        } catch {
          // another program on this port
          done(stopped);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => done(stopped));
  });
}

interface TsView {
  /** tailscaled's state; "unavailable" when it or tshelper doesn't answer, "not configured" without tshelper. */
  state: string;
  /** https://<name> while logged in, when the tailnet has HTTPS on. */
  url: string | null;
  error?: string;
}

async function tailscale(o: CtlOptions, install: InstallKind): Promise<TsView> {
  const socketPath = o.env["MGMT_TS_HELPER"]?.trim();
  const helper = o.helper !== undefined ? o.helper : socketPath ? new TsHelper({ socketPath, install }) : null;
  if (!helper) return { state: "not configured", url: null };
  try {
    const st: IpnStatus = await helper.status(false);
    const domain = st.BackendState === "Running" ? st.CertDomains?.[0] : undefined;
    return { state: st.BackendState, url: domain ? `https://${domain}` : null };
  } catch (err) {
    if (!(err instanceof TsUnavailable)) return { state: "unavailable", url: null };
    return { state: "unavailable", url: null, error: `${err.message} (${err.detail})` };
  }
}

const publicUrl = (env: NodeJS.ProcessEnv): string | null => env["MGMT_PUBLIC_URL"]?.trim().replace(/\/+$/, "") || null;

/** Works without a database and without the server: each part says for itself what is wrong. */
async function status(db: Db, o: CtlOptions, install: InstallKind): Promise<Answer> {
  const [server, ts, database] = await Promise.all([
    health(o.env),
    tailscale(o, install),
    countUsers(db).then(
      (n) => ({ ok: true as const, users: n?.users ?? 0, admins: n?.admins ?? 0 }),
      (err: unknown) => ({ ok: false as const, error: sentence(err, install) })),
  ]);
  return {
    ok: true, install, server, database,
    // null: not known while the database doesn't answer
    needsFirstAdmin: database.ok ? database.users === 0 : null,
    address: publicUrl(o.env), tailscale: ts,
  };
}

async function address(o: CtlOptions, install: InstallKind): Promise<Answer> {
  const ts = await tailscale(o, install);
  const url = publicUrl(o.env) ?? ts.url;
  if (!url) throw new Refused("The server has no address yet: MGMT_PUBLIC_URL isn't set.");
  // where it is published now, when that differs (a renamed machine): then MGMT_PUBLIC_URL needs a correction
  return { ok: true, url, ...(ts.url && ts.url.toLowerCase() !== url.toLowerCase() ? { publishedAs: ts.url } : {}), tailscale: ts.state };
}

/* ---------------------------------------------------------------- backup */

/** Runs a PostgreSQL program; its standard output is thrown away. Resolves when it ended well. */
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((done, fail) => {
    const p = spawn(cmd, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.setEncoding("utf8");
    p.stderr.on("data", (s: string) => (err = (err + s).slice(-8000)));
    p.on("error", fail);
    p.on("close", (code, signal) => {
      if (code === 0) return done();
      // the line with the reason; pg_dump's warnings about TimescaleDB's own tables come before it
      const why = err.split("\n").find((l) => /\berror:/.test(l))?.replace(/^.*?\berror:\s*/, "") ?? err.trim().split("\n").pop();
      fail(new Refused(`${cmd} failed: ${(why || signal || `exit code ${code}`).replace(/\s+/g, " ").replace(/\.$/, "")}.`));
    });
  });
}

/** segap-20270101-030000.dump, in UTC: names sort by time. */
const backupName = (d: Date) => `segap-${d.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}.dump`;

async function backup(dir: string, o: CtlOptions, install: InstallKind): Promise<Answer> {
  // a password in the URL goes into the environment: everyone on this computer can read a program's arguments
  const url = new URL(databaseUrl(o.env).replace(/^(postgres(?:ql)?:\/\/[^/@]*@)\//, "$1localhost/"));
  const socket = url.searchParams.get("host");
  const env: NodeJS.ProcessEnv = {
    PATH: o.env["PATH"], HOME: o.env["HOME"], LC_ALL: "C.UTF-8",
    PGHOST: socket ?? url.hostname, PGPORT: url.searchParams.get("port") ?? (url.port || "5432"),
    PGUSER: decodeURIComponent(url.username), PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGPASSWORD: url.password ? decodeURIComponent(url.password) : o.env["PGPASSWORD"],
  };
  const file = join(dir, backupName((o.now ?? (() => new Date()))()));
  if (await stat(file).then(() => true, () => false)) throw new Refused(`${file} is already there: try again in a second.`);
  // in a folder of its own (mode 0700) until it is complete and checked
  const tmp = await mkdtemp(join(dir, ".backup-")).catch((err: NodeJS.ErrnoException) => {
    throw new Refused(`The folder ${dir} can't be written (${err.code}).`);
  });
  try {
    const part = join(tmp, "segap.dump");
    await (await open(part, "wx", 0o600)).close();
    await run("pg_dump", ["-Fc", "--no-password", `--file=${part}`], env);
    await run("pg_restore", ["-l", part], env);
    const f = await open(part, "r+");
    try {
      // on the card before it counts as a backup
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(part, file);
    const s = await stat(file);
    return { ok: true, file, bytes: s.size, at: s.mtime.toISOString() };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || !(err as NodeJS.ErrnoException).syscall?.startsWith("spawn")) throw err;
    throw new Refused(install === "docker"
      ? "pg_dump isn't in the server's container. On the Docker host: docker compose exec -T db pg_dump -U segap -Fc segap > segap.dump"
      : "pg_dump isn't installed here. Install it: sudo apt install postgresql-client-17");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function backups(dir: string): Promise<{ dir: string; backups: { name: string; bytes: number; at: string }[] }> {
  const out: { name: string; bytes: number; at: string }[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (!e.isFile() || !BACKUP_FILE.test(e.name)) continue;
    // one that is deleted meanwhile is left out
    const s = await stat(join(dir, e.name)).catch(() => null);
    if (s) out.push({ name: e.name, bytes: s.size, at: s.mtime.toISOString() });
  }
  out.sort((a, b) => b.at.localeCompare(a.at) || b.name.localeCompare(a.name));
  return { dir, backups: out };
}

/* ---------------------------------------------------------------- the program */

/** Standard input to its end; nothing is waited for at a terminal. */
async function readInput(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of process.stdin as AsyncIterable<Buffer>) {
    size += c.length;
    if (size > INPUT_LIMIT) throw new Refused("Standard input is too long.");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Whether this file is the program being run (not imported by a test). */
function isEntry(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  const norm = (p: string) => {
    const s = resolve(p).replace(/\.[cm]?[jt]s$/, "");
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  return norm(arg) === norm(fileURLToPath(import.meta.url));
}

if (isEntry()) {
  const args = process.argv.slice(2);
  // a second argument could be a password: refused, and not repeated
  const answer: Promise<Answer> = args.length > 1
    ? Promise.resolve({ ok: false, error: "Only the verb is an argument: settings come as JSON on standard input." })
    : runCtl(args[0] ?? "", { env: withServerEnv(), input: readInput });
  void answer.then((a) => {
    process.exitCode = a.ok ? 0 : 1;
    // stdin may still be open (an error before its end)
    process.stdout.write(JSON.stringify(a) + "\n", () => process.exit());
  });
}
