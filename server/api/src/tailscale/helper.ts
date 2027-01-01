/*
 * tshelper's HTTP API (HTTP/1.1 + JSON on a unix socket, see tools/tshelper.ts): the only part of SegAP that
 * changes Tailscale, and only in six ways. The server (uid 1000) reaches it through the tshelper-sock volume;
 * the helper runs as root towards tailscaled, so tailscaled grants it write access.
 *
 *   GET  /v1/status?peers=0|1   tailscaled's status, passed through
 *   GET  /v1/whois?addr=<ip>    which machine has that address (404: none)
 *   GET  /v1/prefs              tailscaled's settings, passed through (tscheck only)
 *   GET  /v1/funnel             the public enrollment Funnel as tailscaled has it (FunnelView, funnel.ts)
 *   POST /v1/login/link         {fresh}: a login link (fresh: a new one). NeedsLogin only.
 *   POST /v1/login/key          {key}: log in with an auth key -> KeyLoginResult. NeedsLogin only.
 *   POST /v1/logout             Running only
 *   POST /v1/resume             turn Tailscale back on. Stopped only.
 *   POST /v1/funnel/on          publish POST /api/v1/agent/enroll on 8443 through Funnel -> FunnelChange. Running only.
 *   POST /v1/funnel/off         remove it (and any other Funnel, and anything on 8443) -> FunnelChange
 *   GET  /v1/healthz            {ok, tailscaled}
 *
 * Before a change it reads the state and checks the precondition, and it builds every request body itself:
 * settings are always tailscaled's own (runnablePrefs), never taken from the caller, and the serve configuration
 * is tailscaled's own with only the Funnel entries of funnel.ts added or removed (the body of a funnel request is
 * ignored: the server cannot choose a path, a port or a backend). One change at a time,
 * and a login link at most every 3 s. Every request is answered within a fixed time (HELPER_ANSWER_MS: reads
 * 4 s, changes 8 s, an auth-key login 40 s), shorter than the server waits: what tailscaled has not answered by
 * then is a 503 tailscaled with detail "timeout". Errors are {error: code, message, ...}: 409 state (with the
 * state), 409 busy, 503 tailscaled (not answering, with detail), 502 localapi (tailscaled refused), 400 invalid,
 * 404 not_found, 413 too_large (bodies over 4 KB).
 * One log line per change; keys and login links never reach a log line or an error (redactSecrets).
 */
import http from "node:http";
import { isIP } from "node:net";
import { FUNNEL_BACKEND_PORT, LOOPBACK, funnelConfigState, funnelUrl, funnelView, withFunnel, withoutFunnel, type ServeConfig } from "./funnel.js";
import { LocalApi, LocalApiError, TailscaledDown, unmapAddress } from "./localapi.js";
import { pagePublished, withPage } from "./page.js";
import { HELPER_ANSWER_MS, redactSecrets, type FunnelChange, type HelperLimits, type IpnStatus, type KeyLoginResult } from "./types.js";

/** Largest request body the helper reads. */
export const HELPER_BODY_LIMIT = 4096;
/** At most one login link request to tailscaled in this time. */
export const LINK_INTERVAL_MS = 3000;
/** The only keys the helper logs in with (tailscaled's start needs an auth key, not an OAuth secret). */
export const AUTH_KEY_PATTERN = /^tskey-auth-[A-Za-z0-9]+-[A-Za-z0-9]+$/;

/** IPN bus states are numbers (ipn.State); status has their names. */
const BUS_STATES = ["NoState", "InUseOtherUser", "NeedsLogin", "NeedsMachineAuth", "Stopped", "Starting", "Running"];
const BUS_NEEDS_LOGIN = 2;
const BUS_NEEDS_MACHINE_AUTH = 3;
const BUS_RUNNING = 6;

const restartedMessage = (tailscaled: string) => `${tailscaled} restarted during the login (the key was probably refused)`;

/**
 * The settings to restart tailscaled with (p′): the current ones, without Config (Persist, which tailscaled
 * leaves out anyway), with WantRunning on and LoggedOut off. Everything else, OperatorUser included, stays.
 */
export function runnablePrefs(p: Record<string, unknown>): Record<string, unknown> {
  const q: Record<string, unknown> = { ...p };
  delete q["Config"];
  q["WantRunning"] = true;
  q["LoggedOut"] = false;
  return q;
}

/** A request the helper turns down, with its HTTP answer. */
class Refusal extends Error {
  constructor(public status: number, public body: Record<string, unknown>) {
    super(String(body["message"] ?? body["error"]));
  }
}

const stateRefusal = (state: string) =>
  new Refusal(409, { error: "state", message: `not possible while Tailscale is ${state}`, state });
const busy = (message: string) => new Refusal(409, { error: "busy", message });

function requireState(st: IpnStatus, want: string): void {
  if (st.BackendState !== want) throw stateRefusal(st.BackendState);
}

interface Answer {
  status: number;
  body?: unknown;
  /** For changes: what the log line says after the operation's name. */
  log?: string;
}

interface Route {
  /** Changes run one at a time and are logged. */
  write: boolean;
  /** Which HELPER_ANSWER_MS limit applies. */
  limit: keyof HelperLimits;
  /** [local]: tailscaled, given up at the request's time limit. */
  run(local: LocalApi, query: URLSearchParams, body: Record<string, unknown>): Promise<Answer>;
}

type Outcome =
  | { kind: "state"; state: "Running" | "NeedsMachineAuth" }
  | { kind: "error"; message: string }
  | { kind: "ended" }
  | { kind: "timeout" };

export function createHelperServer(opts: {
  local: LocalApi;
  log: (line: string) => void;
  keyLoginTimeoutMs?: number;
  /** Default HELPER_ANSWER_MS (tests make them shorter). */
  answerMs?: HelperLimits;
  now?: () => number;
  /** The server's public enrollment listener the Funnel points to (default FUNNEL_BACKEND_PORT, 8082). */
  funnelBackendPort?: number;
  /** The address of the server's listeners (default 127.0.0.1; funnel.ts backendHost). */
  backendHost?: string;
  /** What runs tailscaled, for the messages (shared/src/install.ts; default: the Tailscale container). */
  tailscaled?: string;
}): http.Server {
  const keyLoginTimeoutMs = opts.keyLoginTimeoutMs ?? 30_000;
  const backendPort = opts.funnelBackendPort ?? FUNNEL_BACKEND_PORT;
  const host = opts.backendHost ?? LOOPBACK;
  const answerMs = opts.answerMs ?? HELPER_ANSWER_MS;
  const now = opts.now ?? Date.now;
  const log = (line: string) => opts.log(redactSecrets(line));
  let writing = false;
  let lastLinkAt = -Infinity;

  /** Tells tailscaled to stop retrying a refused key: a restart with the same settings and no key. */
  async function stopRetrying(local: LocalApi, prefs: Record<string, unknown>): Promise<boolean> {
    try {
      await local.start({ UpdatePrefs: prefs });
      return false;
    } catch (err) {
      // tailscaled went away: containerboot exits on the same error, so the container restarts
      return err instanceof TailscaledDown;
    }
  }

  /** The §1.3 sequence, as `tailscale up --authkey` does it. */
  async function keyLogin(local: LocalApi, key: string): Promise<KeyLoginResult> {
    const st = await local.status(false);
    requireState(st, "NeedsLogin");
    const prefs = runnablePrefs(await local.prefs());

    let sent = false;
    let gotFirst = false;
    let onFirst!: (v: { state: unknown } | { ended: unknown }) => void;
    const first = new Promise<{ state: unknown } | { ended: unknown }>((r) => (onFirst = r));
    let onOutcome!: (o: Outcome) => void;
    const outcome = new Promise<Outcome>((r) => (onOutcome = r));
    const ac = new AbortController();
    const watching = local
      .watch(2, (n) => {
        // mask 2: the first message carries the current state, and the watch is in place once it arrives
        if (!gotFirst) {
          gotFirst = true;
          onFirst({ state: n["State"] });
          return;
        }
        if (!sent) return;
        if (typeof n["ErrMessage"] === "string" && n["ErrMessage"] !== "") onOutcome({ kind: "error", message: n["ErrMessage"] });
        else if (n["State"] === BUS_RUNNING) onOutcome({ kind: "state", state: "Running" });
        else if (n["State"] === BUS_NEEDS_MACHINE_AUTH) onOutcome({ kind: "state", state: "NeedsMachineAuth" });
      }, ac.signal)
      .then(() => undefined, (err: unknown) => err)
      .then((err) => {
        onFirst({ ended: err ?? new TailscaledDown("the IPN bus stream ended") });
        onOutcome({ kind: "ended" });
      });
    const timer = setTimeout(() => {
      onFirst({ ended: new TailscaledDown("timeout") });
      onOutcome({ kind: "timeout" });
    }, keyLoginTimeoutMs);

    try {
      const f = await first;
      if ("ended" in f) throw f.ended;
      if (f.state !== BUS_NEEDS_LOGIN) throw stateRefusal(typeof f.state === "number" ? BUS_STATES[f.state] ?? String(f.state) : "unknown");
      sent = true;
      try {
        await local.start({ AuthKey: key, UpdatePrefs: prefs });
        if (!st.HaveNodeKey) await local.loginInteractive();
      } catch (err) {
        if (err instanceof TailscaledDown) onOutcome({ kind: "ended" });
        else onOutcome({ kind: "error", message: err instanceof Error ? err.message : String(err) });
      }
      const o = await outcome;
      switch (o.kind) {
        case "state":
          return { ok: true, state: o.state };
        case "error": {
          const restarted = await stopRetrying(local, prefs);
          return { ok: false, restarted, message: redactSecrets(o.message) };
        }
        case "timeout":
          return { ok: false, restarted: false, message: `no answer from Tailscale within ${Math.round(keyLoginTimeoutMs / 1000)} s` };
        case "ended": {
          // the stream broke: either tailscaled went away, or the login finished just before
          try {
            const after = await local.status(false);
            if (after.BackendState === "Running" || after.BackendState === "NeedsMachineAuth") return { ok: true, state: after.BackendState };
          } catch {
            // not answering: it restarted (or is restarting)
          }
          return { ok: false, restarted: true, message: restartedMessage(opts.tailscaled ?? "the Tailscale container") };
        }
      }
    } finally {
      clearTimeout(timer);
      ac.abort();
      await watching;
    }
  }

  const routes: Record<string, Route> = {
    "GET /v1/status": {
      write: false,
      limit: "read",
      run: async (local, q) => ({ status: 200, body: await local.status(q.get("peers") !== "0") }),
    },
    "GET /v1/whois": {
      write: false,
      limit: "read",
      run: async (local, q) => {
        const addr = unmapAddress(q.get("addr") ?? "");
        if (isIP(addr) === 0) throw new Refusal(400, { error: "invalid", message: "addr must be an IPv4 or IPv6 address" });
        const w = await local.whois(addr);
        return w ? { status: 200, body: w } : { status: 404, body: { error: "not_found", message: "no machine has that address" } };
      },
    },
    "GET /v1/prefs": {
      write: false,
      limit: "read",
      run: async (local) => ({ status: 200, body: await local.prefs() }),
    },
    "GET /v1/funnel": {
      write: false,
      limit: "read",
      run: async (local) => {
        const st = await local.status(false);
        const { config } = await local.serveConfig();
        return { status: 200, body: funnelView(st, config, backendPort, host) };
      },
    },
    "GET /v1/healthz": {
      write: false,
      limit: "read",
      run: async (local) => {
        const tailscaled = await local.status(false).then(() => true, () => false);
        return { status: 200, body: { ok: true, tailscaled } };
      },
    },
    "POST /v1/login/link": {
      write: true,
      limit: "change",
      run: async (local, _q, body) => {
        const fresh = body["fresh"] === true;
        const st = await local.status(false);
        requireState(st, "NeedsLogin");
        if (!fresh && st.AuthURL) return { status: 204, log: "fresh=false: ok (a login link is already there)" };
        const t = now();
        if (t - lastLinkAt < LINK_INTERVAL_MS) throw busy(`a login link was requested less than ${LINK_INTERVAL_MS / 1000} s ago`);
        lastLinkAt = t;
        // a restart with the same settings drops the pending link, so login-interactive makes a new one
        if (fresh) await local.start({ UpdatePrefs: runnablePrefs(await local.prefs()) });
        await local.loginInteractive();
        return { status: 204, log: `fresh=${fresh}: ok` };
      },
    },
    "POST /v1/login/key": {
      write: true,
      limit: "keyLogin",
      run: async (local, _q, body) => {
        const r = await keyLogin(local, body["key"] as string);
        const log = r.ok ? r.state : r.restarted ? `failed, Tailscale restarted: ${r.message}` : `failed: ${r.message}`;
        return { status: 200, body: r, log };
      },
    },
    "POST /v1/logout": {
      write: true,
      limit: "change",
      run: async (local) => {
        requireState(await local.status(false), "Running");
        await local.logout();
        return { status: 204, log: "ok" };
      },
    },
    "POST /v1/resume": {
      write: true,
      limit: "change",
      run: async (local) => {
        requireState(await local.status(false), "Stopped");
        await local.start({ UpdatePrefs: runnablePrefs(await local.prefs()) });
        return { status: 204, log: "ok" };
      },
    },
    "POST /v1/funnel/on": {
      write: true,
      limit: "change",
      run: async (local) => {
        const st = await local.status(false);
        requireState(st, "Running");
        const name = st.CertDomains?.[0];
        if (!name) throw new Refusal(409, { error: "no_https", message: "this server has no HTTPS name: HTTPS certificates are off in the tailnet" });
        const changed = await updateServe(local, (cur) => (funnelConfigState(cur, name, backendPort, host) === "on" ? null : withFunnel(cur, name, backendPort, host)));
        const body: FunnelChange = { state: "on", changed, url: funnelUrl(name) };
        return { status: 200, body, log: changed ? `ok: ${funnelUrl(name)} -> ${backendPort}` : "ok (already on)" };
      },
    },
    "POST /v1/funnel/off": {
      write: true,
      limit: "change",
      run: async (local) => {
        const changed = await updateServe(local, (cur) => (funnelConfigState(cur, null) === "off" ? null : withoutFunnel(cur)));
        const body: FunnelChange = { state: "off", changed };
        return { status: 200, body, log: changed ? "ok" : "ok (already off)" };
      },
    },
  };

  /** Checks a request body before the operation runs (400 when it is wrong). */
  function validate(key: string, body: Record<string, unknown>): void {
    if (key === "POST /v1/login/key" && (typeof body["key"] !== "string" || !AUTH_KEY_PATTERN.test(body["key"]))) {
      throw new Refusal(400, { error: "invalid", message: "key must be an auth key (tskey-auth-…)" });
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://tshelper");
    const key = `${req.method ?? ""} ${url.pathname}`;
    const route = Object.hasOwn(routes, key) ? routes[key] : undefined;
    const op = url.pathname.replace(/^\/v1\//, "");
    if (!route) {
      req.resume();
      return send(res, 404, { error: "not_found", message: "no such helper operation" });
    }
    // the time limit runs from here: the caller's own wait began just before
    const local = opts.local.within(answerMs[route.limit]);
    let body: Record<string, unknown>;
    try {
      body = await readBody(req);
    } catch (err) {
      if (err instanceof Refusal) return send(res, err.status, err.body, true);
      throw err;
    }
    if (route.write && writing) {
      log(`${op}: refused, another change is running`);
      return send(res, 409, { error: "busy", message: "another change to Tailscale is running" });
    }
    if (route.write) writing = true;
    try {
      validate(key, body);
      const a = await route.run(local, url.searchParams, body);
      if (route.write) log(`${op}: ${a.log ?? "ok"}`);
      return send(res, a.status, a.body);
    } catch (err) {
      const [status, out] = errorAnswer(err);
      if (route.write) {
        const refused = status === 409 && out["error"] === "state";
        log(`${op}: ${refused ? `refused (state ${String(out["state"])})` : `${String(out["error"])}: ${String(out["detail"] ?? out["message"])}`}`);
      }
      return send(res, status, out);
    } finally {
      if (route.write) writing = false;
    }
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) send(res, 500, { error: "internal", message: redactSecrets(err instanceof Error ? err.message : String(err)) });
      else res.destroy();
    });
  });
}

/**
 * Writes the serve configuration [next] makes of the current one (null from [next]: nothing to change), with the
 * ETag of what it read, so a change made meanwhile (containerboot applying serve.json) is never undone: read again
 * and retried once. Returns whether it wrote.
 */
async function updateServe(local: LocalApi, next: (cur: ServeConfig | null) => ServeConfig | null): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    const { config, etag } = await local.serveConfig();
    const want = next(config);
    if (!want) return false;
    try {
      await local.setServeConfig(want, etag);
      return true;
    } catch (err) {
      if (!(err instanceof LocalApiError) || err.status !== 412) throw err;
      if (attempt >= 2) throw busy("the serve configuration changed meanwhile; try again");
    }
  }
}

/**
 * Keeps the page published on port 443 where nothing else does (page.ts). Each call of the result is one round: while
 * Tailscale is Running and has an HTTPS name, a missing or different entry is written. One log line per change, and one
 * per new failure; tailscaled not answering is no failure (it is starting). A server that was moved here from Docker brings
 * its serve configuration along: its enrollment Funnel then gets this server's address, too.
 */
export function createPagePublisher(opts: { local: LocalApi; backendPort: number; backendHost?: string; log: (line: string) => void }): () => Promise<void> {
  const host = opts.backendHost ?? LOOPBACK;
  const next = (cur: ServeConfig | null, name: string): ServeConfig | null => {
    const page = pagePublished(cur, name, opts.backendPort, host) ? cur : withPage(cur, name, opts.backendPort, host);
    const moved = host !== LOOPBACK && funnelConfigState(page, name) === "on" ? withFunnel(page, name, FUNNEL_BACKEND_PORT, host) : page;
    return moved === cur ? null : moved;
  };
  let failed = "";
  return async () => {
    const local = opts.local.within(HELPER_ANSWER_MS.change);
    try {
      const st = await local.status(false);
      const name = st.BackendState === "Running" ? st.CertDomains?.[0] : undefined;
      if (!name) return;
      if (await updateServe(local, (cur) => next(cur, name))) {
        opts.log(redactSecrets(`page: https://${name} -> ${host}:${opts.backendPort}`));
      }
      failed = "";
    } catch (err) {
      if (err instanceof TailscaledDown) return;
      const why = redactSecrets(err instanceof Error ? err.message : String(err));
      if (why !== failed) opts.log(`page: could not be published: ${why}`);
      failed = why;
    }
  };
}

/** An error as the helper's HTTP answer (no key or login link in it). */
function errorAnswer(err: unknown): [number, Record<string, unknown>] {
  if (err instanceof Refusal) return [err.status, err.body];
  if (err instanceof TailscaledDown) return [503, { error: "tailscaled", message: err.message, detail: redactSecrets(err.detail) }];
  if (err instanceof LocalApiError) return [502, { error: "localapi", message: redactSecrets(err.message), status: err.status }];
  return [500, { error: "internal", message: redactSecrets(err instanceof Error ? err.message : String(err)) }];
}

/**
 * The JSON object in the body ({} when empty); 413 above HELPER_BODY_LIMIT, 400 when it is not a JSON object.
 * The rest of a body that is too large is read and dropped, so the 413 reaches the caller.
 */
function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const tooLarge = () => new Refusal(413, { error: "too_large", message: `the body is larger than ${HELPER_BODY_LIMIT} bytes` });
  if (Number(req.headers["content-length"] ?? 0) > HELPER_BODY_LIMIT) {
    req.resume();
    return Promise.reject(tooLarge());
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      if (size > HELPER_BODY_LIMIT) return;
      size += c.length;
      if (size > HELPER_BODY_LIMIT) reject(tooLarge());
      else chunks.push(c);
    });
    req.on("error", reject);
    req.on("end", () => {
      if (size > HELPER_BODY_LIMIT) return;
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text === "") return resolve({});
      let v: unknown;
      try {
        v = JSON.parse(text);
      } catch {
        return reject(new Refusal(400, { error: "invalid", message: "the body is not JSON" }));
      }
      if (!v || typeof v !== "object" || Array.isArray(v)) reject(new Refusal(400, { error: "invalid", message: "the body must be a JSON object" }));
      else resolve(v as Record<string, unknown>);
    });
  });
}

function send(res: http.ServerResponse, status: number, body?: unknown, close = false): void {
  if (close) res.setHeader("Connection", "close");
  if (status === 204 || body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}
