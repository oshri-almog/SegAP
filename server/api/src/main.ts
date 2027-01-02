/*
 * Entry point: settings, database, migrations, first-run setup token, the HTTP server, Admin -> Tailscale (its
 * monitor) and the local console (localConsole.ts).
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { installTexts } from "@segap/shared";
import { AgentHub } from "./agents/hub.js";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import type { Ctx } from "./context.js";
import { newToken } from "./crypto.js";
import { installProcessHandlers } from "./background.js";
import { createPool, exec, one } from "./db.js";
import { startEnrollKeySweeper } from "./enrollKeys.js";
import { Ingestor } from "./ingest.js";
import { LiveHub } from "./live.js";
import { buildLocalConsole, localConsoleAddress, writeConsoleCode } from "./localConsole.js";
import { migrate } from "./migrate.js";
import { onAudit } from "./audit.js";
import { buildPublicEnroll } from "./publicEnroll.js";
import { FUNNEL_BACKEND_PORT, LOOPBACK } from "./tailscale/funnel.js";
import { secureStoredConfigs } from "./services/configs.js";
import { applyRetention, getSettings } from "./services/settings.js";
import { tidyMachines } from "./services/machines.js";
import { setRound } from "./services/configsets.js";
import { startLinuxUserSweeper } from "./services/linuxusers.js";
import { ScheduleRunner } from "./services/schedules.js";
import { Confirmer } from "./services/confirmer.js";
import { offerAgain } from "./services/updates.js";
import { JobRunner } from "./services/jobs.js";
import { RemotePoller } from "./services/poller.js";
import { TsHelper } from "./tailscale/helperclient.js";
import { createTailscaleService } from "./tailscale/service.js";
import { reencryptTailscaleSecrets } from "./tailscale/store.js";
import { TailscaleApi } from "./tailscale/tsapi.js";
import { DbWatchdog } from "./watchdog.js";

const here = dirname(fileURLToPath(import.meta.url));

async function main() {
  const cfg = loadConfig();
  if (!cfg.webDir) cfg.webDir = resolve(here, "../../web/dist");
  const db = createPool(cfg.databaseUrl, (err) => ctx.log.warn({ err }, "idle database connection lost"));
  const agents = new AgentHub();
  const live = new LiveHub(db, agents);
  const ctx: Ctx = {
    db, cfg, agents, live,
    ring: { current: cfg.secretKey, old: cfg.oldSecretKeys },
    ingest: new Ingestor(db),
    setup: { token: null },
    log: console as unknown as Ctx["log"],
  };
  installProcessHandlers(() => ctx.log);
  const app = await buildApp(ctx);
  ctx.log = app.log;
  live.log = app.log;
  // without MGMT_TS_HELPER there is no Tailscale control; the Tailscale API features still work
  const tailscale = createTailscaleService({
    db, ring: ctx.ring, log: app.log, publicUrl: cfg.publicUrl,
    helper: cfg.tsHelper ? new TsHelper({ socketPath: cfg.tsHelper, install: cfg.install }) : null,
    api: new TailscaleApi({ baseUrl: cfg.tsApiUrl }),
    // the package's tailscaled has no network interface; a tailnet address here is the computer's own Tailscale,
    // another machine than this server
    ...(cfg.install === "deb" ? { plainTailscaled: true, ifaces: () => ({}) } : {}),
  });
  ctx.tailscale = tailscale;

  // the database may still be starting (docker compose)
  for (let i = 1; ; i++) {
    try {
      await db.query("SELECT 1");
      break;
    } catch (e) {
      if (i >= 30) throw e;
      app.log.info(`waiting for the database (${(e as Error).message})`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const applied = await migrate(db, join(here, "../migrations"), (m) => app.log.info(m));
  if (applied.length) await applyRetention(db, await getSettings(db));
  // secrets left in clear in stored configs (a secret field found later) and revision ids of older rows
  const secured = await secureStoredConfigs(db, ctx.ring);
  if (secured.encrypted || secured.revIds) app.log.info(secured, "stored configurations secured");
  // the Tailscale API credential and auth key, after a MGMT_SECRET_KEY rotation
  const reencrypted = await reencryptTailscaleSecrets(db, ctx.ring, app.log);
  if (reencrypted) app.log.info(`Tailscale secrets re-encrypted with the current key: ${reencrypted}`);
  // no phone is connected to a server that just started
  await exec(db, "UPDATE devices SET online = false WHERE online");

  const users = await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM users");
  if ((users?.n ?? 0) === 0) ctx.setup.token = newToken().slice(0, 24);
  onAudit((entry) => live.broadcast({ type: "audit", entry }));

  ctx.poller = new RemotePoller(db, ctx.ring, agents, ctx.ingest, (ids) => void live.pushNodes(ids), app.log);
  ctx.poller.start();
  // changes applied with a revert timer, firmware waiting for its verify (HaLowRouter 1.9 signed management)
  ctx.confirmer = new Confirmer({ db, ring: ctx.ring, agents, log: app.log, live });
  ctx.confirmer.start();
  // jobs over several units (network changes, templates in waves, rotations, rollouts); they survive a restart
  ctx.jobs = new JobRunner({ db, ring: ctx.ring, agents, log: app.log, live });
  ctx.jobs.start();
  tailscale.start();

  await app.listen({ host: cfg.host, port: cfg.port });
  app.log.info(`SegAP management server on ${cfg.host}:${cfg.port} (sources: ${cfg.allowSources}, public URL ${cfg.publicUrl})`);

  const publicApp = await startPublicEnroll(ctx);
  const stopSweeper = startEnrollKeySweeper(ctx);
  const stopLinuxUsers = startLinuxUserSweeper(ctx);
  const consoleApp = await startLocalConsole(ctx);
  if (ctx.setup.token) {
    const alt = consoleApp ? " (or the local console, see above)" : "";
    const cli = cfg.install === "deb" ? "No users yet. Run sudo segap-mgmt first-admin, or open" : "No users yet. Open";
    app.log.warn(`${cli} ${cfg.publicUrl}/setup once this server is on the tailnet${alt} and use the setup token: ${ctx.setup.token}`);
  }

  // a server left in a dead network namespace (the tailscale container restarted by Docker) only notices that
  // the database is gone: exit, and the restart policy brings it back in the current one (watchdog.ts). With the
  // package systemd starts the database, if that is what ended, and the server again.
  const watchdog = cfg.dbWatchdogS > 0
    ? new DbWatchdog({
        check: () => db.query("SELECT 1"), everyMs: Math.min(30_000, Math.ceil(cfg.dbWatchdogS * 1000 / 3)), timeoutMs: 10_000, maxDownMs: cfg.dbWatchdogS * 1000, log: app.log,
        onDead: (ms, err) => {
          app.log.error({ err }, `the database has not answered for ${Math.round(ms / 1000)} s: exiting so that ${cfg.install === "deb" ? "systemd restarts the server" : "the container restarts"}`);
          process.exit(1);
        },
      })
    : null;
  watchdog?.start();

  // SegAP's Tailscale machines: names, routes, stale machines, the address plan's auto-approver (NODE-NAMING.md)
  const tidyEvery = setInterval(() => {
    tidyMachines(ctx, null).then((r) => {
      if (r.errors.length) app.log.warn({ errors: r.errors }, "SegAP machines: some changes failed");
    }, (err: unknown) => app.log.warn({ err }, "SegAP machines round failed"));
  }, 10 * 60_000);
  tidyEvery.unref();

  // config sets (CONFIG-SETS.md 1.4): devices in drift or waiting that are online, and the HaLow units' round
  const setEvery = setInterval(() => {
    setRound(ctx).catch((err: unknown) => app.log.warn({ err }, "config set round failed"));
  }, 5 * 60_000);
  setEvery.unref();
  // firmware for ESP32 devices: what they are offered has the time zone's offset in it, which summer time changes
  const offerEvery = setInterval(() => {
    offerAgain(ctx).catch((err: unknown) => app.log.warn({ err }, "offering firmware failed"));
  }, 60 * 60_000);
  offerEvery.unref();
  // the sets' schedules, checked every minute (CONFIG-SETS.md 3)
  const schedules = new ScheduleRunner(ctx);
  schedules.start();

  const stop = async (sig: string) => {
    app.log.info(`${sig}: shutting down`);
    clearInterval(tidyEvery);
    clearInterval(setEvery);
    clearInterval(offerEvery);
    schedules.stop();
    ctx.poller?.stop();
    ctx.confirmer?.stop();
    ctx.jobs?.stop();
    tailscale.stop();
    watchdog?.stop();
    stopSweeper();
    stopLinuxUsers();
    agents.closeAll();
    await publicApp?.close().catch(() => {});
    await consoleApp?.close().catch(() => {});
    await app.close().catch(() => {});
    await exec(db, "UPDATE devices SET online = false WHERE online").catch(() => {});
    await db.end().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

/**
 * The public enrollment listener (publicEnroll.ts) on 127.0.0.1:8082 (FUNNEL_BACKEND_PORT, fixed: tshelper points the
 * Funnel there; with the package on MGMT_HOST, see tailscale/funnel.ts backendHost): what Tailscale Funnel reaches while
 * public enrollment is on (it answers 404 while it is off). A failure is logged, never fatal.
 */
async function startPublicEnroll(ctx: Ctx): Promise<FastifyInstance | null> {
  const port = FUNNEL_BACKEND_PORT;
  const host = ctx.cfg.install === "deb" ? ctx.cfg.host : LOOPBACK;
  let app: FastifyInstance | null = null;
  try {
    app = await buildPublicEnroll(ctx);
    await app.listen({ host, port });
  } catch (err) {
    ctx.log.error({ err }, `Public enrollment off: it could not listen on ${host}:${port}`);
    await app?.close().catch(() => {});
    return null;
  }
  ctx.log.info(`Public enrollment listener on ${host}:${port} (published through Tailscale Funnel only when turned on in Admin -> Tailscale)`);
  return app;
}

/**
 * The local console (localConsole.ts), when MGMT_LOCAL_PORT is set: a new console code, written for tscheck and
 * logged with the link, and the listener on eth0. Any failure is logged, never fatal: the main server runs on.
 */
async function startLocalConsole(ctx: Ctx): Promise<FastifyInstance | null> {
  const { cfg, log } = ctx;
  const port = cfg.localPort ?? 0;
  if (port <= 0) return null;
  const at = localConsoleAddress(cfg);
  if ("error" in at) {
    log.warn(`Local console off: ${at.error}`);
    return null;
  }
  const code = newToken();
  await writeConsoleCode(code, cfg.consoleCodeFile).catch((err) => log.warn({ err }, "could not write the console code for tscheck (it is in this log)"));
  let consoleApp: FastifyInstance | null = null;
  try {
    consoleApp = await buildLocalConsole(ctx, { code });
    await consoleApp.listen({ host: at.host, port });
  } catch (err) {
    log.error({ err }, `Local console off: it could not listen on ${at.host}:${port}`);
    await consoleApp?.close().catch(() => {});
    return null;
  }
  const how = `To use it${cfg.install === "deb" ? " from another computer" : ""}: ${installTexts(cfg.install).consoleStart}`;
  log.warn(`Local console on ${at.host}:${port}. ${how}, then open ${cfg.localUrl ?? "http://127.0.0.1:8081"}/#code=${code}`);
  return consoleApp;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
