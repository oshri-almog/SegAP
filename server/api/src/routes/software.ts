/*
 * The SegAP software of a router (segapd 0.6+) or the firmware of an ESP32 device whose firmware has a release source (cap
 * "segapd.upgrade"): the releases it can upgrade to (the device itself asks GitHub: a router for the tags openwrt-v<version>,
 * an ESP32 device for its own firmware's), an upgrade to one (admins: the device fetches the release's files, checks each
 * against the release's SHA256SUMS, and upgrades; a router puts the old version back when the new one doesn't install or
 * start, an ESP32 device runs the new firmware on trial and goes back when it doesn't prove itself), and the upgrade's
 * progress. The device's management connection drops while it restarts: the progress is asked again until it is back.
 * For ESP32 devices also `auto`: their `esp32.update` and what this server's automatic update did (services/autoupdate.ts).
 */
import type { FastifyInstance } from "fastify";
import { CAP_ESP32, CAP_UPGRADE, type SoftwareAuto } from "@segap/shared";
import { z } from "zod";
import { audit } from "../audit.js";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest, conflict, idParam, notFound, parse } from "../http.js";
import { readStatus, settleAuto, softwareAuto } from "../services/autoupdate.js";
import { latestRow } from "../services/configs.js";
import { getDeviceRow } from "../services/devices.js";

export const SEGAPD_UPGRADE_CAP = CAP_UPGRADE;

const upgradeSchema = z.object({ version: z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}-\d{1,3}$/, "a version like 0.6.0-1") }).strict();

/** What the device answered, as JSON (its shapes are segapd's: remoteup.Status, remoteup.Releases, Fetch; the ESP32's release.c). */
const answerSchema = z.record(z.string(), z.unknown());

export function softwareRoutes(app: FastifyInstance, ctx: Ctx) {
  const router = async (id: string) => {
    const d = await getDeviceRow(ctx.db, id);
    if (!d) throw notFound("no such device");
    if (d.platform !== "openwrt") throw badRequest("only routers upgrade SegAP from a release (phones update the app)");
    return { d, can: d.caps.includes(SEGAPD_UPGRADE_CAP), esp32: d.caps.includes(CAP_ESP32) };
  };
  const unsupported = (esp32: boolean) => conflict(esp32
    ? "This device's firmware can't fetch releases: install an image from a file (Diagnostics, with \"Remote access for tests\" on at its own setup page), or on its setup page."
    : "This router's SegAP can't upgrade itself from a release: install SegAP 0.6.0 or newer on it once with the installer (sh install.sh).");
  const autoOf = async (id: string): Promise<SoftwareAuto> =>
    softwareAuto(ctx, id, ((await latestRow(ctx.db, "device", id))?.config ?? {}) as Record<string, unknown>);

  /** The installed version and edition, the upgrade's state, (when the device reaches GitHub) the releases; ESP32: `auto`. */
  app.get("/api/v1/devices/:id/software", async (req) => {
    requireRole(req, "operator");
    const id = idParam(req);
    const { d, can, esp32 } = await router(id);
    if (!can) return { supported: false, version: d.app_version ?? null, ...(esp32 ? { auto: await autoOf(id) } : {}) };
    const [status, releases] = await Promise.allSettled([
      ctx.agents.request(id, "segapd.upgrade.status", {}, 15_000),
      ctx.agents.request(id, "segapd.releases", {}, 30_000),
    ]);
    if (status.status === "rejected") throw status.reason;
    // how an automatic upgrade ended is known once the device says so
    if (esp32) await settleAuto(ctx, d, readStatus(status.value));
    return {
      supported: true,
      version: d.app_version ?? null,
      status: answerSchema.parse(status.value),
      releases: releases.status === "fulfilled" ? answerSchema.parse(releases.value) : null,
      releasesError: releases.status === "rejected" ? (releases.reason instanceof Error ? releases.reason.message : String(releases.reason)) : null,
      ...(esp32 ? { auto: await autoOf(id) } : {}),
    };
  });

  /** The upgrade's progress only (polled while one runs). */
  app.get("/api/v1/devices/:id/software/status", async (req) => {
    requireRole(req, "operator");
    const id = idParam(req);
    const { d, can, esp32 } = await router(id);
    if (!can) throw unsupported(esp32);
    const st = answerSchema.parse(await ctx.agents.request(id, "segapd.upgrade.status", {}, 15_000));
    if (esp32) await settleAuto(ctx, d, readStatus(st));
    return st;
  });

  app.post("/api/v1/devices/:id/software/upgrade", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const { d, can, esp32 } = await router(id);
    if (!can) throw unsupported(esp32);
    const b = parse(upgradeSchema, req.body);
    const what = esp32 ? "firmware" : "SegAP";
    let plan: Record<string, unknown>;
    try {
      plan = answerSchema.parse(await ctx.agents.request(id, "segapd.upgrade", { version: b.version }, 30_000));
    } catch (e) {
      await audit(ctx.db, { userId: me.id, action: "device.segapd.upgrade", targetType: "device", targetId: id,
        summary: `${d.name}: ${what} upgrade to ${b.version} refused`, details: { version: b.version, error: e instanceof Error ? e.message : String(e) }, ip: req.ip });
      throw e;
    }
    await audit(ctx.db, { userId: me.id, action: "device.segapd.upgrade", targetType: "device", targetId: id,
      summary: `${d.name}: ${what} ${d.app_version ?? "?"} → ${b.version} started`, details: { version: b.version, from: d.app_version ?? null }, ip: req.ip });
    return plan;
  });
}
