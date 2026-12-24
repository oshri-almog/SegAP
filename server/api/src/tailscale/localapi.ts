/*
 * tailscaled's LocalAPI over its unix socket, as tshelper (root) uses it. Only tshelper may use this: whoever
 * reaches tailscaled's socket as root controls Tailscale completely (the TLS key, serve, every setting). So the
 * one way out, call(), accepts only the nine requests the helper needs (LOCALAPI_REQUESTS); anything else is
 * a programming error and throws before a byte is sent.
 *
 * Requests carry `Host: local-tailscaled.sock` and no Origin or Referer, else LocalAPI answers 403. The only
 * other header ever sent is If-Match on a serve-config write (the ETag of the configuration it replaces).
 */
import http from "node:http";
import { redactSecrets, type IpnStatus, type WhoIs } from "./types.js";

/** The LocalAPI paths tshelper uses, and nothing else. */
export const LOCALAPI_PATHS = ["status", "prefs", "whois", "watch-ipn-bus", "start", "login-interactive", "logout", "serve-config"] as const;
export type LocalApiPath = (typeof LOCALAPI_PATHS)[number];

/**
 * Each allowed path with its methods: reads are GET, the writes POST (never PATCH prefs). serve-config is read
 * and written (the public enrollment Funnel, funnel.ts: the helper builds the configuration itself).
 */
export const LOCALAPI_REQUESTS: Readonly<Record<LocalApiPath, readonly ("GET" | "POST")[]>> = {
  status: ["GET"], prefs: ["GET"], whois: ["GET"], "watch-ipn-bus": ["GET"],
  start: ["POST"], "login-interactive": ["POST"], logout: ["POST"],
  "serve-config": ["GET", "POST"],
};

/** LocalAPI refuses any other Host (DNS-rebinding protection). */
export const LOCALAPI_HOST = "local-tailscaled.sock";

/** tailscaled is not answering: the socket is missing (the sidecar is restarting or stopped), refused, reset or slow. */
export class TailscaledDown extends Error {
  constructor(public detail: string) {
    super("tailscaled is not answering");
  }
}

/** tailscaled answered with an error status. The message is its body, with keys and login links redacted. */
export class LocalApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** "::ffff:100.1.2.3" -> "100.1.2.3" (an IPv4 address as a dual-stack socket reports it); anything else as it is. */
export function unmapAddress(addr: string): string {
  return /^::ffff:\d{1,3}(\.\d{1,3}){3}$/i.test(addr) ? addr.slice(7) : addr;
}

const down = (err: unknown): TailscaledDown => {
  if (err instanceof TailscaledDown) return err;
  const e = err as { code?: unknown; message?: unknown } | null;
  return new TailscaledDown(typeof e?.code === "string" ? e.code : String(e?.message ?? err));
};

/** Throws unless [path] (before any query) is an allowed name and [method] is its method. */
function checkRequest(method: string, path: string): void {
  const name = path.split("?")[0] ?? "";
  if (!Object.hasOwn(LOCALAPI_REQUESTS, name) || !LOCALAPI_REQUESTS[name as LocalApiPath].includes(method as "GET" | "POST")) {
    throw new Error(`LocalAPI request not allowed: ${method} ${name}`);
  }
}

export class LocalApi {
  private socketPath: string;
  private timeoutMs: number;
  /** Date.now() after which no request waits any longer (within()); Infinity: no such limit. */
  private deadline = Infinity;

  constructor(opts: { socketPath: string; timeoutMs?: number }) {
    this.socketPath = opts.socketPath;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  /**
   * The same LocalAPI, but every request (and a watch, until its stream starts) gives up [ms] from now at the
   * latest, with TailscaledDown "timeout"; once that time has passed nothing more is sent. tshelper uses one for
   * each request it serves, so it answers in a fixed time however many LocalAPI requests that takes.
   */
  within(ms: number): LocalApi {
    const l = new LocalApi({ socketPath: this.socketPath, timeoutMs: this.timeoutMs });
    l.deadline = Math.min(this.deadline, Date.now() + ms);
    return l;
  }

  /** How long the next request may wait: the timeout, or less when within()'s limit comes first. */
  private wait(): number {
    return Math.min(this.timeoutMs, this.deadline - Date.now());
  }

  /**
   * The only way to tailscaled. [path] is an allowed name plus an optional query ("status?peers=false"), and
   * [method] must be one of that name's methods. Connection errors and timeouts become TailscaledDown; the status,
   * body and ETag are returned as they are (the methods below turn a non-2xx into LocalApiError).
   */
  call(method: "GET" | "POST", path: string, body?: unknown, ifMatch?: string): Promise<{ status: number; text: string; etag: string | null }> {
    try {
      checkRequest(method, path);
    } catch (err) {
      return Promise.reject(err);
    }
    const wait = this.wait();
    if (wait <= 0) return Promise.reject(new TailscaledDown("timeout"));
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.socketPath,
          method,
          path: "/localapi/v0/" + path,
          agent: false,
          headers: {
            Host: LOCALAPI_HOST,
            ...(data !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
            ...(ifMatch ? { "If-Match": ifMatch } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            clearTimeout(timer);
            const etag = res.headers["etag"];
            resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8"), etag: typeof etag === "string" ? etag : null });
          });
          res.on("error", (err) => {
            clearTimeout(timer);
            reject(down(err));
          });
        },
      );
      const timer = setTimeout(() => req.destroy(new TailscaledDown("timeout")), wait);
      req.on("error", (err) => {
        clearTimeout(timer);
        reject(down(err));
      });
      req.end(data);
    });
  }

  /** [call], then a non-2xx becomes LocalApiError and a 2xx body is parsed as JSON (undefined when empty). */
  private async json<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const r = await this.call(method, path, body);
    if (r.status < 200 || r.status > 299) throw new LocalApiError(r.status, errorText(r.status, r.text));
    if (r.text.trim() === "") return undefined as T;
    try {
      return JSON.parse(r.text) as T;
    } catch {
      throw new LocalApiError(r.status, `tailscaled answered ${method} ${path.split("?")[0]} with something that is not JSON`);
    }
  }

  status(peers: boolean): Promise<IpnStatus> {
    return this.json<IpnStatus>("GET", peers ? "status" : "status?peers=false");
  }

  /** The current settings (tailscaled leaves out Persist: Config is null). */
  prefs(): Promise<Record<string, unknown>> {
    return this.json<Record<string, unknown>>("GET", "prefs");
  }

  /** Which machine has [ip] ("::ffff:" is stripped); null when none does. */
  async whois(ip: string): Promise<WhoIs | null> {
    const r = await this.call("GET", "whois?addr=" + encodeURIComponent(unmapAddress(ip)));
    if (r.status === 404) return null;
    if (r.status < 200 || r.status > 299) throw new LocalApiError(r.status, errorText(r.status, r.text));
    try {
      return JSON.parse(r.text) as WhoIs;
    } catch {
      throw new LocalApiError(r.status, "tailscaled answered whois with something that is not JSON");
    }
  }

  /** Restarts the backend with these settings (UpdatePrefs replaces them all), logging in with AuthKey if given. */
  async start(body: { AuthKey?: string; UpdatePrefs: Record<string, unknown> }): Promise<void> {
    await this.json("POST", "start", body);
  }

  /** Starts an interactive login: the link appears in status.AuthURL and on the IPN bus. */
  async loginInteractive(): Promise<void> {
    await this.json("POST", "login-interactive");
  }

  async logout(): Promise<void> {
    await this.json("POST", "logout");
  }

  /** The serve configuration (null: none) and its ETag, for a write that must not undo a change made meanwhile. */
  async serveConfig(): Promise<{ config: Record<string, unknown> | null; etag: string | null }> {
    const r = await this.call("GET", "serve-config");
    if (r.status < 200 || r.status > 299) throw new LocalApiError(r.status, errorText(r.status, r.text));
    let v: unknown;
    try {
      v = r.text.trim() === "" ? null : JSON.parse(r.text);
    } catch {
      throw new LocalApiError(r.status, "tailscaled answered GET serve-config with something that is not JSON");
    }
    if (v !== null && (typeof v !== "object" || Array.isArray(v))) throw new LocalApiError(r.status, "tailscaled answered GET serve-config with something that is not a configuration");
    return { config: v as Record<string, unknown> | null, etag: r.etag };
  }

  /**
   * Replaces the serve configuration. With [etag], only if it is still the one read (412, LocalApiError status
   * 412, when it changed meanwhile).
   */
  async setServeConfig(config: Record<string, unknown>, etag: string | null): Promise<void> {
    const r = await this.call("POST", "serve-config", config, etag ?? undefined);
    if (r.status < 200 || r.status > 299) throw new LocalApiError(r.status, errorText(r.status, r.text));
  }

  /**
   * Streams the IPN bus (`watch-ipn-bus?mask=`): [onMessage] gets each notification (ipn.Notify; State is a
   * number there: 2 NeedsLogin, 3 NeedsMachineAuth, 4 Stopped, 5 Starting, 6 Running). Resolves when [signal]
   * aborts or tailscaled ends the stream; rejects with TailscaledDown when the connection breaks (or does not
   * answer in time), and with LocalApiError on an error status.
   */
  watch(mask: number, onMessage: (n: Record<string, unknown>) => void, signal: AbortSignal): Promise<void> {
    const path = `watch-ipn-bus?mask=${Math.trunc(mask)}`;
    try {
      checkRequest("GET", path);
    } catch (err) {
      return Promise.reject(err);
    }
    const wait = this.wait();
    if (wait <= 0 && !signal.aborted) return Promise.reject(new TailscaledDown("timeout"));
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) return resolve();
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (err === undefined || signal.aborted) resolve();
        else reject(err);
      };
      const req = http.request(
        { socketPath: this.socketPath, method: "GET", path: "/localapi/v0/" + path, agent: false, headers: { Host: LOCALAPI_HOST } },
        (res) => {
          clearTimeout(timer);
          const status = res.statusCode ?? 0;
          if (status < 200 || status > 299) {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => finish(new LocalApiError(status, errorText(status, Buffer.concat(chunks).toString("utf8")))));
            res.on("error", (err) => finish(down(err)));
            return;
          }
          let buf = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            buf += chunk;
            let nl: number;
            while ((nl = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              let n: unknown;
              try {
                n = JSON.parse(line);
              } catch {
                continue;
              }
              if (!n || typeof n !== "object" || Array.isArray(n)) continue;
              try {
                onMessage(n as Record<string, unknown>);
              } catch (err) {
                req.destroy();
                finish(err);
                return;
              }
            }
          });
          res.on("error", (err) => finish(down(err)));
          // a complete response: tailscaled ended the stream; an incomplete one: the connection broke
          res.on("close", () => finish(res.complete ? undefined : new TailscaledDown("the IPN bus stream broke")));
        },
      );
      const onAbort = () => {
        finish();
        req.destroy();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      // only until the response starts: the stream itself may stay quiet for a long time
      const timer = setTimeout(() => req.destroy(new TailscaledDown("timeout")), wait);
      req.on("error", (err) => finish(down(err)));
      req.end();
    });
  }
}

function errorText(status: number, body: string): string {
  const t = body.trim();
  return redactSecrets(t ? `tailscaled: ${t.slice(0, 500)}` : `tailscaled answered HTTP ${status}`);
}
