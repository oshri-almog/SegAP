/*
 * The local console: a second listener for when the tailnet UI is out of reach (this server logged out of
 * Tailscale, waiting for approval, or a first run). Only the Tailscale settings and what logging in needs.
 *
 * - Off unless the console service runs: `docker compose --profile console up -d console` publishes
 *   127.0.0.1:8081 on the Docker host and forwards it here (tools/consoleproxy.ts). This listener is on eth0's
 *   IPv4 address in the shared network namespace: never 0.0.0.0, so never on tailscale0, and not on loopback,
 *   where `tailscale serve` points.
 * - Anything that can reach the published port (on Docker Desktop, every container, through host.docker.internal)
 *   arrives from the forwarder's address, so the gate is the console code, not the network. The server makes a
 *   new code at every start, logs it and writes it to CONSOLE_CODE_FILE for tscheck. Login and setup need it in
 *   the x-segap-console-code header: checked first, before the body is read and before the rate limiter, so
 *   without it nobody reaches a password check or uses up the login limit.
 * - The package (MGMT_INSTALL=deb) has no console service and no namespace of its own: the listener is always there,
 *   on 127.0.0.77 (MGMT_LOCAL_HOST). Its tailscaled passes connections to the machine's tailnet address on to 127.0.0.1
 *   (userspace networking), where nothing of the server listens. Programs of the board do reach it: the gate is the
 *   same code.
 * - Only Host names 127.x.x.x, localhost and [::1] are served (a page on another name cannot rebind to it).
 * - Admins only, with sessions of their own (cookie segap_local_sid, scope "local", 2 h, not Secure: plain http on
 *   loopback). Routes: setup, login, logout, me, /api/v1/tailscale/* and the UI; no agent routes, no live socket,
 *   no password change.
 */
import { readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify, { LogController, type FastifyInstance } from "fastify";
import { CONSOLE_CODE_HEADER, consoleCodeMessage, CSRF_HEADER, CSRF_VALUE } from "@segap/shared";
import { apiErrorHandler, isApiRoute, isTailnetAddress, registerWebUi } from "./app.js";
import { LOCAL_SESSION_COOKIE, sessionUser } from "./auth.js";
import type { AppConfig } from "./config.js";
import type { Ctx } from "./context.js";
import { safeEqual, sha256 } from "./crypto.js";
import { HttpError, sendError } from "./http.js";
import { LOCAL_MODE, sessionRoutes } from "./routes/session.js";
import { tailscaleRoutes } from "./routes/tailscale.js";

/** Where the server leaves the current console code for tscheck (inside the server container, mode 0600; see config.ts for the package). */
export const CONSOLE_CODE_FILE = "/tmp/segap-console-code";

export const CONSOLE_CODE_MESSAGE = consoleCodeMessage();

/** The routes that need the console code (POST). */
const CODE_ROUTES = new Set(["/api/v1/auth/login", "/api/v1/setup"]);
/** A Host header the console answers: a loopback name, any port. */
const LOOPBACK_HOST = /^(127(\.\d{1,3}){3}|localhost|\[::1\])(:\d{1,5})?$/i;
/** A failed console code is logged at most this often. */
const LOG_EVERY_MS = 60_000;

/**
 * The address the console listens on: MGMT_LOCAL_HOST, or ("auto") eth0's IPv4 address. A wildcard or a tailnet
 * address is refused: the console must never be on tailscale0.
 */
export function localConsoleAddress(cfg: Pick<AppConfig, "localHost">,
  ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): { host: string } | { error: string } {
  const want = (cfg.localHost ?? "").trim();
  if (want && want !== "auto") {
    const bare = want.replace(/^\[(.*)\]$/, "$1");
    if (bare === "0.0.0.0" || bare === "::" || isTailnetAddress(bare)) {
      return { error: `MGMT_LOCAL_HOST ${want} would put the local console on the tailnet: use eth0's address (auto)` };
    }
    return { host: bare };
  }
  const v4 = (ifaces["eth0"] ?? []).find((a) => a.family === "IPv4" && !a.internal);
  return v4 ? { host: v4.address } : { error: "no IPv4 address on eth0 (set MGMT_LOCAL_HOST)" };
}

/** Writes the console code for tscheck: a new file each time (never through whatever was left in its place), mode 0600. */
export async function writeConsoleCode(code: string, file = CONSOLE_CODE_FILE): Promise<void> {
  await unlink(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  await writeFile(file, code + "\n", { mode: 0o600, flag: "wx" });
}

/** The console code the running server wrote, or null when there is none. */
export async function readConsoleCode(file = CONSOLE_CODE_FILE): Promise<string | null> {
  try {
    return (await readFile(file, "utf8")).trim() || null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** The console's Fastify instance (not listening yet), sharing the main server's context. */
export async function buildLocalConsole(ctx: Ctx, opts: { code: string; logger?: boolean | object }): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? { level: ctx.cfg.logLevel, name: "local-console" },
    logController: new LogController({ disableRequestLogging: !["debug", "trace"].includes(ctx.cfg.logLevel) }),
    // everyone arrives from the forwarder's address, and nothing in front of it may say otherwise
    trustProxy: false,
  });
  app.decorateRequest("user", null);
  const code = sha256(opts.code);
  const openAs = ctx.cfg.localUrl ?? "http://127.0.0.1:8081";
  let loggedAt = 0;

  // First: the Host name, then the console code for login and setup (by the matched route, as on the main
  // listener). Before the cookie, the body and the route's rate limiter.
  app.addHook("onRequest", async (req, reply) => {
    if (!LOOPBACK_HOST.test(req.headers.host ?? "")) {
      sendError(reply, new HttpError(403, "forbidden", `open the local console as ${openAs}`));
      return reply;
    }
    if (req.method === "POST" && CODE_ROUTES.has(req.routeOptions.url ?? "")) {
      const got = req.headers[CONSOLE_CODE_HEADER];
      if (typeof got !== "string" || !safeEqual(sha256(got), code)) {
        const t = Date.now();
        if (t - loggedAt >= LOG_EVERY_MS) {
          loggedAt = t;
          req.log.warn(`local console: ${req.routeOptions.url} without the current console code (logged at most once a minute)`);
        }
        sendError(reply, new HttpError(403, "console_code", consoleCodeMessage(ctx.cfg.install),
          ctx.cfg.install === "deb" ? { install: "deb" } : undefined));
        return reply;
      }
    }
  });

  await app.register(cookie);
  await app.register(rateLimit, { global: false });

  // session and CSRF as on the main listener (app.ts), with the console's own cookie and session scope
  app.addHook("onRequest", async (req) => {
    if (!isApiRoute(req.routeOptions.url)) return;
    const sid = req.cookies[LOCAL_SESSION_COOKIE];
    if (sid) req.user = await sessionUser(ctx.db, sid, "local");
    const safe = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
    if (!safe && req.headers[CSRF_HEADER] !== CSRF_VALUE) {
      throw new HttpError(403, "forbidden", `missing ${CSRF_HEADER} header`);
    }
  });

  app.setErrorHandler(apiErrorHandler);
  sessionRoutes(app, ctx, LOCAL_MODE);
  tailscaleRoutes(app, ctx);
  await registerWebUi(app, ctx.cfg.webDir);
  return app;
}
