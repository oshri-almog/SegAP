/*
 * The fleet-wide access policy (ACCESS-POLICY.md; API.md "Access policy"). Everyone signed in reads it, its history
 * and what rules can name, and asks who reaches what; operators check a draft (which asks Tailscale to validate the
 * tailnet block); admins save, apply and roll back (they change every SegAP device and the tailnet policy file).
 */
import type { FastifyInstance } from "fastify";
import { policyApplySchema, policyCheckSchema, policyPutSchema, policyRollbackSchema, policyTestSchema } from "@segap/shared";
import { z } from "zod";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { idParam, parse } from "../http.js";
import {
  applyPolicy, checkPolicy, deviceShare, policyView, revisionDetail, revisions, rollbackPolicy, rollbackTailnet, savePolicy, targets, testPolicy,
} from "../services/policy.js";

const revParam = z.object({ rev: z.coerce.number().int().positive() });
/** Compiling reads the tailnet (devices, policy file) and may validate with Tailscale: keep it moderate. */
const compiling = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

export function policyRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/api/v1/policy", async (req) => {
    requireRole(req, "viewer");
    return policyView(ctx);
  });

  app.put("/api/v1/policy", async (req) => {
    const me = requireRole(req, "admin");
    const b = parse(policyPutSchema, req.body);
    return savePolicy(ctx, me.id, b.policy, b.baseRev, b.comment);
  });

  app.post("/api/v1/policy/check", compiling, async (req) => {
    requireRole(req, "operator");
    const b = parse(policyCheckSchema, req.body);
    return checkPolicy(ctx, b.policy, b.rev);
  });

  app.post("/api/v1/policy/apply", compiling, async (req) => {
    const me = requireRole(req, "admin");
    const b = parse(policyApplySchema, req.body);
    return applyPolicy(ctx, me.id, b.rev, b.tailnet);
  });

  app.post("/api/v1/policy/test", compiling, async (req) => {
    requireRole(req, "viewer");
    const b = parse(policyTestSchema, req.body);
    return testPolicy(ctx, b.policy, b.src, b.dst, b.port);
  });

  app.get("/api/v1/policy/targets", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req) => {
    requireRole(req, "viewer");
    return { targets: await targets(ctx) };
  });

  app.get("/api/v1/policy/revisions", async (req) => {
    requireRole(req, "viewer");
    return { revisions: await revisions(ctx) };
  });

  app.get("/api/v1/policy/revisions/:rev", async (req) => {
    requireRole(req, "viewer");
    const { rev } = parse(revParam, req.params);
    return revisionDetail(ctx, rev);
  });

  app.post("/api/v1/policy/rollback", async (req) => {
    const me = requireRole(req, "admin");
    const b = parse(policyRollbackSchema, req.body);
    return rollbackPolicy(ctx, me.id, b.rev, b.comment);
  });

  app.post("/api/v1/policy/tailnet/rollback", async (req) => {
    const me = requireRole(req, "admin");
    return rollbackTailnet(ctx, me.id);
  });

  /** A device's share of the applied policy, and what it reported. */
  app.get("/api/v1/devices/:id/acl", async (req) => {
    requireRole(req, "viewer");
    return deviceShare(ctx, idParam(req));
  });
}
