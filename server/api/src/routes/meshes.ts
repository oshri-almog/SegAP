/*
 * HaLow meshes, the HaLow networks list and HaLow units' config sets (CONFIG-SETS.md sections 1.5, 2 and 5; API.md
 * "HaLow meshes and units in config sets"). Everyone signed in reads; admins create, change, delete and apply meshes
 * and assign units to sets; operators use a point's Use gateway / Auto. services/meshes.ts and services/setunits.ts
 * do the work and audit it.
 */
import type { FastifyInstance } from "fastify";
import { assignmentSchema, meshApplySchema, meshCreateSchema, meshPlanSchema, meshPutSchema, meshUseSchema } from "@segap/shared";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { idParam, parse } from "../http.js";
import { applyMesh, createMesh, deleteMesh, getMesh, halowNetworks, listMeshes, meshLive, meshUse, previewMesh, updateMesh } from "../services/meshes.js";
import { assignUnit, nodeSetState } from "../services/setunits.js";

export function meshRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/api/v1/meshes", async (req) => {
    requireRole(req, "viewer");
    return { meshes: await listMeshes(ctx) };
  });

  app.post("/api/v1/meshes", async (req) => {
    const me = requireRole(req, "admin");
    return { mesh: await createMesh(ctx, parse(meshCreateSchema, req.body), me.id) };
  });

  app.get("/api/v1/meshes/:id", async (req) => {
    requireRole(req, "viewer");
    return { mesh: await getMesh(ctx, idParam(req)) };
  });

  app.put("/api/v1/meshes/:id", async (req) => {
    const me = requireRole(req, "admin");
    return { mesh: await updateMesh(ctx, idParam(req), parse(meshPutSchema, req.body), me.id) };
  });

  app.delete("/api/v1/meshes/:id", async (req) => {
    const me = requireRole(req, "admin");
    await deleteMesh(ctx, idParam(req), me.id);
    return {};
  });

  /** What applying a document would do (nothing is saved). */
  app.post("/api/v1/meshes/:id/plan", async (req) => {
    requireRole(req, "admin");
    return previewMesh(ctx, idParam(req), parse(meshPlanSchema, req.body).doc);
  });

  app.post("/api/v1/meshes/:id/apply", async (req) => {
    const me = requireRole(req, "admin");
    return applyMesh(ctx, idParam(req), parse(meshApplySchema, req.body ?? {}), me.id);
  });

  app.get("/api/v1/meshes/:id/live", async (req) => {
    requireRole(req, "viewer");
    return meshLive(ctx, idParam(req));
  });

  app.post("/api/v1/meshes/:id/units/:nodeId/use", async (req) => {
    const me = requireRole(req, "operator");
    const b = parse(meshUseSchema, req.body);
    await meshUse(ctx, idParam(req), idParam(req, "nodeId"), b.gw, me.id, req.ip);
    return {};
  });

  app.get("/api/v1/halow-networks", async (req) => {
    requireRole(req, "viewer");
    return { networks: await halowNetworks(ctx) };
  });

  /* ---------------------------------------------------------------- a unit's config set */

  app.get("/api/v1/nodes/:id/config-set", async (req) => {
    requireRole(req, "viewer");
    return { state: await nodeSetState(ctx, idParam(req)) };
  });

  app.put("/api/v1/nodes/:id/config-set", async (req) => {
    const me = requireRole(req, "admin");
    return { state: await assignUnit(ctx, idParam(req), parse(assignmentSchema, req.body), me.id) };
  });
}
