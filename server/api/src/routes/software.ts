/*
 * A router's SegAP software (segapd 0.6+, cap "segapd.upgrade"): the releases it can upgrade to (the router itself
 * asks GitHub for the releases tagged openwrt-v<version>), an upgrade to one (admins: segapd fetches the release's
 * files, checks each against the release's SHA256SUMS, and upgrades detached; the old version comes back when the new
 * one doesn't install or start), and the upgrade's progress. The router's management connection drops while SegAP
 * restarts: the progress is asked again until it is back.
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { audit } from "../audit.js";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest, conflict, idParam, notFound, parse } from "../http.js";
import { getDeviceRow } from "../services/devices.js";

export const SEGAPD_UPGRADE_CAP = "segapd.upgrade";

const upgradeSchema = z.object({ version: z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}-\d{1,3}$/, "a version like 0.6.0-1") }).strict();

/** What the router answered, as JSON (its shapes are segapd's: remoteup.Status, remoteup.Releases, Fetch). */
const answerSchema = z.record(z.string(), z.unknown());

export function softwareRoutes(app: FastifyInstance, ctx: Ctx) {
  const router = async (id: string) => {
    const d = await getDeviceRow(ctx.db, id);
    if (!d) throw notFound("no such device");
    if (d.platform !== "openwrt") throw badRequest("only routers upgrade SegAP from a release (phones update the app)");
    return { d, can: d.caps.includes(SEGAPD_UPGRADE_CAP) };
  };
  const unsupported = () =>
    conflict("This router's SegAP can't upgrade itself from a release: install SegAP 0.6.0 or newer on it once with the installer (sh install.sh).");

  /** The installed version and edition, the upgrade's state, and (when the router reaches GitHub) the releases. */
  app.get("/api/v1/devices/:id/software", async (req) => {
    requireRole(req, "operator");
    const id = idParam(req);
    const { d, can } = await router(id);
    if (!can) return { supported: false, version: d.app_version ?? null };
    const [status, releases] = await Promise.allSettled([
      ctx.agents.request(id, "segapd.upgrade.status", {}, 15_000),
      ctx.agents.request(id, "segapd.releases", {}, 30_000),
    ]);
    if (status.status === "rejected") throw status.reason;
    return {
      supported: true,
      version: d.app_version ?? null,
      status: answerSchema.parse(status.value),
      releases: releases.status === "fulfilled" ? answerSchema.parse(releases.value) : null,
      releasesError: releases.status === "rejected" ? (releases.reason instanceof Error ? releases.reason.message : String(releases.reason)) : null,
    };
  });

  /** The upgrade's progress only (polled while one runs). */
  app.get("/api/v1/devices/:id/software/status", async (req) => {
    requireRole(req, "operator");
    const id = idParam(req);
    const { can } = await router(id);
    if (!can) throw unsupported();
    return answerSchema.parse(await ctx.agents.request(id, "segapd.upgrade.status", {}, 15_000));
  });

  app.post("/api/v1/devices/:id/software/upgrade", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const { d, can } = await router(id);
    if (!can) throw unsupported();
    const b = parse(upgradeSchema, req.body);
    let plan: Record<string, unknown>;
    try {
      plan = answerSchema.parse(await ctx.agents.request(id, "segapd.upgrade", { version: b.version }, 30_000));
    } catch (e) {
      await audit(ctx.db, { userId: me.id, action: "device.segapd.upgrade", targetType: "device", targetId: id,
        summary: `${d.name}: SegAP upgrade to ${b.version} refused`, details: { version: b.version, error: e instanceof Error ? e.message : String(e) }, ip: req.ip });
      throw e;
    }
    await audit(ctx.db, { userId: me.id, action: "device.segapd.upgrade", targetType: "device", targetId: id,
      summary: `${d.name}: SegAP ${d.app_version ?? "?"} → ${b.version} started`, details: { version: b.version, from: d.app_version ?? null }, ip: req.ip });
    return plan;
  });
}
