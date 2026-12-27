/*
 * Bulk actions (CONFIG-SETS.md section 4; API.md "Global configuration"): one action on every device and HaLow unit a
 * scope names. Operators and admins.
 */
import type { FastifyInstance } from "fastify";
import { bulkSchema } from "@segap/shared";
import { requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { parse } from "../http.js";
import { runBulk } from "../services/bulk.js";

export function bulkRoutes(app: FastifyInstance, ctx: Ctx) {
  app.post("/api/v1/bulk", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const me = requireRole(req, "operator");
    const b = parse(bulkSchema, req.body);
    return runBulk(ctx, me.id, b, req.ip);
  });
}
