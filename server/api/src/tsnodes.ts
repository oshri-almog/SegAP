/*
 * Per-network Tailscale nodes on SegAP routers (P5): logging a network's node in with a one-off auth key (pasted by
 * an admin, or created by the server through its Tailscale API access: TsNodeKeys), logging it out, and automatic
 * login.
 *
 * Who gets keys: a router or a phone (phones since NODE-NAMING.md: one kind of node) that is
 * connected, reports the cap "tailscale-nodes", and asks for a network that its stored configuration has and that has
 * a node there (an exit node with internet access, or a shared subnet). A device never gets more than one key at a
 * time, nor more than mintsPerHour (6) keys an hour, counted across episodes, networks and reconnections.
 *
 * Automatic login: when such a device reports a node in NeedsLogin and its automatic login is on (ts_auto_login, on
 * by default), the server creates a key and sends `ts.authkey` by itself, once per NeedsLogin
 * episode. An episode ends when the node reports another state or is not reported (every live report is looked at,
 * an empty list included); a new one starts when it waits again. After a failure the next try waits 1, 5, 15, then 60
 * minutes, and that backoff is kept for an hour after the last failure, also across episodes, so a node that flaps
 * between NeedsLogin and Starting does not get a fresh key at each flap. A network an admin logged out is left alone
 * until it is logged in again (devices.ts_login_paused).
 *
 * Keys are never stored, logged or audited. A key the server created is single-use and revoked once the device
 * answered (a node logged in with it stays); after a timeout the device may still be using it, so it is revoked
 * revokeDelayMs (5 min) later. Login links (`ts[].authUrl`) are kept here, in memory, never stored (ingest.ts drops
 * them), and served to admins only (GET /devices/:id/ts). Everything about a device but its key count is forgotten when
 * it disconnects, and a node's state an hour after its last report and failure.
 */
import { machineSuffix, parseTsKey, segapMachineName, tsNodeResultSchema, type DeviceTailnetRemoval, type DeviceTsInfo, type Platform, type TsAutoAttempt, type TsNodeKeys,
  type TsNodeLoginResult, type TsNodeTelemetry } from "@segap/shared";
import { audit } from "./audit.js";
import { background } from "./background.js";
import type { Ctx } from "./context.js";
import { exec, many, one } from "./db.js";
import { badRequest, conflict, HttpError } from "./http.js";
import { backoffMs } from "./tailscale/logic.js";
import { redactSecrets } from "./tailscale/types.js";

/** An error's text for the audit log and the attempts list: never a key or a login link (the device's own words). */
const errText = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err));

/**
 * An agent's error for a ts.* op as the API passes it on: its message redacted, and of its details only a list of
 * problem strings (redacted) or the agent's error code; anything else it sent is dropped.
 */
export function cleanAgentError(err: unknown): unknown {
  if (!(err instanceof HttpError)) return err;
  const d = err.details as unknown;
  const details = Array.isArray(d)
    ? d.filter((x): x is string => typeof x === "string").slice(0, 50).map(redactSecrets)
    : d && typeof d === "object" && typeof (d as { agentCode?: unknown }).agentCode === "string"
      ? { agentCode: (d as { agentCode: string }).agentCode }
      : undefined;
  return new HttpError(err.status, err.code, redactSecrets(err.message), details);
}

/** The hello cap of an agent that runs per-network Tailscale nodes (segapd). */
export const TS_NODES_CAP = "tailscale-nodes";
const HOUR = 3_600_000;
/** A node's state (backoff included) is kept this long after its last report and its last failure. */
const KEEP_MS = HOUR;

export interface Actor { userId: string | null; ip: string | null }

/** What the server knows of one network's node of one device (in memory). */
interface NodeState {
  group: string;
  /** Its last report. */
  seenAt: number;
  /** In a NeedsLogin episode now, and whether that episode got its login (or its try). */
  waiting: boolean;
  done: boolean;
  /** Failed automatic logins in a row; the next may start at nextAt. Kept KEEP_MS after the last failure. */
  failures: number;
  nextAt: number;
  lastFailureAt: number;
  authUrl: string | null;
  authUrlAt: number;
  last: TsAutoAttempt | null;
}

interface DeviceTs { id: string; name: string; platform: Platform; ts_auto_login: boolean; ts_login_paused: string[]; last_tel: unknown; mac: string | null }

const NO_TAILSCALE: TsNodeKeys = { tag: null, source: null, canMint: false, reason: "Tailscale control is not set up on this server" };

export class TsNodeLogins {
  /** The most keys one device gets in an hour (manual "auto" logins and automatic ones together). */
  mintsPerHour = 6;
  /** How long the device has to answer ts.authkey. */
  loginTimeoutMs = 60_000;
  logoutTimeoutMs = 30_000;
  /** After a timeout, a created key is revoked this much later. */
  revokeDelayMs = 5 * 60_000;

  /** Node states by `<deviceId>|<group>`. */
  private states = new Map<string, NodeState>();
  /** A login or logout of a node running now (manual or automatic): one at a time per node. */
  private inflight = new Set<string>();
  /** Devices with a created key out now (from its creation to the device's answer): one at a time per device. */
  private minting = new Set<string>();
  /** When keys were created for each device within the last hour. */
  private mints = new Map<string, number[]>();

  constructor(private ctx: Ctx, private now: () => number = Date.now) {}

  /* ---------------------------------------------------------------- reports */

  /**
   * Every live telemetry of [deviceId], with its per-network nodes ([] when it reports none): episodes, login links,
   * and an automatic login for each node waiting for one.
   */
  onTelemetry(deviceId: string, ts: TsNodeTelemetry[]): void {
    const t = this.now();
    const prefix = `${deviceId}|`;
    const reported = new Map(ts.map((n) => [n.group, n]));
    for (const [k, s] of this.states) {
      if (!k.startsWith(prefix) || reported.has(s.group)) continue;
      // not reported: its episode ended
      s.waiting = false;
      s.done = false;
      s.authUrl = null;
      if (!this.inflight.has(k) && t - s.seenAt > KEEP_MS && t - s.lastFailureAt > KEEP_MS) this.states.delete(k);
    }
    for (const n of reported.values()) {
      const k = prefix + n.group;
      let s = this.states.get(k);
      if (!s) {
        s = { group: n.group, seenAt: t, waiting: false, done: false, failures: 0, nextAt: 0, lastFailureAt: 0, authUrl: null, authUrlAt: 0, last: null };
        this.states.set(k, s);
      }
      s.seenAt = t;
      s.authUrl = n.authUrl ?? null;
      s.authUrlAt = t;
      if (n.state !== "NeedsLogin") {
        s.waiting = false;
        s.done = false;
        continue;
      }
      if (!s.waiting) {
        s.waiting = true;
        s.done = false;
      }
      // an hour without a failure: the backoff is forgotten
      if (s.failures > 0 && t - s.lastFailureAt > KEEP_MS) {
        s.failures = 0;
        s.nextAt = 0;
      }
      if (s.done || this.inflight.has(k) || t < s.nextAt) continue;
      this.inflight.add(k);
      background(this.ctx.log, "automatic Tailscale login failed", this.autoLogin(deviceId, s).finally(() => this.inflight.delete(k)),
        { deviceId, group: n.group });
    }
  }

  /** The device disconnected: forget its nodes (their episodes, attempts and login links); its key count stays. */
  onDisconnect(deviceId: string): void {
    const prefix = `${deviceId}|`;
    for (const k of [...this.states.keys()]) if (k.startsWith(prefix) && !this.inflight.has(k)) this.states.delete(k);
  }

  /* ---------------------------------------------------------------- automatic login */

  private async autoLogin(deviceId: string, s: NodeState): Promise<void> {
    const { ctx } = this;
    const group = s.group;
    const d = await deviceTs(ctx, deviceId);
    // not now (not a router, switched off, logged out by an admin, no API access that can create keys): checked again
    // at the next report
    if (!d || !d.ts_auto_login || d.ts_login_paused.includes(group) || !ctx.tailscale) return;
    if (!ctx.agents.get(deviceId)?.caps.includes(TS_NODES_CAP)) return;
    // only a network its stored configuration has, with a node
    const g = (await nodeGroups(ctx, deviceId))?.get(group);
    if (!g?.hasNode) return;
    const nk = await ctx.tailscale.nodeKeys();
    if (!nk.canMint) return;
    const slot = this.takeMintSlot(deviceId);
    if (!slot.ok) {
      if (slot.retryAt) {
        s.nextAt = slot.retryAt;
        s.last = { group, at: new Date(this.now()).toISOString(), ok: false, message: slot.reason, nextAt: new Date(slot.retryAt).toISOString() };
      }
      return;
    }
    const at = new Date(this.now()).toISOString();
    let keyId: string | null = null;
    let timedOut = false;
    try {
      const k = await ctx.tailscale.mintNodeKey(`segap ${d.name} ${g.name}`);
      keyId = k.id;
      const state = await this.send(deviceId, group, k.key, segapMachineName(d.name, machineSuffix(d.mac, d.id), g.name));
      s.done = true;
      s.failures = 0;
      s.nextAt = 0;
      s.last = { group, at, ok: true, message: `logged in (${state ?? "state not known"})`, nextAt: null };
      await audit(ctx.db, { userId: null, action: "device.ts.login", targetType: "device", targetId: deviceId,
        summary: `${d.name}: logged in the Tailscale node of ${g.name} automatically (a key tagged ${k.tags.join(", ")})`,
        details: { group, method: "auto", automatic: true, ok: true, keyId: k.id, tags: k.tags, state } });
    } catch (err) {
      timedOut = err instanceof HttpError && err.code === "device_timeout";
      // tried again after the backoff (in this episode or a later one)
      s.failures += 1;
      s.lastFailureAt = this.now();
      s.nextAt = s.lastFailureAt + backoffMs(s.failures);
      const message = errText(err);
      s.last = { group, at, ok: false, message, nextAt: new Date(s.nextAt).toISOString() };
      await audit(ctx.db, { userId: null, action: "device.ts.login", targetType: "device", targetId: deviceId,
        summary: `${d.name}: the automatic Tailscale login of ${g.name} failed: ${message}`,
        details: { group, method: "auto", automatic: true, ok: false, keyId, failures: s.failures } });
    } finally {
      this.minting.delete(deviceId);
      if (keyId) await this.revoke(keyId, timedOut);
    }
  }

  /**
   * A key for [deviceId] may be created now: none of its keys is out, and it got fewer than mintsPerHour in the last
   * hour. Taking it counts the key and marks one out until releaseMint (the `minting` set).
   */
  private takeMintSlot(deviceId: string): { ok: true } | { ok: false; reason: string; retryAt: number | null } {
    const t = this.now();
    if (this.minting.has(deviceId)) return { ok: false, reason: "another key for this device is in use now", retryAt: null };
    const recent = (this.mints.get(deviceId) ?? []).filter((x) => t - x < HOUR);
    if (recent.length >= this.mintsPerHour) {
      this.mints.set(deviceId, recent);
      return { ok: false, reason: `at most ${this.mintsPerHour} keys an hour for one device`, retryAt: recent[0]! + HOUR };
    }
    recent.push(t);
    this.mints.set(deviceId, recent);
    this.minting.add(deviceId);
    return { ok: true };
  }

  /** Revokes a created key: now, or revokeDelayMs later after a timeout (the device may still be using it). */
  private async revoke(keyId: string, later: boolean): Promise<void> {
    const ts = this.ctx.tailscale;
    if (!ts) return;
    if (!later) {
      await ts.deleteKey(keyId);
      return;
    }
    const timer = setTimeout(() => background(this.ctx.log, "revoking a login key failed", ts.deleteKey(keyId), { keyId }), this.revokeDelayMs);
    timer.unref?.();
  }

  async info(deviceId: string): Promise<DeviceTsInfo> {
    const d = await deviceTs(this.ctx, deviceId);
    const prefix = `${deviceId}|`;
    const mine = [...this.states.entries()].filter(([k]) => k.startsWith(prefix)).map(([, s]) => s);
    const t = this.now();
    return {
      nodeKeys: this.ctx.tailscale ? await this.ctx.tailscale.nodeKeys() : NO_TAILSCALE,
      autoLogin: d?.ts_auto_login ?? false,
      paused: d?.ts_login_paused ?? [],
      attempts: mine.flatMap((s) => (s.last ? [s.last] : [])),
      links: mine.flatMap((s) => (s.authUrl ? [{ group: s.group, authUrl: s.authUrl, at: new Date(s.authUrlAt).toISOString() }] : [])),
      mintsLastHour: (this.mints.get(deviceId) ?? []).filter((x) => t - x < HOUR).length,
      mintsPerHour: this.mintsPerHour,
    };
  }

  /* ---------------------------------------------------------------- admins */

  /** POST /devices/:id/ts/authkey: a key the admin gave ([key]), or one the server creates ([auto]). */
  async login(deviceId: string, group: string, how: { key?: string; auto?: true }, a: Actor): Promise<TsNodeLoginResult> {
    const { ctx } = this;
    if (!!how.key === !!how.auto) throw badRequest("give either key (a one-off auth key) or auto: true");
    // checked before anything is sent; the key is never echoed
    if (how.key && parseTsKey(how.key)?.kind !== "auth") throw badRequest("key: not an auth key (tskey-auth-…)");
    const { d, groupName } = await this.ready(deviceId, group);
    const k = `${deviceId}|${group}`;
    await this.idle(k, groupName);
    let minted = false;
    if (how.auto) {
      if (!ctx.tailscale) throw new HttpError(409, "tailscale_no_credentials", NO_TAILSCALE.reason!);
      const nk = await ctx.tailscale.nodeKeys();
      if (!nk.canMint) throw new HttpError(409, "tailscale_no_credentials", nk.reason ?? "This server's Tailscale API access cannot create keys");
      const slot = this.takeMintSlot(deviceId);
      if (!slot.ok) {
        if (!slot.retryAt) throw conflict(`${d.name}: ${slot.reason}; try again once it is done`);
        throw new HttpError(429, "rate_limited", `${d.name}: ${slot.reason}; the next one after ${new Date(slot.retryAt).toISOString()}`);
      }
      minted = true;
    }
    this.inflight.add(k);
    let keyId: string | null = null;
    let tags: string[] | null = null;
    let timedOut = false;
    try {
      let key = how.key ?? "";
      if (how.auto) {
        const m = await ctx.tailscale!.mintNodeKey(`segap ${d.name} ${groupName}`);
        keyId = m.id;
        tags = m.tags;
        key = m.key;
      }
      // an admin logs it in: automatic login may take over again later
      if (d.ts_login_paused.includes(group)) {
        await exec(ctx.db, "UPDATE devices SET ts_login_paused = array_remove(ts_login_paused, $2) WHERE id = $1", [deviceId, group]);
        void ctx.live.pushDevice(deviceId);
      }
      const method = how.auto ? "auto" : "key";
      try {
        const state = await this.send(deviceId, group, key, segapMachineName(d.name, machineSuffix(d.mac, d.id), groupName));
        const s = this.states.get(k);
        if (s?.waiting) s.done = true;
        await audit(ctx.db, { userId: a.userId, action: "device.ts.login", targetType: "device", targetId: deviceId,
          summary: `${d.name}: logged in the Tailscale node of ${groupName} ${how.auto ? `with a key the server created (${tags!.join(", ")})` : "with a one-off key"}`,
          details: { group, method, ok: true, keyId, tags, state }, ip: a.ip });
        return { state, method, tag: tags?.[0] ?? null };
      } catch (err) {
        timedOut = err instanceof HttpError && err.code === "device_timeout";
        // the device had the key: the attempt is on record (without the key)
        await audit(ctx.db, { userId: a.userId, action: "device.ts.login", targetType: "device", targetId: deviceId,
          summary: `${d.name}: the Tailscale login of ${groupName} failed: ${errText(err)}`,
          details: { group, method, ok: false, keyId, tags }, ip: a.ip });
        throw err;
      }
    } finally {
      if (minted) this.minting.delete(deviceId);
      if (keyId) await this.revoke(keyId, timedOut);
      this.inflight.delete(k);
    }
  }

  /** POST /devices/:id/ts/logout: logs the node out and pauses automatic login for it. */
  /**
   * Logs a network's node out (and pauses its automatic login). removeMachine: then deletes its machine from the
   * tailnet through the Tailscale API (by the node ID the router answered, else its last telemetry's), so the admin
   * console doesn't keep a dead machine; a failure there is reported in `tailnet`, not thrown (the logout happened).
   */
  async logout(deviceId: string, group: string, a: Actor, removeMachine = false): Promise<{ state: string | null; tailnet?: DeviceTailnetRemoval }> {
    const { ctx } = this;
    const { d, groupName } = await this.ready(deviceId, group);
    const k = `${deviceId}|${group}`;
    await this.idle(k, groupName);
    this.inflight.add(k);
    const paused = d.ts_login_paused.includes(group);
    try {
      // paused first: the node reports NeedsLogin right after it, and automatic login must not take it back in
      if (!paused) await exec(ctx.db, "UPDATE devices SET ts_login_paused = array_append(ts_login_paused, $2) WHERE id = $1", [deviceId, group]);
      let state: string | null;
      let nodeId: string | null = null;
      try {
        const r = tsNodeResultSchema.safeParse(await this.request(deviceId, "ts.logout", { group }, this.logoutTimeoutMs));
        state = r.success ? (r.data.state ?? null) : null;
        nodeId = r.success ? (r.data.nodeId ?? null) : null;
      } catch (err) {
        if (!paused) await exec(ctx.db, "UPDATE devices SET ts_login_paused = array_remove(ts_login_paused, $2) WHERE id = $1", [deviceId, group]);
        throw err;
      }
      void ctx.live.pushDevice(deviceId);
      let tailnet: DeviceTailnetRemoval | undefined;
      if (removeMachine) {
        const tel = Array.isArray((d.last_tel as { ts?: unknown } | null)?.ts) ? ((d.last_tel as { ts: Record<string, unknown>[] }).ts) : [];
        const n = tel.find((x) => x && typeof x === "object" && x["group"] === group) ?? {};
        const str = (v: unknown) => (typeof v === "string" && v ? v : null);
        const ref = { group, nodeId: nodeId ?? str(n["nodeId"]), ip: str(n["ip"]), hostname: str(n["hostname"]) };
        tailnet = ctx.tailscale
          ? await ctx.tailscale.removeMachines([ref]).catch((err: unknown) => ({ removed: [], failed: [],
            skipped: `the Tailscale API failed: ${err instanceof Error ? err.message : String(err)}` }))
          : { removed: [], failed: [], skipped: "Tailscale control is not set up on this server" };
      }
      const removed = tailnet
        ? tailnet.removed.length ? `; removed its machine ${tailnet.removed.map((m) => m.name).join(", ")} from the tailnet`
          : `; its machine was not removed (${tailnet.failed.map((f) => f.message).join("; ") || tailnet.skipped || "not found"})`
        : "";
      await audit(ctx.db, { userId: a.userId, action: "device.ts.logout", targetType: "device", targetId: deviceId,
        summary: `${d.name}: logged out the Tailscale node of ${groupName} (automatic login paused for it)${removed}`,
        details: { group, state, ...(tailnet ? { tailnet } : {}) }, ip: a.ip });
      return tailnet ? { state, tailnet } : { state };
    } finally {
      this.inflight.delete(k);
    }
  }

  /* ---------------------------------------------------------------- helpers */

  /**
   * Waits for what runs on node [k], up to 2 s, then a conflict: each report of a device starts a look whether its node
   * needs an automatic login, which usually ends within milliseconds without doing anything.
   */
  private async idle(k: string, groupName: string): Promise<void> {
    for (let i = 0; this.inflight.has(k); i++) {
      if (i >= 40) throw conflict(`a login or logout of the Tailscale node of ${groupName} is running already`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /**
   * A router (platform openwrt), connected, running per-network nodes, with network [group] in its latest stored
   * config and a node there.
   */
  private async ready(deviceId: string, group: string): Promise<{ d: DeviceTs; groupName: string }> {
    const { ctx } = this;
    const d = await deviceTs(ctx, deviceId);
    if (!d) throw new HttpError(404, "not_found", "no such device");
    const conn = ctx.agents.get(deviceId);
    if (!conn) throw new HttpError(423, "offline", "the device is not connected");
    if (!conn.caps.includes(TS_NODES_CAP)) {
      throw badRequest(`${d.name} does not run Tailscale nodes per network (it does not report the capability ${TS_NODES_CAP})`);
    }
    const groups = await nodeGroups(ctx, deviceId);
    if (!groups) throw badRequest(`no configuration of ${d.name} is stored yet`);
    const g = groups.get(group);
    if (!g) throw badRequest(`${d.name} has no network ${group}`);
    if (!g.hasNode) throw badRequest(`${g.name} has no Tailscale node of its own (it needs an exit node or a shared subnet)`);
    return { d, groupName: g.name };
  }

  /** A ts.* request; the device's error with its message redacted and its details reduced (cleanAgentError). */
  private async request(deviceId: string, op: "ts.authkey" | "ts.logout", args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    try {
      return await this.ctx.agents.request(deviceId, op, args, timeoutMs);
    } catch (err) {
      throw cleanAgentError(err);
    }
  }

  /** Sends the key to the device (ts.authkey): the node's state after the login, as the device answered. */
  private async send(deviceId: string, group: string, key: string, hostname: string): Promise<string | null> {
    // the name its machine should have (NODE-NAMING.md); a device that doesn't know the arg keeps its own, and the
    // server renames the machine afterwards
    const r = tsNodeResultSchema.safeParse(await this.request(deviceId, "ts.authkey", { group, key, hostname }, this.loginTimeoutMs));
    return r.success ? (r.data.state ?? null) : null;
  }
}

async function deviceTs(ctx: Ctx, id: string): Promise<DeviceTs | null> {
  return one<DeviceTs>(ctx.db,
    "SELECT id, name, platform, ts_auto_login, ts_login_paused, last_tel, mac FROM devices WHERE id = $1 AND deleted_at IS NULL", [id]);
}

/**
 * The networks of the device's latest stored config by id: name, and whether it has a node of its own (segapd's
 * HasTsNode: an exit node with internet access on, or a shared subnet; fields of the wrong type read as their
 * defaults). null when no config is stored.
 */
async function nodeGroups(ctx: Ctx, id: string): Promise<Map<string, { name: string; hasNode: boolean }> | null> {
  const latest = await one<{ id: string }>(ctx.db, "SELECT id FROM device_configs WHERE device_id = $1 ORDER BY id DESC LIMIT 1", [id]);
  if (!latest) return null;
  const rows = await many<{ id: string | null; name: string | null; has_node: boolean }>(ctx.db,
    `SELECT e->>'id' AS id, e->>'name' AS name,
            (CASE WHEN jsonb_typeof(e->'shareSubnet') = 'boolean' THEN (e->'shareSubnet')::boolean ELSE false END
             OR (CASE WHEN jsonb_typeof(e->'exitNodeIp') = 'string' THEN btrim(e->>'exitNodeIp') ELSE '' END <> ''
                 AND CASE WHEN jsonb_typeof(e->'internet') = 'boolean' THEN (e->'internet')::boolean ELSE true END)) AS has_node
       FROM device_configs c,
            jsonb_array_elements(CASE WHEN jsonb_typeof(c.config->'groups') = 'array' THEN c.config->'groups' ELSE '[]'::jsonb END) e
      WHERE c.id = $1 AND jsonb_typeof(e) = 'object'`, [latest.id]);
  return new Map(rows.filter((r) => r.id).map((r) => [r.id!, { name: r.name || r.id!, hasNode: r.has_node }]));
}

const registry = new WeakMap<Ctx, TsNodeLogins>();

/** The server's one TsNodeLogins (per Ctx: each test server has its own). */
export function tsNodes(ctx: Ctx): TsNodeLogins {
  let t = registry.get(ctx);
  if (!t) {
    t = new TsNodeLogins(ctx);
    registry.set(ctx, t);
  }
  return t;
}
