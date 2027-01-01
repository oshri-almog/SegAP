/*
 * The topology as React Flow nodes and edges: laid out as a tree, edges coloured by link type (as HaLowRouter's
 * map) or by quality, labelled "HaLow · -49/-40 dBm" over "8 ms", dashed when there is no reply. A second way to a
 * unit (a board on USB that is in a HaLow network too) is dotted and doesn't count for the layout.
 */
import type { Topology, TopologyNode } from "@segap/shared";
import { BaseEdge, type Edge, type EdgeProps, EdgeLabelRenderer, MarkerType, getBezierPath } from "@xyflow/react";
import { linkQuality, qualityCssColor } from "../../lib/linkQuality";
import { type EdgeText, type Scheme, NETMAP_COLORS, edgeText, levelColor, linkColor, linkType, parentEdges } from "../../lib/netmap";
import { treeLayout } from "../../lib/treeLayout";
import { NODE_WIDTH, type TopoNode } from "./cards";

export type ColorBy = "type" | "quality";

export interface TopoEdgeData extends Record<string, unknown> {
  text: EdgeText;
  /** The line's colour (type or quality). */
  color: string;
  /** The type text's colour on the label (the link's own colour when colouring by type). */
  typeColor: string;
  scheme: Scheme;
}
export type TopoEdge = Edge<TopoEdgeData, "topo">;

/** Horizontal and vertical distance between cards: a card is 188 px wide and up to about 100 px tall. */
export const X_GAP = NODE_WIDTH + 30;
export const Y_GAP = 200;

/** Where along an edge its label sits: past the middle, nearer the child, where siblings' edges are spread apart. */
export const LABEL_AT = 0.7;

/**
 * The point at [t] (0 source, 1 target) on React Flow's default bezier from a bottom handle to a top handle: its
 * control points lie straight below the source and above the target (by half the height between them, or a
 * little when the target is above).
 */
export function curvePoint(sx: number, sy: number, tx: number, ty: number, t: number): [number, number] {
  const d = ty - sy;
  const off = d >= 0 ? 0.5 * d : 0.25 * 25 * Math.sqrt(-d);
  const c1y = sy + off;
  const c2y = ty - off;
  const u = 1 - t;
  const x = (u * u * u + 3 * u * u * t) * sx + (3 * u * t * t + t * t * t) * tx;
  const y = u * u * u * sy + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * ty;
  return [x, y];
}

export function edgeColor(e: Topology["edges"][number], colorBy: ColorBy, scheme: Scheme): string {
  if (linkType(e.kind) === "uplink") return NETMAP_COLORS[scheme].muted;
  return colorBy === "quality" ? qualityCssColor(linkQuality(e)) : linkColor(e.kind, scheme);
}

/** React Flow nodes and edges for a topology, laid out as a tree. */
export function buildFlow(topo: Topology, opts: { colorBy: ColorBy; scheme: Scheme }): { nodes: TopoNode[]; edges: TopoEdge[] } {
  const pos = treeLayout(
    topo.nodes.map((n) => ({ id: n.id, kind: n.kind })),
    topo.edges.filter((e) => !e.extra).map((e) => ({ from: e.from, to: e.to })),
    { xGap: X_GAP, yGap: Y_GAP },
  );
  const parents = parentEdges(topo);
  const nodes: TopoNode[] = topo.nodes.map((n) => {
    const p = parents.get(n.id);
    return {
      id: n.id,
      type: "topo",
      position: pos.get(n.id) ?? { x: 0, y: 0 },
      data: { node: n, link: p ? { edge: p.edge, fromKind: p.from?.kind ?? null } : null },
      draggable: true,
      connectable: false,
    };
  });
  const byId = new Map<string, TopologyNode>(topo.nodes.map((n) => [n.id, n]));
  const edges: TopoEdge[] = topo.edges
    .filter((e) => byId.has(e.from) && byId.has(e.to))
    .map((e, i) => {
      const to = byId.get(e.to)!;
      const from = byId.get(e.from)!;
      const text = edgeText(e, { device: to.kind === "device", fromPhone: from.kind === "phone" });
      // a board on an ESP32 device: who gives the internet
      if (e.role) text.line2 = [e.role === "wan" ? "gives internet" : "gets internet", text.line2].filter(Boolean).join(" · ");
      const color = edgeColor(e, opts.colorBy, opts.scheme);
      const t = linkType(e.kind);
      const quiet = t === "uplink" || t === "unknown";
      return {
        id: `${e.from}->${e.to}#${i}`,
        source: e.from,
        target: e.to,
        type: "topo",
        data: { text, color, typeColor: opts.colorBy === "type" ? linkColor(e.kind, opts.scheme) : "var(--mantine-color-text)", scheme: opts.scheme },
        style: { stroke: color, strokeWidth: quiet ? 1.5 : 2.2, strokeDasharray: e.extra ? "2 5" : text.noReply ? "5 4" : undefined },
        markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
      };
    });
  return { nodes, edges };
}

/** An edge with the firmware's two-line label (type · signal, then ping), its values amber or red when poor. */
export function TopoEdgeView({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, style, data }: EdgeProps<TopoEdge>) {
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const [labelX, labelY] = curvePoint(sourceX, sourceY, targetX, targetY, LABEL_AT);
  const t = data?.text;
  const show = !!t && (t.line1 !== "" || t.line2 !== "");
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} />
      {show && data && (
        <EdgeLabelRenderer>
          <div
            className="segap-edge-label nodrag nopan"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
            data-edge={id}
          >
            {t.line1 && (
              <div>
                {t.type && <span style={{ color: data.typeColor, fontWeight: 600 }}>{t.type}</span>}
                {t.type && t.signal && " · "}
                {t.signal && <span style={{ color: levelColor(t.signalLevel, data.scheme) }}>{t.signal}</span>}
              </div>
            )}
            {t.line2 && <div style={{ color: levelColor(t.pingLevel, data.scheme) ?? NETMAP_COLORS[data.scheme].muted }}>{t.line2}</div>}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
