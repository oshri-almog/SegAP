/*
 * Admin -> Tailscale: this server's own Tailscale (through tshelper), the tailnet's machines, admin-console
 * actions through the Tailscale API, and logging back in by itself. The routes (routes/tailscale.ts) are thin:
 * every rule is enforced here, and the decisions are the pure functions in logic.ts.
 *
 * The monitor (tick, every 10 s) reads tailscaled's status, remembers this server's machine, takes its name
 * back after a re-login as a new machine, approves itself right after a key login it started, and logs back in
 * when the key expired or the state is new. It never undoes an admin's decision: a machine removed, expired early
 * or de-authorized in the admin console, or a logout from this page, pauses automatic re-login with the reason.
 *
 * Locks: loginLock covers every change to Tailscale or to the re-login part of the row (manual login, logout,
 * resume, self-approve, tag-self, and a monitor round's writes and automatic actions). Manual changes wait for it
 * briefly, then answer 409 busy. Status reads never take it. Reads from the Tailscale API that a round needs are
 * made before it takes the lock.
 *
 * Public enrollment (Tailscale Funnel, P5b): the mode is in the row ("off", "on", or "auto", the default: published
 * only while an open router enrollment code exists). Every monitor round while Running puts tailscaled's serve
 * configuration as the mode says, through tshelper (funnel.ts): it publishes exactly POST /api/v1/agent/enroll on
 * 8443, re-publishes it after the tailscale container restarted (containerboot applies serve.json, which has only
 * 443, at each start), and removes any Funnel the mode does not allow. In "auto" each round also notes the router code
 * that keeps it open and audits opening and closing (trackAutoFunnel); creating a router code, using one and deleting
 * one start a round at once (kickFunnel), so it opens and closes within a second or two, and expiry within 10 s.
 *
 * Secrets: decrypted per use, never cached, logged or audited; Tailscale errors are passed through
 * redactSecrets. Login links are shown in the status, never logged or audited. Errors leave as HttpError
 * (API.md): 503 tailscale_unavailable, 409 tailscale_state / tailscale_self / tailscale_no_credentials,
 * 400 tailscale_credential, 502 tailscale_api (never 401 or 403, which the web client reads as "log in again").
 */
import os from "node:os";
import {
  installTexts, machineLabel, parseTsKey, TS_DEFAULT_TAG, type DeviceTailnetRemoval, type TsNodeKeys, type TsOneOffKey, type TsOneOffKeyBody, type TsApiCredentialBody, type TsAuthKeyBody, type TsCheck, type TsCredentials,
  type TsCredentialSaveResult, type TsDevice, type TsDevicesResponse, type TsFunnelBody, type TsFunnelMode, type TsFunnelState, type TsFunnelStatus, type TsKeyExpiryBody, type TsLoginBody, type TsLoginResult,
  type TsLogoutBody, type TsLogoutCause, type TsRenameBody, type TsSettingsPatch, type TsStatus, type TsTagSelfBody,
} from "@segap/shared";
import { isTailnetAddress } from "../app.js";
import { audit } from "../audit.js";
import { background } from "../background.js";
import type { Ctx } from "../context.js";
import type { KeyRing } from "../crypto.js";
import { iso, many, one, exec, type Db } from "../db.js";
import { badRequest, HttpError, notFound } from "../http.js";
import { FUNNEL_PORT, funnelAccess, funnelAccessProblem, type FunnelView } from "./funnel.js";
import { TsHelperError, TsStateError, TsUnavailable, type TsHelper } from "./helperclient.js";
import {
  apiAbility, backoffMs, deviceFromApi, funnelStatusOf, nodeKeyAbility, deviceFromPeer, hasTags, interfaceAddresses, isSelfDevice, logoutPauseReason, lookupFromDevice,
  looksDeauthorized, mapStatus, matchPhones, mayAutoApprove, ms, normalizeIp, ownNodeStep, PAUSE_DEAUTHORIZED, pathOf,
  reclaimDone, reclaimFailed, reclaimGiveUp, reclaimStillOnline, selfIds, shouldUnpause, classifyNeedsLogin, decideRelogin,
  type NodeLookup, type PhoneRow, type SelfIds, type TsRow,
} from "./logic.js";
import { shortName, type Machine } from "./machines.js";
import * as store from "./store.js";
import { mintLoginKey, TsApiError, type ApiDevice, type ApiPolicy, type TailscaleApi, type TsCred } from "./tsapi.js";
import { redactSecrets, type IpnStatus, type KeyLoginResult, type PeerStatus } from "./types.js";

/** Who did it: an admin (and the address they came from), or the monitor (userId null). */
export interface Actor { userId: string | null; ip: string | null }

export interface TailscaleService {
  /** The status the page shows; re-read when older than 3 s, or when [fresh]. pageView: the page has the login link open. */
  status(fresh?: boolean, opts?: { pageView?: boolean }): Promise<TsStatus>;
  /** "https://" + this server's HTTPS name (CertDomains[0]) from the last status read, or null. */
  httpsOrigin(): string | null;
  devices(reqIp: string, refresh: boolean): Promise<TsDevicesResponse>;
  /** The access policy's view of the tailnet (services/policy.ts): what the credential may do with the policy file. */
  policyAccess(): Promise<{ canRead: boolean; canWrite: boolean; canReadDevices: boolean }>;
  /** The tailnet policy file (HuJSON) and its ETag. */
  readPolicy(): Promise<ApiPolicy>;
  /** Null when the policy file [text] is valid, else the API's reasons. */
  validatePolicy(text: string): Promise<string | null>;
  /** Saves the policy file if it still has [etag]. */
  writePolicy(text: string, etag: string): Promise<{ etag: string }>;
  /** The tailnet's machines with their addresses, tags and owner (cached 30 s). */
  policyMachines(): Promise<{ name: string; ips: string[]; tags: string[]; owner: string | null }[]>;
  /** Every machine with its routes (read now), for SegAP's machines (services/machines.ts); canAct: renames and removals are possible. */
  segapMachineList(): Promise<{ machines: Machine[]; canAct: boolean; canWritePolicy: boolean }>;
  /** Approves [routes] of a machine (its approved routes become exactly these). */
  approveRoutes(a: Actor, nodeId: string, routes: string[]): Promise<void>;
  login(a: Actor, b: TsLoginBody): Promise<TsLoginResult>;
  logout(a: Actor, b: TsLogoutBody): Promise<TsStatus>;
  resume(a: Actor): Promise<TsStatus>;
  approveSelf(a: Actor): Promise<TsStatus>;
  tagSelf(a: Actor, b: TsTagSelfBody): Promise<TsStatus>;
  approve(a: Actor, nodeId: string): Promise<void>;
  rename(a: Actor, nodeId: string, b: TsRenameBody): Promise<void>;
  setKeyExpiry(a: Actor, nodeId: string, b: TsKeyExpiryBody): Promise<void>;
  remove(a: Actor, nodeId: string): Promise<void>;
  credentials(): Promise<TsCredentials>;
  saveApiCredential(a: Actor, b: TsApiCredentialBody): Promise<TsCredentialSaveResult>;
  clearApiCredential(a: Actor): Promise<TsCredentials>;
  testMint(a: Actor): Promise<{ checks: TsCheck[] }>;
  saveAuthKey(a: Actor, b: TsAuthKeyBody): Promise<TsCredentialSaveResult>;
  clearAuthKey(a: Actor): Promise<TsCredentials>;
  patchSettings(a: Actor, b: TsSettingsPatch): Promise<TsCredentials>;
  /** Login keys for SegAP network nodes: whether the server can create them, and their tag. */
  nodeKeys(): Promise<TsNodeKeys>;
  /**
   * Creates a single-use, pre-approved login key (1 h; 24 h when the API refuses 1 h) with [tags] (default: the node
   * tag, TsNodeKeys). Never stored or logged; the caller deletes it once used (deleteKey). 409 tailscale_no_credentials
   * when it cannot, 502 tailscale_api when the API refuses.
   */
  mintNodeKey(description: string, tags?: string[]): Promise<TsOneOffKey>;
  /**
   * Revokes a key this server created: true when it is gone (also when Tailscale did not know it any more), false
   * when it could not be revoked now (no API access, or the API failed: logged, never thrown).
   */
  deleteKey(keyId: string): Promise<boolean>;
  /**
   * Removes a device's Tailscale machines (DELETE /devices/:id with removeTailnet), as its telemetry named them: by
   * node ID, else by tailnet address. Never this server's own machine (nor any while it cannot tell which is its own)
   * or one shared in from another tailnet. Needs API access that can change machines (else `skipped` says so).
   */
  removeMachines(refs: { group: string; nodeId?: string | null; ip?: string | null; hostname?: string | null }[]): Promise<DeviceTailnetRemoval>;
  /** POST /tailscale/keys/one-off: a key shown once to an admin (audited without the key). */
  oneOffKey(a: Actor, b: TsOneOffKeyBody): Promise<TsOneOffKey>;
  /** A phone's agent connected from [ip]: remember its tailnet address and machine (agents/routes.ts, after welcome). */
  notePhone(deviceId: string, ip: string): Promise<void>;
  /** Public enrollment (Tailscale Funnel): the setting and what Tailscale has (the request counts are the route's). */
  funnelStatus(fresh?: boolean): Promise<Omit<TsFunnelStatus, "stats">>;
  /** PUT /tailscale/funnel: sets the mode (audited when it changes), and applies it now. */
  setFunnel(a: Actor, b: TsFunnelBody): Promise<Omit<TsFunnelStatus, "stats">>;
  /** Whether it should be published now (mode "on", or "auto" with an open router code): the public listener answers only then. */
  funnelEnabled(): Promise<boolean>;
  /** The public enrollment URL while it should be and is published (enrollment links get it as p=), else null. */
  publicEnrollUrl(): Promise<string | null>;
  /**
   * A router code was created, used or deleted: a monitor round now (after any running one), so mode "auto" opens or
   * closes the Funnel at once. Resolves when that round is over; never rejects.
   */
  kickFunnel(): Promise<void>;
  /**
   * After a router code was created: opens public enrollment in mode "auto" (waits for it, at most 8 s), and says how
   * it stands, with the public URL once published.
   */
  routerCodeCreated(): Promise<{ mode: TsFunnelMode; state: TsFunnelState; error: string | null; publicUrl: string | null }>;
  /**
   * This server on the tailnet: its HTTPS name and Tailscale IPs, from a status at most 60 s old (read now through
   * tshelper when older). null while it is not logged in, or when they cannot be read.
   */
  serverTailnet(): Promise<{ name: string; ips: string[] } | null>;
  /** One monitor round; tests call it directly. */
  tick(): Promise<void>;
  /** A round every 10 s (an unref'd timer), the first one now. */
  start(): void;
  stop(): void;
}

export interface TailscaleDeps {
  db: Db;
  ring: KeyRing;
  log: Ctx["log"];
  /** MGMT_PUBLIC_URL (compared with this server's HTTPS name). */
  publicUrl: string;
  /** tshelper; null when MGMT_TS_HELPER is empty (the API-only features still work). */
  helper: TsHelper | null;
  api: TailscaleApi;
  now?: () => number;
  /** os.networkInterfaces: the server shares tailscale's network namespace, so it sees tailscale0's addresses. */
  ifaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  /**
   * Nothing but this server logs its tailscaled in (the package: a plain tailscaled with no containerboot, so no login
   * link waits by itself): an automatic login then doesn't wait for one. Default false.
   */
  plainTailscaled?: boolean;
  /** How long a manual change waits for a monitor round to finish before answering busy (default 2 s). */
  lockWaitMs?: number;
}

export function createTailscaleService(deps: TailscaleDeps): TailscaleService {
  return new Service(deps);
}

/* ---------------------------------------------------------------- timings */

const SEC = 1000;
const MIN = 60 * SEC;
const TICK_MS = 10 * SEC;
/** GET /status re-reads tailscaled's status when the last read is older. */
const STATUS_MAX_AGE_MS = 3 * SEC;
/** status(true) (with the peers) for the devices view. */
const PEERS_MAX_AGE_MS = 15 * SEC;
/** The API's device list; ?refresh=1 skips it when it is older than 5 s. */
const DEVICES_MAX_AGE_MS = 30 * SEC;
const DEVICES_REFRESH_MIN_MS = 5 * SEC;
/** The API's record of this server (its key-expiry setting), read while Running. */
const API_SELF_MAX_AGE_MS = 5 * MIN;
/** Automatic re-login waits while someone has the login link open. */
const LINK_HOLD_MS = 15 * MIN;
/** A logout or a refused key restarts the Tailscale container: not a crash loop. */
const EXPECT_RESTART_MS = 90 * SEC;
const RESTART_WINDOW_MS = 10 * MIN;
/** What this server changed on its own machine (name, tags, key expiry) shows until tailscaled reports it, at most this long. */
const OVERRIDE_MS = 5 * MIN;
/** A key login needs containerboot's own login to be waiting first (a login link, or this long in NeedsLogin). */
const KEY_LOGIN_GRACE_MS = 15 * SEC;
const LINK_WAIT_MS = 10 * SEC;
const LINK_POLL_MS = 300;

const sleep = (t: number) => new Promise((r) => setTimeout(r, t));

/* ---------------------------------------------------------------- errors */

const BUSY = "Tailscale is busy (an automatic login is running); try again in a minute";
const stateError = (message: string) => new HttpError(409, "tailscale_state", message);
const selfError = (message: string) => new HttpError(409, "tailscale_self", message);
const UNREADABLE_CRED = "The stored Tailscale API credential cannot be decrypted (MGMT_SECRET_KEY changed?): store it again";
const noCredentials = (message: string) => new HttpError(409, "tailscale_no_credentials", message);
const NO_HELPER = "Tailscale control is not set up on this server (no tshelper: see README, Tailscale settings)";
const NEEDS_API = "Needs Tailscale API access (Admin → Tailscale → Tailscale API access)";
const SHARED_IN = "not possible for a machine shared in from another tailnet";

/** A TsApiError as the page words it (the message is already redacted). */
export function apiMessage(e: TsApiError): string {
  if (e.stage === "exchange" && (e.status === 400 || e.status === 401 || e.status === 403)) {
    return "The OAuth client was refused (deleted, or its secret changed)";
  }
  if (e.status === 401) return "The Tailscale API refused the credential (expired or revoked)";
  if (e.status === 403) return `The Tailscale API refused: ${e.message} (the credential lacks the permission)`;
  if (e.status === 429) return "The Tailscale API is limiting requests: try again in a minute";
  if (e.status === 0) return e.message;
  if (e.status >= 500) return `The Tailscale API failed (HTTP ${e.status}): ${e.message}`;
  return `The Tailscale API refused: ${e.message}`;
}

function unavailableError(e: TsUnavailable): HttpError {
  const t = installTexts(e.install);
  if (e.reason === "tailscaled") {
    const what = t.tailscaled.charAt(0).toUpperCase() + t.tailscaled.slice(1);
    return new HttpError(503, "tailscale_unavailable", `${what} is not answering (${e.detail}): it is starting or restarting; try again in a few seconds`);
  }
  const extra = e.detail === "EACCES" && e.install === "docker" ? "; the image's /run/segap-tshelper must be root:node 0750: rebuild the image" : "";
  return new HttpError(503, "tailscale_unavailable", `The Tailscale helper (tshelper) is not answering (${e.detail}): run ${t.restart}${extra}`);
}

/** Any error of this module as the API error the route sends. */
export function toHttpError(err: unknown): unknown {
  if (err instanceof HttpError) return err;
  if (err instanceof TsUnavailable) return unavailableError(err);
  if (err instanceof TsStateError) {
    return stateError(err.state === "busy" ? "Tailscale is busy with another change; try again in a few seconds" : err.message);
  }
  if (err instanceof TsApiError) {
    return new HttpError(502, "tailscale_api", apiMessage(err), { status: err.status || null, requestId: err.requestId });
  }
  if (err instanceof TsHelperError) {
    return err.status >= 500 ? new HttpError(503, "tailscale_unavailable", err.message) : stateError(err.message);
  }
  return err;
}

/** A short text for an error in an audit row, a result or a log line (no secret, no login link). */
function errorText(err: unknown): string {
  if (err instanceof TsApiError) return apiMessage(err);
  if (err instanceof HttpError || err instanceof Error) return redactSecrets(err.message);
  return redactSecrets(String(err));
}

const METHOD_LABEL: Record<"oauth" | "authkey" | "key", string> = { oauth: "OAuth client", authkey: "stored auth key", key: "one-off auth key" };

/* ---------------------------------------------------------------- the lock */

/** One async mutex: lock() waits; lockWithin() waits at most [ms] and gives null instead. */
class Mutex {
  private held = false;
  private queue: (() => void)[] = [];

  async lock(): Promise<() => void> {
    if (!this.held) {
      this.held = true;
      return this.releaser();
    }
    await new Promise<void>((r) => this.queue.push(r));
    return this.releaser();
  }

  lockWithin(waitMs: number): Promise<(() => void) | null> {
    if (!this.held) {
      this.held = true;
      return Promise.resolve(this.releaser());
    }
    if (waitMs <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = () => {
        clearTimeout(timer);
        resolve(this.releaser());
      };
      const timer = setTimeout(() => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        resolve(null);
      }, waitMs);
      this.queue.push(waiter);
    });
  }

  /** Releasing hands the lock to the next waiter, if any. */
  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.queue.shift();
      if (next) next();
      else this.held = false;
    };
  }
}

/* ---------------------------------------------------------------- the service */

interface Override { nodeId: string; name?: string; tags?: string[]; keyExpiryDisabled?: boolean; until: number }

class Service implements TailscaleService {
  private readonly db: Db;
  private readonly ring: KeyRing;
  private readonly log: Ctx["log"];
  private readonly publicUrl: string;
  private readonly helper: TsHelper | null;
  private readonly api: TailscaleApi;
  private readonly now: () => number;
  private readonly plainTailscaled: boolean;
  private readonly ifaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  private readonly lockWaitMs: number;
  private readonly loginLock = new Mutex();
  private timer: NodeJS.Timeout | null = null;
  private round: Promise<void> | null = null;

  // the last status read
  private raw: IpnStatus | null = null;
  private rawAt: number | null = null;
  private unavailable: { reason: "helper" | "tailscaled"; detail: string } | null = null;
  /** The last status that answered (for httpsOrigin and this server's identity). */
  private lastGood: { raw: IpnStatus; at: number } | null = null;
  /** Counts status reads, so a monitor round can tell whether a later read saw something else. */
  private reads = 0;
  // the monitor's memory
  private lastReachableState: string | null = null;
  /** The start time of the latest round that saw a reachable state other than Running. */
  private nonRunningSeenAt: number | null = null;
  private needsLoginSince: number | null = null;
  private linkHoldUntil: number | null = null;
  private expectRestartUntil = 0;
  /** tailscaled's socket was gone or refused (the container stopped or restarted): its return counts as a restart. */
  private tailscaledDown = false;
  private restarts: number[] = [];
  // this NeedsLogin episode
  private lookup: NodeLookup = { kind: "none" };
  private lookupTried = false;
  private lookupFailures = 0;
  private lookupNextAt: number | null = null;
  private episodePaused = false;
  /** Counts ended episodes: a lookup answer that arrives after its episode ended is dropped. */
  private episode = 0;
  // self-approval: key logins this process sent a key for, whether one is in flight, and how many are seen to be
  // over (a status read that did not begin during a key login showed NeedsLogin after them; -1: none seen)
  private keyLogins = 0;
  private keyLoginActive = false;
  private keyLoginsOver = -1;
  // caches
  private apiSelf: { nodeId: string; dev: ApiDevice | null; at: number } | null = null;
  private override: Override | null = null;
  private peers: { raw: IpnStatus; at: number } | null = null;
  private apiDevices: { list: ApiDevice[]; at: number } | null = null;
  private apiDevicesPending: Promise<{ list: ApiDevice[]; at: number }> | null = null;
  private apiOkWrittenAt = 0;
  private apiErrorNoted = true;
  // public enrollment: what tshelper last said tailscaled has, and the last failed attempt to change it
  private funnelSeen: { view: FunnelView | null; error: string | null; at: number } | null = null;
  private funnelActionError: string | null = null;
  private funnelLogged: string | null = null;

  constructor(d: TailscaleDeps) {
    this.db = d.db;
    this.ring = d.ring;
    this.log = d.log;
    this.publicUrl = d.publicUrl;
    this.helper = d.helper;
    this.api = d.api;
    this.now = d.now ?? Date.now;
    this.ifaces = d.ifaces ?? os.networkInterfaces;
    this.plainTailscaled = d.plainTailscaled ?? false;
    this.lockWaitMs = d.lockWaitMs ?? 2000;
  }

  /* ---------------------------------------------------------------- status */

  async status(fresh = false, opts: { pageView?: boolean } = {}): Promise<TsStatus> {
    const t = this.now();
    if (fresh || this.rawAt == null || t - this.rawAt > STATUS_MAX_AGE_MS) await this.observe(t);
    // the page shows the login link: automatic re-login waits (polling stops when the tab is in the background)
    if (opts.pageView && this.raw?.BackendState === "NeedsLogin") this.linkHoldUntil = t + LINK_HOLD_MS;
    return this.statusOf(await this.loadRow(), t);
  }

  httpsOrigin(): string | null {
    const d = this.lastGood?.raw.CertDomains?.[0];
    return d ? `https://${d}` : null;
  }

  /**
   * Reads tailscaled's status through the helper and updates what follows from it: the snapshot, the restart
   * count and the NeedsLogin episode. Never throws: a helper or tailscaled not answering is the unavailable state.
   */
  private async observe(t: number): Promise<IpnStatus | null> {
    this.reads += 1;
    if (!this.helper) {
      this.raw = null;
      this.rawAt = t;
      this.unavailable = null;
      return null;
    }
    const keyLogins = this.keyLogins;
    const keyLoginActive = this.keyLoginActive;
    try {
      const raw = await this.helper.status(false);
      this.raw = raw;
      this.rawAt = t;
      this.unavailable = null;
      this.lastGood = { raw, at: t };
      if (this.tailscaledDown) {
        this.tailscaledDown = false;
        // a restart this server caused (logout, refused key) is not a crash loop
        if (t >= this.expectRestartUntil) this.restarts.push(t);
      }
      if (raw.BackendState === "NeedsLogin") {
        this.needsLoginSince ??= t;
        // logged out again after the key logins made before this read: they are over (the next round clears
        // login_started_* under the lock). A read that began during a key login may show the state before the key
        // was used: it proves nothing. One that a key login began during proves only the earlier ones over.
        if (!keyLoginActive) this.keyLoginsOver = keyLogins;
      } else {
        this.endEpisode();
      }
      this.settleOverride(raw, t);
      return raw;
    } catch (err) {
      const u = err instanceof TsUnavailable
        ? { reason: err.reason, detail: err.detail }
        : { reason: "helper" as const, detail: errorText(err) };
      this.raw = null;
      this.rawAt = t;
      this.unavailable = u;
      // a tailscaled that is there but did not answer in time (detail "timeout") has not restarted
      if (u.reason === "tailscaled" && u.detail !== "timeout") this.tailscaledDown = true;
      this.endEpisode();
      return null;
    }
  }

  /** The end of a NeedsLogin episode (any other state, or not answering). */
  private endEpisode(): void {
    if (this.needsLoginSince != null || this.lookupTried) this.episode += 1;
    this.needsLoginSince = null;
    this.lookup = { kind: "none" };
    this.lookupTried = false;
    this.lookupFailures = 0;
    this.lookupNextAt = null;
    this.episodePaused = false;
  }

  private restartLoop(t: number): boolean {
    this.restarts = this.restarts.filter((x) => t - x <= RESTART_WINDOW_MS);
    return this.restarts.length >= 3;
  }

  /** [raw] with what this server just changed on its own machine and tailscaled does not report yet. */
  private view(raw: IpnStatus, t: number): IpnStatus {
    const o = this.override;
    if (!o || t >= o.until || !raw.Self || raw.Self.ID !== o.nodeId) return raw;
    const self: PeerStatus = { ...raw.Self };
    if (o.name !== undefined && self.DNSName) {
      const rest = self.DNSName.slice(self.DNSName.indexOf(".") >= 0 ? self.DNSName.indexOf(".") : self.DNSName.length);
      self.DNSName = o.name + rest;
    }
    if (o.tags !== undefined) self.Tags = [...o.tags];
    return { ...raw, Self: self };
  }

  /** Drops the parts of the override tailscaled now reports (or all of it once it is too old). */
  private settleOverride(raw: IpnStatus, t: number): void {
    const o = this.override;
    if (!o) return;
    if (t >= o.until) {
      this.override = null;
      return;
    }
    const s = raw.Self;
    if (!s || s.ID !== o.nodeId) return;
    if (o.name !== undefined && machineLabel(s.DNSName) === o.name) delete o.name;
    if (o.tags !== undefined && hasTags(s.Tags ?? [], o.tags) && hasTags(o.tags, s.Tags ?? [])) delete o.tags;
    if (o.keyExpiryDisabled !== undefined && (s.KeyExpiry == null) === o.keyExpiryDisabled) delete o.keyExpiryDisabled;
    if (o.name === undefined && o.tags === undefined && o.keyExpiryDisabled === undefined) this.override = null;
  }

  private setOverride(nodeId: string, set: Omit<Override, "nodeId" | "until">, t: number): void {
    const base = this.override && this.override.nodeId === nodeId && t < this.override.until ? this.override : { nodeId, until: 0 };
    this.override = { ...base, ...set, nodeId, until: t + OVERRIDE_MS };
    // the API's cached record of this server must not bring the old key-expiry setting back once the override ends
    const cached = this.apiSelf;
    if (set.keyExpiryDisabled !== undefined && cached?.nodeId === nodeId && cached.dev) {
      this.apiSelf = { ...cached, dev: { ...cached.dev, keyExpiryDisabled: set.keyExpiryDisabled } };
    }
  }

  /** The status from [raw] (default: the last read) and the row. */
  private statusOf(row: TsRow, t: number, raw: IpnStatus | null = this.raw): TsStatus {
    const v = raw ? this.view(raw, t) : null;
    const api = apiAbility(row, t);
    let apiSelf: Pick<ApiDevice, "keyExpiryDisabled"> | null = null;
    const selfId = v?.Self?.ID;
    if (api.configured && selfId) {
      const o = this.override;
      if (o && o.nodeId === selfId && t < o.until && o.keyExpiryDisabled !== undefined) apiSelf = { keyExpiryDisabled: o.keyExpiryDisabled };
      else if (this.apiSelf?.nodeId === selfId && this.apiSelf.dev) apiSelf = this.apiSelf.dev;
    }
    return mapStatus({
      raw: v, configured: !!this.helper, unavailable: raw ? null : this.unavailable, publicUrl: this.publicUrl, row, now: t,
      checkedAt: this.rawAt ?? t, restartLoop: this.restartLoop(t), needsLoginSince: this.needsLoginSince,
      holdUntil: this.linkHoldUntil, lookup: this.lookup, apiSelf, plainTailscaled: this.plainTailscaled,
    });
  }

  /** A status read now for a change: the raw status, or the API error for not configured / not answering. */
  private async liveStatus(t: number): Promise<IpnStatus> {
    if (!this.helper) throw new HttpError(503, "tailscale_unavailable", NO_HELPER);
    const raw = await this.observe(t);
    if (!raw) {
      const u = this.unavailable ?? { reason: "helper" as const, detail: "no status" };
      throw unavailableError(new TsUnavailable(u.reason, u.detail, this.helper?.install));
    }
    return raw;
  }

  /* ---------------------------------------------------------------- the monitor */

  start(): void {
    if (this.timer) return;
    background(this.log, "Tailscale monitor round failed", this.tick());
    this.timer = setInterval(() => background(this.log, "Tailscale monitor round failed", this.tick()), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick(): Promise<void> {
    if (this.round) return this.round;
    this.round = this.runRound().finally(() => {
      this.round = null;
    });
    return this.round;
  }

  private async runRound(): Promise<void> {
    const t0 = this.now();
    // mode "auto": which router code keeps public enrollment open (also while Tailscale is not answering)
    const releaseAuto = await this.loginLock.lock();
    try {
      await this.trackAutoFunnel(await store.loadRow(this.db), t0);
    } catch (err) {
      this.log.warn({ message: errorText(err) }, "Tailscale Funnel: could not check the open router codes");
    } finally {
      releaseAuto();
    }
    const raw0 = await this.observe(t0);
    // not set up, or not answering: nothing automatic
    if (!raw0) return;
    const read = this.reads;
    const raw = this.view(raw0, t0);
    const state = raw.BackendState;

    // reads from the Tailscale API first, without the lock: a slow API must not hold manual changes up
    const before = await this.loadRow();
    if (apiAbility(before, t0).canRead) {
      if (state === "Running" && raw.Self?.ID) await this.refreshApiSelf(before, raw.Self.ID, t0);
      if (state === "NeedsLogin" && raw.HaveNodeKey && before.own_node_id) await this.ensureLookup(before, before.own_node_id, t0);
    }

    const release = await this.loginLock.lock();
    try {
      // a manual change (or a status read) after this round's read saw another state: the next round decides
      if (this.reads !== read && (this.raw?.BackendState ?? "unavailable") !== state) return;
      let row = await this.loadRow();
      // the latest key login is over (NeedsLogin was seen after it): a NeedsMachineAuth from now on is not its result
      // (a link login, say), so it no longer allows self-approval
      if (this.keyLoginsOver === this.keyLogins && (row.login_started_at || row.login_started_method)) {
        await store.applyRow(this.db, { login_started_at: null, login_started_method: null }, new Date(t0));
        row = await this.loadRow();
      }
      // a pause ends once the server is Running again after a non-Running state seen in a later round than the pause
      if (shouldUnpause(row, state, this.nonRunningSeenAt)) {
        const reason = row.relogin_paused_reason;
        await store.applyRow(this.db, { relogin_paused: false, relogin_paused_at: null, relogin_paused_reason: null }, new Date(t0));
        await audit(this.db, {
          userId: null, action: "tailscale.relogin.resumed", targetType: "tailscale", targetId: "self",
          summary: "automatic re-login resumed: this server is logged in again", details: { reason },
        });
        row = await this.loadRow();
      }
      if (state === "Running") await this.onRunning(row, raw, t0);
      else if (state === "NeedsMachineAuth") await this.onMachineAuth(row, raw, t0);
      else if (state === "NeedsLogin") await this.onNeedsLogin(row, raw, t0);
      if (state === "Running") await this.funnelRound(row, raw0, t0);
    } finally {
      this.lastReachableState = state;
      if (state !== "Running") this.nonRunningSeenAt = t0;
      release();
    }
  }

  /** The API's record of this server (its key-expiry setting overrides tailscaled's), every 5 min while Running. */
  private async refreshApiSelf(row: TsRow, selfId: string, t: number): Promise<void> {
    if (this.apiSelf && this.apiSelf.nodeId === selfId && t - this.apiSelf.at < API_SELF_MAX_AGE_MS) return;
    const cred = this.credOf(row);
    if (!cred) return;
    try {
      const dev = await this.apiDo("read this server's machine", () => this.api.getDevice(cred, selfId));
      this.apiSelf = { nodeId: selfId, dev, at: t };
    } catch (err) {
      if (!(err instanceof TsApiError)) throw err;
      this.apiSelf = { nodeId: selfId, dev: this.apiSelf?.nodeId === selfId ? this.apiSelf.dev : null, at: t };
    }
  }

  /** What the API says about this server's stored machine: once per NeedsLogin episode, again after errors with backoff. */
  private async ensureLookup(row: TsRow, nodeId: string, t: number): Promise<void> {
    if (this.lookupTried && !(this.lookup.kind === "error" && this.lookupNextAt != null && t >= this.lookupNextAt)) return;
    const cred = this.credOf(row);
    if (!cred) return;
    this.lookupTried = true;
    const episode = this.episode;
    try {
      const dev = await this.apiDo("look up this server's machine", () => this.api.getDevice(cred, nodeId));
      if (episode === this.episode) this.lookup = lookupFromDevice(dev);
    } catch (err) {
      if (!(err instanceof TsApiError)) throw err;
      if (episode !== this.episode) return;
      this.lookupFailures += 1;
      this.lookup = { kind: "error" };
      this.lookupNextAt = t + backoffMs(this.lookupFailures);
    }
  }

  private async onRunning(row: TsRow, raw: IpnStatus, t0: number): Promise<void> {
    const st = this.statusOf(row, t0, raw);
    const self = st.self;
    if (!self) return;
    const ability = apiAbility(row, t0);
    const set: Partial<TsRow> = ownNodeStep(row, self, row.reclaim_name && ability.canAct, t0);
    if (row.relogin_failures || row.login_started_at || row.login_started_method || row.approve_attempts || row.approve_last_at) {
      Object.assign(set, { relogin_failures: 0, login_started_at: null, login_started_method: null, approve_attempts: 0, approve_last_at: null });
    }
    if (Object.keys(set).length) await store.applyRow(this.db, set, new Date(t0));
    const cur: TsRow = { ...row, ...set };
    const next = ms(cur.reclaim_next_at);
    if (cur.prev_node_id && (next == null || t0 >= next)) await this.runReclaim(cur, raw, t0);
  }

  /**
   * After a re-login as a new machine: remove the previous one (only once it is offline) and take its name back.
   * Never removes this server's own machine. Backs off after API failures and gives up after 10, or after 24 h of
   * the previous machine staying online; giving up keeps the name the server has now.
   */
  private async runReclaim(row: TsRow, raw: IpnStatus, t0: number): Promise<void> {
    const selfId = raw.Self!.ID;
    const prev = row.prev_node_id!;
    const currentName = machineLabel(raw.Self!.DNSName);
    const ability = apiAbility(row, t0);
    const cred = ability.canAct ? this.credOf(row) : null;
    const finish = async (set: Partial<TsRow>, result: string) => {
      await store.applyRow(this.db, set, new Date(t0));
      if (set.prev_node_id !== null) return;
      const ok = result === "ok";
      await audit(this.db, {
        userId: null, action: "tailscale.self.reclaim", targetType: "tailscale", targetId: "self",
        summary: ok ? `removed the previous machine ${row.prev_name ?? prev} and took its name back`
          : `gave up taking the machine name ${row.prev_name ?? ""} back: ${result}`,
        details: { oldNodeId: prev, newNodeId: selfId, name: ok ? row.own_name : set.own_name ?? currentName, result },
      });
      if (!ok) this.log.warn({ oldNodeId: prev, result }, "Tailscale: gave up taking the machine name back");
    };
    if (prev === selfId) return finish(reclaimDone(), "ok");
    if (!row.reclaim_name || !cred) {
      const reason = !row.reclaim_name ? "keeping the machine name is off" : "no Tailscale API access that can change machines";
      const set = reclaimGiveUp(currentName, reason);
      return finish(set, set.reclaim_result!);
    }
    try {
      const old = await this.apiDo("read the previous machine", () => this.api.getDevice(cred, prev));
      if (old && old.connectedToControl === true) {
        const set = reclaimStillOnline(row, t0, currentName);
        return finish(set, set.reclaim_result!);
      }
      if (old && old.nodeId !== selfId) await this.apiDo("remove the previous machine", () => this.api.deleteDevice(cred, prev));
      const name = row.own_name;
      if (name && currentName !== name) {
        await this.apiDo("rename this server", () => this.api.rename(cred, selfId, name));
        this.setOverride(selfId, { name }, t0);
      }
      this.invalidateDevices();
      return finish(reclaimDone(), "ok");
    } catch (err) {
      if (!(err instanceof TsApiError)) throw err;
      const set = reclaimFailed(row, t0, apiMessage(err), currentName);
      return finish(set, set.reclaim_result!);
    }
  }

  private async onMachineAuth(row: TsRow, raw: IpnStatus, t0: number): Promise<void> {
    if (looksDeauthorized(this.lastReachableState, row, t0)) {
      if (!row.relogin_paused) await this.pause(PAUSE_DEAUTHORIZED, t0);
      return;
    }
    if (mayAutoApprove(row, apiAbility(row, t0).canAct, t0)) await this.autoApprove(raw, t0);
  }

  private async onNeedsLogin(row: TsRow, raw: IpnStatus, t0: number): Promise<void> {
    const cls = classifyNeedsLogin({ haveNodeKey: raw.HaveNodeKey === true, row, lookup: this.lookup, now: t0 });
    if (cls.pauseReason) {
      // once per episode: after an admin resumes it, the same cause does not pause it again
      if (!row.relogin_paused && !this.episodePaused) {
        this.episodePaused = true;
        await this.pause(cls.pauseReason, t0);
      }
      return;
    }
    const d = decideRelogin({
      state: "NeedsLogin", authUrl: !!raw.AuthURL || this.plainTailscaled, needsLoginSince: this.needsLoginSince, now: t0, row, cause: cls,
      holdUntil: this.linkHoldUntil,
    });
    if (d.method === "none") return;
    await this.runLogin(d.method, null, { automatic: true, actor: null, cause: cls.cause });
  }

  private async pause(reason: string, t0: number): Promise<void> {
    await store.applyRow(this.db, { relogin_paused: true, relogin_paused_at: new Date(t0), relogin_paused_reason: reason }, new Date(t0));
    await audit(this.db, {
      userId: null, action: "tailscale.relogin.paused", targetType: "tailscale", targetId: "self",
      summary: `automatic re-login paused: ${reason}`, details: { reason },
    });
    this.log.warn({ reason }, "Tailscale: automatic re-login paused");
  }

  /* ---------------------------------------------------------------- public enrollment (Tailscale Funnel) */

  /**
   * Puts the Funnel as the setting says (the caller holds loginLock; while Running): reads what tailscaled has, and
   * turns it on or off when that differs. Nothing is published while the tailnet does not allow Funnel (the status
   * says why). Never throws: a failure is kept for the status and logged once per distinct error.
   */
  private async funnelRound(row: TsRow, raw: IpnStatus, t: number): Promise<void> {
    if (!this.helper || raw.BackendState !== "Running") return;
    let view: FunnelView;
    try {
      view = await this.helper.funnel();
    } catch (err) {
      this.funnelSeen = { view: null, error: errorText(err), at: t };
      return;
    }
    this.funnelSeen = { view, error: null, at: t };
    const want = (await this.funnelWant(row, t)).want;
    const blocked = want && funnelAccessProblem(funnelAccess(raw.Self), raw.Self?.Tags?.[0] ?? TS_DEFAULT_TAG) !== null;
    // on: publish it, unless the tailnet does not allow it; then (as when off) nothing else may stay funneled either,
    // e.g. 443 set by hand where the policy allows 443 but not 8443
    const ours = view.name ? `${view.name}:${FUNNEL_PORT}` : null;
    const action: "on" | "off" | null = !want ? (view.state === "off" ? null : "off")
      : blocked ? (view.funneled.some((hp) => hp !== ours) ? "off" : null)
        : view.state === "on" ? null : "on";
    if (!action) {
      if (!blocked) this.funnelActionError = null;
      return;
    }
    try {
      const r = action === "on" ? await this.helper.funnelOn() : await this.helper.funnelOff();
      this.funnelActionError = null;
      this.funnelLogged = null;
      const after = await this.helper.funnel().catch(() => null);
      this.funnelSeen = { view: after ?? { ...view, state: r.state }, error: null, at: this.now() };
      if (r.changed && action === "on") this.log.info({ url: r.url ?? null }, "Tailscale Funnel: public enrollment published");
      else if (r.changed) {
        this.log.warn({ removed: view.funneled }, want ? "Tailscale Funnel: removed a Funnel the tailnet policy does not allow ours beside"
          : "Tailscale Funnel: removed (public enrollment is off)");
      }
    } catch (err) {
      const message = errorText(err);
      this.funnelActionError = message;
      if (this.funnelLogged !== message) {
        this.funnelLogged = message;
        this.log.warn({ enabled: want, message }, want ? "Tailscale Funnel: could not publish public enrollment" : "Tailscale Funnel: could not remove it");
      }
    }
  }

  /** The open router code that expires last (not used, not expired at [t]); null when there is none. */
  private openRouterCode(t: number): Promise<{ id: string; name: string | null; expires_at: Date } | null> {
    return one(this.db,
      `SELECT id, name, expires_at FROM enrollments WHERE kind = 'router' AND used_at IS NULL AND expires_at > $1
        ORDER BY expires_at DESC, created_at DESC LIMIT 1`, [new Date(t)]);
  }

  /** Whether it should be published now: by the mode, and in "auto" by the open router codes. */
  private async funnelWant(row: Pick<TsRow, "funnel_mode">, t: number): Promise<{ want: boolean; code: { id: string; name: string | null; expires_at: Date } | null }> {
    if (row.funnel_mode !== "auto") return { want: row.funnel_mode === "on", code: null };
    const code = await this.openRouterCode(t);
    return { want: !!code, code };
  }

  /**
   * Mode "auto" (the caller holds loginLock): notes the open router code that keeps public enrollment open, and audits
   * its opening (the code that opened it) and its closing (why: that code used, expired or deleted). The row and the
   * audit log only; funnelRound publishes or removes it.
   */
  private async trackAutoFunnel(row: TsRow, t: number): Promise<void> {
    if (row.funnel_mode !== "auto") return;
    const code = await this.openRouterCode(t);
    const prev = row.funnel_auto_code;
    const label = (id: string, name: string | null) => (name ? `router code for ${name}` : `router code ${id.slice(0, 8)}`);
    if (code) {
      if (prev === code.id && ms(row.funnel_auto_until) === code.expires_at.getTime()) return;
      await store.applyRow(this.db, { funnel_auto_code: code.id, funnel_auto_name: code.name, funnel_auto_until: code.expires_at }, new Date(t));
      if (prev) return;
      const until = code.expires_at.toISOString();
      await audit(this.db, {
        userId: null, action: "tailscale.funnel.auto", targetType: "tailscale", targetId: "funnel",
        summary: `opened public enrollment (Tailscale Funnel) automatically: ${label(code.id, code.name)}, until ${until}`,
        details: { open: true, code: { id: code.id, kind: "router", name: code.name, expiresAt: until } },
      });
      this.log.info({ code: code.id, until }, "Tailscale Funnel: public enrollment opened automatically (an open router code)");
      return;
    }
    if (!prev) return;
    const e = await one<{ used_at: Date | null }>(this.db, "SELECT used_at FROM enrollments WHERE id = $1", [prev]);
    const reason = !e ? "deleted" : e.used_at ? "used" : "expired";
    await store.applyRow(this.db, { funnel_auto_code: null, funnel_auto_name: null, funnel_auto_until: null }, new Date(t));
    const expiresAt = row.funnel_auto_until ? row.funnel_auto_until.toISOString() : null;
    await audit(this.db, {
      userId: null, action: "tailscale.funnel.auto", targetType: "tailscale", targetId: "funnel",
      summary: `closed public enrollment (Tailscale Funnel) automatically: the last open ${label(prev, row.funnel_auto_name)} was ${reason}`,
      details: { open: false, reason, code: { id: prev, kind: "router", name: row.funnel_auto_name, expiresAt } },
    });
    this.log.info({ code: prev, reason }, "Tailscale Funnel: public enrollment closed automatically (no open router code)");
  }

  kickFunnel(): Promise<void> {
    const running = this.round;
    const next = running ? running.then(() => this.tick(), () => this.tick()) : this.tick();
    return next.catch((err: unknown) => this.log.warn({ message: errorText(err) }, "Tailscale Funnel: a monitor round failed"));
  }

  async routerCodeCreated(): Promise<{ mode: TsFunnelMode; state: TsFunnelState; error: string | null; publicUrl: string | null }> {
    const row = await store.loadRow(this.db);
    if (row.funnel_mode === "auto") {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.kickFunnel(), new Promise<void>((r) => (timer = setTimeout(r, 8_000)))]);
      clearTimeout(timer);
    }
    const st = await this.funnelStatus();
    return { mode: st.mode, state: st.state, error: st.error, publicUrl: st.state === "on" ? st.publicUrl : null };
  }

  async funnelStatus(fresh = false): Promise<Omit<TsFunnelStatus, "stats">> {
    const t = this.now();
    const row = await store.loadRow(this.db);
    const w = await this.funnelWant(row, t);
    if (this.helper && (fresh || this.rawAt == null || t - this.rawAt > STATUS_MAX_AGE_MS)) await this.observe(t);
    const raw = this.raw;
    if (this.helper && raw?.BackendState === "Running" && (fresh || !this.funnelSeen || t - this.funnelSeen.at > STATUS_MAX_AGE_MS)) {
      try {
        this.funnelSeen = { view: await this.helper.funnel(), error: null, at: t };
      } catch (err) {
        this.funnelSeen = { view: null, error: errorText(err), at: t };
      }
    }
    const u = this.unavailable;
    const auto = w.code ? { open: true, until: w.code.expires_at.toISOString(),
      code: { id: w.code.id, name: w.code.name, expiresAt: w.code.expires_at.toISOString() } } : { open: false, until: null, code: null };
    return funnelStatusOf({
      row, want: w.want, auto, changedBy: row.funnel_changed_by ? await this.username(row.funnel_changed_by) : null, configured: !!this.helper, raw,
      unavailable: u ? unavailableError(new TsUnavailable(u.reason, u.detail, this.helper?.install)).message : null,
      view: this.funnelSeen?.view ?? null, viewError: this.funnelSeen?.error ?? null, actionError: this.funnelActionError,
      checkedAt: this.funnelSeen?.at ?? this.rawAt,
    });
  }

  async setFunnel(a: Actor, b: TsFunnelBody): Promise<Omit<TsFunnelStatus, "stats">> {
    return this.guard(async () => {
      if (b.mode !== "off" && !this.helper) throw new HttpError(503, "tailscale_unavailable", NO_HELPER);
      const release = await this.lockForChange();
      try {
        const t = this.now();
        const before = await store.loadRow(this.db);
        const changed = before.funnel_mode !== b.mode;
        if (changed) {
          // leaving "auto" ends its open/closed record (this change is audited instead); entering it starts a new one
          await store.applyRow(this.db, { funnel_mode: b.mode, funnel_changed_at: new Date(t), funnel_changed_by: a.userId,
            funnel_auto_code: null, funnel_auto_name: null, funnel_auto_until: null }, new Date(t));
        }
        await this.trackAutoFunnel(await store.loadRow(this.db), t);
        const row = await store.loadRow(this.db);
        this.funnelActionError = null;
        this.funnelLogged = null;
        const raw = this.helper ? await this.observe(t) : null;
        if (raw) await this.funnelRound(row, raw, t);
        const st = await this.funnelStatus();
        if (changed) {
          const what = b.mode === "auto" ? "automatic (published while a router code is open)" : b.mode === "on" ? "on (always)" : "off";
          const detail = st.publicUrl ? `: ${st.publicUrl}` : st.error ? ` (${st.error})` : "";
          await audit(this.db, {
            userId: a.userId, action: "tailscale.funnel", targetType: "tailscale", targetId: "funnel",
            summary: `set public enrollment (Tailscale Funnel) to ${what}${detail}`,
            details: { mode: b.mode, from: before.funnel_mode, enabled: st.enabled, state: st.state, publicUrl: st.publicUrl, error: st.error }, ip: a.ip,
          });
          this.log.info({ by: await this.username(a.userId), mode: b.mode, state: st.state }, "Tailscale Funnel: public enrollment mode changed");
        }
        return st;
      } finally {
        release();
      }
    });
  }

  async funnelEnabled(): Promise<boolean> {
    return (await this.funnelWant(await store.loadRow(this.db), this.now())).want;
  }

  async publicEnrollUrl(): Promise<string | null> {
    if (!(await this.funnelEnabled())) return null;
    const f = await this.funnelStatus();
    return f.state === "on" ? f.publicUrl : null;
  }

  async serverTailnet(): Promise<{ name: string; ips: string[] } | null> {
    const of = (raw: IpnStatus | null | undefined) => {
      if (!raw || raw.BackendState !== "Running") return null;
      const name = raw.CertDomains?.[0] || (raw.Self?.DNSName ?? "").replace(/\.$/, "");
      const ips = [...(raw.Self?.TailscaleIPs ?? raw.TailscaleIPs ?? [])].filter((ip) => isTailnetAddress(ip));
      return name && ips.length ? { name, ips } : null;
    };
    const t = this.now();
    const recent = this.lastGood && t - this.lastGood.at <= 60 * SEC ? of(this.lastGood.raw) : null;
    if (recent || !this.helper) return recent;
    return of(await this.observe(t));
  }

  /* ---------------------------------------------------------------- logging in */

  /**
   * A key login (the caller holds loginLock): a freshly minted single-use key (OAuth client), the stored key, or a
   * one-off key. The minted key is always deleted afterwards. Right after a login that waits for approval, the
   * server approves itself when it may. Automatic attempts are recorded, audited and backed off whatever happens;
   * a manual one is audited when a key was tried, and its errors go back to the admin.
   */
  private async runLogin(method: "oauth" | "authkey" | "key", oneOffKey: string | null,
    o: { automatic: boolean; actor: Actor | null; cause: TsLogoutCause | null }): Promise<{ ok: boolean; message: string }> {
    const helper = this.helper!;
    let res: KeyLoginResult | null = null;
    let failure: unknown = null;
    let helperCalled = false;
    let minted: { cred: TsCred; id: string } | null = null;
    try {
      let key: string;
      if (method === "oauth") {
        const cred = this.credOf(await this.loadRow());
        if (!cred || cred.kind !== "oauth") throw noCredentials("No OAuth client is stored (or it cannot be decrypted)");
        const k = await this.apiDo("mint a login key", () => mintLoginKey(this.api, cred, cred.tags, "segap-mgmt relogin"));
        minted = { cred, id: k.id };
        key = k.key!;
      } else if (method === "authkey") {
        const k = await store.storedAuthKey(this.db, this.ring, this.log);
        if (!k) throw noCredentials("No auth key is stored (or it cannot be decrypted)");
        key = k;
      } else {
        key = oneOffKey!;
      }
      // self-approval is allowed for 60 min after a key login this server started: recorded only once a key goes out,
      // and until NeedsLogin is seen after it (observe, runRound)
      this.keyLogins += 1;
      this.keyLoginActive = true;
      try {
        await store.noteLoginStarted(this.db, method, new Date(this.now()));
        helperCalled = true;
        res = await helper.loginWithKey(key);
      } finally {
        this.keyLoginActive = false;
      }
    } catch (err) {
      failure = err;
    } finally {
      if (minted) {
        const m = minted;
        // a key that was refused is not revoked by itself, and a used one is no longer needed
        await this.api.deleteKey(m.cred, m.id).catch((err: unknown) =>
          this.log.warn({ op: "delete the minted login key", keyId: m.id, requestId: err instanceof TsApiError ? err.requestId : null,
            message: errorText(err) }, "Tailscale: could not delete the minted login key"));
      }
    }

    const ok = res?.ok === true;
    let message = res ? (res.ok ? (res.state === "Running" ? "logged in" : "logged in; waiting for approval") : res.message) : errorText(failure);
    // the Tailscale container restarts after a refused key (containerboot exits): not a crash loop
    if (!ok && helperCalled) {
      this.expectRestartUntil = this.now() + EXPECT_RESTART_MS;
      // a login that did not happen allows no self-approval (a link login afterwards must be approved by a person)
      await store.applyRow(this.db, { login_started_at: null, login_started_method: null }, new Date(this.now()));
    }
    if (method === "authkey" && res) await store.markAuthKey(this.db, res.ok, res.ok ? "ok" : res.message, new Date(this.now()));
    if (res?.ok && res.state === "NeedsMachineAuth") {
      const row = await this.loadRow();
      if (mayAutoApprove(row, apiAbility(row, this.now()).canAct, this.now())) {
        const raw = await this.helper!.status(false).catch(() => null);
        if (raw && (await this.autoApprove(raw, this.now()))) message = "logged in and approved";
      }
    }
    if (o.automatic || res) await store.noteRelogin(this.db, message, ok, new Date(this.now()), o.automatic);
    if (o.automatic) {
      const failures = (await this.loadRow()).relogin_failures;
      await audit(this.db, {
        userId: null, action: "tailscale.relogin.auto", targetType: "tailscale", targetId: "self",
        summary: `logged back in to Tailscale automatically (${METHOD_LABEL[method]}): ${ok ? message : `failed: ${message}`}`,
        details: { method, cause: o.cause, result: message, failures },
      });
      if (ok) this.log.info({ method, cause: o.cause }, "Tailscale: logged back in automatically");
      else this.log.warn({ method, cause: o.cause, result: message }, "Tailscale: automatic login failed");
    } else if (res) {
      await audit(this.db, {
        userId: o.actor?.userId ?? null, action: "tailscale.login", targetType: "tailscale", targetId: "self",
        summary: `logged the server in to Tailscale (${METHOD_LABEL[method]})${ok ? "" : `: failed: ${message}`}`,
        details: { method, result: message }, ip: o.actor?.ip ?? null,
      });
    } else {
      throw failure;
    }
    return { ok, message };
  }

  /** Approves this server's own machine now (no lock taken here). Returns whether it worked; automatic failures are audited. */
  private async autoApprove(raw: IpnStatus, t: number): Promise<boolean> {
    await store.noteApprove(this.db, new Date(t));
    try {
      await this.approveOwn(raw, null);
      return true;
    } catch (err) {
      await audit(this.db, {
        userId: null, action: "tailscale.self.approve", targetType: "tailscale", targetId: "self",
        summary: `could not approve this server's machine automatically: ${errorText(err)}`,
        details: { nodeId: raw.Self?.ID || null, automatic: true, requestId: err instanceof TsApiError ? err.requestId : null, result: errorText(err) },
      });
      return false;
    }
  }

  /** Approves this server's machine through the API (found by its node key when tailscaled does not give its ID yet). */
  private async approveOwn(raw: IpnStatus, actor: Actor | null): Promise<void> {
    const row = await this.loadRow();
    if (!apiAbility(row, this.now()).canAct) throw noCredentials(NEEDS_API);
    const cred = this.credOf(row);
    if (!cred) throw noCredentials(NEEDS_API);
    let id = raw.Self?.ID || "";
    if (!id && raw.Self?.PublicKey) {
      const key = raw.Self.PublicKey;
      const list = await this.apiDo("find this server's machine", () => this.api.listDevices(cred, { nodeKey: key }));
      id = list.find((d) => d.nodeKey === key)?.nodeId ?? "";
    }
    if (!id) throw stateError("This server's machine is not in the tailnet's list yet; try again in a few seconds");
    await this.apiDo("approve this server", () => this.api.authorize(cred, id, true));
    // approved: the key login's self-approval window is over (a de-authorization after this is an admin's decision)
    await store.applyRow(this.db, { login_started_at: null, login_started_method: null }, new Date(this.now()));
    this.invalidateDevices();
    await audit(this.db, {
      userId: actor?.userId ?? null, action: "tailscale.self.approve", targetType: "tailscale", targetId: "self",
      summary: actor ? "approved this server's machine" : "approved this server's machine automatically",
      details: { nodeId: id, automatic: !actor, requestId: null }, ip: actor?.ip ?? null,
    });
  }

  async login(a: Actor, b: TsLoginBody): Promise<TsLoginResult> {
    return this.guard(async () => {
      if (!this.helper) throw new HttpError(503, "tailscale_unavailable", NO_HELPER);
      const release = await this.lockForChange();
      try {
        const t = this.now();
        const raw = await this.liveStatus(t);
        if (raw.BackendState !== "NeedsLogin") {
          throw stateError(raw.BackendState === "Running" ? "This server is already logged in to Tailscale" : `Not possible while Tailscale is ${raw.BackendState}`);
        }
        if (b.method === "link") return await this.linkLogin(a, !!b.fresh, raw, t);
        if (!raw.AuthURL && (this.needsLoginSince == null || t - this.needsLoginSince < KEY_LOGIN_GRACE_MS)) {
          throw stateError("Tailscale is still starting; try again in a few seconds");
        }
        const row = await this.loadRow();
        const ability = apiAbility(row, t);
        if (b.method === "oauth" && !ability.canMint) {
          throw noCredentials(ability.kind === "oauth"
            ? "The OAuth client cannot create auth keys (it needs Keys: Auth Keys, write, and tags)"
            : "Needs an OAuth client (Admin → Tailscale → Tailscale API access)");
        }
        if (b.method === "stored-key" && !row.authkey_id) throw noCredentials("No auth key is stored");
        const out = await this.runLogin(b.method === "stored-key" ? "authkey" : b.method, b.method === "key" ? b.key : null,
          { automatic: false, actor: a, cause: null });
        const status = await this.status(true);
        return { status, loginUrl: status.loginUrl, message: out.ok ? out.message : `The login failed: ${out.message}` };
      } finally {
        release();
      }
    });
  }

  /** A login link: the pending one, or a new one ([fresh]). Automatic re-login then waits while it is open. */
  private async linkLogin(a: Actor, fresh: boolean, raw: IpnStatus, t: number): Promise<TsLoginResult> {
    const helper = this.helper!;
    const before = raw.AuthURL || null;
    // a login by link is approved by a person: an earlier key login (now over, as the state is NeedsLogin) no longer
    // allows self-approval. Written now, so it holds even if the server restarts before its next round.
    const row = await this.loadRow();
    if (row.login_started_at || row.login_started_method) {
      await store.applyRow(this.db, { login_started_at: null, login_started_method: null }, new Date(t));
    }
    if (!fresh && before) {
      this.linkHoldUntil = t + LINK_HOLD_MS;
      return { status: await this.status(), loginUrl: before, message: "Open the login link" };
    }
    await helper.loginLink(fresh);
    let url: string | null = null;
    const end = Date.now() + LINK_WAIT_MS;
    for (;;) {
      const r = await helper.status(false);
      if (r.AuthURL && (!fresh || r.AuthURL !== before)) {
        url = r.AuthURL;
        break;
      }
      if (r.BackendState !== "NeedsLogin" || Date.now() >= end) break;
      await sleep(LINK_POLL_MS);
    }
    this.linkHoldUntil = this.now() + LINK_HOLD_MS;
    if (fresh) {
      await audit(this.db, {
        userId: a.userId, action: "tailscale.login", targetType: "tailscale", targetId: "self",
        summary: url ? "asked Tailscale for a new login link" : "asked Tailscale for a new login link: none yet",
        details: { method: "link", result: url ? "new login link" : "no login link yet" }, ip: a.ip,
      });
    }
    const status = await this.status(true);
    return {
      status, loginUrl: url ?? status.loginUrl,
      message: url ? (fresh ? "A new login link is ready" : "Open the login link") : "No login link yet: try again in a few seconds",
    };
  }

  async logout(a: Actor, b: TsLogoutBody): Promise<TsStatus> {
    return this.guard(async () => {
      if (!this.helper) throw new HttpError(503, "tailscale_unavailable", NO_HELPER);
      const release = await this.lockForChange();
      try {
        const t = this.now();
        const raw = await this.liveStatus(t);
        if (raw.BackendState !== "Running") throw stateError(`Not possible while Tailscale is ${raw.BackendState}: it is not logged in`);
        const shown = machineLabel(this.view(raw, t).Self?.DNSName);
        const real = machineLabel(raw.Self?.DNSName);
        const typed = b.confirm.trim();
        if (!typed || (typed !== shown && typed !== real)) throw badRequest(`type the machine name (${shown || real}) to confirm`);
        const before = await this.loadRow();
        const who = await this.username(a.userId);
        // before the helper call: a monitor round that read Running before this must not resume it (shouldUnpause)
        await store.applyRow(this.db, b.autoRelogin
          ? { relogin_paused: false, relogin_paused_at: null, relogin_paused_reason: null }
          : { relogin_paused: true, relogin_paused_at: new Date(t), relogin_paused_reason: logoutPauseReason(who) }, new Date(t));
        this.expectRestartUntil = t + EXPECT_RESTART_MS;
        try {
          await this.helper.logout();
        } catch (err) {
          // refused before anything changed: put the pause back as it was
          if (err instanceof TsStateError) {
            await store.applyRow(this.db, {
              relogin_paused: before.relogin_paused, relogin_paused_at: before.relogin_paused_at, relogin_paused_reason: before.relogin_paused_reason,
            }, new Date(t));
          }
          throw err;
        }
        await audit(this.db, {
          userId: a.userId, action: "tailscale.logout", targetType: "tailscale", targetId: "self",
          summary: b.autoRelogin ? "logged the server out of Tailscale (it logs back in by itself)" : "logged the server out of Tailscale",
          details: { autoRelogin: b.autoRelogin }, ip: a.ip,
        });
        this.log.warn({ by: who, autoRelogin: b.autoRelogin }, "Tailscale: logged out from Admin → Tailscale");
        return await this.status(true);
      } finally {
        release();
      }
    });
  }

  async resume(a: Actor): Promise<TsStatus> {
    return this.guard(async () => {
      if (!this.helper) throw new HttpError(503, "tailscale_unavailable", NO_HELPER);
      const release = await this.lockForChange();
      try {
        const raw = await this.liveStatus(this.now());
        if (raw.BackendState !== "Stopped") throw stateError(`Not possible while Tailscale is ${raw.BackendState}: it is not turned off`);
        await this.helper.resume();
        await audit(this.db, {
          userId: a.userId, action: "tailscale.resume", targetType: "tailscale", targetId: "self", summary: "turned Tailscale back on",
          details: {}, ip: a.ip,
        });
        return await this.status(true);
      } finally {
        release();
      }
    });
  }

  async approveSelf(a: Actor): Promise<TsStatus> {
    return this.guard(async () => {
      if (!this.helper) throw new HttpError(503, "tailscale_unavailable", NO_HELPER);
      const release = await this.lockForChange();
      try {
        const raw = await this.liveStatus(this.now());
        if (raw.BackendState !== "NeedsMachineAuth") throw stateError(`Not possible while Tailscale is ${raw.BackendState}: it is not waiting for approval`);
        await this.approveOwn(raw, a);
        return await this.status(true);
      } finally {
        release();
      }
    });
  }

  async tagSelf(a: Actor, b: TsTagSelfBody): Promise<TsStatus> {
    return this.guard(async () => {
      if (!this.helper) throw new HttpError(503, "tailscale_unavailable", NO_HELPER);
      const release = await this.lockForChange();
      try {
        const t = this.now();
        const raw = await this.liveStatus(t);
        if (raw.BackendState !== "Running") throw stateError(`Not possible while Tailscale is ${raw.BackendState}: it is not logged in`);
        const selfId = raw.Self?.ID;
        if (!selfId) throw stateError("This server's machine is not known yet; try again in a few seconds");
        const row = await this.loadRow();
        const ability = apiAbility(row, t);
        if (!ability.canAct) throw noCredentials(ability.configured ? "The Tailscale API credential cannot change machines (it needs Devices: Core, write)" : NEEDS_API);
        const cred = this.credOf(row);
        if (!cred) throw noCredentials(NEEDS_API);
        const tags = b.tags ?? (row.api_kind === "oauth" && row.api_tags.length ? [...row.api_tags] : [TS_DEFAULT_TAG]);
        const has = this.view(raw, t).Self?.Tags ?? [];
        if (hasTags(has, tags)) throw stateError(`This server already carries ${tags.join(", ")}`);
        await this.apiDo("tag this server", () => this.api.setTags(cred, selfId, tags));
        this.setOverride(selfId, { tags }, t);
        this.invalidateDevices();
        let expiryError: unknown = null;
        try {
          await this.apiDo("turn off this server's key expiry", () => this.api.setKeyExpiryDisabled(cred, selfId, true));
          this.setOverride(selfId, { keyExpiryDisabled: true }, t);
        } catch (err) {
          expiryError = err;
        }
        await store.applyRow(this.db, expiryError ? { own_tags: tags } : { own_tags: tags, own_key_expiry_disabled: true }, new Date(t));
        await audit(this.db, {
          userId: a.userId, action: "tailscale.self.tag", targetType: "tailscale", targetId: "self",
          summary: expiryError
            ? `tagged this server ${tags.join(", ")}; turning its key expiry off failed: ${errorText(expiryError)}`
            : `tagged this server ${tags.join(", ")} and turned its key expiry off`,
          details: { nodeId: selfId, tags }, ip: a.ip,
        });
        if (expiryError) throw expiryError;
        return await this.status(true);
      } finally {
        release();
      }
    });
  }

  /* ---------------------------------------------------------------- machines */

  async policyAccess(): Promise<{ canRead: boolean; canWrite: boolean; canReadDevices: boolean }> {
    const a = apiAbility(await this.loadRow(), this.now());
    return { canRead: a.canReadPolicy, canWrite: a.canWritePolicy, canReadDevices: a.canRead };
  }

  /** The credential, when it may [need] the policy file. */
  private async policyCred(need: "read" | "write"): Promise<TsCred> {
    const row = await this.loadRow();
    const a = apiAbility(row, this.now());
    const cred = this.credOf(row);
    if (!cred || !(need === "read" ? a.canReadPolicy : a.canWritePolicy)) {
      throw new HttpError(409, "no_credentials", need === "read"
        ? "The Tailscale API credential can't read the tailnet policy file: give its OAuth client the Policy File scope (Admin → Tailscale → Tailscale API access)"
        : "The Tailscale API credential can't change the tailnet policy file: give its OAuth client the Policy File (write) scope (Admin → Tailscale → Tailscale API access)");
    }
    return cred;
  }

  async readPolicy(): Promise<ApiPolicy> {
    const cred = await this.policyCred("read");
    return this.apiDo("read the tailnet policy file", () => this.api.getPolicy(cred));
  }

  async validatePolicy(text: string): Promise<string | null> {
    const cred = await this.policyCred("read");
    return this.apiDo("check the tailnet policy file", () => this.api.validatePolicy(cred, text));
  }

  async writePolicy(text: string, etag: string): Promise<{ etag: string }> {
    const cred = await this.policyCred("write");
    return this.apiDo("save the tailnet policy file", () => this.api.setPolicy(cred, text, etag));
  }

  async policyMachines(): Promise<{ name: string; ips: string[]; tags: string[]; owner: string | null }[]> {
    const row = await this.loadRow();
    const cred = this.credOf(row);
    if (!cred || !apiAbility(row, this.now()).canRead) return [];
    const { list } = await this.apiDeviceList(cred, false, this.now());
    return list.map((d) => ({ name: d.name, ips: d.addresses ?? [], tags: d.tags ?? [], owner: d.tags && d.tags.length > 0 ? null : d.user || null }));
  }

  async segapMachineList(): Promise<{ machines: Machine[]; canAct: boolean; canWritePolicy: boolean }> {
    const row = await this.loadRow();
    const a = apiAbility(row, this.now());
    const cred = this.credOf(row);
    if (!cred || !a.canRead) return { machines: [], canAct: false, canWritePolicy: false };
    const list = await this.apiDo("list the tailnet's machines with their routes", () => this.api.listDevices(cred, { all: true }));
    return {
      canAct: a.canAct,
      canWritePolicy: a.canWritePolicy,
      machines: list.map((d) => ({
        nodeId: d.nodeId, name: shortName(d.name), tags: d.tags ?? [], online: d.connectedToControl ?? false,
        lastSeen: d.lastSeen ?? null, owner: d.tags && d.tags.length > 0 ? null : d.user || null,
        advertisedRoutes: d.advertisedRoutes ?? [], enabledRoutes: d.enabledRoutes ?? [],
      })),
    };
  }

  async approveRoutes(a: Actor, nodeId: string, routes: string[]): Promise<void> {
    return this.guard(async () => {
      const { cred, dev } = await this.target(nodeId);
      if (dev.isExternal) throw stateError(SHARED_IN);
      await this.apiDo("approve a machine's routes", () => this.api.setRoutes(cred, dev.nodeId, routes));
      this.invalidateDevices();
      await this.auditDevice(a, "tailscale.device.routes", `approved the routes ${routes.join(", ")} of ${this.nameOf(dev)}`, dev);
    });
  }

  async devices(reqIp: string, refresh: boolean): Promise<TsDevicesResponse> {
    return this.guard(async () => {
      const t = this.now();
      const row = await this.loadRow();
      await this.refreshIdentity(t);
      let source: TsDevicesResponse["source"] = "none";
      let list: TsDevice[] = [];
      let fetchedAt = t;
      let apiError: TsDevicesResponse["apiError"] = null;
      const cred = apiAbility(row, t).canRead ? this.credOf(row) : null;
      if (cred) {
        try {
          const c = await this.apiDeviceList(cred, refresh, t);
          const peers = await this.peerStatus(t, false).catch(() => null);
          const byId = new Map(Object.values(peers?.Peer ?? {}).map((p) => [p.ID, p] as const));
          list = c.list.map((d) => {
            const v = deviceFromApi(d, t);
            const p = byId.get(d.nodeId);
            return p ? { ...v, path: pathOf(p) } : v;
          });
          source = "api";
          fetchedAt = c.at;
        } catch (err) {
          if (!(err instanceof TsApiError)) throw err;
          apiError = { message: apiMessage(err), status: err.status || null };
        }
      }
      if (source === "none" && this.helper) {
        try {
          const st = await this.peerStatus(t, refresh);
          const entries = Object.values(st.Peer ?? {}).map((p) => deviceFromPeer(p, st.User, t));
          if (st.BackendState === "Running" && st.Self?.ID) entries.unshift(deviceFromPeer(st.Self, st.User, t, true));
          list = entries;
          source = "local";
          fetchedAt = this.peers?.at ?? t;
        } catch (err) {
          if (!(err instanceof TsUnavailable) && !(err instanceof TsHelperError)) throw err;
        }
      }
      const ids = this.selfIdsNow(row, t);
      const you = reqIp ? normalizeIp(reqIp) : null;
      const marked = list.map((d) => ({
        ...d, isSelf: isSelfDevice(d, ids) === true, isYou: !!you && d.ips.some((ip) => normalizeIp(ip) === you),
      }));
      const m = matchPhones(marked, await this.phones());
      return {
        source, fetchedAt: iso(new Date(fetchedAt))!, devices: m.devices, apiError,
        selfKnown: ids.ids.length + ids.ips.length > 0, unmatchedPhones: m.unmatchedPhones,
      };
    });
  }

  async approve(a: Actor, nodeId: string): Promise<void> {
    return this.guard(async () => {
      const { cred, dev, self } = await this.target(nodeId);
      if (dev.isExternal) throw stateError(SHARED_IN);
      if (self === true) throw selfError("This is this server's machine: approve it under This server");
      await this.apiDo("approve a machine", () => this.api.authorize(cred, dev.nodeId, true));
      this.invalidateDevices();
      await this.auditDevice(a, "tailscale.device.approve", `approved ${this.nameOf(dev)}`, dev);
    });
  }

  async rename(a: Actor, nodeId: string, b: TsRenameBody): Promise<void> {
    return this.guard(async () => {
      const { cred, dev, self } = await this.target(nodeId);
      if (dev.isExternal) throw stateError(SHARED_IN);
      if (self !== false && !b.confirmSelf) {
        throw selfError(self === null
          ? "Cannot tell which machine is this server right now: renaming it could change this server's HTTPS address: confirm it"
          : "Renaming this server changes its HTTPS address: confirm it");
      }
      const old = this.nameOf(dev);
      await this.apiDo("rename a machine", () => this.api.rename(cred, dev.nodeId, b.name));
      this.invalidateDevices();
      if (self === true) {
        const t = this.now();
        await store.applyRow(this.db, { own_name: b.name }, new Date(t));
        this.setOverride(dev.nodeId, { name: b.name }, t);
      }
      await this.auditDevice(a, "tailscale.device.rename", `renamed ${old} → ${b.name}`, dev, { newName: b.name });
    });
  }

  async setKeyExpiry(a: Actor, nodeId: string, b: TsKeyExpiryBody): Promise<void> {
    return this.guard(async () => {
      const { cred, dev, self } = await this.target(nodeId);
      if (dev.isExternal) throw stateError(SHARED_IN);
      const t = this.now();
      if (!b.disabled) {
        if (!b.confirm) throw badRequest("turning key expiry back on needs confirm: true");
        const original = dev.expires && !dev.expires.startsWith("0001-") ? ms(dev.expires) : null;
        if (original == null) {
          if (self !== false) throw stateError("This server's original key expiry is unknown: turning expiry on could cut it off at once");
        } else if (original <= t) {
          throw stateError(`Its key expired on ${new Date(original).toISOString()}: turning expiry on would cut it off at once. Remove the machine and log it in again instead`);
        }
      }
      await this.apiDo("change a machine's key expiry", () => this.api.setKeyExpiryDisabled(cred, dev.nodeId, b.disabled));
      this.invalidateDevices();
      if (self === true) {
        await store.applyRow(this.db, { own_key_expiry_disabled: b.disabled }, new Date(t));
        this.setOverride(dev.nodeId, { keyExpiryDisabled: b.disabled }, t);
      }
      await this.auditDevice(a, "tailscale.device.key_expiry", `turned key expiry ${b.disabled ? "off" : "back on"} for ${this.nameOf(dev)}`, dev,
        { keyExpiryDisabled: b.disabled });
    });
  }

  async remove(a: Actor, nodeId: string): Promise<void> {
    return this.guard(async () => {
      const { cred, dev, self } = await this.target(nodeId);
      if (self === null) throw selfError("Cannot tell which machine is this server right now (Tailscale is not answering): try again when it is");
      if (self) throw selfError("This is this server's own machine: it cannot be removed from here");
      if (dev.isExternal) throw stateError("Shared in from another tailnet: remove it in that tailnet");
      await this.apiDo("remove a machine", () => this.api.deleteDevice(cred, dev.nodeId));
      this.invalidateDevices();
      await this.auditDevice(a, "tailscale.device.remove", `removed ${this.nameOf(dev)}`, dev);
    });
  }

  /** The machine an action is about, with the credential to act and whether it is this server (null: cannot tell). */
  private async target(nodeId: string): Promise<{ cred: TsCred; dev: ApiDevice; self: boolean | null }> {
    const t = this.now();
    const row = await this.loadRow();
    const ability = apiAbility(row, t);
    if (!ability.configured) throw noCredentials(NEEDS_API);
    if (row.api_unusable) throw noCredentials(UNREADABLE_CRED);
    if (!ability.canAct) {
      throw noCredentials(ability.expired ? "The Tailscale access token has expired: replace it (Tailscale API access)"
        : "The Tailscale API credential cannot change machines (it needs Devices: Core, write)");
    }
    const cred = this.credOf(row);
    if (!cred) throw noCredentials(UNREADABLE_CRED);
    const dev = await this.apiDo("read a machine", () => this.api.getDevice(cred, nodeId));
    if (!dev) throw notFound("no such machine in the tailnet");
    await this.refreshIdentity(t);
    const self = isSelfDevice({ nodeId: dev.nodeId, ips: dev.addresses ?? [] }, this.selfIdsNow(row, t));
    return { cred, dev, self };
  }

  private nameOf(dev: ApiDevice): string {
    return machineLabel(dev.name) || dev.hostname || dev.nodeId;
  }

  private async auditDevice(a: Actor, action: string, summary: string, dev: ApiDevice, extra: Record<string, unknown> = {}): Promise<void> {
    const m = matchPhones([{ nodeId: dev.nodeId, ips: dev.addresses ?? [], hostname: dev.hostname ?? "" }], await this.phones());
    const phoneId = m.devices[0]?.phone?.deviceId;
    await audit(this.db, {
      userId: a.userId, action, targetType: "tailnet_device", targetId: dev.nodeId, summary,
      details: { name: this.nameOf(dev), hostname: dev.hostname, ...(phoneId ? { phoneId } : {}), requestId: null, ...extra }, ip: a.ip,
    });
  }

  /** This server's identity needs a status read at most 60 s old: read one when the last is older than 30 s. */
  private async refreshIdentity(t: number): Promise<void> {
    if (this.helper && (!this.lastGood || t - this.lastGood.at > 30 * SEC)) await this.observe(t);
  }

  private selfIdsNow(row: TsRow, t: number): SelfIds {
    const snap = this.lastGood;
    return selfIds({
      snapshotSelfId: snap?.raw.Self?.ID || null, snapshotAt: snap?.at ?? null, ownNodeId: row.own_node_id,
      ifaceIps: interfaceAddresses(this.ifaces(), isTailnetAddress), now: t,
    });
  }

  /** tailscaled's status with the peers, cached 15 s ([refresh]: re-read when older than 5 s). */
  private async peerStatus(t: number, refresh: boolean): Promise<IpnStatus> {
    if (!this.helper) throw new TsUnavailable("helper", "not configured");
    const p = this.peers;
    if (p && t - p.at < PEERS_MAX_AGE_MS && !(refresh && t - p.at >= DEVICES_REFRESH_MIN_MS)) return p.raw;
    const raw = await this.helper.status(true);
    this.peers = { raw, at: t };
    return raw;
  }

  /** The API's device list, cached 30 s and shared by concurrent callers. */
  private async apiDeviceList(cred: TsCred, refresh: boolean, t: number): Promise<{ list: ApiDevice[]; at: number }> {
    const c = this.apiDevices;
    if (c && t - c.at < DEVICES_MAX_AGE_MS && !(refresh && t - c.at >= DEVICES_REFRESH_MIN_MS)) return c;
    if (this.apiDevicesPending) return this.apiDevicesPending;
    const p = this.apiDo("list the tailnet's machines", () => this.api.listDevices(cred)).then((list) => (this.apiDevices = { list, at: t }));
    this.apiDevicesPending = p;
    try {
      return await p;
    } finally {
      if (this.apiDevicesPending === p) this.apiDevicesPending = null;
    }
  }

  private invalidateDevices(): void {
    this.apiDevices = null;
    this.peers = null;
  }

  /** Enrolled phones (removed ones too) with their tailnet facts and their latest config's networks. */
  private phones(): Promise<PhoneRow[]> {
    return many<PhoneRow>(this.db,
      `SELECT d.id, d.name, d.online, d.deleted_at, d.tailnet_ip, d.tailnet_ip_at, d.tailnet_node_id, c.config->'groups' AS groups
         FROM devices d
         LEFT JOIN LATERAL (SELECT config FROM device_configs WHERE device_id = d.id ORDER BY id DESC LIMIT 1) c ON true`);
  }

  async notePhone(deviceId: string, ip: string): Promise<void> {
    const addr = normalizeIp(ip);
    if (!isTailnetAddress(addr)) return;
    await exec(this.db, "UPDATE devices SET tailnet_ip = $2, tailnet_ip_at = $3 WHERE id = $1", [deviceId, addr, new Date(this.now())]);
    if (!this.helper) return;
    try {
      const w = await this.helper.whois(addr);
      if (!w) return;
      await exec(this.db,
        "UPDATE devices SET tailnet_node_id = $2, tailnet_name = $3, tailnet_hostname = $4, tailnet_os = $5 WHERE id = $1",
        [deviceId, w.Node.StableID || null, machineLabel(w.Node.Name) || null, w.Node.Hostinfo?.Hostname ?? null, w.Node.Hostinfo?.OS ?? null]);
    } catch (err) {
      this.log.debug?.({ deviceId, message: errorText(err) }, "tailnet whois of a phone failed");
    }
  }

  /* ---------------------------------------------------------------- credentials */

  async credentials(): Promise<TsCredentials> {
    const row = await this.loadRow();
    return store.credentialsView(row, await store.savedByNames(this.db, row), this.now());
  }

  async saveApiCredential(a: Actor, b: TsApiCredentialBody): Promise<TsCredentialSaveResult> {
    return this.guard(async () => {
      const t = this.now();
      const checks: TsCheck[] = [];
      const warnings: string[] = [];
      const fail = (name: string, message: string): never => {
        checks.push({ name, ok: false, message });
        throw new HttpError(400, "tailscale_credential", `The ${b.kind === "oauth" ? "OAuth client" : "access token"} failed a check: ${message}`, { checks });
      };
      const secret = b.kind === "oauth" ? b.secret : b.token;
      const parsed = parseTsKey(secret);
      if (!parsed || parsed.kind !== (b.kind === "oauth" ? "client" : "api")) fail("Format", "not a Tailscale key of this kind");
      const id = parsed!.id;
      await this.refreshIdentity(t);
      let input: store.ApiCredentialInput;
      if (b.kind === "oauth") {
        if (b.clientId && b.clientId !== id) fail("Format", `the client ID ${b.clientId} does not match the secret's (${id})`);
        checks.push({ name: "Format", ok: true, message: `OAuth client ${id}` });
        const cred: TsCred = { kind: "oauth", clientId: id, secret, tags: b.tags };
        this.api.forget();
        let scopes: string[] = [];
        try {
          scopes = (await this.api.exchange(cred)).scopes;
        } catch (err) {
          if (!(err instanceof TsApiError)) throw err;
          this.logApiError("check a new OAuth client", err);
          fail("Token exchange", `${apiMessage(err)}${err.requestId ? ` (Tailscale request ${err.requestId})` : ""}`);
        }
        checks.push({ name: "Token exchange", ok: true, message: `scopes: ${scopes.join(" ") || "none"}` });
        const ability = apiAbility({ api_kind: "oauth", api_scopes: scopes, api_tags: b.tags, api_expires_at: null }, t);
        if (!ability.canRead) fail("Reads machines", "the client cannot read devices (needs Devices: Core, read or write)");
        checks.push({ name: "Reads machines", ok: true, message: "yes" });
        await this.sameTailnet(cred, checks, fail);
        checks.push(ability.canAct
          ? { name: "Approves, renames and removes machines", ok: true, message: "yes" }
          : { name: "Approves, renames and removes machines", ok: null, message: "no: it needs Devices: Core, write" });
        checks.push(ability.canMint
          ? { name: "Logs this server back in", ok: true, message: `yes: it can create auth keys tagged ${b.tags.join(", ")}` }
          : { name: "Logs this server back in", ok: null, message: "no: it needs Keys: Auth Keys, write" });
        const st = this.lastGood?.raw;
        if (st?.BackendState === "Running" && !hasTags(this.view(st, t).Self?.Tags ?? [], b.tags)) {
          warnings.push(`This server is not tagged ${b.tags.join(", ")}. Until it is, it will not log itself back in with this client, because that `
            + "would make it tag-owned and could change who can reach it. Tag it from This server when convenient.");
        }
        warnings.push(`This client can add machines to your tailnet that skip device approval and carry ${b.tags.join(", ")}: give `
          + `${b.tags.join(", ")} no access to other machines in your access policy (README → Tailscale API access).`);
        input = { kind: "oauth", id, secret, scopes, tags: b.tags, expiresAt: null };
      } else {
        checks.push({ name: "Format", ok: true, message: `access token ${id}` });
        const cred: TsCred = { kind: "token", token: secret };
        await this.sameTailnet(cred, checks, fail);
        let expiresAt: Date | null = null;
        let scopes: string[] = [];
        try {
          const k = await this.api.getKey(cred, id);
          if (k) {
            expiresAt = k.expires && ms(k.expires) != null ? new Date(ms(k.expires)!) : null;
            scopes = k.scopes ?? [];
          }
          checks.push(k ? { name: "Expiry", ok: true, message: expiresAt ? `expires ${expiresAt.toISOString()}` : "no expiry reported" }
            : { name: "Expiry", ok: null, message: "could not read the token's expiry" });
        } catch (err) {
          if (!(err instanceof TsApiError)) throw err;
          this.logApiError("read a new access token's expiry", err);
          checks.push({ name: "Expiry", ok: null, message: `could not read the token's expiry: ${apiMessage(err)}` });
        }
        warnings.push("An access token acts with the rights of the user who created it"
          + (expiresAt ? `, and stops working on ${expiresAt.toISOString().slice(0, 10)}: replace it before then.` : ", and lasts at most 90 days: replace it before it expires."));
        input = { kind: "token", id, secret, scopes, tags: [], expiresAt };
      }
      await store.saveApiCredential(this.db, this.ring, input, a.userId, new Date(t));
      this.afterCredentialChange();
      await audit(this.db, {
        userId: a.userId, action: "tailscale.api.save", targetType: "tailscale", targetId: "api",
        summary: `saved Tailscale API access (${b.kind === "oauth" ? "OAuth client" : "access token"} ${id})`,
        details: { kind: b.kind, id, scopes: input.scopes, tags: input.tags }, ip: a.ip,
      });
      return { credentials: await this.credentials(), checks, warnings };
    });
  }

  /** Checks that [cred] sees this server: its machine ID or one of its tailnet addresses is in the device list. */
  private async sameTailnet(cred: TsCred, checks: TsCheck[], fail: (name: string, message: string) => never): Promise<void> {
    let list: ApiDevice[];
    try {
      list = await this.api.listDevices(cred);
    } catch (err) {
      if (!(err instanceof TsApiError)) throw err;
      this.logApiError("check a new credential's tailnet", err);
      return fail("Same tailnet", `could not list the tailnet's machines: ${apiMessage(err)}${err.requestId ? ` (Tailscale request ${err.requestId})` : ""}`);
    }
    const st = this.lastGood?.raw;
    const live = st && st.BackendState === "Running" ? st : null;
    const ids = new Set([live?.Self?.ID].filter((x): x is string => !!x));
    const ips = new Set([...(live?.Self?.TailscaleIPs ?? []), ...interfaceAddresses(this.ifaces(), isTailnetAddress)].map(normalizeIp));
    if (ids.size === 0 && ips.size === 0) {
      checks.push({ name: "Same tailnet", ok: null, message: "could not check: this server is not logged in" });
      return;
    }
    const found = list.some((d) => ids.has(d.nodeId) || (d.addresses ?? []).some((ip) => ips.has(normalizeIp(ip))));
    if (!found) fail("Same tailnet", "this server is not among the machines it sees: it belongs to another tailnet");
    checks.push({ name: "Same tailnet", ok: true, message: `sees this server among ${list.length} machines` });
  }

  /** The credential changed: forget tokens, cached lists and this episode's lookup. */
  private afterCredentialChange(): void {
    this.api.forget();
    this.invalidateDevices();
    this.apiSelf = null;
    this.episode += 1;
    this.lookup = { kind: "none" };
    this.lookupTried = false;
    this.lookupFailures = 0;
    this.lookupNextAt = null;
  }

  async clearApiCredential(a: Actor): Promise<TsCredentials> {
    return this.guard(async () => {
      const row = await this.loadRow();
      await store.clearApiCredential(this.db, new Date(this.now()));
      this.afterCredentialChange();
      if (row.api_kind) {
        await audit(this.db, {
          userId: a.userId, action: "tailscale.api.clear", targetType: "tailscale", targetId: "api",
          summary: `removed Tailscale API access (${row.api_kind === "oauth" ? "OAuth client" : "access token"} ${row.api_id ?? ""})`,
          details: { kind: row.api_kind, id: row.api_id }, ip: a.ip,
        });
      }
      return await this.credentials();
    });
  }

  async testMint(a: Actor): Promise<{ checks: TsCheck[] }> {
    return this.guard(async () => {
      const row = await this.loadRow();
      if (!apiAbility(row, this.now()).canMint) throw noCredentials("Needs an OAuth client that can create auth keys (Keys: Auth Keys, write, and tags)");
      const cred = this.credOf(row);
      if (!cred || cred.kind !== "oauth") throw noCredentials(NEEDS_API);
      const checks: TsCheck[] = [];
      let ok = false;
      try {
        const k = await this.apiDo("mint a test key", () => mintLoginKey(this.api, cred, cred.tags, "segap-mgmt test"));
        checks.push({ name: "Create a key", ok: true, message: `created single-use key ${k.id} tagged ${cred.tags.join(", ")}, expiring ${k.expires}` });
        try {
          await this.apiDo("delete the test key", () => this.api.deleteKey(cred, k.id));
          checks.push({ name: "Delete it", ok: true, message: `deleted ${k.id}` });
          ok = true;
        } catch (err) {
          if (!(err instanceof TsApiError)) throw err;
          checks.push({ name: "Delete it", ok: false, message: `${apiMessage(err)}: delete ${k.id} in the admin console (Settings → Keys)` });
        }
      } catch (err) {
        if (!(err instanceof TsApiError)) throw err;
        checks.push({ name: "Create a key", ok: false, message: `${apiMessage(err)}${err.requestId ? ` (Tailscale request ${err.requestId})` : ""}` });
      }
      await audit(this.db, {
        userId: a.userId, action: "tailscale.api.test_mint", targetType: "tailscale", targetId: "api",
        summary: `tested minting a login key with the OAuth client ${row.api_id ?? ""}: ${ok ? "ok" : "failed"}`,
        details: { kind: row.api_kind, id: row.api_id, scopes: row.api_scopes, tags: row.api_tags, ok }, ip: a.ip,
      });
      return { checks };
    });
  }

  async saveAuthKey(a: Actor, b: TsAuthKeyBody): Promise<TsCredentialSaveResult> {
    return this.guard(async () => {
      const t = this.now();
      const checks: TsCheck[] = [];
      const warnings: string[] = [];
      const parsed = parseTsKey(b.key);
      if (!parsed || parsed.kind !== "auth") {
        checks.push({ name: "Format", ok: false, message: "not an auth key (tskey-auth-…)" });
        throw new HttpError(400, "tailscale_credential", "The auth key failed a check: not an auth key", { checks });
      }
      const id = parsed.id;
      checks.push({ name: "Format", ok: true, message: `auth key ${id}` });
      const row = await this.loadRow();
      const ability = apiAbility(row, t);
      const given = b.expiresAt ? new Date(Date.parse(b.expiresAt)) : null;
      let expiresAt: Date | null = given;
      let caps: store.AuthKeyInput["caps"] = null;
      const cred = ability.canReadKeys ? this.credOf(row) : null;
      const unknown = (why: string) => `could not read the key's settings (${why}): make sure it is reusable, pre-approved and not ephemeral`;
      if (cred) {
        try {
          const k = await this.apiDo("read an auth key", () => this.api.getKey(cred, id));
          if (!k) {
            warnings.push(unknown("the credential cannot see it; an access token sees only its own user's keys"));
            checks.push({ name: "Read from the Tailscale API", ok: null, message: "not found" });
          } else {
            const exp = ms(k.expires);
            if (k.invalid === true || (exp != null && exp <= t)) {
              checks.push({ name: "Read from the Tailscale API", ok: false, message: "Tailscale says this key is expired or revoked" });
              throw new HttpError(400, "tailscale_credential", "Tailscale says this key is expired or revoked", { checks });
            }
            expiresAt = exp != null ? new Date(exp) : given;
            const c = k.capabilities?.devices?.create;
            caps = c ? { reusable: c.reusable ?? null, ephemeral: c.ephemeral ?? null, preauthorized: c.preauthorized ?? null, tags: c.tags ?? [] } : null;
            checks.push({ name: "Read from the Tailscale API", ok: true, message: expiresAt ? `expires ${expiresAt.toISOString()}` : "no expiry reported" });
            if (caps) warnings.push(...store.authKeyWarnings(caps, row.own_tags, !row.own_node_id));
            else warnings.push(unknown("the API did not report them"));
          }
        } catch (err) {
          if (!(err instanceof TsApiError)) throw err;
          warnings.push(unknown(`the Tailscale API failed: ${apiMessage(err)}`));
          checks.push({ name: "Read from the Tailscale API", ok: null, message: apiMessage(err) });
        }
      } else {
        warnings.push(unknown(ability.configured ? "the API credential cannot read keys" : "no API access"));
        checks.push({ name: "Read from the Tailscale API", ok: null, message: "skipped" });
      }
      const exp = store.expiryWarning(expiresAt, t, "it");
      if (exp) warnings.push(exp);
      await store.saveAuthKey(this.db, this.ring, { key: b.key, id, expiresAt, caps }, a.userId, new Date(t));
      await audit(this.db, {
        userId: a.userId, action: "tailscale.authkey.save", targetType: "tailscale", targetId: "authkey",
        summary: `stored a Tailscale auth key (${id})`, details: { keyId: id, expiresAt: iso(expiresAt), warnings }, ip: a.ip,
      });
      return { credentials: await this.credentials(), checks, warnings };
    });
  }

  async clearAuthKey(a: Actor): Promise<TsCredentials> {
    return this.guard(async () => {
      const row = await this.loadRow();
      await store.clearAuthKey(this.db, new Date(this.now()));
      if (row.authkey_id) {
        await audit(this.db, {
          userId: a.userId, action: "tailscale.authkey.clear", targetType: "tailscale", targetId: "authkey",
          summary: `removed the stored Tailscale auth key (${row.authkey_id})`, details: { keyId: row.authkey_id }, ip: a.ip,
        });
      }
      return await this.credentials();
    });
  }

  async patchSettings(a: Actor, b: TsSettingsPatch): Promise<TsCredentials> {
    return this.guard(async () => {
      const row = await this.loadRow();
      await store.patchSettings(this.db, b, new Date(this.now()));
      const parts: string[] = [];
      if (b.autoRelogin !== undefined) parts.push(`automatic re-login ${b.autoRelogin ? "on" : "off"}`);
      if (b.reclaimName !== undefined) parts.push(`keeping the machine name ${b.reclaimName ? "on" : "off"}`);
      if (b.nodeTag !== undefined) parts.push(b.nodeTag ? `tag for SegAP network nodes ${b.nodeTag}` : "tag for SegAP network nodes: the default");
      if (b.unpause) parts.push(row.relogin_paused ? `resumed automatic re-login (paused: ${row.relogin_paused_reason ?? "no reason"})` : "resumed automatic re-login");
      if (parts.length) {
        await audit(this.db, {
          userId: a.userId, action: "tailscale.settings.update", targetType: "tailscale", targetId: "settings",
          summary: parts.join(", "), details: b, ip: a.ip,
        });
      }
      return await this.credentials();
    });
  }

  /* ---------------------------------------------------------------- keys for SegAP network nodes */

  async nodeKeys(): Promise<TsNodeKeys> {
    return nodeKeyAbility(await this.loadRow(), this.now());
  }

  async mintNodeKey(description: string, tags?: string[]): Promise<TsOneOffKey> {
    return this.guard(async () => {
      const row = await this.loadRow();
      const t = this.now();
      const nk = nodeKeyAbility(row, t);
      // the tags asked for (one-off keys), else the node tag; never the client's own tags by default
      const use = tags?.length ? tags : nk.tag ? [nk.tag] : null;
      const cred = apiAbility(row, t).canMint ? this.credOf(row) : null;
      if (!use || !cred || cred.kind !== "oauth") throw noCredentials(nk.reason ?? NEEDS_API);
      try {
        const k = await this.apiDo("create a login key for a SegAP network node", () => mintLoginKey(this.api, cred, use, description));
        return { key: k.key!, id: k.id, expiresAt: k.expires, tags: use };
      } catch (err) {
        // the usual refusal: a tag the OAuth client may not give
        if (err instanceof TsApiError && err.status === 400 && /tag/i.test(err.message)) {
          throw new HttpError(502, "tailscale_api",
            `The Tailscale API refused a key tagged ${use.join(", ")}: ${err.message}. The OAuth client (tags ${cred.tags.join(", ")}) may only give its own tags or tags they own (tagOwners): choose one in Admin → Tailscale → Tag for SegAP network nodes`,
            { status: err.status, requestId: err.requestId });
        }
        throw err;
      }
    });
  }

  async deleteKey(keyId: string): Promise<boolean> {
    const cred = this.credOf(await this.loadRow());
    if (!cred) return false;
    // a 404 is "already gone": the API client resolves it
    return this.apiDo("delete a login key", () => this.api.deleteKey(cred, keyId)).then(() => true, () => false);
  }

  async removeMachines(refs: { group: string; nodeId?: string | null; ip?: string | null; hostname?: string | null }[]): Promise<DeviceTailnetRemoval> {
    return this.guard(async () => {
      const out: DeviceTailnetRemoval = { removed: [], failed: [], skipped: null };
      if (refs.length === 0) return { ...out, skipped: "it reported no Tailscale nodes" };
      const t = this.now();
      const row = await this.loadRow();
      const ability = apiAbility(row, t);
      const cred = ability.canAct ? this.credOf(row) : null;
      if (!cred) {
        return { ...out, skipped: ability.configured ? "the Tailscale API credential cannot change machines (it needs Devices: Core, write)" : NEEDS_API };
      }
      const list = (await this.apiDeviceList(cred, true, t)).list;
      await this.refreshIdentity(t);
      const ids = this.selfIdsNow(row, t);
      for (const r of refs) {
        const ip = r.ip ? normalizeIp(r.ip) : null;
        const dev = r.nodeId ? list.find((d) => d.nodeId === r.nodeId) : ip ? list.find((d) => (d.addresses ?? []).some((a) => normalizeIp(a) === ip)) : undefined;
        if (!dev) {
          out.failed.push({ group: r.group, message: `not found in the tailnet (${r.nodeId ?? r.ip ?? r.hostname ?? "no node ID or address reported"}): removed already?` });
          continue;
        }
        const self = isSelfDevice({ nodeId: dev.nodeId, ips: dev.addresses ?? [] }, ids);
        if (self !== false) {
          out.failed.push({ group: r.group, message: self ? "this server's own machine: not removed" : "cannot tell which machine is this server's own right now: not removed" });
          continue;
        }
        if (dev.isExternal) {
          out.failed.push({ group: r.group, message: "shared in from another tailnet: not removed" });
          continue;
        }
        try {
          await this.apiDo("remove a device's machine", () => this.api.deleteDevice(cred, dev.nodeId));
          out.removed.push({ group: r.group, nodeId: dev.nodeId, name: this.nameOf(dev) });
        } catch (err) {
          if (!(err instanceof TsApiError)) throw err;
          out.failed.push({ group: r.group, message: apiMessage(err) });
        }
      }
      this.invalidateDevices();
      return out;
    });
  }

  async oneOffKey(a: Actor, b: TsOneOffKeyBody): Promise<TsOneOffKey> {
    const description = b.description?.trim() || "segap one-off key";
    const k = await this.mintNodeKey(description, b.tags);
    await audit(this.db, {
      userId: a.userId, action: "tailscale.key.one_off", targetType: "tailscale", targetId: "keys",
      summary: `created a one-off login key ${k.id} (${k.tags.join(", ")}, single use, expires ${k.expiresAt})`,
      details: { keyId: k.id, tags: k.tags, description, expiresAt: k.expiresAt }, ip: a.ip,
    });
    return k;
  }

  /* ---------------------------------------------------------------- helpers */

  /** Runs [fn] and turns this module's errors into API errors. */
  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw toHttpError(err);
    }
  }

  /** loginLock for a manual change: waits briefly for a monitor round, then 409 busy. */
  private async lockForChange(): Promise<() => void> {
    const release = await this.loginLock.lockWithin(this.lockWaitMs);
    if (!release) throw stateError(BUSY);
    return release;
  }

  /** The settings row, marked api_unusable when the stored API secret cannot be decrypted. */
  private async loadRow(): Promise<TsRow> {
    const row = await store.loadRow(this.db);
    if (row.api_kind && !this.credOf(row)) row.api_unusable = true;
    return row;
  }

  private credOf(row: TsRow): TsCred | null {
    return store.credFromRow(row, this.ring, this.log);
  }

  /** A Tailscale API call: its failure is logged (with the request ID) and kept as the credential's last error. */
  private async apiDo<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try {
      const r = await fn();
      const t = this.now();
      if (this.apiErrorNoted || t - this.apiOkWrittenAt >= MIN) {
        this.apiErrorNoted = false;
        this.apiOkWrittenAt = t;
        await store.noteApiResult(this.db, null, new Date(t));
      }
      return r;
    } catch (err) {
      if (err instanceof TsApiError) {
        this.apiErrorNoted = true;
        this.logApiError(op, err);
        await store.noteApiResult(this.db, apiMessage(err), new Date(this.now()));
      }
      throw err;
    }
  }

  /** Every Tailscale API failure is logged at warn level with its request ID (the message is already redacted). */
  private logApiError(op: string, err: TsApiError): void {
    this.log.warn({ op, status: err.status, requestId: err.requestId, stage: err.stage, message: err.message }, "Tailscale API call failed");
  }

  private async username(userId: string | null): Promise<string> {
    if (!userId) return "an admin";
    const u = await one<{ username: string }>(this.db, "SELECT username FROM users WHERE id = $1", [userId]);
    return u?.username ?? "an admin";
  }
}
