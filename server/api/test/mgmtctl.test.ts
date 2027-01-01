/*
 * tools/mgmtctl.ts: the one-line answers, the rules for names and passwords, the first admin and a password reset in the
 * database as the API leaves them, backup with a real pg_dump (when this computer has one) and with fake ones, and the
 * program itself as `docker compose exec` and the package's ctl start it. Needs the dev database.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHelperServer } from "../src/tailscale/helper.js";
import { LocalApi } from "../src/tailscale/localapi.js";
import { runCtl, type Answer } from "../src/tools/mgmtctl.js";
import { fetchablePort, listenFetchable } from "./fakes/ports.js";
import { startFakeTailscaled, testSocketPath } from "./fakes/tailscaled.js";
import { ADMIN_URL, createTestDb, startServer, type TestDb, type TestServer } from "./harness.js";

// made-up test passwords
const PASSWORD = "test-only-first-password";
const SECOND = "test-only-second-password";

const posix = process.platform !== "win32";
const cleanup: (() => unknown)[] = [];
afterAll(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "segap-ctl-"));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

let s: TestServer;
let dbUrl: string;
let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  s = await startServer("mgmtctl");
  cleanup.push(() => s.close());
  const name = (await s.ctx.db.query("SELECT current_database() AS n")).rows[0].n as string;
  dbUrl = ADMIN_URL.replace(/\/[^/]+$/, `/${name}`);
  env = { PATH: process.env["PATH"], DATABASE_URL: dbUrl, MGMT_PUBLIC_URL: "https://segap-mgmt.example.ts.net/", MGMT_HOST: "127.0.0.1",
    MGMT_PORT: new URL(s.base).port };
});

const ctl = (verb: string, body?: unknown, over: NodeJS.ProcessEnv = {}): Promise<Answer> =>
  runCtl(verb, { env: { ...env, ...over }, input: async () => (body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)) });
const refused = async (a: Promise<Answer>): Promise<string> => {
  const r = await a;
  expect(r.ok).toBe(false);
  expect(Object.keys(r)).toEqual(["ok", "error"]);
  return (r as { error: string }).error;
};

describe("input", () => {
  it("one of six verbs; no way to restore, to delete or to see the key", async () => {
    for (const verb of ["", "restore", "show-key", "delete", "shell", "constructor"]) {
      expect(await refused(ctl(verb)), verb).toBe("Use one of: status, address, first-admin, reset-password, backup, backups.");
    }
  });

  it("the API's rules for names and passwords, in plain sentences, and never the password in an answer", async () => {
    expect(await refused(ctl("first-admin", { username: "a", password: PASSWORD }))).toMatch(/^The user name needs 2 to 40 characters/);
    expect(await refused(ctl("first-admin", { username: "with space", password: PASSWORD }))).toMatch(/^The user name needs/);
    expect(await refused(ctl("first-admin", { username: "admin", password: "too-short" }))).toBe("The password needs 10 to 200 characters.");
    expect(await refused(ctl("first-admin", { username: "admin" }))).toBe("The password needs 10 to 200 characters.");
    expect(await refused(ctl("reset-password", { username: "admin", password: PASSWORD, role: "admin" }))).toBe('reset-password doesn\'t know the setting "role".');
    for (const bad of [`{"username":"admin","password":"${PASSWORD}"`, "[]", "3", `"${PASSWORD}"`]) {
      const e = await refused(ctl("first-admin", bad));
      expect(e).toBe("Standard input must be one JSON object.");
    }
    expect((await s.ctx.db.query("SELECT count(*)::int AS n FROM users")).rows[0].n).toBe(0);
  });
});

describe("first admin and password reset", () => {
  it("creates the first admin once; the login works and the setup page is done", async () => {
    expect(await ctl("status")).toMatchObject({ ok: true, needsFirstAdmin: true, database: { ok: true, users: 0, admins: 0 } });
    expect(await ctl("first-admin", { username: "Boss", password: PASSWORD })).toEqual({ ok: true, username: "Boss" });
    expect(await refused(ctl("first-admin", { username: "other", password: PASSWORD }))).toMatch(/^There is a user already\./);
    expect((await s.api("GET", "/api/v1/setup/status")).json).toEqual({ needsSetup: false });
    const setup = await s.api("POST", "/api/v1/setup", { token: "setup-token-123", username: "other", password: PASSWORD, displayName: "Other" }, null);
    expect(setup.status).toBe(403);
    const r = await s.api("POST", "/api/v1/auth/login", { username: "boss", password: PASSWORD }, null);
    expect(r).toMatchObject({ status: 200, json: { user: { username: "Boss", displayName: "Boss", role: "admin" } } });
    s.cookies["admin"] = r.sid!;
    const log = (await s.api("GET", "/api/v1/audit?limit=50")).json.entries as { action: string; summary: string; details: unknown }[];
    expect(log.find((e) => e.action === "setup")).toMatchObject({ summary: "first admin Boss", details: { tool: "mgmtctl" } });
    expect(JSON.stringify(log)).not.toContain(PASSWORD);
  });

  it("resets an admin's password, ends every session of theirs, and writes it down", async () => {
    expect((await s.api("GET", "/api/v1/auth/me")).status).toBe(200);
    expect(await ctl("reset-password", { username: "BOSS", password: SECOND })).toEqual({ ok: true, username: "Boss", disabled: false });
    expect((await s.api("GET", "/api/v1/auth/me")).status).toBe(401);
    expect((await s.api("POST", "/api/v1/auth/login", { username: "Boss", password: PASSWORD }, null)).status).toBe(401);
    const r = await s.api("POST", "/api/v1/auth/login", { username: "Boss", password: SECOND }, null);
    expect(r.status).toBe(200);
    s.cookies["admin"] = r.sid!;
    const log = (await s.api("GET", "/api/v1/audit?limit=50")).json.entries as { action: string; summary: string; user: unknown }[];
    expect(log.find((e) => e.action === "user.update")).toMatchObject({ summary: "Boss: password reset", user: null, details: { tool: "mgmtctl" } });
  });

  it("only an admin's: an unknown user and a viewer are refused", async () => {
    expect(await refused(ctl("reset-password", { username: "nobody", password: SECOND }))).toBe("There is no user nobody.");
    expect((await s.api("POST", "/api/v1/users", { username: "viewer", displayName: "V", role: "viewer", password: PASSWORD })).status).toBe(200);
    expect(await refused(ctl("reset-password", { username: "viewer", password: SECOND }))).toMatch(/^viewer isn't an admin\./);
    expect((await s.api("POST", "/api/v1/auth/login", { username: "viewer", password: PASSWORD }, null)).status).toBe(200);
  });
});

describe("status and address", () => {
  it("the running server, its database and its address", async () => {
    expect(await ctl("status")).toEqual({
      ok: true, install: "docker", server: { state: "ok", phones: 0 }, database: { ok: true, users: 2, admins: 1 }, needsFirstAdmin: false,
      address: "https://segap-mgmt.example.ts.net", tailscale: { state: "not configured", url: null },
    });
    expect(await ctl("address")).toEqual({ ok: true, url: "https://segap-mgmt.example.ts.net", tailscale: "not configured" });
    expect(await refused(ctl("address", undefined, { MGMT_PUBLIC_URL: "" }))).toMatch(/^The server has no address yet/);
  });

  it("still answers when nothing runs, and says how to start it, in the words of the installation", async () => {
    const gone = { DATABASE_URL: `postgres://segap@127.0.0.1:${await fetchablePort()}/segap`, MGMT_PORT: String(await fetchablePort()),
      MGMT_TS_HELPER: testSocketPath("ctl-none") };
    const docker = await ctl("status", undefined, gone);
    expect(docker).toMatchObject({ ok: true, server: { state: "stopped" }, needsFirstAdmin: null, database: { ok: false }, tailscale: { state: "unavailable" } });
    expect((docker["database" as never] as { error: string }).error).toMatch(/^The database doesn't answer \(.+\)\. Start it: docker compose up -d\.$/);
    const deb = await ctl("status", undefined, { ...gone, MGMT_INSTALL: "deb" });
    expect((deb["database" as never] as { error: string }).error).toMatch(/Start it: sudo segap-mgmt restart\.$/);
    expect(await refused(ctl("first-admin", { username: "admin", password: PASSWORD }, gone))).toMatch(/^The database doesn't answer/);
  });

  it("a server without its database, and another program on its port", async () => {
    let code = 500;
    const other = http.createServer((_q, r) => r.writeHead(code).end("hello"));
    const port = String(await listenFetchable(other));
    cleanup.push(() => new Promise((r) => other.close(r)));
    expect(await ctl("status", undefined, { MGMT_PORT: port })).toMatchObject({ server: { state: "no database", phones: null } });
    code = 200;
    expect(await ctl("status", undefined, { MGMT_PORT: port })).toMatchObject({ server: { state: "stopped" } });
  });

  it("Tailscale through the helper: where the page is published, never a login link", async () => {
    const ts = await startFakeTailscaled({ state: "Running", haveNodeKey: true });
    const helper = createHelperServer({ local: new LocalApi({ socketPath: ts.path }), log: () => {} });
    const path = testSocketPath("ctl");
    await new Promise<void>((r) => helper.listen(path, () => r()));
    cleanup.push(async () => {
      helper.closeAllConnections();
      await new Promise((r) => helper.close(r));
      await ts.close();
    });
    const over = { MGMT_TS_HELPER: path };
    expect(await ctl("address", undefined, over)).toEqual({
      ok: true, url: "https://segap-mgmt.example.ts.net", publishedAs: "https://segap-mgmt.tail0000.ts.net", tailscale: "Running" });
    expect(await ctl("address", undefined, { ...over, MGMT_PUBLIC_URL: "" })).toEqual({ ok: true, url: "https://segap-mgmt.tail0000.ts.net", tailscale: "Running" });
    ts.state = "NeedsLogin";
    ts.authUrl = "https://login.tailscale.com/a/" + "f4k3l1nk0123";
    const st = await ctl("status", undefined, over);
    expect(st).toMatchObject({ tailscale: { state: "NeedsLogin", url: null } });
    expect(JSON.stringify(st)).not.toContain("f4k3l1nk0123");
  });

  it("a database the server never started on: start it once", async () => {
    const empty: TestDb = await createTestDb("mgmtctl_empty", tempDir());
    cleanup.push(() => empty.drop());
    const over = { DATABASE_URL: ADMIN_URL.replace(/\/[^/]+$/, `/${empty.name}`), MGMT_INSTALL: "deb" };
    expect(await refused(ctl("first-admin", { username: "admin", password: PASSWORD }, over)))
      .toBe("The database is still empty: start the server once (sudo segap-mgmt restart) and try again.");
  });
});

describe("backup", () => {
  const hasPgDump = spawnSync("pg_dump", ["--version"]).status === 0;
  /** A folder with programs of these names and contents, as the only PATH besides the system's shell. */
  const fakePath = (files: Record<string, string>) => {
    const d = tempDir();
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(d, name), `#!/bin/sh\n${text}\n`);
      chmodSync(join(d, name), 0o755);
    }
    return d;
  };
  const FAKE_DUMP = 'for a; do case $a in --file=*) echo dump >"${a#--file=}";; esac; done';

  it("needs a folder with a full path", async () => {
    expect(await refused(ctl("backup"))).toBe('backup needs a folder: {"dir":"/..."}.');
    expect(await refused(ctl("backups", { dir: "here" }))).toBe("dir must be a full path that starts with /.");
    expect(await refused(ctl("backups", { dir: join(tempDir(), "gone") }))).toMatch(/^There is no folder /);
  });

  it("says that pg_dump isn't there, and leaves nothing behind", async () => {
    const dir = tempDir();
    expect(await refused(ctl("backup", { dir }, { PATH: tempDir() }))).toMatch(/^pg_dump isn't in the server's container\. On the Docker host: docker compose exec -T db pg_dump/);
    expect(await refused(ctl("backup", { dir }, { PATH: tempDir(), MGMT_INSTALL: "deb" }))).toMatch(/^pg_dump isn't installed here\./);
    expect(readdirSync(dir)).toEqual([]);
  });

  it.runIf(posix)("a dump that fails, or can't be read back, is no backup", async () => {
    const dir = tempDir();
    const broken = fakePath({ pg_dump: 'echo "pg_dump: warning: circular" >&2; echo "pg_dump: error: No space left on device" >&2; exit 1', pg_restore: "exit 0" });
    expect(await refused(ctl("backup", { dir }, { PATH: `${broken}:/bin:/usr/bin` }))).toBe("pg_dump failed: No space left on device.");
    const unreadable = fakePath({ pg_dump: FAKE_DUMP, pg_restore: 'echo "pg_restore: error: input file is too short" >&2; exit 1' });
    expect(await refused(ctl("backup", { dir }, { PATH: `${unreadable}:/bin:/usr/bin` }))).toBe("pg_restore failed: input file is too short.");
    expect(readdirSync(dir)).toEqual([]);
  });

  it.runIf(posix)("keeps the database's password out of the arguments", async () => {
    const dir = tempDir();
    const seen = join(tempDir(), "seen");
    const spy = fakePath({ pg_dump: `echo "$*|$PGHOST|$PGPORT|$PGUSER|$PGDATABASE|$PGPASSWORD|$MGMT_SECRET_KEY" >${seen}\n${FAKE_DUMP}`, pg_restore: "exit 0" });
    const over = { PATH: `${spy}:/bin:/usr/bin`, MGMT_SECRET_KEY: "test-only-not-a-key" };
    const { readFileSync } = await import("node:fs");
    expect((await ctl("backup", { dir }, { ...over, DATABASE_URL: "postgres://segap:p%40ss@db.example:6000/segap" })).ok).toBe(true);
    const line = readFileSync(seen, "utf8").trim().split("|");
    expect(line[0]).not.toContain("p@ss");
    expect(line.slice(1)).toEqual(["db.example", "6000", "segap", "segap", "p@ss", ""]);
    // the package's address: a socket's folder, no password
    expect((await ctl("backup", { dir: tempDir() }, { ...over, DATABASE_URL: "postgresql://segap@/segap?host=/run/postgresql&port=5433" })).ok).toBe(true);
    expect(readFileSync(seen, "utf8").trim().split("|").slice(1)).toEqual(["/run/postgresql", "5433", "segap", "segap", "", ""]);
  });

  it.runIf(hasPgDump)("a real dump: complete, readable, only for its owner, and listed", async () => {
    const dir = tempDir();
    const r = await ctl("backup", undefined, { MGMT_BACKUP_DIR: dir });
    expect(r).toMatchObject({ ok: true, file: expect.stringMatching(/\/segap-\d{8}-\d{6}\.dump$/), bytes: expect.any(Number) });
    const file = (r as unknown as { file: string }).file;
    if (posix) expect(statSync(file).mode & 0o777).toBe(0o600);
    const list = spawnSync("pg_restore", ["-l", file], { encoding: "utf8" });
    expect(list.stdout).toMatch(/TABLE DATA public users /);
    expect(readdirSync(dir)).toHaveLength(1);
    expect(await ctl("backups", { dir })).toMatchObject({ ok: true, dir, backups: [{ name: file.split("/").pop(), bytes: statSync(file).size }] });
  });

  it("lists the newest first, and nothing but backups", async () => {
    const dir = tempDir();
    for (const [name, t] of [["segap-20270101-030000.dump", 1000], ["monthly-2026-12.dump", 500], ["segap-20270102-030000.dump", 2000]] as const) {
      writeFileSync(join(dir, name), "x");
      utimesSync(join(dir, name), t, t);
    }
    writeFileSync(join(dir, "notes.txt"), "x");
    mkdirSync(join(dir, ".backup-abc"));
    mkdirSync(join(dir, "folder.dump"));
    const r = (await ctl("backups", { dir })) as unknown as { backups: { name: string }[] };
    expect(r.backups.map((b) => b.name)).toEqual(["segap-20270102-030000.dump", "segap-20270101-030000.dump", "monthly-2026-12.dump"]);
  });
});

describe("the program", () => {
  const apiDir = fileURLToPath(new URL("..", import.meta.url));
  function program(args: string[], input: string, e: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise((done) => {
      const p = spawn(process.execPath, ["--import", "tsx", "src/tools/mgmtctl.ts", ...args], {
        cwd: apiDir, env: { ...(posix ? {} : process.env), PATH: process.env["PATH"], ...e }, stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
      p.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
      p.on("close", (code) => done({ code, out, err }));
      p.stdin.on("error", () => {});
      p.stdin.end(input);
    });
  }

  it("one JSON line; 0 or 1; the verb is the only argument", async () => {
    const good = await program(["address"], "", { DATABASE_URL: dbUrl, MGMT_PUBLIC_URL: "https://segap-mgmt.example.ts.net" });
    expect(good).toEqual({ code: 0, out: '{"ok":true,"url":"https://segap-mgmt.example.ts.net","tailscale":"not configured"}\n', err: "" });
    const bad = await program(["reset-password"], JSON.stringify({ username: "nobody", password: PASSWORD }), { DATABASE_URL: dbUrl });
    expect(bad).toEqual({ code: 1, out: '{"ok":false,"error":"There is no user nobody."}\n', err: "" });
    const args = await program(["reset-password", "Boss", PASSWORD], "", { DATABASE_URL: dbUrl });
    expect(args.code).toBe(1);
    expect(args.out).not.toContain(PASSWORD);
    const long = await program(["first-admin"], "x".repeat(70_000), { DATABASE_URL: dbUrl });
    expect(long).toMatchObject({ code: 1, out: '{"ok":false,"error":"Standard input is too long."}\n' });
  });
});
