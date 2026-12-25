/*
 * Global configuration (CONFIG-SETS.md section 5; API.md "Global configuration"): config sets, their revisions and
 * schedules, which set a device or site follows, Sync now. Everyone signed in reads; operators check a draft and sync;
 * admins change sets and assignments (they change every device following them). A set's secrets are shown to admins
 * only, with `?secrets=1` (audited). HaLow units' set routes (/nodes/:id/config-set) and meshes are routes/meshes.ts.
 */
import type { FastifyInstance } from "fastify";
import {
  assignmentSchema, configSetCheckSchema, configSetCreateSchema, configSetPutSchema, configSetRollbackSchema, configSetSyncSchema, siteSetSchema,
} from "@segap/shared";
import { z } from "zod";
import { audit } from "../audit.js";
import { hasRole, requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { one } from "../db.js";
import { forbidden, idParam, notFound, parse } from "../http.js";
import {
  assignDevice, assignSite, checkSet, createSet, deleteSet, deviceSetState, listSets, makeDefault, revisionDetail, revisions, rollbackSet, saveSet, setView,
  syncSetNow,
} from "../services/configsets.js";
import { scheduleStates } from "../services/schedules.js";

const revParam = z.object({ rev: z.coerce.number().int().positive() });
const wantSecrets = (q: unknown) => (q as { secrets?: string } | undefined)?.secrets === "1";
/** A check merges the set into every device's configuration: keep it moderate. */
const heavy = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

export function configSetRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/api/v1/config-sets", async (req) => {
    requireRole(req, "viewer");
    return { sets: await listSets(ctx) };
  });

  app.post("/api/v1/config-sets", async (req) => {
    const me = requireRole(req, "admin");
    const b = parse(configSetCreateSchema, req.body);
    return { set: await createSet(ctx, me.id, b) };
  });

  app.get("/api/v1/config-sets/:id", async (req) => {
    const u = requireRole(req, "viewer");
    const id = idParam(req);
    const secrets = wantSecrets(req.query);
    if (secrets && !hasRole(u, "admin")) throw forbidden("only admins see secrets");
    const set = await setView(ctx, id, secrets);
    if (secrets) {
      await audit(ctx.db, { userId: u.id, action: "configset.secrets", targetType: "config_set", targetId: id, summary: `viewed config set ${set.name} with its passwords`, ip: req.ip });
    }
    return { set };
  });

  app.put("/api/v1/config-sets/:id", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const b = parse(configSetPutSchema, req.body);
    return saveSet(ctx, me.id, id, { name: b.name, description: b.description, doc: b.doc, baseRev: b.baseRev, ...(b.comment ? { comment: b.comment } : {}) });
  });

  app.delete("/api/v1/config-sets/:id", async (req) => {
    const me = requireRole(req, "admin");
    await deleteSet(ctx, me.id, idParam(req));
    return {};
  });

  app.post("/api/v1/config-sets/:id/default", async (req) => {
    const me = requireRole(req, "admin");
    return { sets: await makeDefault(ctx, me.id, idParam(req)) };
  });

  // admins only: a draft's problems tell whether a password matches a device's own (a secret only admins read)
  app.post("/api/v1/config-sets/:id/check", heavy, async (req) => {
    requireRole(req, "admin");
    const id = idParam(req);
    const b = parse(configSetCheckSchema, req.body);
    return checkSet(ctx, id, b.doc);
  });

  app.post("/api/v1/config-sets/:id/sync", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const b = parse(configSetSyncSchema, req.body ?? {});
    return syncSetNow(ctx, me.id, id, b);
  });

  app.get("/api/v1/config-sets/:id/revisions", async (req) => {
    requireRole(req, "viewer");
    return { revisions: await revisions(ctx, idParam(req)) };
  });

  app.get("/api/v1/config-sets/:id/revisions/:rev", async (req) => {
    const u = requireRole(req, "viewer");
    const id = idParam(req);
    const { rev } = parse(revParam, req.params);
    const secrets = wantSecrets(req.query);
    if (secrets && !hasRole(u, "admin")) throw forbidden("only admins see secrets");
    const revision = await revisionDetail(ctx, id, rev, secrets);
    if (secrets) {
      await audit(ctx.db, { userId: u.id, action: "configset.secrets", targetType: "config_set", targetId: id, summary: `viewed rev ${rev} of a config set with its passwords`, ip: req.ip });
    }
    return { revision };
  });

  app.post("/api/v1/config-sets/:id/rollback", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const b = parse(configSetRollbackSchema, req.body);
    return rollbackSet(ctx, me.id, id, b.rev, b.baseRev);
  });

  app.get("/api/v1/config-sets/:id/schedules", async (req) => {
    requireRole(req, "viewer");
    return { schedules: await scheduleStates(ctx, idParam(req)) };
  });

  /* ---------------------------------------------------------------- a device's set, a site's set */

  app.get("/api/v1/devices/:id/config-set", async (req) => {
    requireRole(req, "viewer");
    return { state: await deviceSetState(ctx, idParam(req)) };
  });

  app.put("/api/v1/devices/:id/config-set", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const b = parse(assignmentSchema, req.body);
    return { state: await assignDevice(ctx, me.id, id, b, req.ip) };
  });

  app.put("/api/v1/sites/:id/config-set", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const b = parse(siteSetSchema, req.body);
    if (!(await one(ctx.db, "SELECT 1 FROM sites WHERE id = $1", [id]))) throw notFound("no such site");
    await assignSite(ctx, me.id, id, b.setId, req.ip);
    return {};
  });
}
