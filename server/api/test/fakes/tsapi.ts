/*
 * A fake Tailscale API v2 for tests: startFakeTsApi() listens on 127.0.0.1:<random>; pass its `url` as
 * TailscaleApi's baseUrl (or MGMT_TS_API_URL). No real credentials exist anywhere: tests make synthetic ones
 * with fakeSecret().
 *
 * It implements what SegAP calls:
 *   POST   /api/v2/oauth/token                 form body; clients added with addOAuthClient (secret -> scope, tags)
 *   GET    /api/v2/tailnet/-/devices            ?<field>=<value> filters (nodeKey ...)
 *   GET    /api/v2/device/:id                   by nodeId or legacy id
 *   DELETE /api/v2/device/:id                   501 for a machine shared in (isExternal)
 *   POST   /api/v2/device/:id/{authorized,key,name,tags}
 *   POST   /api/v2/tailnet/-/keys               refuse3600: 400 for expirySeconds 3600 (the 86400 fallback)
 *   GET    /api/v2/tailnet/-/keys/:id           without the secret
 *   DELETE /api/v2/tailnet/-/keys/:id
 * Every answer carries X-Tailscale-Request-Id (REQ-<n>). Bearer tokens: issued access tokens and tokens added
 * with addToken; scopes are enforced like the real API (devices:core:read reads, devices:core writes, auth_keys
 * keys; legacy devices and all, all:read). An unknown or revoked token gets 401 {"message":"API token invalid"}.
 *
 * Test controls: fail(route, status) forces errors; hold(route) parks requests until released; revokeTokens()
 * makes the issued access tokens invalid (the client must exchange again); requests records every call.
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { listenFetchable } from "./ports.js";
import type { ApiDevice, ApiKey } from "../../src/tailscale/tsapi.js";

export type FakeRoute =
  | "POST /oauth/token"
  | "GET /tailnet/-/devices"
  | "GET /device/:id"
  | "DELETE /device/:id"
  | "POST /device/:id/authorized"
  | "POST /device/:id/key"
  | "POST /device/:id/name"
  | "POST /device/:id/tags"
  | "POST /tailnet/-/keys"
  | "GET /tailnet/-/keys/:id"
  | "DELETE /tailnet/-/keys/:id";

export interface RecordedRequest {
  route: FakeRoute | null;
  method: string;
  /** Without /api/v2, with the query string. */
  path: string;
  /** The :id of the route, decoded. */
  id: string | null;
  authorization: string | null;
  userAgent: string | null;
  contentType: string | null;
  /** Parsed JSON, the form fields (token exchange), or null. */
  body: unknown;
  requestId: string;
}

export interface FakeOAuthClient { clientId: string; secret: string; scope: string; tags: string[] }
export type FakeKey = ApiKey & { keyType?: string; created?: string; description?: string; expirySeconds?: number };

export interface FakeTsApi {
  /** Base URL without /api/v2. */
  url: string;
  /** Machines by nodeId; tests may change them in place. */
  devices: Map<string, ApiDevice>;
  /** Keys by id, with their secret (GET leaves it out). */
  keys: Map<string, FakeKey>;
  requests: RecordedRequest[];
  /** Token exchanges answered 200. */
  exchanges: number;
  /** expires_in of issued access tokens (seconds). */
  tokenLifetimeS: number;
  /** POST /tailnet/-/keys answers 400 for expirySeconds 3600. */
  refuse3600: boolean;
  /** Enforce scopes (default true). */
  enforceScopes: boolean;
  /** The MagicDNS suffix used for machine names. */
  tailnetDomain: string;
  addOAuthClient(o?: { clientId?: string; scope?: string; tags?: string[] }): FakeOAuthClient;
  /** Accepts [token] as an API access token with [scopes] (default all). */
  addToken(token: string, scopes?: string[]): void;
  addDevice(d: Partial<ApiDevice> & { nodeId: string }): ApiDevice;
  addKey(k: Partial<FakeKey> & { id: string }): FakeKey;
  /** The next [times] requests to [route] get [status] {message}. */
  /** With [o.id], only requests for that key or device (the route's :id) fail; others go through. */
  fail(route: FakeRoute, status: number, o?: { times?: number; message?: string; id?: string }): void;
  /** Parks requests to [route] until release(); reached resolves when the first one arrives. */
  hold(route: FakeRoute): { reached: Promise<void>; release(): void };
  /** Every access token issued so far gets 401 from now on. */
  revokeTokens(): void;
  /** Recorded requests to [route]. */
  calls(route: FakeRoute): RecordedRequest[];
  close(): Promise<void>;
}

/** A synthetic Tailscale key or secret of [kind], made at run time (never a real one). */
export function fakeSecret(kind: "auth" | "client" | "api", id = "k" + randomBytes(5).toString("hex") + "CNTRL"): string {
  return ["tskey", kind, id, randomBytes(12).toString("hex")].join("-");
}

const ROUTES: { route: FakeRoute; method: string; re: RegExp }[] = [
  { route: "POST /oauth/token", method: "POST", re: /^\/oauth\/token$/ },
  { route: "GET /tailnet/-/devices", method: "GET", re: /^\/tailnet\/-\/devices$/ },
  { route: "GET /device/:id", method: "GET", re: /^\/device\/([^/]+)$/ },
  { route: "DELETE /device/:id", method: "DELETE", re: /^\/device\/([^/]+)$/ },
  { route: "POST /device/:id/authorized", method: "POST", re: /^\/device\/([^/]+)\/authorized$/ },
  { route: "POST /device/:id/key", method: "POST", re: /^\/device\/([^/]+)\/key$/ },
  { route: "POST /device/:id/name", method: "POST", re: /^\/device\/([^/]+)\/name$/ },
  { route: "POST /device/:id/tags", method: "POST", re: /^\/device\/([^/]+)\/tags$/ },
  { route: "POST /tailnet/-/keys", method: "POST", re: /^\/tailnet\/-\/keys$/ },
  { route: "GET /tailnet/-/keys/:id", method: "GET", re: /^\/tailnet\/-\/keys\/([^/]+)$/ },
  { route: "DELETE /tailnet/-/keys/:id", method: "DELETE", re: /^\/tailnet\/-\/keys\/([^/]+)$/ },
];

/** The scopes each route needs (any one of them). */
const NEEDS: Record<FakeRoute, string[] | null> = {
  "POST /oauth/token": null,
  "GET /tailnet/-/devices": ["devices:core:read", "devices:core", "devices", "devices:read", "all", "all:read"],
  "GET /device/:id": ["devices:core:read", "devices:core", "devices", "devices:read", "all", "all:read"],
  "DELETE /device/:id": ["devices:core", "devices", "all"],
  "POST /device/:id/authorized": ["devices:core", "devices", "all"],
  "POST /device/:id/key": ["devices:core", "devices", "all"],
  "POST /device/:id/name": ["devices:core", "devices", "all"],
  "POST /device/:id/tags": ["devices:core", "devices", "all"],
  "POST /tailnet/-/keys": ["auth_keys", "devices", "all"],
  "GET /tailnet/-/keys/:id": ["auth_keys:read", "auth_keys", "devices", "devices:read", "all", "all:read"],
  "DELETE /tailnet/-/keys/:id": ["auth_keys", "devices", "all"],
};

interface Caller { scopes: string[]; tags: string[] | null; clientId: string | null; token: string }

export async function startFakeTsApi(opts: { now?: () => number } = {}): Promise<FakeTsApi> {
  const now = opts.now ?? Date.now;
  const clients = new Map<string, FakeOAuthClient>(); // by secret
  const tokens = new Map<string, Caller>();
  const failures = new Map<FakeRoute, { status: number; message: string; times: number; id: string | null }[]>();
  const holds = new Map<FakeRoute, { waiters: (() => void)[]; reached: () => void; released: boolean }>();
  let seq = 0;
  let nextNumericId = 1000;

  const fake: FakeTsApi = {
    url: "",
    devices: new Map(),
    keys: new Map(),
    requests: [],
    exchanges: 0,
    tokenLifetimeS: 3600,
    refuse3600: false,
    enforceScopes: true,
    tailnetDomain: "tail1234.ts.net",
    addOAuthClient(o = {}) {
      const clientId = o.clientId ?? "k" + randomBytes(5).toString("hex") + "CNTRL";
      const c: FakeOAuthClient = { clientId, secret: fakeSecret("client", clientId), scope: o.scope ?? "devices:core auth_keys", tags: o.tags ?? ["tag:segap-mgmt"] };
      clients.set(c.secret, c);
      return c;
    },
    addToken(token, scopes = ["all"]) {
      tokens.set(token, { scopes, tags: null, clientId: null, token });
    },
    addDevice(d) {
      const t = new Date(now()).toISOString();
      const n = nextNumericId++;
      const hostname = d.hostname ?? (d.name ? d.name.split(".")[0]! : d.nodeId.toLowerCase());
      const dev: ApiDevice = {
        id: String(n), name: `${hostname}.${fake.tailnetDomain}`, hostname, os: "linux",
        addresses: [`100.64.${(n >> 8) & 255}.${n & 255}`], user: "owner@example.com", clientVersion: "1.104.7",
        updateAvailable: false, created: t, connectedToControl: true, keyExpiryDisabled: false,
        expires: new Date(now() + 180 * 86_400_000).toISOString(), authorized: true, isExternal: false, isEphemeral: false,
        nodeKey: "nodekey:" + randomBytes(32).toString("hex"), tags: [],
        ...d,
      };
      fake.devices.set(dev.nodeId, dev);
      return dev;
    },
    addKey(k) {
      const key: FakeKey = { expires: new Date(now() + 90 * 86_400_000).toISOString(), invalid: false, keyType: "auth", ...k };
      fake.keys.set(key.id, key);
      return key;
    },
    fail(route, status, o = {}) {
      const list = failures.get(route) ?? [];
      list.push({ status, message: o.message ?? `forced ${status}`, times: o.times ?? 1, id: o.id ?? null });
      failures.set(route, list);
    },
    hold(route) {
      let reached!: () => void;
      const p = new Promise<void>((r) => (reached = r));
      const h = { waiters: [] as (() => void)[], reached, released: false };
      holds.set(route, h);
      return {
        reached: p,
        release() {
          h.released = true;
          if (holds.get(route) === h) holds.delete(route);
          for (const w of h.waiters.splice(0)) w();
        },
      };
    },
    revokeTokens() {
      for (const [t, c] of tokens) if (c.clientId != null) tokens.delete(t);
    },
    calls(route) {
      return fake.requests.filter((r) => r.route === route);
    },
    close: async () => {
      for (const h of holds.values()) for (const w of h.waiters.splice(0)) w();
      holds.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };

  const findDevice = (id: string) => fake.devices.get(id) ?? [...fake.devices.values()].find((d) => d.id === id) ?? null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void handle(req, res, Buffer.concat(chunks).toString("utf8")).catch((e: unknown) => {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: String(e) }));
      });
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, raw: string): Promise<void> {
    const requestId = `REQ-${++seq}`;
    const send = (status: number, body?: unknown) => {
      const text = body === undefined ? "" : JSON.stringify(body);
      res.writeHead(status, { "Content-Type": "application/json", "X-Tailscale-Request-Id": requestId });
      res.end(text);
    };
    const url = new URL(req.url ?? "/", "http://fake");
    const method = req.method ?? "GET";
    if (!url.pathname.startsWith("/api/v2/")) return send(404, { message: "not found" });
    const path = url.pathname.slice("/api/v2".length);
    const match = ROUTES.map((r) => ({ r, m: method === r.method ? r.re.exec(path) : null })).find((x) => x.m);
    const route = match?.r.route ?? null;
    const id = match?.m?.[1] != null ? decodeURIComponent(match.m[1]) : null;
    const contentType = req.headers["content-type"] ?? null;
    let body: unknown = null;
    if (raw) {
      if (contentType?.startsWith("application/x-www-form-urlencoded")) body = Object.fromEntries(new URLSearchParams(raw));
      else {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
    }
    fake.requests.push({
      route, method, path: path + url.search, id, authorization: req.headers.authorization ?? null,
      userAgent: req.headers["user-agent"] ?? null, contentType, body, requestId,
    });
    if (!route) return send(404, { message: "not found" });

    const h = holds.get(route);
    if (h && !h.released) {
      h.reached();
      await new Promise<void>((r) => h.waiters.push(r));
    }
    const list = failures.get(route) ?? [];
    const at = list.findIndex((f) => f.id === null || f.id === id);
    const forced = at >= 0 ? list[at] : undefined;
    if (forced) {
      if (--forced.times <= 0) list.splice(at, 1);
      return send(forced.status, { message: forced.message });
    }

    if (route === "POST /oauth/token") {
      const f = (body ?? {}) as Record<string, string>;
      if (f.grant_type !== "client_credentials") return send(400, { message: "unsupported grant_type" });
      const c = clients.get(f.client_secret ?? "");
      if (!c) return send(401, { message: "API token invalid" });
      fake.exchanges += 1;
      const token = fakeSecret("api");
      tokens.set(token, { scopes: c.scope.split(/\s+/).filter(Boolean), tags: c.tags, clientId: c.clientId, token });
      return send(200, { access_token: token, token_type: "Bearer", expires_in: fake.tokenLifetimeS, scope: c.scope });
    }

    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    const caller = auth ? tokens.get(auth[1]!) : undefined;
    if (!caller) return send(401, { message: "API token invalid" });
    const need = NEEDS[route];
    if (fake.enforceScopes && need && !caller.scopes.some((s) => need.includes(s))) {
      return send(403, { message: `calling actor does not have enough permissions to perform this function` });
    }
    const b = (body ?? {}) as Record<string, unknown>;

    switch (route) {
      case "GET /tailnet/-/devices": {
        let list = [...fake.devices.values()];
        for (const [k, v] of url.searchParams) {
          if (k === "fields") continue;
          list = list.filter((d) => String((d as unknown as Record<string, unknown>)[k]) === v);
        }
        return send(200, { devices: list });
      }
      case "GET /device/:id": {
        const d = findDevice(id!);
        return d ? send(200, d) : send(404, { message: "not found" });
      }
      case "DELETE /device/:id": {
        const d = findDevice(id!);
        if (!d) return send(404, { message: "not found" });
        if (d.isExternal) return send(501, { message: "Device not owned by tailnet" });
        fake.devices.delete(d.nodeId);
        return send(200);
      }
      case "POST /device/:id/authorized": {
        const d = findDevice(id!);
        if (!d) return send(404, { message: "not found" });
        if (typeof b.authorized !== "boolean") return send(400, { message: "authorized must be a boolean" });
        d.authorized = b.authorized;
        return send(200);
      }
      case "POST /device/:id/key": {
        const d = findDevice(id!);
        if (!d) return send(404, { message: "not found" });
        if (typeof b.keyExpiryDisabled !== "boolean") return send(400, { message: "keyExpiryDisabled must be a boolean" });
        d.keyExpiryDisabled = b.keyExpiryDisabled;
        return send(200);
      }
      case "POST /device/:id/name": {
        const d = findDevice(id!);
        if (!d) return send(404, { message: "not found" });
        const wanted = typeof b.name === "string" ? b.name.trim().toLowerCase().split(".")[0]! : "";
        const label = wanted || d.hostname.toLowerCase();
        if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return send(400, { message: "invalid machine name" });
        const taken = [...fake.devices.values()].some((o) => o !== d && o.name.split(".")[0] === label);
        if (taken) return send(400, { message: "machine name already in use" });
        d.name = `${label}.${fake.tailnetDomain}`;
        return send(200);
      }
      case "POST /device/:id/tags": {
        const d = findDevice(id!);
        if (!d) return send(404, { message: "not found" });
        const tags = b.tags;
        if (!Array.isArray(tags) || tags.some((t) => typeof t !== "string" || !t.startsWith("tag:"))) {
          return send(400, { message: "tags must be a list of tag:name" });
        }
        if (tags.length === 0) return send(400, { message: "cannot remove all tags from a device" });
        if (caller.tags && tags.some((t) => !caller.tags!.includes(t as string))) return send(400, { message: "requested tags are not permitted" });
        d.tags = tags as string[];
        return send(200);
      }
      case "POST /tailnet/-/keys": {
        const create = ((b.capabilities as Record<string, unknown> | undefined)?.devices as Record<string, unknown> | undefined)
          ?.create as Record<string, unknown> | undefined;
        if (!create) return send(400, { message: "capabilities.devices.create is required" });
        const tags = Array.isArray(create.tags) ? (create.tags as string[]) : [];
        if (caller.tags) {
          if (tags.length === 0) return send(400, { message: "keys created by an OAuth client must have tags" });
          if (tags.some((t) => !caller.tags!.includes(t))) return send(400, { message: "requested tags are invalid or not permitted" });
        }
        const expirySeconds = typeof b.expirySeconds === "number" ? b.expirySeconds : 90 * 86_400;
        if (fake.refuse3600 && expirySeconds === 3600) return send(400, { message: "expirySeconds is too short" });
        const keyId = "k" + randomBytes(5).toString("hex") + "CNTRL";
        const t = now();
        const key: FakeKey = {
          id: keyId, key: fakeSecret("auth", keyId), keyType: "auth", created: new Date(t).toISOString(),
          expires: new Date(t + expirySeconds * 1000).toISOString(), expirySeconds, invalid: false,
          description: typeof b.description === "string" ? b.description : "",
          capabilities: {
            devices: { create: {
              reusable: create.reusable === true, ephemeral: create.ephemeral === true, preauthorized: create.preauthorized === true, tags,
            } },
          },
        };
        fake.keys.set(keyId, key);
        return send(200, key);
      }
      case "GET /tailnet/-/keys/:id": {
        const k = fake.keys.get(id!);
        if (!k) return send(404, { message: "not found" });
        const { key: _secret, ...rest } = k;
        return send(200, rest);
      }
      case "DELETE /tailnet/-/keys/:id": {
        if (!fake.keys.delete(id!)) return send(404, { message: "not found" });
        return send(200);
      }
    }
  }

  await listenFetchable(server);
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
