/* Phase 2: the map, coverage, best AP per place, tracks, AP-order recommendations. */
import type { FastifyInstance } from "fastify";
import { basesBodySchema } from "@segap/shared";
import { z } from "zod";
import { audit } from "../audit.js";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { normMac } from "../halow.js";
import { badRequest, conflict, HttpError, idParam, notFound, parse, parseTime } from "../http.js";
import { fetchNodeConfig, pushNodeConfig } from "../services/configs.js";
import { bestAp, coverage, mapLayer, recommendations, track, type GeoWindow } from "../services/geo.js";
import { getNodeRow } from "../services/nodes.js";
import { getSettings } from "../services/settings.js";

const windowQuery = z.object({
  from: z.union([z.string(), z.number()]).optional(),
  to: z.union([z.string(), z.number()]).optional(),
});

function geoWindow(q: { from?: string | number; to?: string | number }, defaultDays = 7): GeoWindow {
  const to = parseTime(q.to, new Date());
  const from = parseTime(q.from, new Date(to.getTime() - defaultDays * 86400_000));
  if (from >= to) throw badRequest("from must be before to");
  if (to.getTime() - from.getTime() > 400 * 86400_000) throw badRequest("at most 400 days");
  return { from, to };
}

export function geoRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/api/v1/geo/map", async (req) => {
    requireRole(req, "viewer");
    return mapLayer(ctx.db);
  });

  app.get("/api/v1/geo/coverage", async (req) => {
    requireRole(req, "viewer");
    const q = parse(windowQuery.extend({
      cellM: z.coerce.number().min(5).max(2000).default(25),
      ap: z.string().max(64).optional(),
      minSamples: z.coerce.number().int().min(1).max(1000).default(1),
    }), req.query);
    return coverage(ctx.db, geoWindow(q), q.cellM, q.ap, q.minSamples);
  });

  app.get("/api/v1/geo/best-ap", async (req) => {
    requireRole(req, "viewer");
    const q = parse(windowQuery.extend({
      cellM: z.coerce.number().min(5).max(2000).default(25),
      minSamples: z.coerce.number().int().min(1).max(1000).default(3),
    }), req.query);
    return bestAp(ctx.db, geoWindow(q), q.cellM, q.minSamples);
  });

  app.get("/api/v1/geo/recommendations", async (req) => {
    requireRole(req, "viewer");
    const q = parse(windowQuery.extend({
      radiusM: z.coerce.number().min(10).max(2000).default(75),
      marginDb: z.coerce.number().min(1).max(40).default(6),
      minSamples: z.coerce.number().int().min(1).max(1000).default(5),
    }), req.query);
    return recommendations(ctx.db, geoWindow(q), q.radiusM, q.marginDb, q.minSamples);
  });

  app.get("/api/v1/nodes/:id/track", async (req) => {
    requireRole(req, "viewer");
    const id = idParam(req);
    if (!(await getNodeRow(ctx.db, id))) throw notFound("no such unit");
    const q = parse(windowQuery, req.query);
    // the telemetry interval (Settings, which only admins read): the UI tells a gap in the track (the unit off or
    // out of reach) from the time between two reports
    const s = await getSettings(ctx.db);
    return { points: await track(ctx.db, id, geoWindow(q, 1)), telemetryIntervalS: s.telemetry.intervalS };
  });

  /** Sets a remote's preferred BASE order (`halow.bases`), keeping each BASE's name with it. */
  app.post("/api/v1/nodes/:id/bases", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const n = await getNodeRow(ctx.db, id);
    if (!n) throw notFound("no such unit");
    const b = parse(basesBodySchema, req.body);
    const bases = b.bases.map((x) => normMac(x));
    if (bases.some((x) => !x)) throw badRequest("bases must be BSSIDs like 0E:5E:A1:00:DD:60");
    // the board's current config (not a stored copy): the new order goes on top of it
    const cur = await fetchNodeConfig(ctx.db, ctx.ring, ctx.agents, id, false, false, ctx.log);
    // the configuration the proposal was made from (a revision id as GET /nodes/:id/config shows it): changed since
    if (b.baseRev && b.baseRev !== cur.rev) {
      throw conflict("the unit's configuration changed since you loaded it; reload and try again", { rev: cur.rev });
    }
    const cfg = structuredClone(cur.config) as { halow?: Record<string, unknown> };
    if (!cfg.halow) throw badRequest("the unit's configuration has no halow section");
    const oldBases = Array.isArray(cfg.halow["bases"]) ? (cfg.halow["bases"] as string[]).map((x) => normMac(x)) : [];
    const oldNames = Array.isArray(cfg.halow["base_names"]) ? (cfg.halow["base_names"] as string[]) : [];
    cfg.halow["bases"] = bases;
    if (oldNames.length) cfg.halow["base_names"] = bases.map((x) => oldNames[oldBases.indexOf(x)] ?? "");
    // applying an order is what this request is: it stands for the BASE guard rule (and gets a revert timer on 1.9)
    try {
      const res = await pushNodeConfig(ctx.db, ctx.ring, ctx.agents, id, cfg as Record<string, unknown>, {
        apply: b.apply !== false, userId: me.id, comment: b.comment ?? "BASE order from the signal map", log: ctx.log, implied: ["halow-bases"],
      });
      await audit(ctx.db, { userId: me.id, action: "node.bases", targetType: "node", targetId: id,
        summary: `${n.name ?? n.hostname}: BASE order ${bases.join(", ")}`, details: { ok: true, rev: res.rev, paths: res.paths, pending: res.pending?.id ?? null }, ip: req.ip });
      return res;
    } catch (e) {
      await audit(ctx.db, { userId: me.id, action: "node.bases", targetType: "node", targetId: id,
        summary: `${n.name ?? n.hostname}: BASE order ${bases.join(", ")} (failed: ${(e as Error).message})`,
        details: { ok: false, error: e instanceof HttpError ? { code: e.code, message: e.message } : { message: String(e) } }, ip: req.ip });
      throw e;
    }
  });
}
