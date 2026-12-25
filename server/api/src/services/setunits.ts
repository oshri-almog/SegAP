/*
 * HaLow units in config sets (CONFIG-SETS.md 1.5): each unit following a set gets the set's `halow.config` (minus the
 * key paths its mesh owns) through jobs in waves, started by the system; drift is put back at the next round.
 *
 * The interface services/configsets.ts and the routes use. STUB until the HaLow part is built: every function keeps
 * its signature.
 */
import type { ConfigSetCheckResult, ConfigSetDoc, ConfigSetSyncResult, NodeSetState, SetUnitState } from "@segap/shared";
import type { Ctx } from "../context.js";

/** The units following set [setId] with their sync state. */
export async function unitStates(_ctx: Ctx, _setId: string): Promise<SetUnitState[]> {
  return [];
}

/** What saving [doc] as set [setId] would do to its units (nothing is changed). */
export async function checkUnits(_ctx: Ctx, _setId: string, _doc: ConfigSetDoc): Promise<{ problems: string[]; units: ConfigSetCheckResult["units"] }> {
  return { problems: [], units: [] };
}

/**
 * Syncs the units of set [setId] (all of them, or [nodeIds]) with its current revision: one job for the units that
 * differ. [manual]: also retries failed ones. [userId] null: the system.
 */
export async function syncUnits(_ctx: Ctx, _setId: string, _opts: { nodeIds?: string[]; manual: boolean; userId: string | null }):
  Promise<{ units: ConfigSetSyncResult["units"]; jobId: string | null }> {
  return { units: [], jobId: null };
}

/** The periodic round (every 5 minutes): units in drift or pending that can be changed now. */
export async function unitRound(_ctx: Ctx): Promise<void> {}

/** A unit's set and sync state (the unit page). */
export async function nodeSetState(_ctx: Ctx, nodeId: string): Promise<NodeSetState> {
  return { nodeId, mode: "inherit", set: null, via: "none", status: "none", message: null, paths: [], jobId: null, appliedRev: null, syncedAt: null, mesh: null };
}

/** Problems of a set's `halow.config` (template rules, no mesh keys, sendable paths), each "<path>: <why>". */
export function halowConfigProblems(_config: Record<string, unknown>): string[] {
  return [];
}
