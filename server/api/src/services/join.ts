/*
 * Makes a unit a client of another unit's HaLow network (POST /nodes/:id/join): mode, region, SSID and password are
 * copied from the access point's configuration, read from it now. The password goes from unit to unit inside the
 * server: it is not in the answer, the audit entry or a log, and on a unit with signed management it travels encrypted.
 */
import { SECRET_MASK, type NodeConfigPutResult } from "@segap/shared";
import type { AgentHub } from "../agents/hub.js";
import type { KeyRing } from "../crypto.js";
import type { Queryable } from "../db.js";
import { badRequest, conflict } from "../http.js";
import { fetchNodeConfig, pushNodeConfig, type PushOptions } from "./configs.js";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

/**
 * [unit]'s configuration as a client of the network of [ap] (both with their secrets). The BASEs named for the old network
 * go: with "only these BASEs" the unit would never join the new one. The HaLow uplink takes its address from the access
 * point: a static one belongs to the network before (HaLowRouter also moves an old uplink's static block along).
 */
export function joinedConfig(unit: Json, ap: Json): Json {
  const net = obj(ap["halow"]);
  if (net["mode"] !== "ap") throw badRequest("that unit is not a HaLow access point");
  const ssid = net["ssid"];
  if (typeof ssid !== "string" || !ssid) throw badRequest("the access point has no HaLow network name");
  const open = net["open"] === true;
  const pass = net["pass"];
  if (!open && (typeof pass !== "string" || pass.length < 8 || pass === SECRET_MASK)) {
    throw conflict("the server doesn't know the password of that access point's HaLow network: save it once in its configuration");
  }
  const out = structuredClone(unit);
  const halow: Json = { ...obj(out["halow"]), mode: "sta", ssid, pass: open ? "" : pass };
  if (net["region"] !== undefined) halow["region"] = net["region"];
  if (open || "open" in halow) halow["open"] = open;
  // only what this firmware has: an unknown key would be refused
  const reset: Json = { bases: ["", "", "", ""], base_names: ["", "", "", ""], bases_only: false };
  for (const [k, v] of Object.entries(reset)) if (k in halow) halow[k] = v;
  out["halow"] = halow;
  const wan = obj(out["wan"]);
  const ifs = obj(wan["ifs"]);
  if (ifs["halow"]) out["wan"] = { ...wan, ifs: { ...ifs, halow: { ...obj(ifs["halow"]), dhcp: true } } };
  return out;
}

export async function joinNetwork(db: Queryable, ring: KeyRing, hub: AgentHub, nodeId: string, apId: string, opts: Omit<PushOptions, "apply">): Promise<NodeConfigPutResult> {
  if (nodeId === apId) throw badRequest("a unit can't join its own network");
  // both as they are now: an old password would only cut the unit off until its revert timer runs out
  const ap = await fetchNodeConfig(db, ring, hub, apId, true, false, opts.log);
  const unit = await fetchNodeConfig(db, ring, hub, nodeId, true, false, opts.log);
  return pushNodeConfig(db, ring, hub, nodeId, joinedConfig(obj(unit.config), obj(ap.config)), {
    ...opts, apply: true, implied: ["halow-radio", "halow-bases", "uplinks"],     // what joining a network is
  });
}
