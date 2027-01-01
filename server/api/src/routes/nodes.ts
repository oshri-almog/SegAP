/* Nodes (HaLowRouter units): list, detail, config with history, signed management, actions, series. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  NODE_ACTION_INFO, nodeActionSchema, nodeConfigCheckSchema, nodeConfigPutSchema, nodeJoinSchema, nodeLoginRotateSchema, nodePairSchema, nodePatchSchema, nodePrepareSchema,
  nodeRevertSchema, nodeUnpairSchema, regionChannels, rollbackSchema, seriesQuerySchema, validateUnitConfig, CONFIRM_S_MAX,
  CONFIRM_S_MIN, type HalowChannels, type NodeAction, type NodeConfigCheck, type NodePairResult,
} from "@segap/shared";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit.js";
import { hasRole, requireRole, type UserRow } from "../auth.js";
import type { Ctx } from "../context.js";
import { encrypt } from "../crypto.js";
import { exec, iso, many, one, POINT_SQL, tx } from "../db.js";
import { badRequest, conflict, forbidden, HttpError, idParam, notFound, parse, parseTime } from "../http.js";
import {
  callPath, clearRevision, fetchNodeConfig, history, latestRow, nodeAuth, nodeHttp, nodeJson, pendingBlock, planPush, pushNodeConfig, readUnitStatus, requireApprovedRoute,
  revision, unitCall,
} from "../services/configs.js";
import { bootNow } from "../services/boot.js";
import { confirmChange, openFirmwarePending, revertChange } from "../services/confirmer.js";
import { mgmtCapable, mgmtState, toPending } from "../services/manage.js";
import { encryptSecretFields, forgetKey, mgmtKey, pairUnit, readMgmt, routeOf, routeSigns, signedCall } from "../services/mgmt.js";
import { joinNetwork } from "../services/join.js";
import { approveDevice, getNodeRow, listNodes, nodeSummary, ownedProblem, REPORT_WINDOW_SQL, toNodeSummary, type NodeRow } from "../services/nodes.js";
import { storeScan } from "../services/geo.js";
import { holdersOf } from "../services/loginHolders.js";
import { prepareUsbBoard } from "../services/usbprep.js";
import { nodeSeries } from "../services/series.js";
import { decryptSecrets, NODE_SECRET_PATHS } from "../crypto.js";

const str = z.string().max(200);
const yes = z.union([z.literal(true), z.literal("1"), z.literal(1), z.literal("true")]);
/**
 * Each action: the unit's endpoint, its arguments (checked here: an action never forwards what it does not know),
 * how long it may take, and whether the agents must be told it is dangerous (/api/factory).
 */
const ACTIONS: Record<NodeAction, { method: "GET" | "POST"; path: string; timeoutMs: number; args?: z.ZodType<Record<string, unknown>>;
  query?: (a: Record<string, unknown>) => Record<string, string>; body?: (a: Record<string, unknown>) => string; dangerous?: boolean }> = {
  reboot: { method: "POST", path: "/api/reboot", timeoutMs: 10_000 },
  ping: { method: "GET", path: "/api/ping", timeoutMs: 20_000,
    args: z.object({ host: z.string().min(1).max(253).regex(/^[A-Za-z0-9.:-]+$/, "an address or host name"), count: z.coerce.number().int().min(1).max(10).optional() }),
    query: (a) => ({ host: String(a["host"]), ...(a["count"] !== undefined ? { count: String(a["count"]) } : {}) }) },
  scan: { method: "GET", path: "/api/scan/halow", timeoutMs: 45_000 },
  "scan-start": { method: "GET", path: "/api/scan/halow", timeoutMs: 10_000, query: () => ({ async: "1", start: "1" }) },
  "scan-results": { method: "GET", path: "/api/scan/halow", timeoutMs: 10_000, query: () => ({ async: "1" }) },
  "wifi-scan": { method: "GET", path: "/api/scan/wifi", timeoutMs: 20_000 },
  log: { method: "GET", path: "/api/log", timeoutMs: 10_000 },
  "log-clear": { method: "POST", path: "/api/log/clear", timeoutMs: 10_000 },
  "fwup-status": { method: "GET", path: "/api/fwup", timeoutMs: 10_000 },
  "fwup-check": { method: "POST", path: "/api/fwup/check", timeoutMs: 30_000 },
  "fwup-install": { method: "POST", path: "/api/fwup/install", timeoutMs: 30_000,
    args: z.object({ version: z.string().regex(/^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/, "a version such as 1.9.0").optional(), force: yes.optional(),
      confirm_s: z.coerce.number().int().min(CONFIRM_S_MIN).max(CONFIRM_S_MAX).optional() }),
    query: (a) => ({ ...(a["version"] ? { version: String(a["version"]) } : {}), ...(a["force"] !== undefined ? { force: "1" } : {}),
      ...(a["confirm_s"] !== undefined ? { confirm_s: String(a["confirm_s"]) } : {}) }) },
  "fwup-confirm": { method: "POST", path: "/api/fwup/confirm", timeoutMs: 10_000 },
  "uplink-use": { method: "POST", path: "/api/uplink/use", timeoutMs: 10_000,
    args: z.object({ iface: z.enum(["eth", "halow", "wifi", "usb", "auto"]) }), query: (a) => ({ iface: String(a["iface"]) }) },
  "mesh-use": { method: "POST", path: "/api/mesh/use", timeoutMs: 10_000,
    args: z.object({ gw: z.union([z.enum(["auto", "1", "2", "3", "4"]), z.number().int().min(1).max(4)]) }), query: (a) => ({ gw: String(a["gw"]) }) },
  "halow-switch": { method: "POST", path: "/api/halow/switch", timeoutMs: 15_000,
    args: z.object({ to: z.string().regex(/^(auto|next|[1-4]|([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2})$/, "auto, next, 1-4 or a BSSID") }), query: (a) => ({ to: String(a["to"]) }) },
  "gps-probe": { method: "POST", path: "/api/gps/probe", timeoutMs: 15_000 },
  display: { method: "POST", path: "/api/display", timeoutMs: 10_000,
    args: z.object({ cmd: z.string().regex(/^(next|test|wake|sleep|page [1-9])$/, "next, page N, test, wake or sleep") }), body: (a) => JSON.stringify({ cmd: a["cmd"] }) },
  "lora-ping": { method: "GET", path: "/api/lora/ping", timeoutMs: 25_000,
    args: z.object({ count: z.coerce.number().int().min(1).max(5).optional() }), query: (a): Record<string, string> => (a["count"] !== undefined ? { count: String(a["count"]) } : {}) },
  "lora-cmd": { method: "POST", path: "/api/lora/cmd", timeoutMs: 10_000,
    args: z.object({ peer: str.regex(/^[A-Za-z0-9:._-]{1,64}$/), cmd: str.regex(/^[a-z][a-z0-9 _-]{0,31}$/) }),
    query: (a) => ({ peer: String(a["peer"]), cmd: String(a["cmd"]) }) },
  "lora-advert": { method: "POST", path: "/api/lora/advert", timeoutMs: 10_000 },
  "factory-reset": { method: "POST", path: "/api/factory", timeoutMs: 10_000, dangerous: true },
};

const unitName = (n: Pick<NodeRow, "name" | "hostname">) => n.name ?? n.hostname;
/** Actions refused while the unit is in a job (they restart it, move its uplink or touch its firmware). */
const IN_JOB_REFUSED = new Set<NodeAction>(["reboot", "fwup-install", "fwup-confirm", "factory-reset", "uplink-use", "mesh-use", "halow-switch"]);
const errInfo = (e: unknown) => (e instanceof HttpError ? { code: e.code, message: e.message } : { code: "internal", message: (e as Error)?.message ?? String(e) });
/** The route a call to [n] takes now, for the audit log: the phone, the target, signed or Basic. */
function routeInfo(ctx: Ctx, n: NodeRow) {
  let path: string | null = null;
  try {
    path = callPath(ctx.agents, n);
  } catch {
    path = null;
  }
  return { viaDeviceId: n.via_device_id, viaDevice: n.via_device_name, target: n.via_serial ? { serial: n.via_serial } : n.ip ? { ip: n.ip } : null, path };
}

/**
 * The HaLow channels unit [n] may use in [region]: as the unit says, else from the server's table. [byDevice]: for the page of the
 * device it is plugged into, which may ask it with its own login (nodeHttp) without being approved for the unit.
 */
export async function halowChannels(ctx: Ctx, n: NodeRow, region: string, byDevice = false): Promise<HalowChannels> {
  const table = (): HalowChannels => ({ region: region, source: "table",
    channels: (regionChannels(region) ?? []).map((c) => ({ ch: c.ch, bw: c.bw, freqKhz: null, eirpDbm: null })) });
  const own = byDevice && !n.via_approved;
  if (!own && (!n.via_approved || !toNodeSummary(n).manageable)) return table();
  const call = { method: "GET" as const, path: "/api/channels", query: { region }, timeoutMs: 8_000 };
  try {
    const r = own ? await nodeHttp(ctx.agents, ctx.ring, n, call) : await unitCall(ctx.agents, ctx.ring, ctx.db, n, call, ctx.log);
    const j = JSON.parse(r.body ?? "") as { channels?: unknown };
    if (r.status !== 200 || !Array.isArray(j.channels)) return table();
    return { region: region, source: "unit", channels: (j.channels as Record<string, unknown>[]).filter((c) => typeof c["ch"] === "number")
      .map((c) => ({ ch: c["ch"] as number, bw: Number(c["bw"]) || 1, freqKhz: typeof c["freq_khz"] === "number" ? c["freq_khz"] : null,
        eirpDbm: typeof c["eirp"] === "number" ? c["eirp"] : null })) };
  } catch {
    return table();
  }
}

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
    const u = requireRole(req, "viewer");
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
    const loginHolders = hasRole(u, "admin") ? { loginHolders: await holdersOf(ctx.db, id) } : {};
    return { node: toNodeSummary(n), status: n.last_status ?? null, statusAt: iso(n.last_status_at), devices, ...loginHolders };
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
        const liveGps = `(position_source IN ('gps', 'shared') AND position_at > now() - ${REPORT_WINDOW_SQL})`;
        await exec(ctx.db,
          `UPDATE nodes SET fixed_position = ${POINT_SQL(3, 2)},
                  position = CASE WHEN ${liveGps} THEN position ELSE ${POINT_SQL(3, 2)} END,
                  position_source = CASE WHEN ${liveGps} THEN position_source ELSE 'fixed' END,
                  position_at = CASE WHEN ${liveGps} THEN position_at ELSE now() END,
                  position_from = CASE WHEN ${liveGps} THEN position_from END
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
    // only when asked: the phone the admin named is approved for the unit (its login, reads, changes)
    const approved = toApprove ? await approveDevice(ctx.db, id, b.viaDeviceId!, me.id) : false;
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

  /**
   * Runs [fn] (a change or an action on unit [n]) and audits it, failures included (S12): what, through which route,
   * the revision before and after, the paths, the guard rules acknowledged, the outcome.
   */
  const audited = async <T>(req: FastifyRequest, me: UserRow, n: NodeRow, action: string, summary: string, details: Record<string, unknown>,
    fn: () => Promise<T>, after?: (r: T) => Record<string, unknown>): Promise<T> => {
    const before = { revBefore: n.config_rev, route: routeInfo(ctx, n) };
    try {
      const r = await fn();
      const row = await getNodeRow(ctx.db, n.id);
      await audit(ctx.db, { userId: me.id, action, targetType: "node", targetId: n.id, summary,
        details: { ...details, ...before, revAfter: row?.config_rev ?? null, ok: true, ...(after ? after(r) : {}) }, ip: req.ip });
      void ctx.live.pushNodes([n.id]);
      return r;
    } catch (e) {
      await audit(ctx.db, { userId: me.id, action, targetType: "node", targetId: n.id, summary: `${summary} (failed: ${errInfo(e).message})`,
        details: { ...details, ...before, ok: false, error: errInfo(e) }, ip: req.ip });
      throw e;
    }
  };

  app.put("/api/v1/nodes/:id/config", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(nodeConfigPutSchema, req.body);
    if (b.baseRev && n.config_rev && b.baseRev !== n.config_rev) {
      throw conflict("the unit's configuration changed since you loaded it; reload and edit again", { rev: n.config_rev });
    }
    return audited(req, me, n, "node.config.put", `changed the configuration of ${unitName(n)}${b.comment ? `: ${b.comment}` : ""}`,
      { apply: b.apply !== false, acknowledge: b.acknowledge ?? [], confirmS: b.confirmS ?? null, autoConfirm: b.autoConfirm ?? true },
      () => pushNodeConfig(ctx.db, ctx.ring, ctx.agents, id, b.config, {
        apply: b.apply !== false, userId: me.id, comment: b.comment ?? null, log: ctx.log, acknowledge: b.acknowledge, confirmS: b.confirmS,
        autoConfirm: b.autoConfirm,
      }),
      (r) => ({ rev: r.rev, paths: r.paths, pending: r.pending ? { id: r.pending.id, confirmS: r.pending.confirmS, state: r.pending.state } : null }));
  });

  /**
   * What a save would send (the key paths, partial or whole), the guard rules it hits and the revert timer it would
   * get, the server's own field checks (the firmware's schema), and, on a unit with signed management, the unit's own
   * validator (POST /api/config/check: nothing is saved).
   */
  app.post("/api/v1/nodes/:id/config/check", async (req): Promise<NodeConfigCheck> => {
    requireRole(req, "operator");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(nodeConfigCheckSchema, req.body);
    requireApprovedRoute(n);
    const plan = await planPush(ctx.db, ctx.ring, ctx.agents, n, b.config, undefined, ctx.log);
    const local = validateUnitConfig(plan.clear, { fw: n.fw, board: n.board, masked: !!plan.caps?.mask });
    const owned = ownedProblem(n, plan.sent);
    if (owned) local.unshift(owned);
    const out: NodeConfigCheck = {
      ok: null, errors: [], warnings: [], unitSkipped: null, changed: plan.diff.changed, removed: plan.diff.removed, sends: plan.sends, sent: plan.sent,
      guard: plan.guard, confirmS: plan.confirmS, local,
    };
    if (plan.path !== "signed" || !plan.caps?.check) {
      out.unitSkipped = plan.path !== "signed" ? "the unit's own check needs signed management (HaLowRouter 1.9, paired)" : "this unit's firmware has no check";
      return out;
    }
    const key = mgmtKey(ctx.ring, n)!;
    // the whole configuration as it would be after the save, secrets encrypted: the validator sees the result
    const { doc } = encryptSecretFields(key, plan.partial ?? {});
    const r = await signedCall(ctx.db, ctx.ring, ctx.agents, n, { method: "POST", path: "/api/config/check", body: JSON.stringify(doc), timeoutMs: 15_000 }, ctx.log);
    const j = (r.json && typeof r.json === "object" ? r.json : {}) as Record<string, unknown>;
    if (r.status >= 300 && r.status !== 400) throw new HttpError(502, "device_error", `the unit answered ${r.status} to the check`);
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : []);
    out.ok = j["ok"] === true;
    out.errors = list(j["errors"]).concat(r.status === 400 && typeof j["error"] === "string" ? [String(j["error"])] : []);
    out.warnings = list(j["warnings"]);
    return out;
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
    const b = parse(rollbackSchema.extend({
      acknowledge: nodeConfigPutSchema.shape.acknowledge, confirmS: nodeConfigPutSchema.shape.confirmS, autoConfirm: nodeConfigPutSchema.shape.autoConfirm,
    }), req.body);
    // b.rev is a row id or a revision id (clearRevision): audit and comment name the row it resolved to
    const target = await clearRevision(ctx.db, ctx.ring, "node", id, b.rev);
    return audited(req, me, n, "node.config.rollback", `rolled ${unitName(n)} back to ${target.label}`,
      { to: { rev: target.rev, id: target.id }, acknowledge: b.acknowledge ?? [] },
      () => pushNodeConfig(ctx.db, ctx.ring, ctx.agents, id, target.config, {
        apply: true, userId: me.id, comment: b.comment ?? `rollback to ${target.label}`, log: ctx.log, acknowledge: b.acknowledge,
        confirmS: b.confirmS, autoConfirm: b.autoConfirm,
      }),
      (r) => ({ rev: r.rev, paths: r.paths }));
  });

  /**
   * Makes the unit a client of another unit's HaLow network. Admins only: the network's password reaches the unit through
   * the phone or router it is on.
   */
  app.post("/api/v1/nodes/:id/join", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(nodeJoinSchema, req.body);
    const ap = await getNodeRow(ctx.db, b.apId);
    if (!ap) throw badRequest("no such access point");
    return audited(req, me, n, "node.join", `made ${unitName(n)} a client of the HaLow network of ${unitName(ap)}`,
      { apId: ap.id, acknowledge: b.acknowledge ?? [], confirmS: b.confirmS ?? null },
      () => joinNetwork(ctx.db, ctx.ring, ctx.agents, id, ap.id, {
        userId: me.id, comment: b.comment ?? `client of the HaLow network of ${unitName(ap)}`, log: ctx.log, acknowledge: b.acknowledge, confirmS: b.confirmS,
      }),
      (r) => ({ rev: r.rev, paths: r.paths, pending: r.pending ? { id: r.pending.id, confirmS: r.pending.confirmS, state: r.pending.state } : null }));
  });

  /** Confirms the change waiting on the unit (or keeps its new firmware): signed POST /api/config/confirm. */
  app.post("/api/v1/nodes/:id/config/confirm", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const n = await mustExist(id);
    requireApprovedRoute(n);
    if (callPath(ctx.agents, n) !== "signed") throw new HttpError(409, "node_unpaired", "confirming a change needs signed management (HaLowRouter 1.9, paired)");
    await confirmChange({ db: ctx.db, ring: ctx.ring, agents: ctx.agents, log: ctx.log, live: ctx.live }, n, me.id);
    void ctx.live.pushNodes([id]);
    return { node: await nodeSummary(ctx.db, id) };
  });

  /** Reverts the change waiting on the unit now: signed POST /api/config/revert (the unit goes back to the previous config). */
  app.post("/api/v1/nodes/:id/config/revert", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const n = await mustExist(id);
    parse(nodeRevertSchema, req.body);
    requireApprovedRoute(n);
    if (callPath(ctx.agents, n) !== "signed") throw new HttpError(409, "node_unpaired", "reverting a change needs signed management (HaLowRouter 1.9, paired)");
    await revertChange({ db: ctx.db, ring: ctx.ring, agents: ctx.agents, log: ctx.log, live: ctx.live }, n, me.id);
    void ctx.live.pushNodes([id]);
    return { node: await nodeSummary(ctx.db, id) };
  });

  /* ---------------------------------------------------------------- signed management */

  /**
   * Pairs the unit with this server (admins). Only through a phone (or router) an admin approved for the unit (a
   * node_trust row of source 'admin'), never one approved only by reaching the unit first: the key exchange goes
   * through it. X25519 (MGMT.md §6): signed with the current key when re-keying, else with the unit's admin login. A
   * unit that runs its factory admin password then gets a random one (setLogin, default on), sent encrypted.
   */
  app.post("/api/v1/nodes/:id/pair", async (req): Promise<NodePairResult> => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(nodePairSchema, req.body ?? {});
    const route = routeOf(n);
    const trust = await one<{ source: string }>(ctx.db,
      `SELECT t.source FROM node_trust t JOIN devices d ON d.id = t.device_id AND d.deleted_at IS NULL WHERE t.node_id = $1 AND t.device_id = $2`,
      [id, route.deviceId]);
    const details = { viaDeviceId: route.deviceId, viaDevice: n.via_device_name, target: route.target };
    if (trust?.source !== "admin") {
      await audit(ctx.db, { userId: me.id, action: "node.mgmt.pair", targetType: "node", targetId: id,
        summary: `${unitName(n)}: pairing refused, ${n.via_device_name ?? "the phone"} is not approved for it by an admin`, details: { ...details, ok: false }, ip: req.ip });
      throw new HttpError(403, "node_unapproved",
        `pairing goes only through a phone an admin approved for this unit (the key exchange passes through it): ${n.via_device_name ?? "the phone"} ` +
        (trust ? "was approved only because it reached the unit first: approve it on this page" : "is not approved for it") + ", then pair again");
    }
    if (!routeSigns(ctx.agents, route)) {
      throw new HttpError(409, "agent_unsigned", `${n.via_device_name ?? "the phone"} can't relay signed calls yet (no node.sign): update SegAP or segapd there first`);
    }
    if (!mgmtCapable(n)) await readMgmt(ctx.db, ctx.agents, n, route, null);
    const out = await audited(req, me, n, "node.mgmt.pair", `paired ${unitName(n)} with this server`, details,
      () => pairUnit(ctx.db, ctx.ring, ctx.agents, n, nodeAuth(ctx.ring, n), route.deviceId, ctx.log),
      (r) => ({ kid: r.kid, method: r.method, fm: r.fm }));
    let paired = (await getNodeRow(ctx.db, id))!;
    await readUnitStatus(ctx.db, ctx.ring, ctx.agents, paired, ctx.log).catch((e) => ctx.log.warn({ err: e, nodeId: id }, "could not read a unit's status after pairing it"));
    paired = (await getNodeRow(ctx.db, id))!;
    let login: NodePairResult["login"] = null;
    let message = `paired: key ${out.kid}`;
    if (b.setLogin !== false && mgmtState(paired).defaultPass === true) {
      try {
        await rotateLogin(req, me, paired, "the unit ran its factory admin password");
        login = "generated";
        message += "; it ran its factory admin password, so a random one was set (sent encrypted, kept by the server)";
      } catch (e) {
        login = "failed";
        message += `; setting a new admin password failed: ${errInfo(e).message}`;
      }
    } else if (b.setLogin !== false) {
      login = "kept";
    }
    void ctx.live.pushNodes([id]);
    return { node: (await nodeSummary(ctx.db, id))!, kid: out.kid, method: out.method, login, message };
  });

  /**
   * Prepares the RC32 on a phone's (or router's) USB over its console (`usb.pair`, admins): pairs it with this server
   * (1.9+), sets a new random admin password and rescue AP password (kept encrypted by the server), turns on
   * automatic updates. Through an agent an admin approved for the unit.
   */
  app.post("/api/v1/nodes/:id/prepare", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(nodePrepareSchema, req.body ?? {});
    return prepareUsbBoard(ctx, n, me.id, b, req.ip);
  });

  /** A new random admin password on the unit (signed, encrypted, with a revert timer), kept as the unit's login once confirmed. */
  const rotateLogin = async (req: FastifyRequest, me: UserRow, n: NodeRow, why: string) => {
    if (callPath(ctx.agents, n) !== "signed") throw new HttpError(409, "node_unpaired", "setting a login remotely needs signed management (HaLowRouter 1.9, paired)");
    const blocked = pendingBlock(n);
    if (blocked) throw blocked;
    const latest = await latestRow(ctx.db, "node", n.id);
    const base = latest ? (decryptSecrets(ctx.ring, latest.config, NODE_SECRET_PATHS) as Record<string, unknown>)
      : (await fetchNodeConfig(ctx.db, ctx.ring, ctx.agents, n.id, true, false, ctx.log)).config;
    const cfg = structuredClone(base) as { sys?: Record<string, unknown> };
    cfg.sys = { ...(cfg.sys ?? {}), admin_pass: randomBytes(18).toString("base64url") };
    return audited(req, me, n, "node.login.rotate", `set a new random admin password on ${unitName(n)} (${why})`, {},
      () => pushNodeConfig(ctx.db, ctx.ring, ctx.agents, n.id, cfg as Record<string, unknown>, {
        apply: true, userId: me.id, comment: "new random admin password", log: ctx.log, acknowledge: ["login"], autoConfirm: true,
      }),
      (r) => ({ rev: r.rev, pending: r.pending?.id ?? null }));
  };

  app.post("/api/v1/nodes/:id/login", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const n = await mustExist(id);
    parse(nodeLoginRotateSchema, req.body);
    requireApprovedRoute(n);
    const r = await rotateLogin(req, me, n, "asked by an admin");
    return { ...r, node: await nodeSummary(ctx.db, id) };
  });

  /**
   * Unpairs the unit (admins; `confirm` is its name, typed): signed POST /api/mgmt/unpair (marked dangerous for the
   * agents), then the server forgets the key. `forgetOnly`: forget the key without asking the unit (reset or replaced).
   */
  app.post("/api/v1/nodes/:id/unpair", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(nodeUnpairSchema, req.body);
    if (b.confirm.trim() !== unitName(n)) throw badRequest(`type the unit's name (${unitName(n)}) to unpair it`);
    if (!n.mgmt_key_enc) throw new HttpError(409, "node_unpaired", "the server holds no key for this unit");
    await audited(req, me, n, "node.mgmt.unpair", `unpaired ${unitName(n)}${b.forgetOnly ? " (the server's key only)" : ""}`, { forgetOnly: !!b.forgetOnly, kid: n.mgmt_kid },
      async () => {
        if (!b.forgetOnly) {
          requireApprovedRoute(n);
          try {
            const r = await signedCall(ctx.db, ctx.ring, ctx.agents, n, { method: "POST", path: "/api/mgmt/unpair", body: "{}", timeoutMs: 10_000, dangerous: true }, ctx.log);
            if (r.status >= 300) throw new HttpError(502, "device_error", `the unit answered ${r.status} to the unpair`);
          } catch (e) {
            // the unit holds no key any more anyway: forgetting ours is all that is left
            if (!(e instanceof HttpError) || e.code !== "node_unpaired") throw e;
          }
        }
        await forgetKey(ctx.db, id);
      });
    return { node: await nodeSummary(ctx.db, id) };
  });

  /**
   * Forgets a unit that is gone (a board replaced, a record left from before HaLowRouter 1.9 shared its factory MAC):
   * its record, configurations, revisions, readings and links. Only while it is offline, holds no management key of
   * this server (unpair it first; "the server's key only" when it can't be reached) and has nothing waiting or
   * running. Reported again later, it comes back as a new unit.
   */
  app.delete("/api/v1/nodes/:id", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const n = await mustExist(id);
    const name = unitName(n);
    if (n.online) throw new HttpError(409, "node_online", `${name} is online: only a unit that is gone can be forgotten`);
    if (n.mgmt_key_enc) {
      throw new HttpError(409, "node_paired", `${name} is paired with this server: unpair it first (its Actions tab; "the server's key only" when it can't be reached)`);
    }
    const blocked = pendingBlock(n);
    if (blocked) throw blocked;
    await tx(ctx.db, async (c) => {
      // the readings have no foreign key (hypertables): the rest goes with the unit (ON DELETE CASCADE / SET NULL)
      await c.query("DELETE FROM node_samples WHERE node_id = $1", [id]);
      await c.query("DELETE FROM link_samples WHERE child_id = $1 OR parent_id = $1", [id]);
      await c.query("DELETE FROM nodes WHERE id = $1", [id]);
    });
    await audit(ctx.db, { userId: me.id, action: "node.delete", targetType: "node", targetId: id, summary: `forgot ${name}`,
      details: { hostname: n.hostname, factoryMac: n.factory_mac, halowMac: n.halow_mac, lastSeenAt: n.last_seen_at }, ip: req.ip });
    return { ok: true };
  });

  /**
   * The HaLow channels of a region: the unit's own list (GET /api/channels?region=) when it can be asked, else the
   * server's copy of the firmware's table.
   */
  app.get("/api/v1/nodes/:id/channels", async (req): Promise<HalowChannels> => {
    requireRole(req, "viewer");
    const id = idParam(req);
    const n = await mustExist(id);
    const q = parse(z.object({ region: z.string().regex(/^[A-Z]{2}$/, "a region such as US") }), req.query);
    return halowChannels(ctx, n, q.region);
  });

  /* ---------------------------------------------------------------- actions */
  app.post("/api/v1/nodes/:id/action", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const n = await mustExist(id);
    const b = parse(nodeActionSchema, req.body);
    const info = NODE_ACTION_INFO[b.action];
    const a = ACTIONS[b.action];
    if (info.role === "admin" && !hasRole(me, "admin")) throw forbidden(`only admins run ${info.label.toLowerCase()}`);
    if (b.action === "factory-reset" && (b.confirm ?? "").trim() !== unitName(n)) {
      throw badRequest(`type the unit's name (${unitName(n)}) to reset it to its factory settings`);
    }
    // a unit in a job: nothing that restarts it, moves its uplink or touches its firmware meanwhile
    if (n.job && IN_JOB_REFUSED.has(b.action)) {
      throw new HttpError(409, "node_in_job", `this unit is in job #${n.job.id} (${n.job.kind}): no ${info.label.toLowerCase()} until it is over`, { jobId: n.job.id });
    }
    const args = a.args ? parse(a.args, b.args ?? {}) : {};
    if (!a.args && b.args && Object.keys(b.args).length) throw badRequest(`${b.action} takes no arguments`);
    if (info.needsMgmt && callPath(ctx.agents, n) !== "signed") throw new HttpError(409, "node_unpaired", `${info.label} needs signed management (HaLowRouter 1.9, paired)`);
    // firmware: no install while a change or another install waits for its confirm; reinstall, downgrade and a revert
    // timer need signed management (MGMT.md §9)
    if (b.action === "fwup-install") {
      const blocked = pendingBlock(n);
      if (blocked) throw blocked;
      if ((args["force"] !== undefined || args["confirm_s"] !== undefined) && callPath(ctx.agents, n) !== "signed") {
        throw badRequest("reinstalling, downgrading (force) and a verify timer need signed management (HaLowRouter 1.9, paired)");
      }
    }
    const query = a.query ? a.query(args) : {};
    const run = async () => {
      // every action, also a read such as the log or a scan (which feeds the coverage map), only through a phone
      // approved for the unit: nodeJson refuses others (node_unapproved)
      const res = await nodeJson(ctx.agents, ctx.ring, ctx.db, n, {
        method: a.method, path: a.path, ...(Object.keys(query).length || a.method === "GET" ? { query } : {}), timeoutMs: a.timeoutMs,
        ...(a.method === "POST" ? { body: a.body ? a.body(args) : "" } : {}), ...(a.dangerous ? { dangerous: true } : {}),
      }, ctx.log);
      // scans feed the coverage map
      if (b.action === "scan" || b.action === "scan-results") await storeScan(ctx.db, id, res);
      if (b.action === "fwup-install" && callPath(ctx.agents, n) === "signed") {
        const version = typeof args["version"] === "string" ? args["version"] : (res as { installing?: string } | null)?.installing || null;
        if (version) {
          const before = (res as { installed?: unknown } | null)?.installed;
          // the boot it runs now: a restart since shows as another boot id (the open GET /api/mgmt, proven with the key; through
          // a tunnel a signed status's sys.boot, HaLowRouter 1.10)
          const boot = await bootNow(ctx.db, ctx.ring, ctx.agents, n, ctx.log).catch(() => null);
          const p = await openFirmwarePending(ctx.db, n, me.id, version, typeof args["confirm_s"] === "number" ? args["confirm_s"] : null,
            typeof before === "string" ? before : null, boot);
          return { ...(res as object), pending: p ? toPending(p) : null };
        }
      }
      return res;
    };
    if (!info.danger && b.action !== "ping" && b.action !== "scan") return run();
    return audited(req, me, n, `node.${b.action}`, `${info.label.toLowerCase()} on ${unitName(n)}`, { args: query }, run);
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
