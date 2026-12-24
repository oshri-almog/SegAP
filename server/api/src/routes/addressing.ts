/*
 * The address plan (ADDRESS-PLAN.md; API.md "Address plan"): everyone signed in sees it; admins turn it on, change
 * the pool and renumber (each changes SegAP devices' networks: their devices reconnect with new addresses).
 */
import type { FastifyInstance } from "fastify";
import { addressPlanPutSchema, renumberSchema } from "@segap/shared";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { parse } from "../http.js";
import { planView, renumberDevices, setPlan } from "../services/addressing.js";

export function addressingRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/api/v1/addressing", async (req) => {
    requireRole(req, "viewer");
    return planView(ctx);
  });

  app.put("/api/v1/addressing", async (req) => {
    const me = requireRole(req, "admin");
    const b = parse(addressPlanPutSchema, req.body);
    const result = await setPlan(ctx, me.id, b.enabled, b.pool);
    return { result, view: await planView(ctx) };
  });

  app.post("/api/v1/addressing/renumber", async (req) => {
    const me = requireRole(req, "admin");
    const b = parse(renumberSchema, req.body ?? {});
    const result = await renumberDevices(ctx, me.id, b.deviceId);
    return { result, view: await planView(ctx) };
  });
}
