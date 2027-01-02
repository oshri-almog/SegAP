/* Devices (SegAP phones and routers): list, detail, config with history, actions, diagnostics, series, Tailscale nodes. */
import type { FastifyInstance } from "fastify";
import {
  boardLoginsSchema, configPutSchema, deviceListQuerySchema, devicePatchSchema, hotspotActionSchema, loginAnswerSchema, tsNodeLoginSchema, tsNodeLogoutSchema, hotspotResultSchema, logsResultSchema, networkEnableSchema,
  pingBodySchema, pingResultSchema, profileSelectSchema, rollbackSchema, seriesQuerySchema, type DeviceDetail, type DeviceRemoval, type DeviceSummary, type DeviceTailnetRemoval,
} from "@segap/shared";
import { z } from "zod";
import { HOTSPOT_TIMEOUT_MS } from "../agents/hub.js";
import { audit } from "../audit.js";
import { hasRole, requireRole, type UserRow } from "../auth.js";
import type { Ctx } from "../context.js";
import { exec, iso, one } from "../db.js";
import { revokeEnrollKey } from "../enrollKeys.js";
import { badRequest, forbidden, idParam, notFound, parse, parseTime } from "../http.js";
import { answerLoginRequest, forgetDevice, loginRequests, setBoardLogins } from "../services/boardLogins.js";
import { clearRevision, history, latestRevision, pushDeviceConfig, revision, storeChangeResult } from "../services/configs.js";
import { keepShare } from "../services/policy.js";
import { keepAddressing } from "../services/addressing.js";
import { afterDeviceMoved, keepSet, noteDeviceConfig } from "../services/configsets.js";
import { deviceSummary, getDeviceRow, idNamesSql, listDevices, deviceExtras, toDeviceSummary } from "../services/devices.js";
import { loginsHeldBy } from "../services/loginHolders.js";
import { deviceSeries } from "../services/series.js";
import { tsNodes } from "../tsnodes.js";

const wantSecrets = (q: unknown) => (q as { secrets?: string } | undefined)?.secrets === "1";

export function deviceRoutes(app: FastifyInstance, ctx: Ctx) {
  const mustExist = async (id: string) => {
    const d = await getDeviceRow(ctx.db, id);
    if (!d) throw notFound("no such device");
    return d;
  };
  /** [d] as [u] may see it: login requests are the admins' business. */
  const seenBy = (u: UserRow, d: DeviceSummary): DeviceSummary => (hasRole(u, "admin") ? { ...d, loginRequests: loginRequests(d.id) } : d);

  app.get("/api/v1/devices", async (req) => {
    const u = requireRole(req, "viewer");
    const q = parse(deviceListQuerySchema, req.query);
    return { devices: (await listDevices(ctx.db, q)).map((d) => seenBy(u, d)) };
  });

  /* ---------------------------------------------------------------- logins of HaLow boards (services/boardLogins.ts) */

  app.get("/api/v1/login-requests", async (req) => {
    requireRole(req, "admin");
    return { requests: loginRequests() };
  });

  app.post("/api/v1/login-requests/:id", async (req) => {
    const me = requireRole(req, "admin");
    const b = parse(loginAnswerSchema, req.body);
    return answerLoginRequest(ctx, idParam(req), b.answer, me.id, req.ip);
  });

  app.put("/api/v1/devices/:id/board-logins", async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    await setBoardLogins(ctx, id, parse(boardLoginsSchema, req.body).on, me.id, req.ip);
    return { device: seenBy(me, (await deviceSummary(ctx.db, id))!) };
  });

  app.get("/api/v1/devices/:id", async (req) => {
    const u = requireRole(req, "viewer");
    const id = idParam(req);
    const d = await mustExist(id);
    const extras = (await deviceExtras(ctx.db, [id])).get(id);
    // the boards' node ids, by factory MAC from their status
    const tel = d.last_tel;
    const rc32 = [];
    for (const r of tel?.rc32 ?? []) {
      const status = r["status"] as { sys?: { mac?: string; hostname?: string } } | null | undefined;
      const mac = status?.sys?.mac?.toUpperCase().replace(/[^0-9A-F]/g, "").match(/../g)?.join(":") ?? null;
      const node = mac
        ? await one<{ id: string }>(ctx.db, "SELECT id FROM nodes WHERE factory_mac = $1", [mac])
        : status?.sys?.hostname
          ? await one<{ id: string }>(ctx.db, "SELECT id FROM nodes WHERE lower(hostname) = lower($1) ORDER BY last_seen_at DESC LIMIT 1", [status.sys.hostname])
          : null;
      rc32.push({ ...r, nodeId: node?.id ?? null });
    }
    const groups = await one<{ g: { id: string | null; name: string | null }[] | null }>(ctx.db,
      `SELECT ${idNamesSql("config->'groups'")} AS g FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1`, [id]);
    const groupNames = Object.fromEntries((groups?.g ?? []).filter((g) => g.id != null).map((g) => [g.id!, g.name ?? g.id!]));
    const profileId = tel?.phone?.engine?.profileId ?? null;
    const device = seenBy(u, toDeviceSummary(d, extras));
    // a node's login link lets whoever opens it put the node (and the subnet it shares) in their own tailnet: never
    // stored (ingest.ts), and served to admins only by GET /devices/:id/ts
    const ts = tel?.ts ? tel.ts.map((n) => ({ ...n, authUrl: null })) : undefined;
    const out: DeviceDetail = {
      device,
      // the phone's configRev is a plain hash of its config (passwords included): only its revision id is shown
      telemetry: tel
        ? { ...tel, phone: { ...tel.phone, configRev: device.configRev, profileName: (profileId && extras?.profiles.find((p) => p.id === profileId)?.name) || null, groupNames }, rc32,
          ...(ts ? { ts } : {}) }
        : null,
      telemetryAt: iso(d.last_tel_at),
    };
    return out;
  });

  app.patch("/api/v1/devices/:id", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const d = await mustExist(id);
    const b = parse(devicePatchSchema, req.body);
    // a phone's site approves it for the site's units and for the units the site's other phones are approved for
    // (services/nodes.ts approvedSql)
    if (b.siteId !== undefined && (b.siteId ?? null) !== d.site_id && !hasRole(me, "admin")) {
      throw forbidden("only admins move devices between sites (a device's site approves it for units)");
    }
    // automatic login creates Tailscale keys: admins only (the unchanged value may be sent), and for routers only
    if (b.tsAutoLogin !== undefined && b.tsAutoLogin !== d.ts_auto_login) {
      if (!hasRole(me, "admin")) throw forbidden("only admins switch automatic Tailscale login");
      // phones too since NODE-NAMING.md (it acts once a phone announces tailscale-nodes)
    }
    await exec(ctx.db,
      `UPDATE devices SET name = coalesce($2, name), notes = coalesce($3, notes),
              site_id = CASE WHEN $4::boolean THEN $5::uuid ELSE site_id END, ts_auto_login = coalesce($6, ts_auto_login) WHERE id = $1`,
      [id, b.name ?? null, b.notes ?? null, b.siteId !== undefined, b.siteId ?? null, b.tsAutoLogin ?? null]);
    await audit(ctx.db, { userId: me.id, action: "device.update", targetType: "device", targetId: id,
      summary: `updated ${Object.keys(b).join(", ")}`, ip: req.ip });
    void ctx.live.pushDevice(id);
    // another site may mean another config set (CONFIG-SETS.md 1.4)
    if (b.siteId !== undefined && (b.siteId ?? null) !== d.site_id) {
      void afterDeviceMoved(ctx, id, me.id).catch((err: unknown) => ctx.log.warn({ err, deviceId: id }, "config set sync after a move failed"));
    }
    return { device: seenBy(me, (await deviceSummary(ctx.db, id))!) };
  });

  /**
   * Removes the device. Its enrollment key to the tailnet (a router enrolled without Tailscale) is revoked now; with
   * `?removeTailnet=1` its Tailscale machines are removed from the tailnet too: the router-level node and its
   * networks' nodes, as its last telemetry (`ts[]`) named them. What it still knows is in the answer: an admin can give
   * those units and networks new passwords.
   */
  app.delete("/api/v1/devices/:id", async (req): Promise<DeviceRemoval> => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    const q = (req.query ?? {}) as Record<string, unknown>;
    const removeTailnet = q["removeTailnet"] === "1" || q["removeTailnet"] === "true";
    const d = await mustExist(id);
    const knows = { logins: await loginsHeldBy(ctx.db, id), ...(await passwordsIn(id)) };
    await exec(ctx.db, "UPDATE devices SET deleted_at = now(), token_hash = NULL, online = false WHERE id = $1", [id]);
    await exec(ctx.db, "UPDATE nodes SET via_device_id = NULL, via_serial = NULL WHERE via_device_id = $1", [id]);
    await exec(ctx.db, "DELETE FROM device_linux_users WHERE device_id = $1", [id]);
    ctx.agents.kick(id);
    forgetDevice(id);
    await audit(ctx.db, { userId: me.id, action: "device.delete", targetType: "device", targetId: id, summary: `removed ${d.name}`,
      details: { removeTailnet, logins: knows.logins.map((l) => l.name) }, ip: req.ip });
    // a failed revocation is kept and tried again by the sweep (enrollKeys.ts)
    await revokeEnrollKey(ctx, id, "removed").catch((err: unknown) => ctx.log.warn({ err, deviceId: id }, "revoking the enrollment key failed"));
    if (!removeTailnet) return knows;
    const nodes = Array.isArray((d.last_tel as { ts?: unknown } | null)?.ts) ? ((d.last_tel as { ts: unknown[] }).ts) : [];
    const refs = nodes.filter((n): n is Record<string, unknown> => !!n && typeof n === "object").map((n) => ({
      group: typeof n["group"] === "string" ? n["group"] : "?",
      nodeId: typeof n["nodeId"] === "string" ? n["nodeId"] : null,
      ip: typeof n["ip"] === "string" ? n["ip"] : null,
      hostname: typeof n["hostname"] === "string" ? n["hostname"] : null,
    }));
    // the device is removed already: a failure here is reported, not thrown
    const tailnet: DeviceTailnetRemoval = ctx.tailscale
      ? await ctx.tailscale.removeMachines(refs).catch((err: unknown) => ({ removed: [], failed: [],
        skipped: `the Tailscale API failed: ${err instanceof Error ? err.message : String(err)}` }))
      : { removed: [], failed: [], skipped: "Tailscale control is not set up on this server" };
    const parts = [
      tailnet.removed.length ? `removed ${tailnet.removed.map((m) => m.name).join(", ")}` : null,
      tailnet.failed.length ? `not removed: ${tailnet.failed.map((f) => `${f.group} (${f.message})`).join("; ")}` : null,
      tailnet.skipped ? `none removed: ${tailnet.skipped}` : null,
    ].filter(Boolean);
    await audit(ctx.db, { userId: me.id, action: "device.tailnet.remove", targetType: "device", targetId: id,
      summary: `${d.name}: its Tailscale machines: ${parts.join("; ") || "none"}`, details: tailnet, ip: req.ip });
    return { ...knows, tailnet };
  });

  /**
   * What has its password in the device's configuration: Wi-Fi networks, its own and those it joins, the USB links with a
   * HaLow network of their own, and an ESP32 device's MQTT broker.
   */
  const passwordsIn = async (id: string): Promise<{ networks: string[]; halowLinks?: string[]; mqttBroker?: string }> => {
    const c = (await latestRevision(ctx.db, ctx.ring, "device", id, false))?.config ?? {};
    const names = (list: unknown, key: string) => (Array.isArray(list) ? list : []).map((x) => (x as Record<string, unknown> | null)?.[key]);
    const all = [...names(c["groups"], "name"), ...names((c["esp32"] as Record<string, unknown> | undefined)?.["wifi"], "ssid")];
    const halow = (Array.isArray(c["usbLinks"]) ? (c["usbLinks"] as Record<string, unknown>[]) : [])
      .filter((l) => !!(l["halow"] as Record<string, unknown> | null | undefined)?.["password"]).map((l) => String(l["name"] || l["id"]));
    const mqtt = (c["esp32"] as { mqtt?: { host?: unknown; password?: unknown } | null } | undefined)?.mqtt;
    const broker = mqtt?.password && typeof mqtt.host === "string" && mqtt.host ? mqtt.host : null;
    return { networks: [...new Set(all.filter((x): x is string => typeof x === "string" && x !== ""))], ...(halow.length ? { halowLinks: halow } : {}),
      ...(broker ? { mqttBroker: broker } : {}) };
  };

  /* ---------------------------------------------------------------- config */
  app.get("/api/v1/devices/:id/config", async (req) => {
    const u = requireRole(req, "viewer");
    const id = idParam(req);
    await mustExist(id);
    const secrets = wantSecrets(req.query);
    if (secrets && !hasRole(u, "admin")) throw forbidden("only admins see secrets");
    const r = await latestRevision(ctx.db, ctx.ring, "device", id, secrets);
    if (!r) throw notFound("no configuration received from this phone yet");
    if (secrets) {
      await audit(ctx.db, { userId: u.id, action: "device.config.secrets", targetType: "device", targetId: id, summary: "viewed the configuration with passwords", ip: req.ip });
    }
    return r;
  });

  app.put("/api/v1/devices/:id/config", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const d = await mustExist(id);
    const b = parse(configPutSchema, req.body);
    // `acl` is the access policy's (ACCESS-POLICY.md): an edit keeps the device's share as the policy set it; the items
    // of its config set stay as the set has them (CONFIG-SETS.md 1.4)
    const config = await keepAddressing(ctx.db, id, await keepShare(ctx.db, id, await keepSet(ctx, id, b.config)));
    const res = await pushDeviceConfig(ctx.db, ctx.ring, ctx.agents, id, config, b.baseRev, me.id, b.comment ?? null);
    await noteDeviceConfig(ctx, id).catch((err: unknown) => ctx.log.warn({ err, deviceId: id }, "config set state after an edit"));
    await audit(ctx.db, { userId: me.id, action: "device.config.put", targetType: "device", targetId: id,
      summary: `changed the configuration of ${d.name}${b.comment ? `: ${b.comment}` : ""}`, details: { rev: res.rev }, ip: req.ip });
    void ctx.live.pushDevice(id);
    return res;
  });

  app.get("/api/v1/devices/:id/config/history", async (req) => {
    requireRole(req, "viewer");
    const id = idParam(req);
    await mustExist(id);
    return { revisions: await history(ctx.db, ctx.ring, "device", id) };
  });

  /** :rev is a revision id, or a revision's row id (`id`: that one stored row). */
  app.get("/api/v1/devices/:id/config/history/:rev", async (req) => {
    const u = requireRole(req, "viewer");
    const id = idParam(req);
    const rev = (req.params as { rev: string }).rev;
    const secrets = wantSecrets(req.query);
    if (secrets && !hasRole(u, "admin")) throw forbidden("only admins see secrets");
    const r = await revision(ctx.db, ctx.ring, "device", id, rev, secrets);
    if (!r) throw notFound("no such revision");
    if (secrets) {
      await audit(ctx.db, { userId: u.id, action: "device.config.secrets", targetType: "device", targetId: id,
        summary: `viewed configuration revision ${r.rev.slice(0, 8)} with passwords`, details: { rev: r.rev, id: r.id }, ip: req.ip });
    }
    return r;
  });

  app.post("/api/v1/devices/:id/config/rollback", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const d = await mustExist(id);
    const b = parse(rollbackSchema, req.body);
    // b.rev is a row id or a revision id (clearRevision): audit and comment name the row it resolved to
    const target = await clearRevision(ctx.db, ctx.ring, "device", id, b.rev);
    const base = d.config_rev ?? (await latestRevision(ctx.db, ctx.ring, "device", id, false))?.rev;
    if (!base) throw notFound("no configuration received from this phone yet");
    // the base is the server's (the device row): a report ingested out of order may have set it back (pushDeviceConfig)
    const config = await keepAddressing(ctx.db, id, await keepShare(ctx.db, id, await keepSet(ctx, id, target.config)));
    const res = await pushDeviceConfig(ctx.db, ctx.ring, ctx.agents, id, config, base, me.id,
      b.comment ?? `rollback to ${target.label}`, { serverBase: true });
    await noteDeviceConfig(ctx, id).catch((err: unknown) => ctx.log.warn({ err, deviceId: id }, "config set state after a rollback"));
    await audit(ctx.db, { userId: me.id, action: "device.config.rollback", targetType: "device", targetId: id,
      summary: `rolled ${d.name} back to ${target.label}`, details: { to: { rev: target.rev, id: target.id }, rev: res.rev }, ip: req.ip });
    void ctx.live.pushDevice(id);
    return res;
  });

  /* ---------------------------------------------------------------- actions */
  app.post("/api/v1/devices/:id/profile", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const d = await mustExist(id);
    const b = parse(profileSelectSchema, req.body);
    const data = await ctx.agents.request(id, "profile.select", { id: b.profileId }, HOTSPOT_TIMEOUT_MS);
    await storeChangeResult(ctx.db, ctx.ring, id, data, me.id, `profile ${b.profileId}`);
    await audit(ctx.db, { userId: me.id, action: "device.profile", targetType: "device", targetId: id,
      summary: `${d.name}: profile ${b.profileId}`, ip: req.ip });
    void noteDeviceConfig(ctx, id).catch((err: unknown) => ctx.log.warn({ err, deviceId: id }, "config set state after a profile change"));
    void ctx.live.pushDevice(id);
    return {};
  });

  app.post("/api/v1/devices/:id/hotspot", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const d = await mustExist(id);
    const b = parse(hotspotActionSchema, req.body);
    const res = hotspotResultSchema.parse(await ctx.agents.request(id, b.action === "start" ? "hotspot.start" : "hotspot.stop", {}, HOTSPOT_TIMEOUT_MS));
    await audit(ctx.db, { userId: me.id, action: `device.hotspot.${b.action}`, targetType: "device", targetId: id,
      summary: `${b.action === "start" ? "started" : "stopped"} the hotspot on ${d.name}`, ip: req.ip });
    void ctx.live.pushDevice(id);
    return res;
  });

  app.post("/api/v1/devices/:id/network", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    const d = await mustExist(id);
    const b = parse(networkEnableSchema, req.body);
    const data = await ctx.agents.request(id, "network.enable", { groupId: b.groupId, on: b.on }, HOTSPOT_TIMEOUT_MS);
    await storeChangeResult(ctx.db, ctx.ring, id, data, me.id, `network ${b.groupId} ${b.on ? "on" : "off"}`);
    await audit(ctx.db, { userId: me.id, action: "device.network", targetType: "device", targetId: id,
      summary: `${d.name}: network ${b.groupId} ${b.on ? "on" : "off"}`, ip: req.ip });
    return {};
  });

  app.post("/api/v1/devices/:id/ping", async (req) => {
    const me = requireRole(req, "operator");
    const id = idParam(req);
    await mustExist(id);
    const b = parse(pingBodySchema, req.body);
    const count = b.count ?? 4;
    const res = pingResultSchema.parse(await ctx.agents.request(id, "diag.ping", { target: b.target, count, timeoutS: 2 }, (count * 3 + 5) * 1000));
    await audit(ctx.db, { userId: me.id, action: "device.ping", targetType: "device", targetId: id, summary: `ping ${b.target}`, ip: req.ip });
    return res;
  });

  app.get("/api/v1/devices/:id/logs", async (req) => {
    requireRole(req, "operator");
    const id = idParam(req);
    await mustExist(id);
    const q = parse(z.object({ kind: z.enum(["app", "radio", "usb"]).default("app"), lines: z.coerce.number().int().min(1).max(2000).default(500) }), req.query);
    return logsResultSchema.parse(await ctx.agents.request(id, "logs.get", q, 20_000));
  });

  /* ---------------------------------------------------------------- per-network Tailscale nodes (routers) */

  app.get("/api/v1/devices/:id/ts", async (req) => {
    requireRole(req, "admin");
    const id = idParam(req);
    await mustExist(id);
    return tsNodes(ctx).info(id);
  });

  /** The key (pasted, or created by the server) is sent to the device once: never stored, logged or audited. */
  app.post("/api/v1/devices/:id/ts/authkey", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    await mustExist(id);
    const b = parse(tsNodeLoginSchema, req.body);
    return tsNodes(ctx).login(id, b.group, { key: b.key, auto: b.auto }, { userId: me.id, ip: req.ip });
  });

  app.post("/api/v1/devices/:id/ts/logout", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const me = requireRole(req, "admin");
    const id = idParam(req);
    await mustExist(id);
    const b = parse(tsNodeLogoutSchema, req.body);
    return tsNodes(ctx).logout(id, b.group, { userId: me.id, ip: req.ip }, b.removeMachine === true);
  });

  app.get("/api/v1/devices/:id/series", async (req) => {
    requireRole(req, "viewer");
    const id = idParam(req);
    await mustExist(id);
    const q = parse(seriesQuerySchema, req.query);
    const to = parseTime(q.to, new Date());
    const from = parseTime(q.from, new Date(to.getTime() - 24 * 3600_000));
    return { points: await deviceSeries(ctx.db, id, q.metric, from, to, q.bucket) };
  });
}
