/* Dashboard numbers, the topology tree, and the UI's live WebSocket. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { CAP_ESP32 } from "@segap/shared";
import type { NodeSummary, Overview, Platform, Topology, TopologyEdge, TopologyNode } from "@segap/shared";
import { z } from "zod";
import { listAudit } from "../audit.js";
import { hasRole, originAllowed, requireRole, requireUser, SESSION_COOKIE, sessionUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { sha256 } from "../crypto.js";
import { iso, many, one } from "../db.js";
import { endDevices, normMac, parseClients } from "../halow.js";
import { HttpError, parse } from "../http.js";
import type { TelSnapshot } from "../services/devices.js";
import { NODE_SELECT, toNodeSummary, type NodeRow } from "../services/nodes.js";

/**
 * HaLow modes of a unit in a mesh: its own status says mesh_gw or mesh_point, a clients list's `ifs` gate or mesh
 * (nodes.halow_mode holds whichever came last).
 */
const MESH_MODES = new Set(["gate", "mesh", "mesh_gw", "mesh_point"]);
const inMesh = (n: NodeSummary) =>
  MESH_MODES.has(n.halowMode ?? "") || !!n.details?.ifs.some((i) => i.iface === "halow" && MESH_MODES.has(i.role));

interface TopologyPhone {
  id: string;
  name: string;
  online: boolean;
  site_id: string | null;
  last_seen_at: Date | null;
  last_tel: TelSnapshot | null;
  last_tel_at: Date | null;
  app_version: string | null;
  model: string | null;
  platform: Platform;
  tailnet_ip: string | null;
  caps: string[];
}

/**
 * When a board answer of phone [ph]'s latest telemetry was fetched ([v]: the phone's clock), on the server's clock
 * as ingestion takes it: shifted by the telemetry's skew, never after the telemetry itself; the telemetry's time
 * when not given. null without telemetry.
 */
function answeredAt(ph: TopologyPhone, v: unknown): Date | null {
  if (!ph.last_tel_at) return null;
  const t = ph.last_tel_at.getTime();
  const skew = typeof ph.last_tel?.time === "number" ? t - ph.last_tel.time : 0;
  return new Date(typeof v === "number" && v > 0 ? Math.min(v + skew, t) : t);
}

export function overviewRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/api/v1/overview", async (req) => {
    const u = requireRole(req, "viewer");
    const d = await one<{ total: number; online: number; clients: number }>(ctx.db,
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE online)::int AS online,
              coalesce(sum(CASE WHEN online THEN jsonb_array_length(coalesce(last_tel->'phone'->'clients', '[]'::jsonb)) ELSE 0 END), 0)::int AS clients
         FROM devices WHERE deleted_at IS NULL`);
    const nodes = (await many<NodeRow>(ctx.db, NODE_SELECT)).map(toNodeSummary);
    const weak = nodes
      .filter((n) => n.online && n.link && (
        (n.link.upRssi ?? 0) < -75 || (n.link.apRssi ?? 0) < -75 || (n.link.loss ?? 0) > 0 || (n.link.rttMs ?? 0) >= 200))
      .map((n) => ({ nodeId: n.id, name: n.name, upRssi: n.link!.upRssi, apRssi: n.link!.apRssi, rttMs: n.link!.rttMs, loss: n.link!.loss }))
      .sort((a, b) => Math.min(a.upRssi ?? 0, a.apRssi ?? 0) - Math.min(b.upRssi ?? 0, b.apRssi ?? 0))
      .slice(0, 10);
    const out: Overview = {
      devices: { total: d?.total ?? 0, online: d?.online ?? 0 },
      nodes: { total: nodes.length, online: nodes.filter((n) => n.online).length },
      clients: d?.clients ?? 0,
      weakLinks: weak,
      recentEvents: hasRole(u, "admin") ? await listAudit(ctx.db, { limit: 10 }) : [],
    };
    return out;
  });

  app.get("/api/v1/topology", async (req) => {
    requireRole(req, "viewer");
    const q = parse(z.object({ deviceId: z.string().uuid().optional(), siteId: z.string().uuid().optional() }), req.query);
    const where = ["deleted_at IS NULL"];
    const p: unknown[] = [];
    if (q.deviceId) { p.push(q.deviceId); where.push(`id = $${p.length}`); }
    if (q.siteId) { p.push(q.siteId); where.push(`site_id = $${p.length}`); }
    const phones = await many<TopologyPhone>(ctx.db,
      `SELECT id, name, online, site_id, last_seen_at, last_tel, last_tel_at, app_version, model, platform, tailnet_ip, caps
         FROM devices WHERE ${where.join(" AND ")} ORDER BY lower(name)`, p);
    // the units each phone reaches them through, with the hostname their networks' lists name them by
    const unitRows = phones.length
      ? await many<NodeRow>(ctx.db, `${NODE_SELECT} WHERE n.via_device_id = ANY($1::uuid[]) ORDER BY lower(coalesce(n.name, n.hostname)), n.id`,
        [phones.map((ph) => ph.id)])
      : [];
    const blank = { online: null, ip: null, mac: null, siteId: null, lastSeenAt: null, viaPhone: null, unit: null, phone: null, device: null };
    const nodes: TopologyNode[] = [{ id: "internet", kind: "internet", label: "Internet", sub: null, refId: null, ...blank }];
    const edges: TopologyEdge[] = [];
    const none = { upRssi: null, apRssi: null, rttMs: null, loss: null, at: null };
    const nodeIds = new Set<string>();
    // a unit's parent can be on another device's USB or network
    const allUnits = new Map(unitRows.map((r) => [r.id, toNodeSummary(r)]));
    // every device once, also when several phones report one network: the first one listed
    const deviceMacs = new Set<string>();
    for (const ph of phones) {
      const pid = `phone:${ph.id}`;
      const tel = ph.last_tel;
      const telAt = iso(answeredAt(ph, null));
      nodes.push({ id: pid, kind: "phone", label: ph.name, sub: ph.online ? "online" : "offline", refId: ph.id, ...blank,
        online: ph.online, ip: ph.tailnet_ip, siteId: ph.site_id, lastSeenAt: iso(ph.last_seen_at),
        phone: { batteryPct: tel?.phone?.battery?.pct ?? null, charging: tel?.phone?.battery?.charging ?? null,
          appVersion: ph.app_version, model: ph.model, platform: ph.platform,
          ...(ph.caps.includes(CAP_ESP32) ? { uplinks: tel?.uplinks ?? [], segments: tel?.router?.segments ?? [], ports: tel?.router?.ports ?? [] } : {}) } });
      edges.push({ from: "internet", to: pid, kind: "uplink", ...none });
      // the phone's hotspot clients: on its Wi-Fi now, as far as its last report goes
      for (const c of (tel?.phone?.clients ?? []) as { mac: string; hostname?: string | null; ip?: string | null; rssi?: number | null; on?: string | null }[]) {
        const mac = normMac(c.mac) ?? c.mac.toUpperCase();
        if (deviceMacs.has(mac)) continue;
        deviceMacs.add(mac);
        const cid = `client:${ph.id}:${c.mac}`;
        // an ESP32 device's own ports
        const iface = c.on === "eth" || c.on === "usbeth" ? "eth" : c.on === "usbport" ? "usb" : "wifi";
        nodes.push({ id: cid, kind: "device", label: c.hostname || c.mac, sub: c.ip ?? null, refId: null, ...blank,
          online: ph.online, ip: c.ip ?? null, mac, siteId: ph.site_id, lastSeenAt: telAt, viaPhone: ph.name,
          device: { iface, on: ph.name, lastSeenS: null } });
        edges.push({ from: pid, to: cid, kind: iface, ...none, apRssi: c.rssi ?? null, at: telAt });
      }
      const rows = unitRows.filter((r) => r.via_device_id === ph.id);
      const units = rows.map(toNodeSummary);
      // a list names a unit by its hostname (else by the name shown, as before)
      const byName = new Map<string, NodeSummary>();
      rows.forEach((r, i) => byName.set(r.hostname.toLowerCase(), units[i]!));
      for (const n of units) if (!byName.has(n.name.toLowerCase())) byName.set(n.name.toLowerCase(), n);
      const rc32 = tel?.rc32 ?? [];
      for (const n of units) {
        const nid = `node:${n.id}`;
        if (nodeIds.has(nid)) continue;
        nodeIds.add(nid);
        nodes.push({ id: nid, kind: "unit", label: n.name, sub: n.ip, refId: n.id, ...blank,
          online: n.online, ip: n.ip, mac: n.halowMac ?? n.factoryMac, siteId: n.siteId, lastSeenAt: n.lastSeenAt, viaPhone: ph.name,
          unit: { halowMode: n.halowMode, fw: n.fw, board: n.board, usbAttached: n.usbAttached, details: n.details,
            batteryPct: n.battery?.pct ?? n.details?.batteryPct ?? null, hasPosition: n.position !== null } });
        const parent = n.parentId ? allUnits.get(n.parentId) : undefined;
        const usb = !!n.via?.serial && n.usbAttached;
        if (usb) edges.push(usbEdge(ph, pid, nid, rc32.find((r) => r.serial === n.via!.serial)));
        if (parent) {
          // for a board on USB a second way, which the layout leaves out: two boards of one network on one device, or a repeater
          const kind = n.link?.kind ?? "halow";
          edges.push({ from: `node:${parent.id}`, to: nid, kind: kind === "halow" && (inMesh(n) || inMesh(parent)) ? "mesh" : kind,
            upRssi: n.link?.upRssi ?? null, apRssi: n.link?.apRssi ?? null, rttMs: n.link?.rttMs ?? null, loss: n.link?.loss ?? null,
            at: n.link?.at ?? null, ...(usb ? { extra: true } : {}) });
        } else if (!usb) edges.push({ from: pid, to: nid, kind: "unknown", ...none });
      }
      for (const r of rc32) {
        const cv = parseClients(r["clients"]);
        if (!cv) continue;
        const at = answeredAt(ph, r["clientsAt"]);
        for (const d of endDevices(cv)) {
          const unit = d.unit ? byName.get(d.unit.toLowerCase()) : undefined;
          if (!unit || deviceMacs.has(d.mac)) continue;
          // a board on this phone's USB (also while the phone is offline) lists the phone's end of that link as a USB
          // device: the phone itself. Another unit's USB device (a PC on it) is a device
          if (d.iface === "usb" && unit.via?.serial) continue;
          deviceMacs.add(d.mac);
          const did = `dev:${d.mac}`;
          const seenAt = at && d.lastSeenS !== null ? new Date(at.getTime() - d.lastSeenS * 1000) : at;
          nodes.push({ id: did, kind: "device", label: d.name || d.mac, sub: d.ip, refId: null, ...blank,
            online: ph.online && d.active !== false, ip: d.ip, mac: d.mac, siteId: unit.siteId, lastSeenAt: iso(seenAt), viaPhone: ph.name,
            device: { iface: d.iface, on: unit.name, lastSeenS: d.lastSeenS } });
          edges.push({ from: `node:${unit.id}`, to: did, kind: d.iface ?? "unknown", upRssi: null, apRssi: d.rssi, rttMs: d.rttMs,
            loss: d.loss, at: iso(at) });
        }
      }
    }
    const out: Topology = { nodes, edges };
    return out;
  });

  app.get("/api/v1/live", {
    websocket: true,
    preValidation: async (req: FastifyRequest) => {
      // a WebSocket upgrade is a GET without CORS: only pages of this server may open one with the cookie (also from
      // its HTTPS address as Tailscale reports it, should MGMT_PUBLIC_URL name another)
      const own = ctx.tailscale?.httpsOrigin();
      if (!originAllowed(req.headers.origin, ctx.cfg, true, own ? [own] : [])) {
        throw new HttpError(403, "forbidden", "cross-origin WebSocket refused");
      }
      const sid = req.cookies[SESSION_COOKIE];
      const u = sid ? await sessionUser(ctx.db, sid, "main") : null;
      if (!u) throw new HttpError(401, "unauthenticated", "log in first");
      req.user = u;
    },
  }, (socket: WebSocket, req: FastifyRequest) => {
    ctx.live.attach(socket as never, requireUser(req), sha256(req.cookies[SESSION_COOKIE]!));
  });
}

/** Whether the board gives its device internet or gets it from there, as far as the device says so. */
function boardRole(ph: TopologyPhone, r: TelSnapshot["rc32"][number] | undefined): Pick<TopologyEdge, "role"> {
  const link = typeof r?.["linkId"] === "string" ? (r["linkId"] as string) : null;
  if (!link) return {};
  const tel = ph.last_tel;
  if (tel?.uplinks?.some((u) => u.link === link || u.name === `usb:${link}`)) return { role: "wan" };
  return r!["mode"] === "PHONE_ROUTER" || tel?.router?.segments?.some((s) => s.on === `wifi:${link}` || s.on === `halow:${link}`) ? { role: "lan" } : {};
}

/**
 * The edge from phone [pid] to the board on its USB ([nid]), with the board's own reading of its uplink (`up_rtt_ms`,
 * `up_loss` of its entry in its list, [r]: the phone's report of that board) when that uplink is the USB: its
 * `ifs` (HaLowRouter 1.8.1+) list the USB as its WAN, or its status's active uplink (`wan.iface`) is the USB.
 */
function usbEdge(ph: TopologyPhone, pid: string, nid: string, r: TelSnapshot["rc32"][number] | undefined): TopologyEdge {
  const edge: TopologyEdge = { from: pid, to: nid, kind: "usb", upRssi: null, apRssi: null, rttMs: null, loss: null, at: null, ...boardRole(ph, r) };
  const cv = r ? parseClients(r["clients"]) : null;
  if (!r || !cv) return edge;
  const self = cv.units.find((u) => u.self) ?? cv.units.find((u) => !!cv.self && u.name.toLowerCase() === cv.self.toLowerCase());
  if (!self || (self.upRttMs === null && self.upLoss === null)) return edge;
  const wan = (r["status"] as { wan?: { iface?: unknown } | null } | null | undefined)?.wan;
  if (!self.ifs.some((i) => i.iface === "usb" && i.role === "wan") && wan?.iface !== "usb") return edge;
  return { ...edge, rttMs: self.upRttMs, loss: self.upLoss, at: iso(answeredAt(ph, r["clientsAt"])) };
}
