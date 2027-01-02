/* The Fastify application: hooks (source filter, session, CSRF), plugins, routes, static UI. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { CSRF_HEADER, CSRF_VALUE } from "@segap/shared";
import { agentRoutes } from "./agents/routes.js";
import { SESSION_COOKIE, sessionUser } from "./auth.js";
import type { Ctx } from "./context.js";
import { dbErrorToHttp, HttpError, sendError } from "./http.js";
import { adminRoutes } from "./routes/admin.js";
import { deviceRoutes } from "./routes/devices.js";
import { firmwareRoutes } from "./routes/firmware.js";
import { esp32Routes } from "./routes/esp32.js";
import { updateRoutes } from "./routes/updates.js";
import { remoteRoutes } from "./routes/remote.js";
import { softwareRoutes } from "./routes/software.js";
import { geoRoutes } from "./routes/geo.js";
import { jobRoutes } from "./routes/jobs.js";
import { meshRoutes } from "./routes/meshes.js";
import { nodeRoutes } from "./routes/nodes.js";
import { overviewRoutes } from "./routes/overview.js";
import { sessionRoutes } from "./routes/session.js";
import { tailscaleRoutes } from "./routes/tailscale.js";
import { policyRoutes } from "./routes/policy.js";
import { addressingRoutes } from "./routes/addressing.js";
import { configSetRoutes } from "./routes/configsets.js";
import { bulkRoutes } from "./routes/bulk.js";
import { linuxUserRoutes } from "./routes/linuxusers.js";

/** Tailscale's CGNAT range and its IPv6 ULA prefix. */
export function isTailnetAddress(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v4);
  if (m) return Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
  return ip.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

/** Whether a matched route path is under /api/v1 (session and CSRF apply). */
export const isApiRoute = (routeUrl: string | undefined) => !!routeUrl && routeUrl.startsWith("/api/v1/");

/**
 * Whether a request no route or file answered gets the UI's index.html (client-side routes such as
 * /devices/<id>): a GET or HEAD outside /api and /agent whose last path segment has no file extension. A
 * missing file (/assets/app-1234.js after a rebuild, /favicon.ico) gets a 404, never the page: a script
 * answered with HTML leaves a blank page.
 */
export function spaFallback(method: string, url: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  let path = url.split("?")[0]!.split("#")[0]!;
  try {
    path = decodeURIComponent(path);
  } catch {
    return false;
  }
  if (/^\/(api|agent|assets)(\/|$)/i.test(path)) return false;
  const last = path.slice(path.lastIndexOf("/") + 1);
  return !last.includes(".");
}

export function isLoopback(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

export async function buildApp(ctx: Ctx, opts: { logger?: boolean | object } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? { level: ctx.cfg.logLevel },
    // one line per request only when debugging: phones and live pages make many
    logController: new LogController({ disableRequestLogging: !["debug", "trace"].includes(ctx.cfg.logLevel) }),
    // only the local `tailscale serve` proxy may say who the client is
    trustProxy: "127.0.0.1,::1",
    bodyLimit: 4 * 1024 * 1024,
  });
  app.decorateRequest("user", null);

  // Defence in depth: the server is meant to be reachable only through the tailnet.
  app.addHook("onRequest", async (req, reply) => {
    const peer = req.socket.remoteAddress ?? "";
    const ok = ctx.cfg.allowSources === "any" || isLoopback(peer) || (ctx.cfg.allowSources === "tailnet" && isTailnetAddress(peer));
    if (!ok) {
      reply.status(403).send({ error: { code: "forbidden", message: "connect through the tailnet" } });
      return reply;
    }
  });

  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  // permessage-deflate (PROTOCOL.md): the phones send large board JSON over mobile data
  await app.register(websocket, { options: { maxPayload: 8 * 1024 * 1024, perMessageDeflate: { threshold: 1024 } } });

  // Session and CSRF by the matched route (onRequest runs after routing), not by the raw URL: a
  // percent-encoded path such as /%61pi/v1/... reaches the same route and must not skip the check.
  app.addHook("onRequest", async (req) => {
    if (!isApiRoute(req.routeOptions.url)) return;
    const sid = req.cookies[SESSION_COOKIE];
    if (sid) req.user = await sessionUser(ctx.db, sid);
    const safe = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
    if (!safe && req.headers[CSRF_HEADER] !== CSRF_VALUE) {
      throw new HttpError(403, "forbidden", `missing ${CSRF_HEADER} header`);
    }
  });

  app.setErrorHandler(apiErrorHandler);

  app.get("/healthz", async () => {
    await ctx.db.query("SELECT 1");
    return { ok: true, phones: ctx.agents.onlineIds().length };
  });

  agentRoutes(app, ctx);
  sessionRoutes(app, ctx);
  adminRoutes(app, ctx);
  deviceRoutes(app, ctx);
  softwareRoutes(app, ctx);
  remoteRoutes(app, ctx);
  esp32Routes(app, ctx);
  updateRoutes(app, ctx);
  nodeRoutes(app, ctx);
  jobRoutes(app, ctx);
  meshRoutes(app, ctx);
  firmwareRoutes(app, ctx);
  overviewRoutes(app, ctx);
  geoRoutes(app, ctx);
  tailscaleRoutes(app, ctx);
  policyRoutes(app, ctx);
  addressingRoutes(app, ctx);
  configSetRoutes(app, ctx);
  bulkRoutes(app, ctx);
  linuxUserRoutes(app, ctx);

  await registerWebUi(app, ctx.cfg.webDir);
  return app;
}

/** Errors as API.md describes them (also the local console's, localConsole.ts). */
export function apiErrorHandler(err: Error, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof HttpError) return sendError(reply, err);
  const db = dbErrorToHttp(err);
  if (db) {
    req.log.debug({ err }, "database refused the request");
    return sendError(reply, db);
  }
  const e = err as { statusCode?: number; code?: string; message: string };
  if (e.statusCode === 429) return sendError(reply, new HttpError(429, "rate_limited", "too many attempts; wait a minute"));
  if (e.statusCode && e.statusCode < 500) return sendError(reply, new HttpError(e.statusCode, "invalid", e.message));
  req.log.error({ err }, "request failed");
  return sendError(reply, new HttpError(500, "internal", "internal error"));
}

/** The built UI in [web], with the SPA fallback; JSON 404s for the rest (also on the local console). */
export async function registerWebUi(app: FastifyInstance, web: string) {
  if (web && existsSync(join(web, "index.html"))) {
    // looked up at request time (the default wildcard route): a UI rebuilt while the server runs is served as it
    // is now, not as the file list was at startup
    await app.register(fastifyStatic, {
      root: web, index: ["index.html"],
      // the page names the current build's scripts, and the service worker and manifest decide how the installed
      // app updates: always revalidated
      setHeaders: (reply, path) => {
        if (/(^|[\\/])(index\.html|sw\.js|manifest\.webmanifest)$/.test(path)) reply.header("cache-control", "no-cache");
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (spaFallback(req.method, req.url)) return reply.header("cache-control", "no-cache").sendFile("index.html");
      return sendError(reply, new HttpError(404, "not_found", "not found"));
    });
  } else {
    app.setNotFoundHandler((_req, reply) => sendError(reply, new HttpError(404, "not_found", "not found")));
  }
}
