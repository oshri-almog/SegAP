/*
 * Admin -> Tailscale (API.md, "Tailscale"): this server's Tailscale, the tailnet's machines, Tailscale API access
 * and the stored auth key. Admins only. Thin: every rule is in tailscale/service.ts (only its types are imported
 * here, so app.ts -> this file -> service.ts -> app.ts is no cycle at run time).
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  tailnetNodeIdSchema, tsApiCredentialSchema, tsAuthKeySchema, tsFunnelSchema, tsKeyExpirySchema, tsLoginSchema, tsLogoutSchema, tsOneOffKeySchema, tsRenameSchema,
  tsSettingsPatchSchema, tsTagSelfSchema, type TsFunnelStatus,
} from "@segap/shared";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { HttpError, notFound, parse } from "../http.js";
import { publicEnroll } from "../publicEnroll.js";
import { machinesView, tidyMachines } from "../services/machines.js";
import type { Actor, TailscaleService } from "../tailscale/service.js";

const perMinute = (max: number) => ({ config: { rateLimit: { max, timeWindow: "1 minute" } } });

const tidySchema = z.object({ removeLegacy: z.array(tailnetNodeIdSchema).max(100).default([]) }).strict();

export function tailscaleRoutes(app: FastifyInstance, ctx: Ctx) {
  /** The admin making the request, and the service (503 when this server has none). */
  const admin = (req: FastifyRequest): { ts: TailscaleService; a: Actor } => {
    const me = requireRole(req, "admin");
    if (!ctx.tailscale) throw new HttpError(503, "tailscale_unavailable", "Tailscale control is not set up on this server");
    return { ts: ctx.tailscale, a: { userId: me.id, ip: req.ip } };
  };
  /** A tailnet machine's node ID (not a UUID): anything else is 404. */
  const nodeId = (req: FastifyRequest): string => {
    const v = (req.params as Record<string, string>)["nodeId"];
    if (!v || !tailnetNodeIdSchema.safeParse(v).success) throw notFound();
    return v;
  };
  const flag = (req: FastifyRequest, name: string) => {
    const v = (req.query as Record<string, unknown> | undefined)?.[name];
    return v === "1" || v === "true";
  };

  /* ---------------------------------------------------------------- this server */

  app.get("/api/v1/tailscale/status", async (req) => {
    const { ts } = admin(req);
    return ts.status(false, { pageView: flag(req, "page") });
  });

  app.post("/api/v1/tailscale/login", perMinute(5), async (req) => {
    const { ts, a } = admin(req);
    return ts.login(a, parse(tsLoginSchema, req.body));
  });

  app.post("/api/v1/tailscale/logout", perMinute(3), async (req) => {
    const { ts, a } = admin(req);
    return ts.logout(a, parse(tsLogoutSchema, req.body));
  });

  app.post("/api/v1/tailscale/resume", perMinute(3), async (req) => {
    const { ts, a } = admin(req);
    return ts.resume(a);
  });

  app.post("/api/v1/tailscale/self/approve", perMinute(5), async (req) => {
    const { ts, a } = admin(req);
    return ts.approveSelf(a);
  });

  app.post("/api/v1/tailscale/self/tags", perMinute(3), async (req) => {
    const { ts, a } = admin(req);
    return ts.tagSelf(a, parse(tsTagSelfSchema, req.body));
  });

  /* ---------------------------------------------------------------- the tailnet's machines */

  app.get("/api/v1/tailscale/devices", perMinute(30), async (req) => {
    const { ts } = admin(req);
    return ts.devices(req.ip, flag(req, "refresh"));
  });

  app.post("/api/v1/tailscale/devices/:nodeId/approve", perMinute(20), async (req) => {
    const { ts, a } = admin(req);
    await ts.approve(a, nodeId(req));
    return {};
  });

  app.post("/api/v1/tailscale/devices/:nodeId/name", perMinute(20), async (req) => {
    const { ts, a } = admin(req);
    const id = nodeId(req);
    await ts.rename(a, id, parse(tsRenameSchema, req.body));
    return {};
  });

  app.post("/api/v1/tailscale/devices/:nodeId/key-expiry", perMinute(20), async (req) => {
    const { ts, a } = admin(req);
    const id = nodeId(req);
    await ts.setKeyExpiry(a, id, parse(tsKeyExpirySchema, req.body));
    return {};
  });

  app.delete("/api/v1/tailscale/devices/:nodeId", perMinute(20), async (req) => {
    const { ts, a } = admin(req);
    await ts.remove(a, nodeId(req));
    return {};
  });

  /* ---------------------------------------------------------------- API access, stored auth key, settings */

  app.get("/api/v1/tailscale/credentials", async (req) => {
    const { ts } = admin(req);
    return ts.credentials();
  });

  app.put("/api/v1/tailscale/credentials/api", perMinute(10), async (req) => {
    const { ts, a } = admin(req);
    return ts.saveApiCredential(a, parse(tsApiCredentialSchema, req.body));
  });

  app.delete("/api/v1/tailscale/credentials/api", perMinute(10), async (req) => {
    const { ts, a } = admin(req);
    return ts.clearApiCredential(a);
  });

  app.post("/api/v1/tailscale/credentials/api/test-mint", perMinute(3), async (req) => {
    const { ts, a } = admin(req);
    return ts.testMint(a);
  });

  /** A single-use, pre-approved 1 h key shown once (e.g. pasted into LuCI for a router's network node); never stored. */
  app.post("/api/v1/tailscale/keys/one-off", perMinute(5), async (req, reply) => {
    const { ts, a } = admin(req);
    const key = await ts.oneOffKey(a, parse(tsOneOffKeySchema, req.body ?? {}));
    void reply.header("cache-control", "no-store");
    return key;
  });

  app.put("/api/v1/tailscale/credentials/authkey", perMinute(10), async (req) => {
    const { ts, a } = admin(req);
    return ts.saveAuthKey(a, parse(tsAuthKeySchema, req.body));
  });

  app.delete("/api/v1/tailscale/credentials/authkey", perMinute(10), async (req) => {
    const { ts, a } = admin(req);
    return ts.clearAuthKey(a);
  });

  app.patch("/api/v1/tailscale/settings", perMinute(10), async (req) => {
    const { ts, a } = admin(req);
    return ts.patchSettings(a, parse(tsSettingsPatchSchema, req.body));
  });

  /* ---------------------------------------------------------------- public enrollment (Tailscale Funnel) */

  app.get("/api/v1/tailscale/funnel", async (req): Promise<TsFunnelStatus> => {
    const { ts } = admin(req);
    return { ...(await ts.funnelStatus()), stats: publicEnroll(ctx).stats() };
  });

  app.put("/api/v1/tailscale/funnel", perMinute(6), async (req): Promise<TsFunnelStatus> => {
    const { ts, a } = admin(req);
    const st = await ts.setFunnel(a, parse(tsFunnelSchema, req.body));
    return { ...st, stats: publicEnroll(ctx).stats() };
  });

  /** SegAP's machines (NODE-NAMING.md): names, owners, what would change. */
  app.get("/api/v1/tailscale/segap-machines", perMinute(30), async (req) => {
    admin(req);
    return machinesView(ctx);
  });

  /** Renames, approves routes, removes stale SegAP machines (and the old ones of a person's account picked here). */
  app.post("/api/v1/tailscale/segap-machines/tidy", perMinute(10), async (req) => {
    const { a } = admin(req);
    const b = parse(tidySchema, req.body ?? {});
    const result = await tidyMachines(ctx, a.userId, b.removeLegacy);
    return { result, view: await machinesView(ctx) };
  });
}
