/*
 * The public enrollment listener (P5b): a Fastify instance of its own on 127.0.0.1:8082 (FUNNEL_BACKEND_PORT, where
 * tshelper points the Funnel) in the shared network namespace, with one route, POST /api/v1/agent/enroll. Tailscale Funnel points there
 * (tailscale/funnel.ts) when an admin turns public enrollment on; the main API, the UI and the WebSocket stay on
 * 8080 behind port 443, which is never funneled. Every other path and method is a 404 here.
 *
 * Hardening, as the endpoint faces the internet:
 * - only loopback peers (tailscaled's serve proxy); 404 while the setting is off (as if not published);
 * - the client's address: tailscaled marks a request that came through Funnel with `Tailscale-Funnel-Request: ?1`
 *   and sets X-Forwarded-For to the client's address (it deletes both headers from what the client sent; see
 *   ipnlocal/serve.go, addTailscaleIdentityHeaders and addProxyForwardedHeaders). They are believed only with that
 *   mark; any other request (a tailnet device on 8443) counts under the loopback peer's address;
 * - per address (an IPv6 address by its /56, what one subscriber usually gets): 5 requests a minute and 20 an hour,
 *   and 600 a minute (10 a second) from all addresses together, high enough that one client cannot shut the endpoint
 *   for everyone; over that, 429 with Retry-After (and nothing else is done);
 * - a body of at most 4 KB (413), JSON only (415), 10 s to send the request;
 * - the code is checked as on the tailnet (agents/enroll.ts): in constant time, with the one refusal for unknown,
 *   used and expired codes;
 * - refused attempts (bad code, invalid request, rate limited) are logged (without the code) and counted
 *   (stats(), shown in Admin → Tailscale); the answer carries `Cache-Control: no-store`.
 */
import { isIP } from "node:net";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { enrollRequestSchema, PUBLIC_ENROLL_PATH, type TsFunnelStats } from "@segap/shared";
import { enrollDevice } from "./agents/enroll.js";
import { isLoopback } from "./app.js";
import type { Ctx } from "./context.js";
import { HttpError, parse, sendError } from "./http.js";

export const PUBLIC_ENROLL_BODY_LIMIT = 4096;

export interface PublicEnrollLimits {
  perAddressPerMinute: number;
  perAddressPerHour: number;
  globalPerMinute: number;
}
export const PUBLIC_ENROLL_LIMITS: PublicEnrollLimits = { perAddressPerMinute: 5, perAddressPerHour: 20, globalPerMinute: 600 };

const MIN = 60_000;
const HOUR = 60 * MIN;
/** At most this many addresses are tracked; beyond, the oldest are dropped (the global limit still holds). */
const MAX_TRACKED = 10_000;

/** The full form of an IPv6 address ("2001:db8::1" -> 8 groups of 4 hex digits); null when it is not one. */
function expandIPv6(a: string): string[] | null {
  let s = a.toLowerCase().split("%")[0]!;
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4) {
    const n = v4.slice(1).map(Number);
    if (n.some((x) => x > 255)) return null;
    s = s.slice(0, v4.index) + ((n[0]! << 8) | n[1]!).toString(16) + ":" + ((n[2]! << 8) | n[3]!).toString(16);
  }
  const parts = s.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (parts.length === 1 ? fill !== 0 : fill < 1) return null;
  const all = [...head, ...Array<string>(parts.length === 2 ? fill : 0).fill("0"), ...tail];
  if (all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map((g) => g.padStart(4, "0"));
}

/**
 * The rate-limit key of a client address: an IPv4 address as it is (also when IPv4-mapped), an IPv6 address by its
 * /56 (a subscriber's usual prefix: one client cannot use its many addresses to get around the limit), anything else
 * as "?".
 */
export function addressKey(ip: string): string {
  const v = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip)?.[1] ?? ip;
  if (isIP(v) === 4) return v;
  if (isIP(v) === 6) {
    const g = expandIPv6(v);
    return g ? `${g.slice(0, 3).join(":")}:${g[3]!.slice(0, 2)}00::/56` : "?";
  }
  return "?";
}

/** The client's address and whether the request came through Funnel (see the top of this file). */
export function clientOf(peer: string, headers: Record<string, string | string[] | undefined>): { ip: string; funnel: boolean } {
  const mark = headers["tailscale-funnel-request"];
  if (mark === "?1") {
    const xff = headers["x-forwarded-for"];
    const v = typeof xff === "string" ? xff.trim() : "";
    // tailscaled sets one address; anything else is not what it sends
    return { ip: isIP(v) ? v : "?", funnel: true };
  }
  return { ip: peer, funnel: false };
}

/** Sliding-window counts per key: at most [max] in [windowMs]. */
class Window {
  private hits = new Map<string, number[]>();
  constructor(private max: number, private windowMs: number) {}

  /** Whether one more is allowed now (and then counts it); retryAfterMs when not. */
  take(key: string, now: number): { ok: true } | { ok: false; retryAfterMs: number } {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return { ok: false, retryAfterMs: list[0]! + this.windowMs - now };
    }
    list.push(now);
    this.hits.delete(key);
    this.hits.set(key, list);
    if (this.hits.size > MAX_TRACKED) this.prune(now);
    return { ok: true };
  }

  /** 0 when [key] is under its limit now, else how long until it is (counts nothing). */
  wait(key: string, now: number): number {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    return list.length < this.max ? 0 : list[0]! + this.windowMs - now;
  }

  private prune(now: number): void {
    for (const [k, v] of this.hits) if (v.every((t) => now - t >= this.windowMs)) this.hits.delete(k);
    // still too many: the least recently used go (Map keeps insertion order, and take() re-inserts)
    for (const k of this.hits.keys()) {
      if (this.hits.size <= MAX_TRACKED) break;
      this.hits.delete(k);
    }
  }
}

/** The limits and counts of one server's public enrollment endpoint. */
export class PublicEnrollGate {
  private perMinute: Window;
  private perHour: Window;
  private global: Window;
  private counts: TsFunnelStats;
  /** When a refusal for an address was last logged (rate-limited requests: once a minute per address). */
  private logged = new Map<string, number>();

  constructor(public limits: PublicEnrollLimits = PUBLIC_ENROLL_LIMITS, private now: () => number = Date.now) {
    this.perMinute = new Window(limits.perAddressPerMinute, MIN);
    this.perHour = new Window(limits.perAddressPerHour, HOUR);
    this.global = new Window(limits.globalPerMinute, MIN);
    this.counts = { since: new Date(now()).toISOString(), requests: 0, enrolled: 0, failed: 0, rateLimited: 0, lastFailureAt: null };
  }

  /** One request from [key]: allowed (and counted), or how long to wait. */
  admit(key: string): { ok: true } | { ok: false; retryAfterS: number } {
    const t = this.now();
    this.counts.requests += 1;
    // all checked before any is counted: a refused request uses up nothing
    const ms = Math.max(this.perMinute.wait(key, t), this.perHour.wait(key, t), this.global.wait("*", t));
    if (ms > 0) {
      this.counts.rateLimited += 1;
      return { ok: false, retryAfterS: Math.max(1, Math.ceil(ms / 1000)) };
    }
    this.perMinute.take(key, t);
    this.perHour.take(key, t);
    this.global.take("*", t);
    return { ok: true };
  }

  failed(): void {
    this.counts.failed += 1;
    this.counts.lastFailureAt = new Date(this.now()).toISOString();
  }

  enrolled(): void {
    this.counts.enrolled += 1;
  }

  /** Whether to log a rate-limited request from [key] now (once a minute per address). */
  logRateLimited(key: string): boolean {
    const t = this.now();
    const last = this.logged.get(key);
    if (last !== undefined && t - last < MIN) return false;
    this.logged.delete(key);
    this.logged.set(key, t);
    if (this.logged.size > MAX_TRACKED) for (const k of this.logged.keys()) { this.logged.delete(k); if (this.logged.size <= MAX_TRACKED) break; }
    return true;
  }

  stats(): TsFunnelStats {
    return { ...this.counts };
  }
}

const registry = new WeakMap<Ctx, PublicEnrollGate>();

/** The server's one gate (per Ctx: each test server has its own). */
export function publicEnroll(ctx: Ctx): PublicEnrollGate {
  let g = registry.get(ctx);
  if (!g) {
    g = new PublicEnrollGate();
    registry.set(ctx, g);
  }
  return g;
}

/** For tests: a gate with other limits or another clock. */
export function setPublicEnrollGate(ctx: Ctx, gate: PublicEnrollGate): void {
  registry.set(ctx, gate);
}

/** How long the setting is believed (each request would read it otherwise). */
const ENABLED_CACHE_MS = 3_000;

export async function buildPublicEnroll(ctx: Ctx, opts: { enabledCacheMs?: number } = {}): Promise<FastifyInstance> {
  const cacheMs = opts.enabledCacheMs ?? ENABLED_CACHE_MS;
  const app = Fastify({
    logger: false,
    bodyLimit: PUBLIC_ENROLL_BODY_LIMIT,
    trustProxy: false,
    requestTimeout: 10_000,
    connectionTimeout: 15_000,
    keepAliveTimeout: 5_000,
    return503OnClosing: true,
  });
  // JSON only: a text/plain body is a 415 here
  app.removeContentTypeParser("text/plain");
  let enabled: { value: boolean; at: number } | null = null;
  const isEnabled = async () => {
    const t = Date.now();
    if (!enabled || t - enabled.at >= cacheMs) enabled = { value: (await ctx.tailscale?.funnelEnabled()) ?? false, at: t };
    return enabled.value;
  };
  const notFound = (reply: FastifyReply) => sendError(reply, new HttpError(404, "not_found", "not found"));

  app.addHook("onRequest", async (req, reply) => {
    // only tailscaled's serve proxy, in this network namespace
    if (!isLoopback(req.socket.remoteAddress ?? "")) {
      reply.status(403).send({ error: { code: "forbidden", message: "forbidden" } });
      return reply;
    }
  });

  /** The client of each admitted request (set before its body is read). */
  const sources = new WeakMap<FastifyRequest, { ip: string | null; funnel: boolean }>();
  const refused = (req: FastifyRequest, status: number, reason: string) => {
    const src = sources.get(req);
    if (!src) return;
    publicEnroll(ctx).failed();
    ctx.log.warn({ source: src.ip, funnel: src.funnel, status, reason }, "public enrollment: attempt refused");
  };

  app.setErrorHandler((err: Error & { statusCode?: number }, req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof HttpError) {
      if (err.status < 500 && err.status !== 429 && err.status !== 404) refused(req, err.status, err.status === 403 ? "refused code" : "invalid request");
      return sendError(reply, err);
    }
    const status = err.statusCode;
    if (status === 413) {
      refused(req, 413, "body too large");
      return sendError(reply, new HttpError(413, "too_large", `the body is larger than ${PUBLIC_ENROLL_BODY_LIMIT} bytes`));
    }
    if (status === 415) {
      refused(req, 415, "not JSON");
      return sendError(reply, new HttpError(415, "invalid", "send JSON (Content-Type: application/json)"));
    }
    if (status && status < 500) {
      refused(req, status, "invalid request");
      return sendError(reply, new HttpError(status, "invalid", "invalid request"));
    }
    ctx.log.error({ err, url: req.url }, "public enrollment failed");
    return sendError(reply, new HttpError(500, "internal", "internal error"));
  });

  app.setNotFoundHandler((_req, reply) => notFound(reply));

  app.post(PUBLIC_ENROLL_PATH, {
    // before the body is read: off means not there, and a request over the limits costs nothing more
    onRequest: async (req, reply) => {
      if (!(await isEnabled())) throw new HttpError(404, "not_found", "not found");
      const gate = publicEnroll(ctx);
      const c = clientOf(req.socket.remoteAddress ?? "", req.headers);
      const key = addressKey(c.ip);
      const a = gate.admit(key);
      if (!a.ok) {
        if (gate.logRateLimited(key)) ctx.log.warn({ source: c.ip, key, funnel: c.funnel }, "public enrollment: too many attempts from this address (rate limited)");
        void reply.header("retry-after", String(a.retryAfterS));
        throw new HttpError(429, "rate_limited", "too many attempts; wait a minute");
      }
      sources.set(req, { ip: c.ip === "?" ? null : c.ip, funnel: c.funnel });
    },
  }, async (req, reply) => {
    const src = sources.get(req)!;
    void reply.header("cache-control", "no-store");
    const body = parse(enrollRequestSchema, req.body);
    const res = await enrollDevice(ctx, body, { ip: src.ip, via: "public" });
    publicEnroll(ctx).enrolled();
    ctx.log.info({ deviceId: res.deviceId, source: src.ip, funnel: src.funnel, platform: body.device.platform ?? "android",
      tailscaleKey: res.tailscale ? true : res.tailscale === null ? false : undefined }, "public enrollment: device enrolled");
    return res;
  });
  return app;
}
