/*
 * Signed management of HaLowRouter units (firmware 1.9; the HaLowRouter repository's docs/MGMT.md), the server's side:
 * - the relay: every call to a unit goes through the phone (or router) it is reached through (`node.http`);
 * - signed calls: each request carries `X-HLR-Auth` under the unit's own key, bound to a single-use nonce the unit
 *   issued; each answer must carry a valid `X-HLR-RSig` (else it is refused: it is not from the unit). Nonces chain
 *   (`X-HLR-Next`); one signed call per unit at a time (an in-process lock: the server runs as one process);
 * - the open GET /api/mgmt (a nonce, and with a challenge, proof of which unit answers);
 * - pairing (X25519) and the key, encrypted at rest like the other node secrets;
 * - secret fields sent AES-GCM encrypted (`{"enc": …}`), never in clear.
 * The agents only carry the calls: they can delay or drop one, never forge, replay or read a secret.
 */
import type { NodeHttpArgs, NodeHttpResult } from "@segap/shared";
import { CAP_NODE_BLOB, CAP_NODE_SIGN, nodeHttpResultSchema } from "@segap/shared";
import {
  argsProblem, completePairing, encField, fmOf, HDR_AUTH, HDR_NEXT, HDR_RSIG, hexEqual, kidOf, MGMT_SECRET_PATHS, mgmtSig, newChallenge,
  newNonce, NONCE_RE, replySig, signRequest, UPLOAD_CONTENT_TYPE, x25519Keypair, type MgmtArg,
} from "@segap/shared/mgmt";
import type { AgentHub } from "../agents/hub.js";
import { decrypt, encrypt, type KeyRing } from "../crypto.js";
import { exec, type Queryable } from "../db.js";
import { HttpError } from "../http.js";
import { normMac, parseMgmtAnswer, type MgmtAnswer } from "../halow.js";
import { answerMgmtPatch, type MgmtState } from "./manage.js";
import { loginUsed } from "./loginHolders.js";
import { nodeRoute, type NodeRow } from "./nodes.js";
import { chooseRoute, dropLease, notOpened, recordRelay, tunnelFor, tunnelRefusal, tunnelTarget, type ChosenRoute } from "./routing.js";

type Json = Record<string, unknown>;
type Log = { warn(o: unknown, msg?: string): void; info?(o: unknown, msg?: string): void };

/* ---------------------------------------------------------------- the relay */

/** The agent a call goes through and its `node.http` target: a board's serial, an address, or a tunnel through a via unit. */
export interface Route {
  deviceId: string;
  target: NodeHttpArgs["target"];
}

/** The unit's route, or 423 offline (no phone, or its phone is not connected). */
export function routeOf(n: NodeRow): Route {
  const route = nodeRoute(n);
  if (!route) {
    throw new HttpError(423, "offline", n.via_device_id ? "the phone this unit is seen through is not connected" : "no phone reaches this unit");
  }
  return route;
}

/**
 * One `node.http` through [route]'s phone. A call by IP the phone cannot open (a timeout, or "unavailable") is a 504
 * node_unreachable that says why that may be.
 */
export async function relay(hub: AgentHub, route: Route, call: Omit<NodeHttpArgs, "target">): Promise<NodeHttpResult> {
  const args: NodeHttpArgs = { ...call, target: route.target };
  try {
    return nodeHttpResultSchema.parse(await hub.request(route.deviceId, "node.http", args as unknown as Record<string, unknown>,
      (call.timeoutMs ?? 10_000) + 2_000));
  } catch (e) {
    const details = (e as HttpError).details as { agentCode?: string; details?: unknown } | undefined;
    const agentCode = details?.agentCode;
    const tunnel = (details?.details as { tunnel?: unknown } | undefined)?.tunnel;
    if ("via" in route.target && e instanceof HttpError && typeof tunnel === "string" && tunnel !== "token") {
      throw new HttpError(504, "node_unreachable",
        `the tunnel through the unit on the phone's USB could not reach ${route.target.ip} (${tunnel}): ${e.message}`, { agentCode, tunnel });
    }
    if ("ip" in route.target && !("via" in route.target) && e instanceof HttpError && (e.status === 504 || agentCode === "timeout" || agentCode === "unavailable")) {
      throw new HttpError(504, "node_unreachable",
        `the phone cannot open this unit's web API at ${route.target.ip}: check that the unit is up and that the phone's USB link lists ` +
        "the unit's network under \"Networks behind the RC32\" (with NAT off on the RC32's HaLow LAN, in \"Phone is the router\" mode)",
        { agentCode: agentCode ?? "timeout" });
    }
    throw e;
  }
}

/** A relayed answer's body as bytes (the agents send text as `body`, anything else base64 as `bodyB64`). */
export function bodyBytes(res: NodeHttpResult): Buffer {
  if (typeof res.body === "string") return Buffer.from(res.body, "utf8");
  if (typeof res.bodyB64 === "string") return Buffer.from(res.bodyB64, "base64");
  return Buffer.alloc(0);
}

/** A reply header by name, in any case (agents may lower-case them). */
export function header(res: NodeHttpResult, name: string): string | null {
  const h = res.headers ?? {};
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(h)) if (k.toLowerCase() === want && typeof v === "string") return v;
  return null;
}

/* ---------------------------------------------------------------- keys */

/** The unit's management key, or null when the server holds none (or it cannot be decrypted). */
export function mgmtKey(ring: KeyRing, n: Pick<NodeRow, "mgmt_key_enc">): Buffer | null {
  if (!n.mgmt_key_enc) return null;
  try {
    const hex = decrypt(ring, n.mgmt_key_enc);
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, "hex") : null;
  } catch {
    return null;
  }
}

/** The unit's factory MAC as the protocol writes it (12 hex digits), from the node or what its GET /api/mgmt said. */
export function unitFm(n: Pick<NodeRow, "factory_mac" | "mgmt">): string | null {
  return fmOf(n.factory_mac) ?? ((n.mgmt as MgmtState | null)?.fm ?? null);
}

/* ---------------------------------------------------------------- state */

/** Merges [patch] into nodes.mgmt (what the server last read about the unit's management). */
export async function recordMgmt(db: Queryable, nodeId: string, patch: MgmtState): Promise<void> {
  await exec(db, "UPDATE nodes SET mgmt = coalesce(mgmt, '{}'::jsonb) || $2::jsonb WHERE id = $1", [nodeId, JSON.stringify(patch)]);
}

/** Per unit: one signed call at a time (nonces chain). In process: the server runs as one process. */
const locks = new Map<string, Promise<unknown>>();

export function withUnitLock<T>(nodeId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(nodeId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  locks.set(nodeId, tail);
  void tail.then(() => {
    if (locks.get(nodeId) === tail) locks.delete(nodeId);
  });
  return next;
}

/** A nonce the unit issued (X-HLR-Next, GET /api/mgmt), usable once while fresh, per unit and key. */
interface CachedNonce {
  nonce: string;
  kid: string;
  at: number;
}
const nonces = new Map<string, CachedNonce>();
/** Units keep a nonce 120 s (MGMT.md §4); the server uses one for less, so a slow relay does not make it expire on the way. */
const NONCE_USE_MS = 90_000;

function takeNonce(nodeId: string, kid: string): string | null {
  const c = nonces.get(nodeId);
  nonces.delete(nodeId);
  return c && c.kid === kid && Date.now() - c.at < NONCE_USE_MS ? c.nonce : null;
}

function keepNonce(nodeId: string, kid: string, nonce: string | null) {
  if (nonce && NONCE_RE.test(nonce)) nonces.set(nodeId, { nonce, kid, at: Date.now() });
}

/**
 * Takes the unit's cached nonce out of the cache for a confirm the server signs for an agent to hold (S17,
 * services/arm.ts), with when it was issued; the server's own next call fetches a fresh one. Null when none is cached.
 */
export function reserveNonce(nodeId: string, kid: string): { nonce: string; at: number } | null {
  const c = nonces.get(nodeId);
  nonces.delete(nodeId);
  return c && c.kid === kid && Date.now() - c.at < NONCE_USE_MS ? { nonce: c.nonce, at: c.at } : null;
}

/** Forgets every cached nonce (tests; a key change forgets the unit's). */
export function forgetNonces(nodeId?: string) {
  if (nodeId) nonces.delete(nodeId);
  else nonces.clear();
}

/* ---------------------------------------------------------------- GET /api/mgmt */

export interface MgmtRead {
  answer: MgmtAnswer;
  /** The answer proved it is from the unit holding the server's key (a challenge signed with it). */
  proven: boolean;
}

/** One open GET /api/mgmt through [route]. signed: null = the unit doesn't claim [key], or the answer came without a signature. */
async function askMgmt(hub: AgentHub, route: Route, key: Buffer | null, timeoutMs: number):
  Promise<{ status: number; answer: MgmtAnswer | null; claimed: boolean; signed: boolean | null }> {
  const challenge = key ? newChallenge() : null;
  const res = await relay(hub, route, { method: "GET", path: "/api/mgmt", ...(challenge ? { query: { c: challenge } } : {}), timeoutMs });
  const body = bodyBytes(res);
  let answer: MgmtAnswer | null = null;
  if (res.status === 200) {
    try {
      answer = parseMgmtAnswer(JSON.parse(body.toString("utf8")));
    } catch {
      answer = null;
    }
  }
  const claimed = !!key && !!answer?.paired && answer.kid === kidOf(key);
  const sig = claimed ? header(res, HDR_RSIG) : null;
  return { status: res.status, answer, claimed, signed: sig ? hexEqual(sig, mgmtSig(key!, challenge!, body)) : null };
}

/**
 * Whether the unit that holds [key] answers through [route] now: `forged` = an answer in its name, signed wrongly.
 * Nothing is recorded: the device on the way is not approved for the unit (services/boardLogins.ts).
 */
export async function proveUnit(hub: AgentHub, route: Route, key: Buffer): Promise<"proven" | "forged" | "no"> {
  const r = await askMgmt(hub, route, key, 8_000).catch(() => null);
  return r?.signed ? "proven" : r?.signed === false ? "forged" : "no";
}

/**
 * The open GET /api/mgmt through [route]. With [key]: asks with a challenge and requires the answer's signature
 * (proof of which unit answers) whenever the unit says it is paired with that key. Records what it says
 * (nodes.mgmt). Throws node_signature for an answer that claims the key but cannot prove it.
 */
export async function readMgmt(db: Queryable, hub: AgentHub, n: NodeRow, route: Route, key: Buffer | null, timeoutMs = 8_000): Promise<MgmtRead> {
  const { status, answer, claimed, signed } = await askMgmt(hub, route, key, timeoutMs);
  if (!answer) {
    throw new HttpError(409, "node_fw_unsupported",
      status === 404 || status === 403 || status === 401
        ? "this unit has no signed management (HaLowRouter 1.9 adds it)"
        : `the unit's management endpoint answered ${status}`);
  }
  const proven = signed === true;
  if (claimed && !proven) {
    throw new HttpError(502, "node_signature",
      "the unit's management answer is not signed with the server's key: the address may belong to another device, or the phone's app " +
      "does not pass the unit's reply headers on (it needs the capability node.sign)");
  }
  await recordMgmt(db, n.id, answerMgmtPatch(answer, new Date()));
  return { answer, proven };
}

/* ---------------------------------------------------------------- signed calls */

export interface SignedCall {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string>;
  /** JSON text (POST); sent as application/json. */
  body?: string;
  timeoutMs?: number;
  /** /api/factory, /api/mgmt/unpair: the agents refuse them unless the call says so. */
  dangerous?: boolean;
  /**
   * A signed upload of a firmware image the agent holds (MGMT.md §12, POST /api/ota with the query's `size` and
   * `sha256`): signed with fields 5-7 fixed, relayed with `bodyBlob` (agents with `node.blob`).
   */
  upload?: SignedUpload;
}

/** The image of a signed upload: the blob the agent holds, and what puts it there first. */
export interface SignedUpload {
  blobId: string;
  sha256: string;
  size: number;
  filename: string;
  /**
   * Makes sure the agent the call goes through ([deviceId]) holds the blob: called before each attempt takes its nonce
   * (a fallback to a tunnel may go through another agent).
   */
  ensure: (deviceId: string) => Promise<void>;
}

export interface SignedResult {
  status: number;
  body: string;
  /** The parsed body when it is JSON, else null. */
  json: unknown;
  contentType: string | null;
  /** The nonce the request was signed with, and the next one the unit issued in its answer (X-HLR-Next). */
  nonce: string;
  next: string;
  /** The via unit the call went through (a tunnel), or null. */
  via: { id: string; name: string } | null;
}

export interface SignedOptions {
  /** This route instead of the one services/routing.ts chooses (a candidate address, a tunnel to it): nothing is recorded. */
  route?: Route;
  via?: NodeRow | null;
}

/** Whether the phone (or router) behind [route] relays signed calls: hello caps `node.sign`. */
export function routeSigns(hub: AgentHub, route: Route): boolean {
  return hub.get(route.deviceId)?.caps.includes(CAP_NODE_SIGN) ?? false;
}

/** The query in the order it is signed and sent: keys sorted byte-wise (segapd's encoder sorts them too). */
export function orderedArgs(query: Record<string, string> | undefined): MgmtArg[] {
  const args = Object.entries(query ?? {}).map(([k, v]) => [k, String(v)] as MgmtArg);
  args.sort(([a], [b]) => (Buffer.compare(Buffer.from(a), Buffer.from(b))));
  for (const [k] of args) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new HttpError(400, "invalid", `query key ${k} cannot be signed`);
  const problem = argsProblem(args);
  if (problem) throw new HttpError(400, "invalid", `the query cannot be signed: ${problem}`);
  return args;
}

const parseJson = (text: string): unknown => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};

/**
 * A signed call to unit [n] (it must be paired, and its phone must relay signed calls). Takes a nonce the unit issued
 * (the last X-HLR-Next, else a fresh GET /api/mgmt that also proves the unit holds the key; through a tunnel, which
 * carries signed requests only, the unit's 401 `nonce` refusal of a first request brings one), signs, sends, and
 * refuses any answer without a valid reply signature (502 node_signature). A 401 `nonce` is retried once with a fresh
 * nonce; 401 `unpaired`/`kid` is 409 node_unpaired (the unit lost the key); 401 `signature`/`canonical` is 502
 * node_signature. Any other status (the unit's own answer, signed) is returned.
 *
 * The route (services/routing.ts): the board on a phone's USB directly; another unit directly when the phone routes to
 * it, else through a via unit's tunnel (a lease per agent and via unit, renewed once on a `token` refusal). A direct call
 * the agent could not open is tried once more through a tunnel when there is one. `nodes.relay_node_id` records the
 * via unit the call went through (null: directly).
 */
export async function signedCall(db: Queryable, ring: KeyRing, hub: AgentHub, n: NodeRow, call: SignedCall, log?: Log, opts: SignedOptions = {}): Promise<SignedResult> {
  const key = mgmtKey(ring, n);
  if (!key) throw new HttpError(409, "node_unpaired", "the server holds no key for this unit: an admin pairs it on its page");
  const kid = kidOf(key);
  let chosen: ChosenRoute = opts.route ? { route: opts.route, via: opts.via ?? null, fallback: null } : await chooseRoute(db, hub, n);
  if (!routeSigns(hub, chosen.route)) {
    throw new HttpError(409, "agent_unsigned",
      `${n.via_device_name ?? "the phone"} (the phone or router this unit is reached through) can't relay signed calls yet: update SegAP or segapd there`);
  }
  const upload = call.upload;
  if (upload && !(hub.get(chosen.route.deviceId)?.caps.includes(CAP_NODE_BLOB) ?? false)) {
    throw new HttpError(409, "agent_unsupported",
      `${n.via_device_name ?? "the phone"} (the phone or router this unit is reached through) can't hold firmware images from the server yet (no node.blob): update SegAP or segapd there`);
  }
  const args = orderedArgs(call.query);
  if (upload && (call.method !== "POST" || call.query?.["size"] !== String(upload.size) || call.query?.["sha256"] !== upload.sha256)) {
    throw new HttpError(400, "invalid", "a signed upload is a POST with the image's size and sha256 in its query");
  }
  const contentType = upload ? UPLOAD_CONTENT_TYPE : call.method === "POST" ? "application/json" : "";
  const body = call.method === "POST" && !upload ? (call.body ?? "") : "";
  return withUnitLock(n.id, async () => {
    let fm = unitFm(n);
    let tokenRetried = false;
    let fellBack = false;
    for (let attempt = 0; ; attempt++) {
      const tunnel = chosen.via;
      // the image first, on the agent this attempt goes through (it may take a while: before the nonce is taken)
      if (upload) await upload.ensure(chosen.route.deviceId);
      let nonce = takeNonce(n.id, kid);
      const issued = !!nonce;
      if (!nonce && tunnel) {
        // a tunnel carries signed requests only: a nonce the unit never issued is refused with a fresh one (401 nonce)
        nonce = newNonce();
        if (attempt > 0) throw new HttpError(502, "node_signature", "the unit gave no nonce through the tunnel");
      } else if (!nonce) {
        const m = await readMgmt(db, hub, n, chosen.route, key);
        if (!m.answer.paired || m.answer.kid !== kid) {
          throw new HttpError(409, "node_unpaired",
            m.answer.paired
              ? "this unit is paired with another key (paired again elsewhere): an admin pairs it again"
              : "this unit holds no management key any more (a factory reset?): an admin pairs it again");
        }
        nonce = m.answer.nonce;
        fm = fm ?? m.answer.fm;
        if (!nonce) throw new HttpError(502, "node_signature", "the unit's management answer has no nonce");
      }
      if (!fm) throw new HttpError(409, "node_unpaired", "the unit's factory MAC is not known: pair it again");
      if (upload && tunnel && !issued) {
        // an image is too large to send only to have it refused for its nonce: a signed GET with a nonce the unit never
        // issued brings one first (its 401 nonce refusal carries a fresh one)
        nonce = await tunnelNonce(db, ring, hub, key, fm, chosen.route.deviceId, tunnel, (chosen.route.target as { ip: string }).ip, log) ?? nonce;
      }
      const auth = signRequest(key, { method: call.method, path: call.path, args, contentType, body, nonce, fm, ...(upload ? { uploadSha256: upload.sha256 } : {}) });
      let res: NodeHttpResult;
      try {
        const route = tunnel ? { deviceId: chosen.route.deviceId, target: await tunnelTarget(db, ring, hub, tunnel, (chosen.route.target as { ip: string }).ip, log) }
          : chosen.route;
        res = await relay(hub, route, {
          method: call.method, path: call.path, query: Object.fromEntries(args), timeoutMs: call.timeoutMs ?? 10_000,
          ...(upload ? { bodyBlob: { blobId: upload.blobId, field: "firmware", filename: upload.filename } }
            : call.method === "POST" ? { body, contentType } : {}),
          headers: { [HDR_AUTH]: auth } as { "X-HLR-Auth": string },
          ...(call.dangerous ? { dangerous: true } : {}),
        });
      } catch (e) {
        if (tunnel && tunnelRefusal(e) === "token" && !tokenRetried) {
          // the lease ended (or another lease replaced it): nothing reached the unit, the nonce is still good
          tokenRetried = true;
          dropLease(tunnel);
          keepNonce(n.id, kid, nonce);
          attempt--;
          continue;
        }
        if (!tunnel && chosen.fallback && !fellBack && (notOpened(e) || call.method === "GET")) {
          // the phone could not open the routed path: through the tunnel instead (a GET is safe to send again anyway)
          fellBack = true;
          log?.info?.({ nodeId: n.id, via: chosen.fallback.via.id }, "a unit not reached directly: trying the tunnel");
          if (notOpened(e)) keepNonce(n.id, kid, nonce);
          else forgetNonces(n.id);
          chosen = { route: { deviceId: chosen.fallback.via.via_device_id!, target: { ip: chosen.fallback.ip } }, via: chosen.fallback.via, fallback: null };
          attempt = -1;
          continue;
        }
        forgetNonces(n.id);
        throw e;
      }
      const bytes = bodyBytes(res);
      const text = bytes.toString("utf8");
      const json = parseJson(text);
      const next = header(res, HDR_NEXT);
      const rsig = header(res, HDR_RSIG);
      const code = res.status === 401 && json && typeof json === "object" ? (json as Json)["code"] : null;
      if (res.status === 401 && typeof code === "string" && ["nonce", "kid", "unpaired", "signature", "canonical"].includes(code) &&
        !(rsig && next && hexEqual(rsig, replySig(key, nonce, res.status, next, bytes)))) {
        // the unit refused before checking the signature (or the signature itself): its X-HLR-Next is unsigned
        if (code === "nonce" && attempt === 0) {
          keepNonce(n.id, kid, next);
          continue;
        }
        if (code === "unpaired" || code === "kid") {
          await recordMgmt(db, n.id, { unit: { paired: code === "kid", kid: null, at: new Date().toISOString() } });
          throw new HttpError(409, "node_unpaired", code === "unpaired"
            ? "this unit holds no management key any more (a factory reset?): an admin pairs it again"
            : "this unit is paired with another key: an admin pairs it again");
        }
        log?.warn({ nodeId: n.id, code, path: call.path }, "a unit refused a signed call");
        throw new HttpError(502, "node_signature",
          code === "nonce" ? "the unit refused the call's nonce twice (expired or used): try again"
            : `the unit refused the signed call (${code}): the phone or router relaying it may change the request on the way ` +
              "(its app must pass X-HLR-Auth through unchanged and keep the query order)");
      }
      if (!rsig || !next || !hexEqual(rsig, replySig(key, nonce, res.status, next, bytes))) {
        throw new HttpError(502, "node_signature", rsig
          ? "the answer's signature does not check out: it is not from the unit, or it was changed on the way"
          : "the answer is not signed by the unit: the phone or router relaying it does not pass the unit's reply headers on");
      }
      keepNonce(n.id, kid, next);
      if (!opts.route) await recordRelay(db, n.id, tunnel?.id ?? null);
      return { status: res.status, body: text, json, contentType: res.contentType ?? null, nonce, next, via: tunnel ? { id: tunnel.id, name: tunnel.name ?? tunnel.hostname } : null };
    }
  });
}

/**
 * A nonce of the unit behind [via]'s tunnel without sending a real request for it: a signed GET /api/fwup with a nonce the
 * unit never issued, whose 401 `nonce` refusal carries a fresh one (unsigned, as every refusal before the signature check).
 * Null when it did not come back that way.
 */
async function tunnelNonce(db: Queryable, ring: KeyRing, hub: AgentHub, key: Buffer, fm: string, deviceId: string, via: NodeRow, ip: string, log?: Log):
  Promise<string | null> {
  try {
    const probe = newNonce();
    const auth = signRequest(key, { method: "GET", path: "/api/fwup", args: [], contentType: "", body: "", nonce: probe, fm });
    const res = await relay(hub, { deviceId, target: await tunnelTarget(db, ring, hub, via, ip, log) },
      { method: "GET", path: "/api/fwup", query: {}, timeoutMs: 8_000, headers: { [HDR_AUTH]: auth } as { "X-HLR-Auth": string } });
    const next = header(res, HDR_NEXT);
    return res.status === 401 && next && NONCE_RE.test(next) ? next : null;
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------- secret fields */

/**
 * [doc] (a partial document, secrets in clear) with every secret field AES-GCM encrypted under the unit's key,
 * the field's dotted path as the AAD (MGMT.md §7). An empty secret is left out: on a unit that masks secrets "" means
 * "unchanged", and the server never sends a secret in clear.
 */
export function encryptSecretFields(key: Buffer, doc: Json): { doc: Json; secrets: string[] } {
  const out = structuredClone(doc);
  const secrets: string[] = [];
  for (const path of MGMT_SECRET_PATHS) {
    const steps = path.split(".");
    let parent: Json | null = out;
    for (const s of steps.slice(0, -1)) {
      const next: unknown = parent?.[s];
      parent = next && typeof next === "object" && !Array.isArray(next) ? (next as Json) : null;
    }
    const last = steps[steps.length - 1]!;
    if (!parent || !(last in parent)) continue;
    const v = parent[last];
    if (typeof v === "string" && v !== "") {
      parent[last] = encField(key, path, v);
      secrets.push(path);
    } else {
      delete parent[last];
    }
  }
  return { doc: out, secrets };
}

/* ---------------------------------------------------------------- pairing */

export interface PairOutcome {
  kid: string;
  fm: string;
  method: "basic" | "signed";
}

/**
 * Pairs unit [n] through [route]: a new X25519 key pair, POST /api/mgmt/pair `{pub}` (signed with the current key when
 * the server holds one and the unit still has it: re-keying; else with the unit's admin login [login]), then checks
 * the unit's proof and key id and stores the key encrypted. Returns what was paired.
 */
export async function pairUnit(db: Queryable, ring: KeyRing, hub: AgentHub, n: NodeRow, login: { user: string; pass: string } | undefined,
  deviceId: string, log?: Log): Promise<PairOutcome> {
  const route = routeOf(n);
  const kp = x25519Keypair();
  const body = JSON.stringify({ pub: kp.pub.toString("hex") });
  const expectFm = unitFm(n);
  const current = mgmtKey(ring, n);
  let res: { status: number; text: string };
  let method: PairOutcome["method"] = "basic";
  if (current && routeSigns(hub, route)) {
    try {
      const r = await signedCall(db, ring, hub, n, { method: "POST", path: "/api/mgmt/pair", body, timeoutMs: 20_000 }, log);
      res = { status: r.status, text: r.body };
      method = "signed";
    } catch (e) {
      // the unit lost the old key (reset): pair with the admin login instead
      if (!(e instanceof HttpError) || e.code !== "node_unpaired") throw e;
      res = await basicPair();
    }
  } else {
    res = await basicPair();
  }
  async function basicPair() {
    if (login && hub.isOnline(route.deviceId)) await loginUsed(db, n.id, route.deviceId);
    const r = await relay(hub, route, {
      method: "POST", path: "/api/mgmt/pair", body, contentType: "application/json", timeoutMs: 20_000, ...(login ? { auth: login } : {}),
    });
    return { status: r.status, text: bodyBytes(r).toString("utf8") };
  }
  const json = parseJson(res.text);
  if (res.status === 401) throw new HttpError(403, "node_auth", "the unit refused the admin login for pairing: set the unit's login on its page");
  if (res.status === 403) {
    const msg = json && typeof json === "object" && typeof (json as Json)["error"] === "string" ? String((json as Json)["error"]) : "";
    throw new HttpError(409, "node_pair_refused",
      `the unit refused to pair${msg ? ` (${msg})` : ""}: over HaLow a unit pairs only while it is not paired, within 30 minutes after it ` +
      "booted, with parent pairing on, a non-default admin password and non-default HaLow credentials; or pair it over USB or its LAN");
  }
  if (res.status === 404) throw new HttpError(409, "node_fw_unsupported", "this unit has no signed management (HaLowRouter 1.9 adds it)");
  if (res.status >= 300) throw new HttpError(502, "device_error", `the unit answered ${res.status} to the pairing: ${res.text.slice(0, 200)}`);
  let done: ReturnType<typeof completePairing>;
  try {
    done = completePairing(kp.priv, json, expectFm);
  } catch (e) {
    throw new HttpError(502, "node_signature", `pairing failed: ${(e as Error).message}`);
  }
  await storeKey(db, ring, n.id, done, deviceId);
  return { kid: done.kid, fm: done.fm, method };
}

/** Stores a key a pairing produced (checked: [completePairing]), encrypted, for node [nodeId], paired through [deviceId]. */
export async function storeKey(db: Queryable, ring: KeyRing, nodeId: string, done: { key: Buffer; kid: string; fm: string }, deviceId: string): Promise<void> {
  await exec(db,
    `UPDATE nodes SET mgmt_key_enc = $2, mgmt_kid = $3, mgmt_paired_at = now(), mgmt_paired_via = $4,
            factory_mac = CASE WHEN factory_mac IS NULL AND NOT EXISTS (SELECT 1 FROM nodes o WHERE o.factory_mac = $5 AND o.id <> $1)
                               THEN $5 ELSE factory_mac END
      WHERE id = $1`,
    [nodeId, encrypt(ring, done.key.toString("hex")), done.kid, deviceId, normMac(done.fm)]);
  await recordMgmt(db, nodeId, { fm: done.fm, unit: { paired: true, kid: done.kid, at: new Date().toISOString() } });
  forgetNonces(nodeId);
}

/** Forgets the server's key for the unit (after an unpair, or when the unit was reset). */
export async function forgetKey(db: Queryable, nodeId: string): Promise<void> {
  await exec(db, "UPDATE nodes SET mgmt_key_enc = NULL, mgmt_kid = NULL, mgmt_paired_at = NULL, mgmt_paired_via = NULL WHERE id = $1", [nodeId]);
  forgetNonces(nodeId);
}

/* ---------------------------------------------------------------- route trust */

/**
 * A paired unit's new address from a clients list ([n].ip_candidate, through phone ip_candidate_via) becomes its
 * address only once GET /api/mgmt?c= there is answered with the unit's own proof (its key signs the challenge):
 * an unauthenticated list never points the server at another host. Returns whether it moved.
 */
export async function verifyCandidate(db: Queryable, ring: KeyRing, hub: AgentHub, n: NodeRow, log?: Log): Promise<boolean> {
  const key = mgmtKey(ring, n);
  if (!key || !n.ip_candidate || !n.ip_candidate_via || !hub.isOnline(n.ip_candidate_via)) return false;
  const tried = `${n.id}|${n.ip_candidate}`;
  const last = candidateFailures.get(tried);
  if (last && Date.now() < last.until) return false;
  const ok = await proveCandidate(db, ring, hub, { ...n, ip_candidate: n.ip_candidate, ip_candidate_via: n.ip_candidate_via }, key, log);
  if (!ok) {
    // an address the unit can't be reached at from here (an AP's Wi-Fi uplink address, seen from its HaLow side) is
    // tried again later, not at every report
    const wait = Math.min(CANDIDATE_RETRY_MAX_MS, last ? last.wait * 2 : CANDIDATE_RETRY_MS);
    candidateFailures.set(tried, { until: Date.now() + wait, wait });
    return false;
  }
  candidateFailures.delete(tried);
  const moved = await exec(db,
    `UPDATE nodes SET ip = ip_candidate, ip_candidate = NULL, ip_candidate_via = NULL, ip_candidate_at = NULL
      WHERE id = $1 AND ip_candidate = $2 AND ip_candidate_via = $3`, [n.id, n.ip_candidate, n.ip_candidate_via]);
  forgetNonces(n.id);
  return moved > 0;
}

/** A candidate address that did not prove itself: tried again after 1 minute, then twice as long each time, up to 30. */
const CANDIDATE_RETRY_MS = 60_000;
const CANDIDATE_RETRY_MAX_MS = 30 * 60_000;
const candidateFailures = new Map<string, { until: number; wait: number }>();

/** Tests: forget the candidate addresses that failed. */
export function resetCandidateFailures(): void {
  candidateFailures.clear();
}

/** Whether the unit answers at its candidate address with its own proof. */
async function proveCandidate(db: Queryable, ring: KeyRing, hub: AgentHub, n: NodeRow & { ip_candidate: string; ip_candidate_via: string },
  key: NonNullable<ReturnType<typeof mgmtKey>>, log?: Log): Promise<boolean> {
  const tunnel = await tunnelFor(db, hub, n, n.ip_candidate);
  const direct = async () => {
    const route: Route = { deviceId: n.ip_candidate_via, target: { ip: n.ip_candidate } };
    try {
      return (await readMgmt(db, hub, n, route, key)).proven;
    } catch (e) {
      if (!tunnel) log?.warn({ err: e, nodeId: n.id, ip: n.ip_candidate }, "a paired unit's new address did not prove itself");
      return false;
    }
  };
  if (!n.relay_node_id || !tunnel) {
    if (await direct()) return true;
  }
  if (tunnel) {
    // reached through a tunnel (signed requests only): a signed answer from the new address proves it is the unit
    try {
      forgetNonces(n.id);
      const r = await signedCall(db, ring, hub, n, { method: "GET", path: "/api/status", timeoutMs: 8_000 }, log,
        { route: { deviceId: tunnel.via.via_device_id!, target: { ip: n.ip_candidate } }, via: tunnel.via });
      return r.status === 200;
    } catch (e) {
      log?.warn({ err: e, nodeId: n.id, ip: n.ip_candidate }, "a paired unit's new address did not prove itself through the tunnel");
    }
  }
  return false;
}
