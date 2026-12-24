/*
 * Map helpers (Phase 2): the OpenStreetMap base style, colour scales for signal and APs, GeoJSON for the map
 * layers (units, phones, links, the topology, coverage hexagons, best AP, a unit's track) and bounds. No MapLibre import here:
 * everything is plain data, so it is testable and the map library stays in its lazy chunk.
 */
import type { BestApCell, CoverageCell, GeoMap, Topology, TopologyNode, TrackPoint } from "@segap/shared";
import { type LinkValues, type Quality, isNoReply, linkLabel, linkQuality } from "./linkQuality";
import { type Scheme, edgeText, linkColor, linkType, linkTypeLabel, parentEdges } from "./netmap";

/** Raster tiles of the base map: change here to use another tile server (keep the attribution in step). */
export const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const TILE_ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';
export const TILE_MAX_ZOOM = 19;

/** A MapLibre style with the raster base map only (overlays are added by the pages). Dark: dimmed tiles. */
export function baseStyle(dark: boolean) {
  return {
    version: 8 as const,
    sources: {
      osm: { type: "raster" as const, tiles: [TILE_URL], tileSize: 256, maxzoom: TILE_MAX_ZOOM, attribution: TILE_ATTRIBUTION },
    },
    layers: [
      {
        id: "osm",
        type: "raster" as const,
        source: "osm",
        paint: dark ? { "raster-brightness-max": 0.62, "raster-saturation": -0.35, "raster-contrast": 0.1 } : {},
      },
    ],
  };
}

/* ---------------------------------------------------------------- colours */

/** Quality colours as hex (MapLibre can't read CSS variables); the same hues as the topology legend. */
export const QUALITY_HEX: Record<Quality, string> = {
  good: "#12b886",
  fair: "#fab005",
  poor: "#fa5252",
  unknown: "#adb5bd",
};

/** Signal scale for hexagons and tracks: lower bound (dBm) and colour, strongest first. */
export const RSSI_SCALE: { min: number; color: string; label: string }[] = [
  { min: -55, color: "#2b8a3e", label: "≥ -55" },
  { min: -65, color: "#51cf66", label: "-55 … -65" },
  { min: -70, color: "#c0eb75", label: "-65 … -70" },
  { min: -75, color: "#ffd43b", label: "-70 … -75" },
  { min: -80, color: "#ff922b", label: "-75 … -80" },
  { min: -85, color: "#f03e3e", label: "-80 … -85" },
  { min: -Infinity, color: "#a61e4d", label: "< -85" },
];
export const NO_SIGNAL_COLOR = "#868e96";

export function rssiColor(rssi: number | null | undefined): string {
  if (typeof rssi !== "number" || !Number.isFinite(rssi)) return NO_SIGNAL_COLOR;
  for (const s of RSSI_SCALE) if (rssi >= s.min) return s.color;
  return RSSI_SCALE[RSSI_SCALE.length - 1]!.color;
}

/** Distinct colours for APs (best-AP layer), assigned in a stable order. */
export const AP_PALETTE = ["#228be6", "#fd7e14", "#be4bdb", "#12b886", "#fa5252", "#82c91e", "#15aabf", "#e64980", "#4c6ef5", "#fab005", "#7950f2", "#40c057"];

/** AP id → colour, by sorted id (the same AP keeps its colour while others come and go less often). */
export function apColors(apIds: Iterable<string>): Map<string, string> {
  const ids = [...new Set(apIds)].sort();
  return new Map(ids.map((id, i) => [id, AP_PALETTE[i % AP_PALETTE.length]!]));
}

/**
 * HaLow role of a unit, for its colour on the map. The server reports ap, sta, gate (a mesh gate), mesh (a mesh
 * point), mesh_gw, mesh_point and off (a unit's status and its clients list use different words).
 */
export function halowRole(mode: string | null | undefined): "ap" | "station" | "mesh" | "other" {
  switch ((mode ?? "").trim().toLowerCase()) {
    case "ap":
      return "ap";
    case "sta":
    case "station":
      return "station";
    case "gate":
    case "mesh_gw":
    case "mesh_gate":
    case "mesh":
    case "mesh_point":
      return "mesh";
    default:
      return "other";
  }
}

/** A mesh gate (the mesh's way out to its uplink): offered with the APs for coverage. */
export function isMeshGate(mode: string | null | undefined): boolean {
  const m = (mode ?? "").trim().toLowerCase();
  return m === "gate" || m === "mesh_gw" || m === "mesh_gate";
}

export const ROLE_HEX: Record<ReturnType<typeof halowRole>, string> = {
  ap: "#1c7ed6",
  station: "#0ca678",
  mesh: "#ae3ec9",
  other: "#495057",
};
export const OFFLINE_HEX = "#adb5bd";

export function unitColor(mode: string | null | undefined, online: boolean): string {
  return online ? ROLE_HEX[halowRole(mode)] : OFFLINE_HEX;
}

/* ---------------------------------------------------------------- GeoJSON */

type Position = [number, number];
interface Feature<G, P> {
  type: "Feature";
  geometry: G;
  properties: P;
}
export interface FeatureCollection<G, P> {
  type: "FeatureCollection";
  features: Feature<G, P>[];
}
type PointGeom = { type: "Point"; coordinates: Position };
type LineGeom = { type: "LineString"; coordinates: Position[] };
type PolygonGeom = { type: "Polygon"; coordinates: number[][][] };

function fc<G, P>(features: Feature<G, P>[]): FeatureCollection<G, P> {
  return { type: "FeatureCollection", features };
}

function valid(lat: unknown, lon: unknown): boolean {
  return typeof lat === "number" && typeof lon === "number" && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

export interface LinkProps {
  id: string;
  child: string;
  parent: string;
  color: string;
  quality: Quality;
  noReply: boolean;
  label: string;
}

/** Parent → child lines between positioned units, coloured by the child's link quality. */
export function linkFeatures(map: GeoMap): FeatureCollection<LineGeom, LinkProps> {
  const byId = new Map(map.nodes.filter((n) => valid(n.lat, n.lon)).map((n) => [n.id, n]));
  const out: Feature<LineGeom, LinkProps>[] = [];
  for (const n of byId.values()) {
    if (!n.parentId) continue;
    const p = byId.get(n.parentId);
    if (!p) continue;
    const l: LinkValues = n.link ?? {};
    const q = linkQuality(l);
    out.push({
      type: "Feature",
      geometry: { type: "LineString", coordinates: [[p.lon, p.lat], [n.lon, n.lat]] },
      properties: {
        id: `${p.id}->${n.id}`,
        child: n.name,
        parent: p.name,
        color: QUALITY_HEX[q],
        quality: q,
        noReply: isNoReply(l.loss),
        label: linkLabel(l),
      },
    });
  }
  return fc(out);
}

/* ---------------------------------------------------------------- the Topology layer */

export interface TopoLinkProps {
  id: string;
  from: string;
  to: string;
  /** The link type in words ("HaLow", "USB"). */
  type: string;
  color: string;
  noReply: boolean;
  /** A short line from a unit or phone to one of its devices (drawn only from zoom 15). */
  spoke: boolean;
  signal: string;
  ping: string;
  quality: Quality;
}

export interface TopoDeviceProps {
  id: string;
  name: string;
  ip: string;
  type: string;
  color: string;
  /** The unit or phone it is on. */
  on: string;
  active: boolean;
  signal: string;
  ping: string;
}

/** How far from its unit (or phone) a device is drawn: devices have no position of their own. */
export const DEVICE_RING_M = 25;
const M_PER_DEG = 111_320;

/** The [i]th of [n] places on a ring [radiusM] around a point, clockwise from north: [lon, lat]. */
export function ringPosition(lat: number, lon: number, i: number, n: number, radiusM = DEVICE_RING_M): Position {
  const a = (2 * Math.PI * i) / Math.max(1, n);
  const dLat = (radiusM * Math.cos(a)) / M_PER_DEG;
  const dLon = (radiusM * Math.sin(a)) / (M_PER_DEG * Math.max(0.01, Math.cos((lat * Math.PI) / 180)));
  return [lon + dLon, lat + dLat];
}

/**
 * The topology on the map: every edge between two phones or units that both have a position (units by
 * GeoMap.nodes, phones by GeoMap.phones, matched on the topology node's `refId`), coloured by link type; and each
 * unit's or phone's devices on a ring around it, with a short line ("spoke") to it. Edges to an end without a
 * position, the internet's edges, and lines of no length (a phone and its USB unit at one place) are left out.
 */
export function topologyFeatures(
  topo: Topology,
  geo: GeoMap,
  scheme: Scheme,
): { links: FeatureCollection<LineGeom, TopoLinkProps>; devices: FeatureCollection<PointGeom, TopoDeviceProps> } {
  const units = new Map(geo.nodes.filter((n) => valid(n.lat, n.lon)).map((n) => [n.id, n]));
  const phones = new Map(geo.phones.filter((p) => valid(p.lat, p.lon)).map((p) => [p.id, p]));
  const byId = new Map(topo.nodes.map((n) => [n.id, n]));
  const posOf = (n: TopologyNode | undefined): Position | null => {
    if (!n?.refId) return null;
    const g = n.kind === "unit" ? units.get(n.refId) : n.kind === "phone" ? phones.get(n.refId) : undefined;
    return g ? [g.lon, g.lat] : null;
  };
  const links: Feature<LineGeom, TopoLinkProps>[] = [];
  const devices: Feature<PointGeom, TopoDeviceProps>[] = [];

  topo.edges.forEach((e, i) => {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (!from || !to || to.kind === "device" || linkType(e.kind) === "uplink") return;
    const a = posOf(from);
    const b = posOf(to);
    if (!a || !b || (a[0] === b[0] && a[1] === b[1])) return;
    const t = edgeText(e, { fromPhone: from.kind === "phone" });
    links.push({
      type: "Feature",
      geometry: { type: "LineString", coordinates: [a, b] },
      properties: {
        id: `${e.from}->${e.to}#${i}`,
        from: from.label,
        to: to.label,
        type: t.type,
        color: linkColor(e.kind, scheme),
        noReply: t.noReply,
        spoke: false,
        signal: t.signal,
        ping: t.line2,
        quality: linkQuality(e),
      },
    });
  });

  // devices, grouped by the unit or phone whose list they are in (their first edge in)
  const groups = new Map<string, { parent: TopologyNode; list: { node: TopologyNode; edge: Topology["edges"][number] }[] }>();
  for (const [id, p] of parentEdges(topo)) {
    const node = byId.get(id);
    if (node?.kind !== "device" || !p.from) continue;
    const g = groups.get(p.from.id) ?? { parent: p.from, list: [] };
    g.list.push({ node, edge: p.edge });
    groups.set(p.from.id, g);
  }
  for (const { parent, list } of groups.values()) {
    const at = posOf(parent);
    if (!at) continue;
    list.forEach(({ node, edge }, i) => {
      const where = ringPosition(at[1], at[0], i, list.length);
      const fromPhone = parent.kind === "phone";
      const t = edgeText(edge, { device: true, fromPhone });
      const type = linkTypeLabel(edge.kind, fromPhone, true);
      const color = linkColor(edge.kind, scheme);
      links.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: [at, where] },
        properties: { id: `${parent.id}->${node.id}`, from: parent.label, to: node.label, type, color, noReply: t.noReply, spoke: true, signal: t.signal, ping: t.line2, quality: linkQuality(edge) },
      });
      devices.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: where },
        properties: { id: node.id, name: node.label, ip: node.ip ?? "", type, color, on: parent.label, active: node.online !== false, signal: t.signal, ping: t.line2 },
      });
    });
  }
  return { links: fc(links), devices: fc(devices) };
}

export interface CellProps {
  ap: string;
  apName: string;
  color: string;
  n: number;
  rssiMed: number;
  rssiP10: number | null;
  rssiP90: number | null;
  rttMed: number | null;
  lossAvg: number | null;
}

export function coverageFeatures(cells: CoverageCell[]): FeatureCollection<PolygonGeom, CellProps> {
  return fc(
    cells
      .filter((c) => c.geometry?.type === "Polygon")
      .map((c) => ({
        type: "Feature" as const,
        geometry: c.geometry,
        properties: {
          ap: c.ap,
          apName: c.apName,
          color: rssiColor(c.rssiMed),
          n: c.n,
          rssiMed: c.rssiMed,
          rssiP10: c.rssiP10 ?? null,
          rssiP90: c.rssiP90 ?? null,
          rttMed: c.rttMed,
          lossAvg: c.lossAvg,
        },
      })),
  );
}

export interface BestProps {
  ap: string;
  apName: string;
  color: string;
  rssiMed: number;
  n: number;
  runnerUp: string;
}

export function bestApFeatures(cells: BestApCell[], colors: Map<string, string>): FeatureCollection<PolygonGeom, BestProps> {
  return fc(
    cells
      .filter((c) => c.geometry?.type === "Polygon")
      .map((c) => ({
        type: "Feature" as const,
        geometry: c.geometry,
        properties: {
          ap: c.ap,
          apName: c.apName,
          color: colors.get(c.ap) ?? AP_PALETTE[0]!,
          rssiMed: c.rssiMed,
          n: c.n,
          // Flat text: MapLibre turns nested properties into strings anyway.
          runnerUp: c.runnerUp ? `${c.runnerUp.apName} (${Math.round(c.runnerUp.rssiMed)} dBm, n=${c.runnerUp.n})` : "",
        },
      })),
  );
}

/* ---------------------------------------------------------------- tracks */

/** A track point's signal: the unit's reading of its AP, else the AP's reading of it. */
export function trackSignal(p: Pick<TrackPoint, "upRssi" | "apRssi">): number | null {
  return p.upRssi ?? p.apRssi ?? null;
}

export interface TrackSegmentProps {
  i: number;
  color: string;
  signal: number | null;
}

/** The shortest gap that breaks a track: 15 minutes. */
export const TRACK_GAP_MIN_MS = 15 * 60_000;

/**
 * The gap that breaks a track: 15 minutes, or 3 telemetry intervals (`telemetryIntervalS`, from the track's
 * answer) when that is longer. Unwatched, a unit is sampled about once per interval, which Settings allows up to
 * an hour: a fixed 15 minutes would break every step of such a track.
 */
export function trackMaxGapMs(telemetryIntervalS: number | null | undefined): number {
  return Math.max(TRACK_GAP_MIN_MS, 3 * (telemetryIntervalS ?? 0) * 1000);
}

/**
 * The track as short segments, each coloured by the signal at its end. A gap longer than `maxGapMs` (no samples:
 * the unit was off or out of reach; trackMaxGapMs) breaks the line instead of drawing a straight jump.
 */
export function trackSegments(points: TrackPoint[], maxGapMs = TRACK_GAP_MIN_MS): FeatureCollection<LineGeom, TrackSegmentProps> {
  const out: Feature<LineGeom, TrackSegmentProps>[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    if (!valid(a.lat, a.lon) || !valid(b.lat, b.lon)) continue;
    const gap = Date.parse(b.t) - Date.parse(a.t);
    if (Number.isFinite(gap) && gap > maxGapMs) continue;
    const s = trackSignal(b);
    out.push({
      type: "Feature",
      geometry: { type: "LineString", coordinates: [[a.lon, a.lat], [b.lon, b.lat]] },
      properties: { i, color: rssiColor(s), signal: s },
    });
  }
  return fc(out);
}

export function trackPoints(points: TrackPoint[]): FeatureCollection<PointGeom, { i: number; color: string }> {
  return fc(
    points
      .map((p, i) => ({ p, i }))
      .filter(({ p }) => valid(p.lat, p.lon))
      .map(({ p, i }) => ({
        type: "Feature" as const,
        geometry: { type: "Point" as const, coordinates: [p.lon, p.lat] as Position },
        properties: { i, color: rssiColor(trackSignal(p)) },
      })),
  );
}

/* ---------------------------------------------------------------- bounds */

export type Bounds = [[number, number], [number, number]];

/**
 * [[west, south], [east, north]] around the given points and polygons; a single point gets a small box around it
 * (about 300 m) so fitting doesn't zoom in to the maximum. Null when nothing is positioned.
 */
export function boundsOf(points: { lat: number; lon: number }[], polygons: number[][][][] = []): Bounds | null {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  const add = (lon: number, lat: number) => {
    if (!valid(lat, lon)) return;
    w = Math.min(w, lon);
    e = Math.max(e, lon);
    s = Math.min(s, lat);
    n = Math.max(n, lat);
  };
  for (const p of points) add(p.lon, p.lat);
  for (const poly of polygons) for (const ring of poly) for (const c of ring) add(c[0] ?? NaN, c[1] ?? NaN);
  if (!Number.isFinite(w)) return null;
  const pad = 0.0015;
  if (e - w < pad) {
    w -= pad;
    e += pad;
  }
  if (n - s < pad) {
    s -= pad;
    n += pad;
  }
  return [[w, s], [e, n]];
}

/* ---------------------------------------------------------------- text */

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** HTML-escapes text for MapLibre popups (names come from devices and DHCP). */
export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c] ?? c);
}

/** Popup body: a bold title and "label: value" rows (all escaped). Dark text: MapLibre's popups are white in both themes. */
export function popupHtml(title: string, rows: [string, string | number | null | undefined][]): string {
  const body = rows
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `<div><span style="opacity:.65">${esc(k)}:</span> ${esc(v)}</div>`)
    .join("");
  return `<div style="font-size:12px;line-height:1.45;color:#1a1b1e"><div style="font-weight:700;margin-bottom:2px">${esc(title)}</div>${body}</div>`;
}
