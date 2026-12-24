/*
 * The Tailscale API v2 client (https://api.tailscale.com/api/v2, tailnet "-": the credential's own) for the
 * admin-console actions, the devices view and minting login keys. Node's fetch only, no SDK.
 *
 * Credentials: an OAuth client (its secret is exchanged for a 1 h access token, cached in memory until 5 min
 * before it expires; never stored) or an API access token (sent as is). A 401 drops the cached token, exchanges
 * once more and retries once. A connection that could not be opened (nothing was sent) is tried once more after
 * CONNECT_RETRY_MS. Writes run one at a time. No other retries: the service backs off.
 * Errors are TsApiError; messages pass through redactSecrets and never carry a credential.
 */
import { createHash } from "node:crypto";
import { redactSecrets } from "./types.js";

export type TsCred = { kind: "oauth"; clientId: string; secret: string; tags: string[] } | { kind: "token"; token: string };

/**
 * The API refused or failed. status: the HTTP status, or 0 when no usable answer came (network error, timeout,
 * a response that is not what the API sends). stage "exchange": it happened at the OAuth token exchange (a 401
 * there means the client was deleted or its secret changed).
 */
export class TsApiError extends Error {
  constructor(public status: number, message: string, public requestId: string | null, public stage: "exchange" | "call" = "call") {
    super(message);
  }
}

/** A machine as GET /tailnet/-/devices and GET /device/{id} return it (default fields). */
export interface ApiDevice {
  id: string; nodeId: string; name: string; hostname: string; os: string; addresses: string[]; user: string;
  clientVersion: string; updateAvailable: boolean; created: string; connectedToControl?: boolean; lastSeen?: string;
  keyExpiryDisabled: boolean; expires: string; authorized: boolean; isExternal: boolean; isEphemeral: boolean;
  nodeKey: string; tags?: string[];
  /** With fields=all only. */
  advertisedRoutes?: string[]; enabledRoutes?: string[];
}
/** An auth key or access token. `key` (the secret) is only in createAuthKey's answer. */
export interface ApiKey {
  id: string; key?: string; expires: string; invalid?: boolean; scopes?: string[];
  capabilities?: { devices?: { create?: { reusable: boolean; ephemeral: boolean; preauthorized: boolean; tags?: string[] } } };
}

const DEFAULT_URL = "https://api.tailscale.com";
/** A cached access token is used until 5 min before it expires. */
const TOKEN_MARGIN_MS = 300_000;
/** The pause before the one more try of a request whose connection could not be opened. */
export const CONNECT_RETRY_MS = 250;

interface CachedToken { token: string; until: number; scopes: string[]; expiresAt: number }
type Body = { json: unknown } | { form: Record<string, string> } | { hujson: string } | null;

/** The tailnet policy file as the API serves it (HuJSON) and its ETag (for If-Match). */
export interface ApiPolicy {
  text: string;
  etag: string;
}

export class TailscaleApi {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  /** OAuth access tokens by client ID + sha256(secret). */
  private readonly tokens = new Map<string, CachedToken>();
  private readonly exchanging = new Map<string, Promise<CachedToken>>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(opts: { baseUrl?: string; fetchImpl?: typeof fetch; timeoutMs?: number; now?: () => number } = {}) {
    this.base = (opts.baseUrl || DEFAULT_URL).replace(/\/+$/, "") + "/api/v2";
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.now = opts.now ?? Date.now;
  }

  /** Exchanges an OAuth client's secret for an access token now (cached for later calls): its scopes and expiry. */
  async exchange(c: Extract<TsCred, { kind: "oauth" }>): Promise<{ scopes: string[]; expiresAt: number }> {
    const t = await this.exchangeOnce(c);
    return { scopes: [...t.scopes], expiresAt: t.expiresAt };
  }

  /** GET /tailnet/-/devices, optionally filtered on a top-level field (nodeKey); `all`: every field (routes too). */
  async listDevices(c: TsCred, filter: { nodeKey?: string; all?: boolean } = {}): Promise<ApiDevice[]> {
    const q = new URLSearchParams();
    if (filter.nodeKey) q.set("nodeKey", filter.nodeKey);
    if (filter.all) q.set("fields", "all");
    const qs = q.toString();
    const j = await this.call(c, "GET", "/tailnet/-/devices" + (qs ? `?${qs}` : ""));
    const list = (j as { devices?: unknown } | null)?.devices;
    if (!Array.isArray(list)) throw new TsApiError(0, "the Tailscale API answered without a device list", null);
    return list as ApiDevice[];
  }

  /** GET /device/{nodeId}; null when it does not exist. */
  async getDevice(c: TsCred, nodeId: string): Promise<ApiDevice | null> {
    const j = await this.call(c, "GET", `/device/${encodeURIComponent(nodeId)}`, null, { notFound: "gone" });
    if (j === GONE) return null;
    // an empty answer must never read as "removed"
    if (!isObject(j) || typeof j.nodeId !== "string") throw new TsApiError(0, "the Tailscale API answered without the machine", null);
    return j as unknown as ApiDevice;
  }

  /** Approves (or de-authorizes) a machine. */
  authorize(c: TsCred, nodeId: string, authorized: boolean): Promise<void> {
    return this.write(c, "POST", `/device/${encodeURIComponent(nodeId)}/authorized`, { json: { authorized } });
  }

  /** Turns a machine's key expiry off (true) or back on at its original time (false). */
  setKeyExpiryDisabled(c: TsCred, nodeId: string, disabled: boolean): Promise<void> {
    return this.write(c, "POST", `/device/${encodeURIComponent(nodeId)}/key`, { json: { keyExpiryDisabled: disabled } });
  }

  /** Sets a machine's name (sticky: it no longer follows the OS hostname). */
  rename(c: TsCred, nodeId: string, name: string): Promise<void> {
    return this.write(c, "POST", `/device/${encodeURIComponent(nodeId)}/name`, { json: { name } });
  }

  /** Sets the subnet routes a machine may use (approved), from those it advertises. */
  setRoutes(c: TsCred, nodeId: string, routes: string[]): Promise<void> {
    return this.write(c, "POST", `/device/${encodeURIComponent(nodeId)}/routes`, { json: { routes } });
  }

  /** Replaces a machine's tags. */
  setTags(c: TsCred, nodeId: string, tags: string[]): Promise<void> {
    return this.write(c, "POST", `/device/${encodeURIComponent(nodeId)}/tags`, { json: { tags } });
  }

  /** Removes a machine from the tailnet; one that is already gone counts as done. */
  deleteDevice(c: TsCred, nodeId: string): Promise<void> {
    return this.write(c, "DELETE", `/device/${encodeURIComponent(nodeId)}`, null, true);
  }

  /** Creates a single-use, pre-approved, not ephemeral auth key with [o.tags]. Its secret is only in this answer. */
  createAuthKey(c: TsCred, o: { tags: string[]; expirySeconds: number; description: string }): Promise<ApiKey> {
    const body = {
      capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: o.tags } } },
      expirySeconds: o.expirySeconds,
      // the API takes at most 50 letters, digits, dashes and spaces
      description: o.description.replace(/[^A-Za-z0-9 -]/g, "-").slice(0, 50),
    };
    return this.serial(async () => {
      const j = await this.call(c, "POST", "/tailnet/-/keys", { json: body }, { parse: true });
      if (!isObject(j) || typeof j.id !== "string") throw new TsApiError(0, "the Tailscale API answered without a key", null);
      return j as unknown as ApiKey;
    });
  }

  /** GET /tailnet/-/keys/{keyId} (no secret in it); null when the key is unknown to this credential. */
  async getKey(c: TsCred, keyId: string): Promise<ApiKey | null> {
    const j = await this.call(c, "GET", `/tailnet/-/keys/${encodeURIComponent(keyId)}`, null, { notFound: "gone" });
    if (j === GONE) return null;
    if (!isObject(j) || typeof j.id !== "string") throw new TsApiError(0, "the Tailscale API answered without the key", null);
    return j as unknown as ApiKey;
  }

  /** Revokes a key; one that is already gone counts as done. */
  deleteKey(c: TsCred, keyId: string): Promise<void> {
    return this.write(c, "DELETE", `/tailnet/-/keys/${encodeURIComponent(keyId)}`, null, true);
  }

  /* ---------------------------------------------------------------- the tailnet policy file (scope policy_file) */

  /** The policy file as HuJSON (comments kept) with its ETag. */
  async getPolicy(c: TsCred): Promise<ApiPolicy> {
    const res = await this.raw(c, "GET", "/tailnet/-/acl", null, { accept: "application/hujson" });
    const text = await res.text();
    const etag = res.headers.get("etag");
    if (!etag) throw new TsApiError(0, "the Tailscale API sent the policy file without an ETag", res.headers.get("x-tailscale-request-id"));
    return { text, etag };
  }

  /**
   * Checks a policy file (HuJSON) without saving it, its tests included. Null when it is valid, else what the API
   * said (its message and the errors it lists).
   */
  async validatePolicy(c: TsCred, text: string): Promise<string | null> {
    const res = await this.raw(c, "POST", "/tailnet/-/acl/validate", { hujson: text }, { accept: "application/json", allowStatus: [400] });
    const body = await res.text().catch(() => "");
    let j: { message?: unknown; data?: unknown } | null = null;
    try {
      j = body.trim() === "" ? null : (JSON.parse(body) as { message?: unknown; data?: unknown });
    } catch {
      j = null;
    }
    const msg = typeof j?.message === "string" ? j.message : "";
    const details = Array.isArray(j?.data)
      ? (j!.data as { user?: unknown; errors?: unknown }[]).flatMap((d) => (Array.isArray(d?.errors) ? d.errors.map((e) => `${typeof d.user === "string" ? `${d.user}: ` : ""}${String(e)}`) : []))
      : [];
    if (res.status === 400 || msg !== "" || details.length > 0) {
      return redactSecrets([msg || `HTTP ${res.status}`, ...details].join("; ").slice(0, 2000));
    }
    return null;
  }

  /** Saves the policy file if it still has [etag] (412 when it changed meanwhile). Returns the new ETag. */
  async setPolicy(c: TsCred, text: string, etag: string): Promise<{ etag: string }> {
    return this.serial(async () => {
      const res = await this.raw(c, "POST", "/tailnet/-/acl", { hujson: text }, { accept: "application/hujson", ifMatch: etag });
      await drain(res);
      return { etag: res.headers.get("etag") ?? "" };
    });
  }

  /** Drops every cached access token (the credential changed or was removed). */
  forget(): void {
    this.tokens.clear();
  }

  /* ---------------------------------------------------------------- internals */

  /** Runs writes one after another, whether the previous one failed or not. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writes.then(fn);
    this.writes = run.catch(() => undefined);
    return run;
  }

  private async write(c: TsCred, method: string, path: string, body: Body, goneIsDone = false): Promise<void> {
    await this.serial(() => this.call(c, method, path, body, { notFound: goneIsDone ? "gone" : "error" }));
  }

  /**
   * One API call with the credential's token. A 401 with an OAuth client drops the token, exchanges again and
   * retries once. The body is parsed for GET (and when asked); other 2xx answers are success whatever they hold.
   * notFound "gone": a 404 returns GONE instead of throwing.
   */
  private async call(c: TsCred, method: string, path: string, body: Body = null,
    o: { parse?: boolean; notFound?: "gone" | "error" } = {}): Promise<unknown> {
    let token = await this.accessToken(c);
    let res = await this.send(method, path, token, body);
    if (res.status === 401 && c.kind === "oauth") {
      await drain(res);
      const key = cacheKey(c);
      if (this.tokens.get(key)?.token === token) this.tokens.delete(key);
      token = await this.accessToken(c);
      res = await this.send(method, path, token, body);
    }
    if (res.status === 404 && o.notFound === "gone") {
      await drain(res);
      return GONE;
    }
    if (!res.ok) throw await apiError(res);
    if (method === "GET" || o.parse) return readJson(res);
    await drain(res);
    return null;
  }

  /** call() for answers that aren't JSON (the policy file): the response itself, after the same 401 retry. */
  private async raw(c: TsCred, method: string, path: string, body: Body,
    o: { accept: string; ifMatch?: string; allowStatus?: number[] }): Promise<Response> {
    const extra = { accept: o.accept, ...(o.ifMatch ? { ifMatch: o.ifMatch } : {}) };
    let token = await this.accessToken(c);
    let res = await this.send(method, path, token, body, "call", extra);
    if (res.status === 401 && c.kind === "oauth") {
      await drain(res);
      const key = cacheKey(c);
      if (this.tokens.get(key)?.token === token) this.tokens.delete(key);
      token = await this.accessToken(c);
      res = await this.send(method, path, token, body, "call", extra);
    }
    if (!res.ok && !(o.allowStatus ?? []).includes(res.status)) throw await apiError(res);
    return res;
  }

  private async accessToken(c: TsCred): Promise<string> {
    if (c.kind === "token") return c.token;
    const t = this.tokens.get(cacheKey(c));
    if (t && this.now() < t.until) return t.token;
    return (await this.exchangeOnce(c)).token;
  }

  /** One token exchange per client at a time; concurrent callers share it. */
  private exchangeOnce(c: Extract<TsCred, { kind: "oauth" }>): Promise<CachedToken> {
    const key = cacheKey(c);
    const pending = this.exchanging.get(key);
    if (pending) return pending;
    const p = (async () => {
      const res = await this.send("POST", "/oauth/token", null, {
        form: { grant_type: "client_credentials", client_id: c.clientId, client_secret: c.secret },
      }, "exchange");
      if (!res.ok) throw await apiError(res, "exchange");
      const j = (await readJson(res, "exchange")) as { access_token?: unknown; expires_in?: unknown; scope?: unknown } | null;
      if (!j || typeof j.access_token !== "string" || j.access_token === "") {
        throw new TsApiError(0, "the Tailscale API answered the token exchange without an access token", null, "exchange");
      }
      const life = typeof j.expires_in === "number" && j.expires_in > 0 ? j.expires_in * 1000 : 3_600_000;
      const now = this.now();
      const t: CachedToken = {
        token: j.access_token,
        until: now + Math.max(0, life - TOKEN_MARGIN_MS),
        expiresAt: now + life,
        scopes: typeof j.scope === "string" ? j.scope.split(/\s+/).filter(Boolean) : [],
      };
      this.tokens.set(key, t);
      return t;
    })();
    this.exchanging.set(key, p);
    const clear = () => {
      if (this.exchanging.get(key) === p) this.exchanging.delete(key);
    };
    p.then(clear, clear);
    return p;
  }

  private async send(method: string, path: string, token: string | null, body: Body, stage: "exchange" | "call" = "call",
    extra: { accept?: string; ifMatch?: string } = {}): Promise<Response> {
    const headers: Record<string, string> = { Accept: extra.accept ?? "application/json", "User-Agent": "segap-mgmt" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (extra.ifMatch) headers["If-Match"] = extra.ifMatch;
    let payload: string | undefined;
    if (body && "hujson" in body) {
      headers["Content-Type"] = "application/hujson";
      payload = body.hujson;
    } else if (body && "json" in body) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body.json);
    } else if (body && "form" in body) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      payload = new URLSearchParams(body.form).toString();
    }
    // one time limit for both tries
    const signal = AbortSignal.timeout(this.timeoutMs);
    for (let tries = 1; ; tries++) {
      try {
        return await this.fetchImpl(this.base + path, { method, headers, body: payload, signal, redirect: "error" });
      } catch (e) {
        if (tries === 1 && notConnected(e) && !signal.aborted) {
          await new Promise((r) => setTimeout(r, CONNECT_RETRY_MS));
          if (!signal.aborted) continue;
        }
        const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
        const why = err.name === "TimeoutError" || err.name === "AbortError" || signal.aborted
          ? `the Tailscale API did not answer within ${Number((this.timeoutMs / 1000).toFixed(1))} s`
          : `could not reach the Tailscale API (${err.cause?.code ?? err.cause?.message ?? err.message ?? "network error"})`;
        throw new TsApiError(0, redactSecrets(why), null, stage);
      }
    }
  }
}

/** The one way login keys are minted (re-login and test-mint): 1 h, and 24 h if the API refuses 1 h with a 400. */
export async function mintLoginKey(api: TailscaleApi, c: TsCred, tags: string[], description: string): Promise<ApiKey> {
  let key: ApiKey;
  try {
    key = await api.createAuthKey(c, { tags, expirySeconds: 3600, description });
  } catch (e) {
    if (!(e instanceof TsApiError) || e.status !== 400) throw e;
    key = await api.createAuthKey(c, { tags, expirySeconds: 86_400, description });
  }
  if (!key.key) {
    // never leave a key behind that nobody can use
    await api.deleteKey(c, key.id).catch(() => undefined);
    throw new TsApiError(0, "the Tailscale API created a key but did not return it", null);
  }
  return key;
}

/**
 * Whether fetch failed before the request could be sent: the connection was not opened (refused, no route, a
 * local port clash, a connect timeout) or the name did not resolve. Then trying again cannot do anything twice.
 */
function notConnected(e: unknown): boolean {
  const cause = (e as { cause?: { code?: unknown; syscall?: unknown } } | null)?.cause;
  return cause?.syscall === "connect" || cause?.syscall === "getaddrinfo" || cause?.code === "UND_ERR_CONNECT_TIMEOUT";
}

/** call()'s answer for a 404 that means "already gone" or "unknown". */
const GONE = Symbol("gone");
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const cacheKey = (c: Extract<TsCred, { kind: "oauth" }>) => `${c.clientId}:${createHash("sha256").update(c.secret).digest("hex")}`;

async function drain(res: Response): Promise<void> {
  await res.arrayBuffer().catch(() => undefined);
}

async function readJson(res: Response, stage: "exchange" | "call" = "call"): Promise<unknown> {
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    // the body stalled past the time limit, or the connection broke while it came
    const timedOut = (e as { name?: string }).name === "TimeoutError" || (e as { name?: string }).name === "AbortError";
    throw new TsApiError(0, timedOut ? "the Tailscale API did not finish its answer in time" : "the Tailscale API's answer was cut off",
      res.headers.get("x-tailscale-request-id"), stage);
  }
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new TsApiError(0, "the Tailscale API sent an answer that is not JSON", res.headers.get("x-tailscale-request-id"), stage);
  }
}

async function apiError(res: Response, stage: "exchange" | "call" = "call"): Promise<TsApiError> {
  const text = await res.text().catch(() => "");
  let message: string | null = null;
  try {
    const j = JSON.parse(text) as { message?: unknown };
    if (typeof j?.message === "string" && j.message.trim() !== "") message = j.message;
  } catch {
    // not JSON: use the status text
  }
  message ??= res.statusText || `HTTP ${res.status}`;
  return new TsApiError(res.status, redactSecrets(message), res.headers.get("x-tailscale-request-id"), stage);
}
