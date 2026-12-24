/*
 * The demo's heartbeat: every few seconds the phones and units report again. Links drift (the Patrol unit's signal
 * follows where it drives), batteries and clients change a little, a visitor's phone joins and leaves the Field S10
 * hotspot, and now and then an operator does something. Returns the live messages the real server would send.
 */
import type { LiveMessage } from "@segap/shared";
import type { DemoBackend } from "./backend";
import { clamp, clientMacOf, metres, round1, rssiAtDistance } from "./random";
import { deviceSummary, nodeSummary } from "./views";
import { type HotspotClientModel, PHONE_FIELD, UNIT_BASE, UNIT_MESH_B, UNIT_PATROL, addAudit, patrolPosition } from "./world";

/** What each value moves around (taken at the first tick). */
interface Bases {
  clientRssi: Map<string, number>;
  deviceRssi: Map<string, number>;
  temp: Map<string, number>;
}

export interface Simulation {
  tick: (now?: number) => LiveMessage[];
}

/** Small noise in [-1, 1]. */
const noise = () => Math.random() * 2 - 1;

const VISITOR: Omit<HotspotClientModel, "connectedSince"> = {
  mac: clientMacOf("client:visitor-phone"),
  groupId: "g2",
  ip: "192.168.20.142",
  hostname: "visitor-phone",
  rssi: -67,
  linkDownKbps: 52_000,
  linkUpKbps: 43_300,
  uploadBytes: 0,
  downloadBytes: 0,
  uploadRate: 0,
  downloadRate: 0,
};

const OPERATOR_EVENTS: [string, string, string][] = [
  ["node.ping", UNIT_MESH_B, "ping on Mesh B"],
  ["node.scan", UNIT_PATROL, "scan on Patrol"],
  ["node.ping", UNIT_BASE, "ping on BASE"],
];

export function createSimulation(backend: DemoBackend): Simulation {
  const bases: Bases = { clientRssi: new Map(), deviceRssi: new Map(), temp: new Map() };
  let n = 0;

  const tick = (now = Date.now()): LiveMessage[] => {
    const w = backend.world;
    n++;
    const out: LiveMessage[] = [];

    /* units */
    const base = w.units.find((u) => u.id === UNIT_BASE);
    for (const u of w.units) {
      if (!u.online) continue;
      u.lastSeenAt = now - Math.round(1000 + Math.random() * 4000);
      u.detailsAt = now - Math.round(2000 + Math.random() * 6000);
      if (!bases.temp.has(u.id) && u.temperatureC !== null) bases.temp.set(u.id, u.temperatureC);
      const t0 = bases.temp.get(u.id);
      if (t0 !== undefined) u.temperatureC = round1(clamp((u.temperatureC ?? t0) + 0.15 * noise(), t0 - 1.5, t0 + 1.5));
      if (u.moving && base?.position) {
        const p = patrolPosition(now);
        u.position = { ...p, source: "gps", at: now - 2000 };
        const d = metres(p, base.position);
        const up = Math.round(rssiAtDistance(d) + 1.5 * noise());
        if (u.link) {
          u.link = { ...u.link, upRssi: up, apRssi: up + 2, rttMs: round1(6 + d / 18 + 3 * Math.random()), loss: up < -86 ? round1(4 + 10 * Math.random()) : 0, at: now - 3000 };
        }
        if (u.battery) u.battery = { ...u.battery, pct: clamp(u.battery.pct + (Math.random() < 0.08 ? (Math.random() < 0.5 ? -1 : 1) : 0), 6, 9) };
      } else if (u.link && u.linkBase) {
        const b = u.linkBase;
        const spike = Math.random() < 0.06;
        u.link = {
          ...u.link,
          upRssi: b.upRssi === null ? null : Math.round(b.upRssi + 2 * noise()),
          apRssi: b.apRssi === null ? null : Math.round(b.apRssi + 2 * noise()),
          rttMs: b.rttMs === null ? null : round1(Math.max(0.5, b.rttMs * (1 + 0.2 * noise()) + (spike ? b.rttMs * 1.5 : 0))),
          loss: b.loss === null ? null : round1(Math.max(0, b.loss + (spike ? 3 + 5 * Math.random() : 0))),
          at: now - 3000,
        };
      }
      for (const d of u.devices) {
        if (d.rssi !== null) {
          if (!bases.deviceRssi.has(d.mac)) bases.deviceRssi.set(d.mac, d.rssi);
          d.rssi = Math.round(bases.deviceRssi.get(d.mac)! + 2 * noise());
        }
        if (d.active) d.lastSeenS = 1 + Math.floor(Math.random() * 5);
        else d.lastSeenS += 3;
      }
      out.push({ type: "node", node: nodeSummary(w, u) });
    }

    /* phones */
    for (const p of w.phones) {
      if (!p.online) continue;
      p.lastSeenAt = now - Math.round(500 + Math.random() * 3000);
      if (p.location) p.location = { ...p.location, at: now - 15_000 };
      if (p.battery && n % 20 === 0) {
        const b = p.battery;
        const pct = b.charging ? Math.min(100, b.pct + 1) : Math.max(5, b.pct - 1);
        p.battery = { ...b, pct, charging: pct >= 100 ? false : pct <= 20 ? true : b.charging, tempC: round1(clamp(b.tempC + 0.2 * noise(), 28, 38)) };
      }
      for (const c of p.clients) {
        if (!bases.clientRssi.has(c.mac)) bases.clientRssi.set(c.mac, c.rssi);
        c.rssi = Math.round(bases.clientRssi.get(c.mac)! + 2 * noise());
        c.downloadRate = Math.round(Math.max(0, 8000 + 120_000 * Math.random() * Math.random()));
        c.uploadRate = Math.round(c.downloadRate * (0.08 + 0.1 * Math.random()));
        c.downloadBytes += c.downloadRate * 3;
        c.uploadBytes += c.uploadRate * 3;
      }
      // a visitor's phone joins the guest network for a minute, then leaves for a minute
      if (p.id === PHONE_FIELD && n % 20 === 5) {
        const i = p.clients.findIndex((c) => c.mac === VISITOR.mac);
        if (i >= 0) p.clients.splice(i, 1);
        else p.clients.push({ ...VISITOR, connectedSince: now });
      }
      out.push({ type: "device", device: deviceSummary(w, p) });
      out.push({ type: "telemetry", deviceId: p.id, at: new Date(now).toISOString() });
    }

    /* now and then, an operator at work */
    if (n % 17 === 0) {
      const [action, id, summary] = OPERATOR_EVENTS[Math.floor(n / 17) % OPERATOR_EVENTS.length]!;
      const olga = w.users.find((x) => x.username === "olga") ?? null;
      out.push({ type: "audit", entry: addAudit(w, action, "node", id, summary, null, olga) });
    }
    return out;
  };

  return { tick };
}
