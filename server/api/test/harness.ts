/*
 * A server on a fresh database for one test file: real PostgreSQL + TimescaleDB + PostGIS
 * (docker-compose.dev.yml), real HTTP and WebSockets. TEST_DATABASE_URL overrides the dev database URL.
 */
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { fetchablePort } from "./fakes/ports.js";
import pg from "pg";
import WebSocket from "ws";
import { AgentHub } from "../src/agents/hub.js";
import { buildApp } from "../src/app.js";
import { onAudit } from "../src/audit.js";
import type { AppConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { createPool } from "../src/db.js";
import { Ingestor } from "../src/ingest.js";
import { LiveHub } from "../src/live.js";
import { migrate } from "../src/migrate.js";
import { Confirmer } from "../src/services/confirmer.js";
import { JobRunner } from "../src/services/jobs.js";
import type { TailscaleService } from "../src/tailscale/service.js";

export const ADMIN_URL = process.env["TEST_DATABASE_URL"] ?? "postgres://segap:segap-dev@127.0.0.1:55432/segap";
export const MIGRATIONS = new URL("../migrations", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

export interface TestDb {
  db: pg.Pool;
  name: string;
  /** Closes the pool and drops the database. */
  drop(): Promise<void>;
}

/** A fresh database `segap_test_<name>_<ts>` with the migrations in [migrationsDir] applied (default: all of them). */
export async function createTestDb(name: string, migrationsDir = MIGRATIONS): Promise<TestDb> {
  const dbName = `segap_test_${name}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const db = createPool(ADMIN_URL.replace(/\/[^/]+$/, `/${dbName}`));
  await migrate(db, migrationsDir);
  const drop = async () => {
    await db.end();
    const a = new pg.Client({ connectionString: ADMIN_URL });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await a.end();
  };
  return { db, name: dbName, drop };
}

export interface StartOptions {
  /** Builds ctx.tailscale (the /api/v1/tailscale routes answer 503 without it); stopped on close. */
  tailscale?: (ctx: Ctx) => TailscaleService;
}

export interface ApiResult {
  status: number;
  json: any;
  sid: string | undefined;
}

export interface TestServer {
  ctx: Ctx;
  base: string;
  /** Session tokens by a name the test chooses. */
  cookies: Record<string, string>;
  api(method: string, path: string, body?: unknown, who?: string | null, extra?: Record<string, string>): Promise<ApiResult>;
  close(): Promise<void>;
}

export async function startServer(name: string, cfgOver: Partial<AppConfig> = {}, opts: StartOptions = {}): Promise<TestServer> {
  const testDb = await createTestDb(name);
  const db = testDb.db;
  const cfg: AppConfig = {
    databaseUrl: "", secretKey: { id: "t1", key: randomBytes(32) }, oldSecretKeys: [], host: "127.0.0.1", port: 0,
    publicUrl: "https://segap-mgmt.example.ts.net", serverName: "Test server", allowSources: "any", secureCookies: false,
    webDir: "", logLevel: "warn", sessionHours: 1, dbWatchdogS: 0, ...cfgOver,
  };
  const agents = new AgentHub();
  const quiet = { info() {}, warn() {}, error: console.error };
  const ctx: Ctx = {
    db, cfg, agents, live: new LiveHub(db, agents, quiet), ingest: new Ingestor(db), ring: { current: cfg.secretKey, old: [] },
    setup: { token: "setup-token-123" }, log: quiet,
  };
  // not started: a test moves pending changes on with ctx.confirmer.tick()
  ctx.confirmer = new Confirmer({ db, ring: ctx.ring, agents, log: quiet, live: ctx.live });
  // not started either: a test moves jobs on with ctx.jobs.tick()
  ctx.jobs = new JobRunner({ db, ring: ctx.ring, agents, log: quiet, live: ctx.live });
  if (opts.tailscale) ctx.tailscale = opts.tailscale(ctx);
  const offAudit = onAudit((entry) => ctx.live.broadcast({ type: "audit", entry }));
  const app = await buildApp(ctx, { logger: false });
  await app.listen({ host: "127.0.0.1", port: await fetchablePort() });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const cookies: Record<string, string> = {};

  const api: TestServer["api"] = async (method, path, body, who = "admin", extra = {}) => {
    const headers: Record<string, string> = { ...extra };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET" && !("x-requested-with" in extra)) headers["x-requested-with"] = "segap-ui";
    if (who && cookies[who]) headers["cookie"] = `segap_sid=${cookies[who]}`;
    const res = await fetch(base + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    const sc = res.headers.get("set-cookie");
    const sid = sc ? /segap_sid=([^;]+)/.exec(sc)?.[1] : undefined;
    return { status: res.status, json, sid };
  };

  const close = async () => {
    offAudit();
    ctx.tailscale?.stop();
    agents.closeAll();
    await app.close();
    await testDb.drop();
  };
  return { ctx, base, cookies, api, close };
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface OpenSocket {
  ws: WebSocket;
  msgs: any[];
  /** Resolves with the close code. */
  closed: Promise<number>;
}

/** Opens a WebSocket; rejects with the HTTP status when the upgrade is refused. */
export function openSocket(url: string, headers: Record<string, string>): Promise<OpenSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const msgs: any[] = [];
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    ws.on("message", (m) => msgs.push(JSON.parse(m.toString())));
    ws.on("unexpected-response", (_q, r) => reject(new Error(String(r.statusCode))));
    ws.on("error", reject);
    ws.on("open", () => resolve({ ws, msgs, closed }));
  });
}
