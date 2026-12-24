/*
 * The Map page's analyses, made up from where the units are: coverage hexagons of one AP (GET /geo/coverage), the
 * best AP per place (GET /geo/best-ap), BASE order recommendations (GET /geo/recommendations) and a unit's track
 * (GET /nodes/:id/track). Signal follows distance; the cells along the Patrol unit's loop have the most samples,
 * as if it had measured them while driving.
 */
import type { ApRecommendation, BestApCell, CoverageCell, TrackPoint } from "@segap/shared";
import { clamp, jitter, metres, offset, round1, rssiAtDistance, unit } from "./random";
import { PARK, PATROL_LOOP, UNIT_BASE, UNIT_BASE2, UNIT_GATE, UNIT_MESH_A, UNIT_MESH_B, UNIT_OLD, UNIT_PATROL, type UnitModel, type World, patrolPosition } from "./world";

/** How far each AP's coverage reaches (m). */
const REACH: Record<string, number> = {
  [UNIT_BASE]: 760,
  [UNIT_BASE2]: 520,
  [UNIT_GATE]: 620,
  [UNIT_MESH_A]: 420,
  [UNIT_MESH_B]: 380,
};

/** The units coverage is known for: the APs and the mesh gate (Coverage), plus the mesh points (Best AP). */
const COVERAGE_APS = [UNIT_BASE, UNIT_BASE2, UNIT_GATE];
const BEST_APS = [UNIT_BASE, UNIT_BASE2, UNIT_GATE, UNIT_MESH_A, UNIT_MESH_B];

type Pt = { lat: number; lon: number };

interface Cell {
  key: string;
  centre: Pt;
  geometry: CoverageCell["geometry"];
}

/** Pointy-top hexagons [cellM] apart on a grid fixed to the park, around [p] within [r] metres. */
function cellsAround(p: Pt, r: number, cellM: number): Cell[] {
  const h = cellM * 0.8660254;
  // the point's position on the grid, in metres from the grid's origin
  const dx = metres(PARK, { lat: PARK.lat, lon: p.lon }) * Math.sign(p.lon - PARK.lon);
  const dy = metres(PARK, { lat: p.lat, lon: PARK.lon }) * Math.sign(p.lat - PARK.lat);
  const out: Cell[] = [];
  const row0 = Math.floor((dy - r) / h);
  const row1 = Math.ceil((dy + r) / h);
  const radius = cellM / Math.sqrt(3);
  for (let row = row0; row <= row1; row++) {
    const y = row * h;
    const shift = (row & 1) * 0.5 * cellM;
    const col0 = Math.floor((dx - r - shift) / cellM);
    const col1 = Math.ceil((dx + r - shift) / cellM);
    for (let col = col0; col <= col1; col++) {
      const x = col * cellM + shift;
      if ((x - dx) ** 2 + (y - dy) ** 2 > r * r) continue;
      const ring: number[][] = [];
      for (let i = 0; i < 6; i++) {
        const a = ((60 * i - 30) * Math.PI) / 180;
        const v = offset(PARK, x + radius * Math.cos(a), y + radius * Math.sin(a));
        ring.push([round7(v.lon), round7(v.lat)]);
      }
      ring.push(ring[0]!);
      out.push({ key: `${cellM}:${col}:${row}`, centre: offset(PARK, x, y), geometry: { type: "Polygon", coordinates: [ring] } });
    }
  }
  return out;
}

const round7 = (v: number) => Math.round(v * 1e7) / 1e7;

const LOOP: Pt[] = Array.from({ length: 72 }, (_, i) => patrolPosition((i / 72) * PATROL_LOOP.periodMs));

/** Metres from [p] to the Patrol loop (approximately: to the nearest of 72 points on it). */
function distanceToLoop(p: Pt): number {
  let best = Infinity;
  for (const q of LOOP) best = Math.min(best, metres(p, q));
  return best;
}

/** How many samples a cell got, or 0 when nobody measured there. */
function samples(ap: string, c: Cell, d: number, reach: number, cellM: number, spanFactor: number): number {
  const onLoop = distanceToLoop(c.centre) < Math.max(45, cellM * 0.7);
  const chance = onLoop ? 0.97 : clamp(1.05 - d / reach, 0.12, 0.9) * 0.75;
  if (unit(`seen:${c.key}`) > chance) return 0;
  const area = (cellM / 25) ** 2;
  const base = (onLoop ? 26 : 6) + 22 * (1 - d / reach);
  return Math.round(base * area * spanFactor * (0.5 + unit(`n:${ap}:${c.key}`)));
}

function spanFactor(from: number, to: number): number {
  return clamp((to - from) / (7 * 86_400_000), 0.12, 2.2);
}

function apUnit(w: World, id: string): UnitModel | undefined {
  const u = w.units.find((x) => x.id === id);
  return u?.position ? u : undefined;
}

function rssiFrom(apId: string, c: Cell, d: number): number {
  return Math.round(rssiAtDistance(d) + 5 * (unit(`r:${apId}:${c.key}`) - 0.5));
}

export function coverage(w: World, q: { ap: string; cellM: number; minSamples: number; from: number; to: number }): CoverageCell[] {
  const ap = COVERAGE_APS.includes(q.ap) ? apUnit(w, q.ap) : undefined;
  if (!ap) return [];
  const reach = REACH[ap.id] ?? 500;
  const span = spanFactor(q.from, q.to);
  const out: CoverageCell[] = [];
  for (const c of cellsAround(ap.position!, reach, q.cellM)) {
    const d = metres(ap.position!, c.centre);
    const n = samples(ap.id, c, d, reach, q.cellM, span);
    if (n < Math.max(1, q.minSamples)) continue;
    const med = rssiFrom(ap.id, c, d);
    const u1 = unit(`p:${c.key}`);
    out.push({
      geometry: c.geometry,
      ap: ap.id,
      apName: ap.name,
      n,
      rssiMed: med,
      rssiP10: Math.round(med - 3 - 5 * u1),
      rssiP90: Math.round(med + 2 + 3 * u1),
      rttMed: round1(4 + d / 28 + 3 * u1),
      lossAvg: med < -86 ? round1(4 + 9 * u1) : med < -82 ? round1(1.5 * u1) : 0,
    });
  }
  return out;
}

export function bestAp(w: World, q: { cellM: number; minSamples: number; from: number; to: number }): BestApCell[] {
  const span = spanFactor(q.from, q.to);
  const aps = BEST_APS.map((id) => apUnit(w, id)).filter((u): u is UnitModel => !!u);
  const cells = new Map<string, { cell: Cell; heard: { ap: UnitModel; rssi: number; n: number }[] }>();
  for (const ap of aps) {
    const reach = REACH[ap.id] ?? 400;
    for (const c of cellsAround(ap.position!, reach, q.cellM)) {
      const d = metres(ap.position!, c.centre);
      const n = samples(ap.id, c, d, reach, q.cellM, span);
      if (n < Math.max(1, q.minSamples)) continue;
      const e = cells.get(c.key) ?? { cell: c, heard: [] };
      e.heard.push({ ap, rssi: rssiFrom(ap.id, c, d), n });
      cells.set(c.key, e);
    }
  }
  const out: BestApCell[] = [];
  for (const { cell, heard } of cells.values()) {
    heard.sort((a, b) => b.rssi - a.rssi);
    const best = heard[0]!;
    const second = heard[1];
    out.push({
      geometry: cell.geometry,
      ap: best.ap.id,
      apName: best.ap.name,
      rssiMed: best.rssi,
      n: best.n,
      runnerUp: second ? { ap: second.ap.id, apName: second.ap.name, rssiMed: second.rssi, n: second.n } : null,
    });
  }
  return out;
}

function bases(u: UnitModel | undefined): string[] | null {
  const h = u?.config?.["halow"];
  if (!h || typeof h !== "object" || !Array.isArray((h as Record<string, unknown>)["bases"])) return null;
  return ((h as Record<string, unknown>)["bases"] as unknown[]).map(String);
}

const sameOrder = (a: string[] | null, b: string[]) => !!a && a.length === b.length && a.every((x, i) => x.toUpperCase() === b[i]!.toUpperCase());

/** Stations that would hear another AP better where they usually are: Patrol (manageable) and Old relay (read-only). */
export function recommendations(w: World, q: { marginDb: number }): ApRecommendation[] {
  const base = w.units.find((u) => u.id === UNIT_BASE);
  const base2 = w.units.find((u) => u.id === UNIT_BASE2);
  if (!base || !base2) return [];
  const bssid = (u: UnitModel) => u.halowMac;
  const out: ApRecommendation[] = [];
  const add = (id: string, cur: number, better: number, n: number, nCur: number, where: string) => {
    const u = w.units.find((x) => x.id === id);
    if (!u || !u.position) return;
    const gain = better - cur;
    if (gain < q.marginDb) return;
    const proposed = [bssid(base2), bssid(base)];
    const current = u.manageable ? bases(u) : null;
    if (sameOrder(current, proposed)) return;
    const phone = w.phones.find((p) => p.id === u.phoneId);
    out.push({
      nodeId: u.id,
      name: u.name,
      position: { lat: u.position.lat, lon: u.position.lon },
      current: { ap: base.id, apName: base.name, rssiMed: cur },
      candidates: [
        { ap: base2.id, apName: base2.name, bssid: bssid(base2), rssiMed: better, n, lossAvg: 0 },
        { ap: base.id, apName: base.name, bssid: bssid(base), rssiMed: cur, n: nCur, lossAvg: cur < -80 ? 3.5 : 0.4 },
      ],
      best: { ap: base2.id, apName: base2.name, bssid: bssid(base2), rssiMed: better, gainDb: gain },
      proposedBases: proposed,
      currentBases: current,
      reason: `${base2.name} is ${gain} dB stronger ${where} (${n} samples within 75 m)`,
      manageable: u.manageable && !!phone?.online,
      online: u.online,
    });
  };
  add(UNIT_PATROL, -80, -69, 31, 42, "along the east half of its route");
  add(UNIT_OLD, -71, -65, 12, 40, "at its fixed position");
  return out;
}

/** A unit's track: the Patrol drives its loop; other units with GPS stay put; fixed positions have none. */
export function track(w: World, u: UnitModel, from: number, to: number): TrackPoint[] {
  const end = u.online ? to : Math.min(to, u.lastSeenAt);
  if (!u.position || u.position.source !== "gps" || end <= from) return [];
  const span = end - from;
  const base = w.units.find((x) => x.id === UNIT_BASE);
  if (u.moving && base?.position) {
    // it drives in shifts (09:00, 13:00 and 17:00 local time, 50 minutes each) and is out on one now; a point
    // every 30 s (every minute over longer ranges)
    const step = span > 2 * 86_400_000 ? 60_000 : 30_000;
    const shift = 50 * 60_000;
    const sessions: [number, number][] = [];
    const day = new Date(from);
    day.setHours(0, 0, 0, 0);
    for (let d = day.getTime(); d <= end; d += 86_400_000) {
      for (const h of [9, 13, 17]) {
        const s = d + h * 3_600_000;
        if (s + shift < end - shift) sessions.push([s, s + shift]);
      }
    }
    sessions.push([end - shift, end]);
    const out: TrackPoint[] = [];
    for (const [s, e] of sessions) {
      for (let t = Math.ceil(Math.max(s, from) / step) * step; t <= Math.min(e, end); t += step) {
        const p = patrolPosition(t);
        const d = metres(p, base.position);
        const up = Math.round(rssiAtDistance(d) + 2.5 * jitter(`trk:${u.id}`, t, step));
        out.push({
          t: new Date(t).toISOString(),
          lat: round7(p.lat),
          lon: round7(p.lon),
          upRssi: up,
          apRssi: up + 2,
          rttMs: round1(6 + d / 18 + 4 * unit(`rtt:${t}`)),
          loss: up < -86 ? round1(5 + 15 * unit(`loss:${t}`)) : 0,
          apId: base.id,
        });
      }
    }
    return out;
  }
  const step = Math.max(10 * 60_000, Math.ceil(span / 150 / 60_000) * 60_000);
  const out: TrackPoint[] = [];
  for (let t = Math.ceil(from / step) * step; t <= end; t += step) {
    const p = offset(u.position, 3 * jitter(`x:${u.id}`, t, step), 3 * jitter(`y:${u.id}`, t, step));
    out.push({
      t: new Date(t).toISOString(),
      lat: round7(p.lat),
      lon: round7(p.lon),
      upRssi: u.link?.upRssi ?? null,
      apRssi: u.link?.apRssi ?? null,
      rttMs: u.link?.rttMs ?? null,
      loss: u.link?.loss ?? null,
      apId: u.parentId,
    });
  }
  return out;
}
