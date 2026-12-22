/*
 * Tree layout for the topology map: internet → phones → units → devices, top to bottom. Each node gets the
 * first parent that names it (extra edges stay drawn but don't move it); leaves take consecutive slots and a
 * parent sits centred over its children. Nodes nobody links to become roots, ordered by kind.
 */

export interface LayoutNode {
  id: string;
  kind?: string;
}

export interface LayoutEdge {
  from: string;
  to: string;
}

export interface Point {
  x: number;
  y: number;
}

export interface LayoutOptions {
  /** Horizontal distance between two leaf slots. */
  xGap?: number;
  /** Vertical distance between two levels. */
  yGap?: number;
  /** Empty slots between the trees of two roots. */
  rootGap?: number;
}

const KIND_RANK: Record<string, number> = { internet: 0, phone: 1, unit: 2, device: 3 };

function rank(kind: string | undefined): number {
  return kind !== undefined && kind in KIND_RANK ? KIND_RANK[kind]! : 9;
}

export function treeLayout(nodes: LayoutNode[], edges: LayoutEdge[], opts: LayoutOptions = {}): Map<string, Point> {
  const xGap = opts.xGap ?? 190;
  const yGap = opts.yGap ?? 130;
  const rootGap = opts.rootGap ?? 0.5;
  const byId = new Map(nodes.map((nd) => [nd.id, nd]));
  const parent = new Map<string, string>();
  const children = new Map<string, string[]>();

  for (const e of edges) {
    if (!byId.has(e.from) || !byId.has(e.to) || e.from === e.to) continue;
    if (parent.has(e.to)) continue;
    // Refuse an edge that would close a loop (a → … → a).
    let p: string | undefined = e.from;
    let loop = false;
    while (p !== undefined) {
      if (p === e.to) {
        loop = true;
        break;
      }
      p = parent.get(p);
    }
    if (loop) continue;
    parent.set(e.to, e.from);
    children.set(e.from, [...(children.get(e.from) ?? []), e.to]);
  }

  const order = new Map(nodes.map((nd, i) => [nd.id, i]));
  const byKind = (a: string, b: string) =>
    rank(byId.get(a)?.kind) - rank(byId.get(b)?.kind) || (order.get(a) ?? 0) - (order.get(b) ?? 0);
  for (const list of children.values()) list.sort(byKind);
  const roots = nodes.map((nd) => nd.id).filter((id) => !parent.has(id)).sort(byKind);

  const pos = new Map<string, Point>();
  let slot = 0;
  const place = (id: string, depth: number): number => {
    const kids = children.get(id) ?? [];
    let x: number;
    if (kids.length === 0) {
      x = slot;
      slot += 1;
    } else {
      const xs = kids.map((k) => place(k, depth + 1));
      x = (xs[0]! + xs[xs.length - 1]!) / 2;
    }
    pos.set(id, { x: x * xGap, y: depth * yGap });
    return x;
  };
  roots.forEach((r, i) => {
    if (i > 0) slot += rootGap;
    place(r, 0);
  });
  return pos;
}
