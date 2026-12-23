/*
 * Telling a unit's restarts apart. A unit has a random boot id per boot: the open GET /api/mgmt's `boot` (HaLowRouter
 * 1.9), and from 1.10 also `sys.boot` in its status, so a signed status read tells a restart also where the open GET
 * /api/mgmt does not go (through a tunnel, which carries signed requests only). Both are the same id. Before 1.10, a
 * unit reached through a tunnel shows a restart only by its uptime (services/confirmer.ts bootTime).
 *
 * Used by the confirmer (a change's restart, unexpected restarts, a firmware's roll back) and the rollouts.
 */
import type { AgentHub } from "../agents/hub.js";
import type { KeyRing } from "../crypto.js";
import type { Queryable } from "../db.js";
import { parseStatus, versionCmp } from "../halow.js";
import { mgmtKey, readMgmt, routeOf, signedCall } from "./mgmt.js";
import type { NodeRow } from "./nodes.js";

type Log = { warn(o: unknown, msg?: string): void; info?(o: unknown, msg?: string): void };

/** The boot id a unit's status carries (`sys.boot`, HaLowRouter 1.10), or null. */
export function statusBoot(raw: unknown): string | null {
  return parseStatus(raw)?.boot ?? null;
}

/** The first firmware whose status carries `sys.boot`. */
export const BOOT_ID_FW = "1.10.0";

/** Whether unit [n]'s status carries a boot id: its firmware is 1.10 or later, or its last status had one. */
export const hasStatusBoot = (n: Pick<NodeRow, "fw" | "last_status">): boolean =>
  (!!n.fw && versionCmp(n.fw, BOOT_ID_FW) >= 0) || statusBoot(n.last_status) !== null;

/**
 * The unit's boot id now, or null when nothing tells it: [raw]'s `sys.boot` when given and it has one, else (not
 * through a tunnel) the open GET /api/mgmt's, proven with the unit's key, else (a unit whose status carries one) a signed
 * status read's `sys.boot`.
 */
export async function bootNow(db: Queryable, ring: KeyRing, hub: AgentHub, n: NodeRow, log?: Log, raw?: unknown): Promise<string | null> {
  const known = raw === undefined ? null : statusBoot(raw);
  if (known) return known;
  if (!n.relay_node_id) {
    const m = await readMgmt(db, hub, n, routeOf(n), mgmtKey(ring, n)).catch(() => null);
    if (m?.answer.boot) return m.answer.boot;
  }
  if (raw !== undefined || !hasStatusBoot(n)) return null;
  const r = await signedCall(db, ring, hub, n, { method: "GET", path: "/api/status", timeoutMs: 8_000 }, log).catch(() => null);
  return r && r.status === 200 ? statusBoot(r.json) : null;
}
