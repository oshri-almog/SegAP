/* Nodes (HaLowRouter units): list, detail, config with history, actions, series. */
import type { FastifyInstance } from "fastify";
import { nodeActionSchema, nodeConfigPutSchema, nodePatchSchema, rollbackSchema, seriesQuerySchema } from "@segap/shared";
import { z } from "zod";
import { audit } from "../audit.js";
import { hasRole, requireRole } from "../auth.js";
import type { Ctx } from "../context.js";
import { encrypt } from "../crypto.js";
import { exec, iso, many, one, POINT_SQL, tx } from "../db.js";
import { badRequest, conflict, forbidden, idParam, notFound, parse, parseTime } from "../http.js";
import { clearRevision, fetchNodeConfig, history, nodeJson, pushNodeConfig, revision } from "../services/configs.js";
import { getNodeRow, listNodes, nodeSummary, REPORT_WINDOW_SQL, toNodeSummary } from "../services/nodes.js";
import { storeScan } from "../services/geo.js";
import { nodeSeries } from "../services/series.js";

const ACTIONS: Record<string, { method: "GET" | "POST"; path: string; timeoutMs: number; danger?: boolean }> = {
  reboot: { method: "POST", path: "/api/reboot", timeoutMs: 10_000, danger: true },
  ping: { method: "GET", path: "/api/ping", timeoutMs: 20_000 },
  scan: { method: "GET", path: "/api/scan/halow", timeoutMs: 30_000 },
  log: { method: "GET", path: "/api/log", timeoutMs: 10_000 },
  "fwup-check": { method: "POST", path: "/api/fwup/check", timeoutMs: 30_000 },
  "fwup-install": { method: "POST", path: "/api/fwup/install", timeoutMs: 30_000, danger: true },
};

export function nodeRoutes(app: FastifyInstance, ctx: Ctx) {
  const mustExist = async (id: string) => {
    const n = await getNodeRow(ctx.db, id);
    if (!n) throw notFound("no such unit");
    return n;
  };

  app.get("/api/v1/nodes", async (req) => {
    requireRole(req, "viewer");
    const q = parse(z.object({ siteId: z.string().uuid().optional(), deviceId: z.string().uuid().optional() }), req.query);
    return { nodes: await listNodes(ctx.db, q) };
  });

  app.get("/api/v1/nodes/:id", async (req) => {
    requireRole(req, "viewer");
    const id = idParam(req);
    const n = await mustExist(id);
    // the devices attached to this unit, from the network-wide list of the phone that sees it
    let devices: unknown[] = [];
    if (n.via_device_id) {
      const row = await many<{ last_tel: { rc32?: { clients?: unknown }[] } | null }>(ctx.db, "SELECT last_tel FROM devices WHERE id = $1", [n.via_device_id]);
      const seen = new Set<string>();
      for (const r of row[0]?.last_tel?.rc32 ?? []) {
        const raw = (r.clients as { devices?: unknown } | null | undefined)?.devices;
        for (const d of Array.isArray(raw) ? (raw as Record<string, unknown>[]) : []) {
          const mac = typeof d["mac"] === "string" ? d["mac"].toUpperCase() : "";
          if (typeof d["unit"] === "string" && d["unit"].toLowerCase() === n.hostname.toLowerCase() && mac && !seen.has(mac)) {
            seen.add(mac);
            devices.push(d);
          }
        }
      }
    }
    return { node: toNodeSummary(n), status: n.last_status ?? null, statusAt: iso(n.last_status_at), devices };
  });

  app.patch("/api/v1/nodes/:id", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(nodePatchSchema, req.body);
    if (b.credentials && !hasRole(me, "admin")) throw forbidden("only admins set unit logins");
    if (b.approveVia && !hasRole(me, "admin")) throw forbidden("only admins approve phones for a unit");
    if (!!b.approveVia !== !!b.viaDeviceId) {
      throw badRequest("approveVia goes with viaDeviceId, the phone you were shown as the one the unit is reached through (via.deviceId): " +
        "the server approves that phone, never whichever phone reaches the unit when the request arrives");
    }
    // the phone to approve: one that is not removed and that reaches or reached the unit (the one shown, which may
    // have lost the route since)
    const toApprove = b.viaDeviceId
      ? await one<{ name: string; reached: boolean }>(ctx.db,
        `SELECT d.name, (coalesce(d.id = $3::uuid, false)
                         OR EXISTS (SELECT 1 FROM node_reach r WHERE r.node_id = $1 AND r.device_id = d.id)) AS reached
           FROM devices d WHERE d.id = $2 AND d.deleted_at IS NULL`, [id, b.viaDeviceId, n.via_device_id])
      : null;
    if (b.viaDeviceId && !toApprove) throw badRequest("no such phone: it is not enrolled, or it was removed");
    if (toApprove && !toApprove.reached) throw badRequest(`${toApprove.name} has not reached this unit: only a phone that reaches it can be approved for it`);
    // the unit's site approves the site's phones for it (services/nodes.ts approvedSql)
    if (b.siteId !== undefined && (b.siteId ?? null) !== n.site_id && !hasRole(me, "admin")) {
      throw forbidden("only admins move units between sites (a unit's site approves that site's phones for the unit)");
    }
    await exec(ctx.db,
      `UPDATE nodes SET name = coalesce($2, name), site_id = CASE WHEN $3::boolean THEN $4::uuid ELSE site_id END WHERE id = $1`,
      [id, b.name ?? null, b.siteId !== undefined, b.siteId ?? null]);
    if (b.fixedPosition !== undefined) {
      if (b.fixedPosition) {
        // the unit's own GPS fix stays its position while it is live: taken within the report window (3 minutes,
        // or 3 telemetry intervals when longer), as a unit counts as online; else the fixed position replaces it
        const liveGps = `(position_source = 'gps' AND position_at > now() - ${REPORT_WINDOW_SQL})`;
        await exec(ctx.db,
          `UPDATE nodes SET fixed_position = ${POINT_SQL(3, 2)},
                  position = CASE WHEN ${liveGps} THEN position ELSE ${POINT_SQL(3, 2)} END,
                  position_source = CASE WHEN ${liveGps} THEN position_source ELSE 'fixed' END,
                  position_at = CASE WHEN ${liveGps} THEN position_at ELSE now() END
            WHERE id = $1`, [id, b.fixedPosition.lat, b.fixedPosition.lon]);
      } else {
        await exec(ctx.db,
          `UPDATE nodes SET fixed_position = NULL,
                  position = CASE WHEN position_source = 'fixed' THEN NULL ELSE position END,
                  position_source = CASE WHEN position_source = 'fixed' THEN NULL ELSE position_source END
            WHERE id = $1`, [id]);
      }
    }
    if (b.credentials) {
      // the login an admin sets is the unit's login now (a pending one is forgotten). It approves no phone: it
      // goes only through phones approved for the unit, whichever phone the unit is reached through now.
      await exec(ctx.db, "UPDATE nodes SET credentials_enc = $2, pending_credentials_enc = NULL WHERE id = $1",
        [id, encrypt(ctx.ring, JSON.stringify(b.credentials))]);
    }
    // only when asked: the phone the admin named is approved for the unit (its login, reads, changes). Once the
    // unit's row is free, like a phone's report of it (services/nodes.ts withUnit): a report waiting for the row
    // then sees the approval, and the approval waits for a report that came first.
    const approved = toApprove
      ? await tx(ctx.db, async (c) => {
        await c.query("SELECT 1 FROM nodes WHERE id = $1 FOR NO KEY UPDATE", [id]);
        return exec(c,
          `INSERT INTO node_trust (node_id, device_id, approved_by)
           SELECT $1, d.id, $3 FROM devices d WHERE d.id = $2 AND d.deleted_at IS NULL ON CONFLICT DO NOTHING`, [id, b.viaDeviceId, me.id]);
      })
      : 0;
    const what = Object.keys(b).filter((k) => k !== "approveVia" && k !== "viaDeviceId").map((k) => (k === "credentials" ? "login" : k));
    if (approved) what.push(`approved phone ${toApprove!.name}`);
    await audit(ctx.db, { userId: me.id, action: "node.update", targetType: "node", targetId: id, summary: `${n.name ?? n.hostname}: ${what.join(", ")}`,
      details: approved ? { approvedDeviceId: b.viaDeviceId } : undefined, ip: req.ip });
    void ctx.live.pushNodes([id]);
    return { node: await nodeSummary(ctx.db, id) };
  });

  /* ---------------------------------------------------------------- config */
  app.get("/api/v1/nodes/:id/config", async (req) => {
    const u = requireRole(req, "viewer");
    const id = idParam(req);
    await mustExist(id);
    const secrets = (req.query as { secrets?: string }).secrets === "1";
    if (secrets && !hasRole(u, "admin")) throw forbidden("only admins see secrets");
    const r = await fetchNodeConfig(ctx.db, ctx.ring, ctx.agents, id, secrets, true, ctx.log);
    if (secrets) {
      await audit(ctx.db, { userId: u.id, action: "node.config.secrets", targetType: "node", targetId: id, summary: "viewed the unit configuration with passwords", ip: req.ip });
    }
    return r;
  });

  app.put("/api/v1/nodes/:id/config", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(nodeConfigPutSchema, req.body);
    if (b.baseRev && n.config_rev && b.baseRev !== n.config_rev) {
      throw conflict("the unit's configuration changed since you loaded it; reload and edit again", { rev: n.config_rev });
    }
    const res = await pushNodeConfig(ctx.db, ctx.ring, ctx.agents, id, b.config, b.apply !== false, me.id, b.comment ?? null, ctx.log);
    await audit(ctx.db, { userId: me.id, action: "node.config.put", targetType: "node", targetId: id,
      summary: `changed the configuration of ${n.name ?? n.hostname}${b.comment ? `: ${b.comment}` : ""}`, details: { rev: res.rev, apply: b.apply !== false }, ip: req.ip });
    return res;
  });

  app.get("/api/v1/nodes/:id/config/history", async (req) => {
    requireRole(req, "viewer");
    const id = idParam(req);
    await mustExist(id);
    return { revisions: await history(ctx.db, ctx.ring, "node", id) };
  });

  /** :rev is a revision id, or a revision's row id (`id`: that one stored row). */
  app.get("/api/v1/nodes/:id/config/history/:rev", async (req) => {
    const u = requireRole(req, "viewer");
    const id = idParam(req);
    const rev = (req.params as { rev: string }).rev;
    const secrets = (req.query as { secrets?: string }).secrets === "1";
    if (secrets && !hasRole(u, "admin")) throw forbidden("only admins see secrets");
    const r = await revision(ctx.db, ctx.ring, "node", id, rev, secrets);
    if (!r) throw notFound("no such revision");
    if (secrets) {
      await audit(ctx.db, { userId: u.id, action: "node.config.secrets", targetType: "node", targetId: id,
        summary: `viewed unit configuration revision ${r.rev.slice(0, 8)} with passwords`, details: { rev: r.rev, id: r.id }, ip: req.ip });
    }
    return r;
  });

  app.post("/api/v1/nodes/:id/config/rollback", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(rollbackSchema, req.body);
    // b.rev is a row id or a revision id (clearRevision): audit and comment name the row it resolved to
    const target = await clearRevision(ctx.db, ctx.ring, "node", id, b.rev);
    const res = await pushNodeConfig(ctx.db, ctx.ring, ctx.agents, id, target.config, true, me.id, b.comment ?? `rollback to ${target.label}`, ctx.log);
    await audit(ctx.db, { userId: me.id, action: "node.config.rollback", targetType: "node", targetId: id,
      summary: `rolled ${n.name ?? n.hostname} back to ${target.label}`, details: { to: { rev: target.rev, id: target.id }, rev: res.rev }, ip: req.ip });
    return res;
  });

  /* ---------------------------------------------------------------- actions */
  app.post("/api/v1/nodes/:id/action", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(nodeActionSchema, req.body);
    const a = ACTIONS[b.action]!;
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(b.args ?? {})) query[k] = String(v);
    if (b.action === "ping" && !query["host"]) throw badRequest("ping needs args.host");
    // every action, also a read such as the log or a scan (which feeds the coverage map), only through a phone
    // approved for the unit: nodeJson refuses others (node_unapproved)
    const res = await nodeJson(ctx.agents, ctx.ring, ctx.db, n, { method: a.method, path: a.path, query, timeoutMs: a.timeoutMs, ...(a.method === "POST" ? { body: "" } : {}) }, ctx.log);
    // scans feed the coverage map
    if (b.action === "scan") await storeScan(ctx.db, id, res);
    if (a.danger || b.action === "ping" || b.action === "scan") {
      await audit(ctx.db, { userId: me.id, action: `node.${b.action}`, targetType: "node", targetId: id,
        summary: `${b.action} on ${n.name ?? n.hostname}`, details: query, ip: req.ip });
    }
    return res;
  });

  app.get("/api/v1/nodes/:id/series", async (req) => {
    requireRole(req, "viewer");
    const id = idParam(req);
    await mustExist(id);
    const q = parse(seriesQuerySchema, req.query);
    const to = parseTime(q.to, new Date());
    const from = parseTime(q.from, new Date(to.getTime() - 24 * 3600_000));
    return { points: await nodeSeries(ctx.db, id, q.metric, from, to, q.bucket) };
  });
}
