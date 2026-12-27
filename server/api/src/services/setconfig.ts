/*
 * A config set's HaLow unit defaults (`halow.config`, CONFIG-SETS.md 1.1 and 1.5) as the server compares and applies
 * them: services/setunits.ts plans the units' changes, services/jobs.ts applies them in a wave job. The set's document
 * keeps its secrets encrypted ({"$enc": "…"}); `halow.config` is a partial HaLowRouter configuration by key path, as
 * nested objects ({"sys": {"ntp": …}}) or with dotted keys ({"sys.ntp": …}): both are read the same way.
 */
import { getPath, setPath } from "@segap/shared";
import { decrypt, ENC_KEY, type KeyRing } from "../crypto.js";
import { one, type Queryable } from "../db.js";

type J = Record<string, unknown>;
const isObj = (v: unknown): v is J => !!v && typeof v === "object" && !Array.isArray(v);
const isEnc = (v: unknown): v is { [ENC_KEY]: string } => isObj(v) && typeof v[ENC_KEY] === "string" && Object.keys(v).length === 1;

/** Every leaf of a `halow.config` by key path (an encrypted secret is a leaf). */
export function halowLeaves(config: unknown, prefix = "", out = new Map<string, unknown>()): Map<string, unknown> {
  if (isObj(config) && !isEnc(config) && Object.keys(config).length) {
    for (const [k, v] of Object.entries(config)) halowLeaves(v, prefix ? `${prefix}.${k}` : k, out);
  } else if (prefix) {
    out.set(prefix, config);
  }
  return out;
}

/** [config] (a set's `halow.config` as stored) as nested objects with its secrets in clear. */
export function clearHalow(ring: KeyRing, config: unknown): J {
  const out: J = {};
  for (const [p, v] of halowLeaves(config)) setPath(out, p, isEnc(v) ? decrypt(ring, v[ENC_KEY]) : structuredClone(v));
  return out;
}

/** The part of [config] (nested, clear) at [paths]. */
export function setPartial(config: J, paths: readonly string[]): J {
  const out: J = {};
  for (const p of paths) {
    const v = getPath(config, p);
    if (v !== undefined) setPath(out, p, structuredClone(v));
  }
  return out;
}

/**
 * The `halow.config` of revision [rev] of set [setId], nested and with its secrets in clear; the set's current
 * document when that is the revision and no revision row has it; null when neither exists.
 */
export async function setRevisionHalow(db: Queryable, ring: KeyRing, setId: string, rev: number): Promise<J | null> {
  const r = await one<{ config: unknown }>(db, "SELECT doc->'halow'->'config' AS config FROM config_set_revisions WHERE set_id = $1 AND rev = $2", [setId, rev]);
  if (r) return clearHalow(ring, r.config ?? {});
  const cur = await one<{ config: unknown }>(db, "SELECT doc->'halow'->'config' AS config FROM config_sets WHERE id = $1 AND rev = $2", [setId, rev]);
  return cur ? clearHalow(ring, cur.config ?? {}) : null;
}
